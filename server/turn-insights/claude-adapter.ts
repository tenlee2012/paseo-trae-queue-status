import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { UsageEvent } from "../usage-rollout.js";
import {
  asNonEmptyString,
  asRecord,
  isMissingFsError,
  nonNegativeInt,
  parseTimestampMs,
  readJsonlFile,
  resolveDefaultSessionId,
  type TurnInsightAdapter,
  type TurnTranscriptSnapshot,
  type TurnTranscriptState,
  type TurnTranscriptTurn,
} from "./types.js";

interface ClaudeAssistantCall {
  messageId: string;
  timestamp: number;
  model: string | null;
  stopReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheCreationTokens: number | null;
  textParts: string[];
}

interface MutableClaudeTurn {
  turnId: string;
  startedAt: number;
  endedAt?: number;
  state: TurnTranscriptState;
  cwd: string | null;
  calls: Map<string, ClaudeAssistantCall>;
  callOrder: string[];
  toolCallIds: Set<string>;
}

const COMPLETED_STOP_REASONS = new Set(["end_turn", "max_tokens", "stop_sequence"]);

function resolveClaudeRoot(env: NodeJS.ProcessEnv): string {
  return resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
}

function encodeClaudeProjectDirectory(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
}

async function findClaudeSessionFile(
  projectsDir: string,
  sessionId: string,
  cwd: string | null | undefined,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) return null;
  const filename = `${sessionId}.jsonl`;
  if (cwd) {
    const candidate = join(projectsDir, encodeClaudeProjectDirectory(cwd), filename);
    if (await fileExists(candidate)) return candidate;
  }
  const search = async (directory: string, depth: number): Promise<string | null> => {
    if (signal.aborted || depth > 3) return null;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingFsError(error)) return null;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name === filename) return join(directory, entry.name);
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "subagents") continue;
      // oxlint-disable-next-line no-await-in-loop
      const found = await search(join(directory, entry.name), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return search(projectsDir, 0);
}

function isToolResultOnlyUserRecord(message: Record<string, unknown>): boolean {
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((block) => asRecord(block).type === "tool_result");
}

export function createClaudeTurnInsightAdapter(): TurnInsightAdapter {
  return {
    id: "claude",
    appendViaHook: true,
    matchesProvider(provider: string): boolean {
      return provider === "claude";
    },
    resolveSessionId: resolveDefaultSessionId,
    async readSession(sessionId, { cwd, env, signal }): Promise<TurnTranscriptSnapshot | null> {
      const projectsDir = join(resolveClaudeRoot(env), "projects");
      const filePath = await findClaudeSessionFile(projectsDir, sessionId, cwd, signal);
      if (!filePath || signal.aborted) return null;

      let matchedSession = false;
      let turnCounter = 0;
      let lineIndex = 0;
      let currentTurn: MutableClaudeTurn | null = null;
      const turns = new Map<string, MutableClaudeTurn>();
      const turnOrder: string[] = [];

      const startTurn = (turnId: string, startedAt: number, turnCwd: string | null) => {
        if (currentTurn && currentTurn.state === "started" && currentTurn.callOrder.length > 0) {
          currentTurn.state = "completed";
        }
        let id = turnId;
        if (turns.has(id)) id = `${turnId}:${++turnCounter}`;
        const turn: MutableClaudeTurn = {
          turnId: id,
          startedAt,
          state: "started",
          cwd: turnCwd,
          calls: new Map(),
          callOrder: [],
          toolCallIds: new Set(),
        };
        turns.set(id, turn);
        turnOrder.push(id);
        currentTurn = turn;
        return turn;
      };

      const read = await readJsonlFile(filePath, signal, (line) => {
        lineIndex += 1;
        const header = line.slice(0, 400);
        const type = /"type"\s*:\s*"([^"]+)"/.exec(header)?.[1];
        if (type !== "user" && type !== "assistant" && type !== "system") return;

        let record: Record<string, unknown>;
        try {
          record = asRecord(JSON.parse(line));
        } catch {
          return;
        }
        if (record.isSidechain === true) return;
        const recordSessionId = asNonEmptyString(record.sessionId);
        if (recordSessionId) {
          if (recordSessionId !== sessionId) throw new Error("Claude session identity mismatch");
          matchedSession = true;
        }
        const timestamp = parseTimestampMs(record.timestamp) ?? 0;
        const recordCwd = asNonEmptyString(record.cwd) ?? cwd ?? null;

        if (type === "user") {
          if (record.isMeta === true) return;
          const message = asRecord(record.message);
          if (isToolResultOnlyUserRecord(message)) return;
          const turnId =
            asNonEmptyString(record.promptId) ??
            asNonEmptyString(record.uuid) ??
            `claude-turn-${++turnCounter}`;
          startTurn(turnId, timestamp, recordCwd);
          return;
        }

        if (type === "system") {
          if (record.subtype === "turn_duration" && currentTurn) {
            currentTurn.state = "completed";
            if (timestamp > 0) currentTurn.endedAt = timestamp;
          }
          return;
        }

        const message = asRecord(record.message);
        const turn =
          currentTurn ??
          startTurn(
            asNonEmptyString(record.uuid) ?? `claude-turn-${++turnCounter}`,
            timestamp,
            recordCwd,
          );
        const messageId =
          asNonEmptyString(message.id) ?? asNonEmptyString(record.uuid) ?? `line:${lineIndex}`;
        let call = turn.calls.get(messageId);
        if (!call) {
          call = {
            messageId,
            timestamp,
            model: asNonEmptyString(message.model),
            stopReason: asNonEmptyString(message.stop_reason),
            inputTokens: null,
            outputTokens: null,
            cachedTokens: null,
            cacheCreationTokens: null,
            textParts: [],
          };
          turn.calls.set(messageId, call);
          turn.callOrder.push(messageId);
        } else {
          if (timestamp > 0) call.timestamp = timestamp;
          call.model = asNonEmptyString(message.model) ?? call.model;
          call.stopReason = asNonEmptyString(message.stop_reason) ?? call.stopReason;
        }

        const usage = asRecord(message.usage);
        const nonCachedInput = nonNegativeInt(usage.input_tokens);
        const output = nonNegativeInt(usage.output_tokens);
        if (nonCachedInput !== null && output !== null) {
          const cacheRead = nonNegativeInt(usage.cache_read_input_tokens) ?? 0;
          const cacheCreation = nonNegativeInt(usage.cache_creation_input_tokens) ?? 0;
          const totalInput = nonCachedInput + cacheRead + cacheCreation;
          if (
            call.outputTokens === null ||
            output >= call.outputTokens ||
            totalInput >= (call.inputTokens ?? 0)
          ) {
            call.inputTokens = totalInput;
            call.outputTokens = output;
            call.cachedTokens = cacheRead;
            call.cacheCreationTokens = cacheCreation;
          }
        }

        const content = message.content;
        if (Array.isArray(content)) {
          for (let index = 0; index < content.length; index += 1) {
            const block = asRecord(content[index]);
            if (block.type === "tool_use" || block.type === "server_tool_use") {
              const callId =
                asNonEmptyString(block.id) ?? `${messageId}:tool:${index}:${lineIndex}`;
              turn.toolCallIds.add(callId);
            } else if (block.type === "text" && typeof block.text === "string" && block.text) {
              call.textParts.push(block.text);
            }
          }
        }
      });

      if (!read || (!matchedSession && turnOrder.length === 0)) return null;

      const snapshotTurns = new Map<string, TurnTranscriptTurn>();
      const allEvents: UsageEvent[] = [];
      for (const turnId of turnOrder) {
        const turn = turns.get(turnId)!;
        const events: UsageEvent[] = [];
        let resultText: string | undefined;
        let lastStopReason: string | null = null;
        for (const callId of turn.callOrder) {
          const call = turn.calls.get(callId)!;
          if (call.stopReason) lastStopReason = call.stopReason;
          const joined = call.textParts.join("");
          if (joined.trim()) resultText = joined;
          if (call.inputTokens !== null && call.outputTokens !== null) {
            const event: UsageEvent = {
              key: JSON.stringify([sessionId, turnId, call.messageId]),
              timestamp: call.timestamp || turn.startedAt,
              model: call.model,
              turnId,
              cwd: turn.cwd,
              inputTokens: call.inputTokens,
              outputTokens: call.outputTokens,
              tokens: call.inputTokens + call.outputTokens,
              cachedTokens: call.cachedTokens,
              cacheCreationTokens: call.cacheCreationTokens,
              reasoningTokens: null,
            };
            events.push(event);
            allEvents.push(event);
          }
        }
        const state: TurnTranscriptState =
          turn.state === "started" && lastStopReason && COMPLETED_STOP_REASONS.has(lastStopReason)
            ? "completed"
            : turn.state;
        const hasActivity = turn.callOrder.length > 0 || state !== "started";
        snapshotTurns.set(turnId, {
          turnId,
          startedAt: turn.startedAt,
          endedAt: turn.endedAt,
          state,
          events,
          modelCallCount: hasActivity ? turn.callOrder.length : null,
          toolCallCount: hasActivity ? turn.toolCallIds.size : null,
          resultText,
        });
      }
      return { sessionId, turns: snapshotTurns, turnOrder, events: allEvents };
    },
  };
}
