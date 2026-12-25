import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { findSessionFile } from "../session-record-file.js";
import type { UsageEvent } from "../usage-rollout.js";
import {
  asNonEmptyString,
  asRecord,
  nonNegativeInt,
  parseTimestampMs,
  readJsonlFile,
  resolveDefaultSessionId,
  type TurnInsightAdapter,
  type TurnTranscriptSnapshot,
  type TurnTranscriptState,
  type TurnTranscriptTurn,
} from "./types.js";

interface TokenCounter {
  input: number;
  output: number;
  cached: number | null;
  cacheCreation: number | null;
  reasoning: number | null;
}

interface MutableCodexTurn {
  turnId: string;
  startedAt: number;
  endedAt?: number;
  state: TurnTranscriptState;
  events: Map<string, UsageEvent>;
  modelCalls: Set<string>;
  toolCalls: Set<string>;
  resultText?: string;
  lastAssistantText?: string;
}

const TOOL_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "web_search_call",
  "mcp_tool_call",
]);

function resolveCodexRoot(env: NodeJS.ProcessEnv): string {
  return resolve(env.CODEX_HOME || join(homedir(), ".codex"));
}

function readTokenCounter(value: unknown): TokenCounter | null {
  const usage = asRecord(value);
  const input = nonNegativeInt(usage.input_tokens);
  const output = nonNegativeInt(usage.output_tokens);
  if (input === null || output === null) return null;
  const cached = nonNegativeInt(usage.cached_input_tokens);
  const cacheCreation =
    nonNegativeInt(usage.cache_write_input_tokens) ??
    nonNegativeInt(usage.cache_creation_input_tokens);
  const reasoning = nonNegativeInt(usage.reasoning_output_tokens);
  return { input, output, cached, cacheCreation, reasoning };
}

function totalKey(total: TokenCounter): string {
  return `${total.input}:${total.output}:${total.cached ?? ""}:${total.cacheCreation ?? ""}:${total.reasoning ?? ""}`;
}

function optionalDelta(
  current: number | null,
  previous: number | null | undefined,
  bound: number,
): number | null {
  if (current === null) return null;
  if (previous === null) return null;
  const delta = current - (previous ?? 0);
  return delta >= 0 && delta <= bound ? delta : null;
}

function extractAssistantMessageText(payload: Record<string, unknown>): string | undefined {
  const content = payload.content;
  if (typeof content === "string" && content.trim()) return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    const block = asRecord(item);
    if ((block.type === "output_text" || block.type === "text") && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  const joined = parts.join("");
  return joined.trim() ? joined : undefined;
}

export function createCodexTurnInsightAdapter(): TurnInsightAdapter {
  return {
    id: "codex",
    appendViaHook: true,
    matchesProvider(provider: string): boolean {
      return provider === "codex";
    },
    resolveSessionId: resolveDefaultSessionId,
    async readSession(sessionId, { env, signal }): Promise<TurnTranscriptSnapshot | null> {
      const root = resolveCodexRoot(env);
      let filePath: string | null = null;
      for (const directory of ["sessions", "archived_sessions"]) {
        if (signal.aborted) return null;
        // oxlint-disable-next-line no-await-in-loop
        filePath = await findSessionFile(join(root, directory), sessionId);
        if (filePath) break;
      }
      if (!filePath || signal.aborted) return null;

      let identified = false;
      let currentTurnId: string | null = null;
      let currentModel: string | null = null;
      let currentCwd: string | null = null;
      let hasUsageRecords = false;
      let previousTotal: TokenCounter | null = null;
      let lineIndex = 0;

      const turns = new Map<string, MutableCodexTurn>();
      const turnOrder: string[] = [];
      const turnContexts = new Map<string, { model: string | null; cwd: string | null }>();
      const pendingByTotal = new Map<string, UsageEvent>();

      const ensureTurn = (turnId: string, timestamp: number): MutableCodexTurn => {
        let turn = turns.get(turnId);
        if (!turn) {
          turn = {
            turnId,
            startedAt: timestamp,
            state: "started",
            events: new Map(),
            modelCalls: new Set(),
            toolCalls: new Set(),
          };
          turns.set(turnId, turn);
          turnOrder.push(turnId);
        } else if (timestamp > 0 && (turn.startedAt === 0 || timestamp < turn.startedAt)) {
          turn.startedAt = timestamp;
        }
        return turn;
      };

      const read = await readJsonlFile(filePath, signal, (line) => {
        lineIndex += 1;
        const header = line.slice(0, 600);
        const type = /"type"\s*:\s*"([^"]+)"/.exec(header)?.[1];
        if (type === "session_meta") {
          const record = asRecord(JSON.parse(line));
          const payload = asRecord(record.payload);
          const metaId = asNonEmptyString(payload.id) ?? asNonEmptyString(payload.session_id);
          if (metaId !== sessionId) throw new Error("Codex session identity mismatch");
          currentCwd = asNonEmptyString(payload.cwd) ?? currentCwd;
          identified = true;
          return;
        }
        if (!identified) return;
        if (
          type !== "turn_context" &&
          type !== "token_usage_record" &&
          type !== "event_msg" &&
          type !== "response_item"
        )
          return;
        if (
          type === "event_msg" &&
          !/"type"\s*:\s*"(?:task_started|task_complete|turn_aborted|task_failed|token_count)"/.test(
            header,
          )
        )
          return;
        if (
          type === "response_item" &&
          !/"type"\s*:\s*"(?:function_call|custom_tool_call|local_shell_call|web_search_call|mcp_tool_call|message)"/.test(
            header,
          )
        )
          return;

        let parsed: Record<string, unknown>;
        try {
          parsed = asRecord(JSON.parse(line));
        } catch {
          return;
        }
        const payload = asRecord(parsed.payload);
        const timestamp = parseTimestampMs(parsed.timestamp) ?? 0;

        if (type === "turn_context") {
          currentModel = asNonEmptyString(payload.model) ?? currentModel;
          currentCwd = asNonEmptyString(payload.cwd) ?? currentCwd;
          const turnId = asNonEmptyString(payload.turn_id);
          if (turnId) {
            currentTurnId = turnId;
            ensureTurn(turnId, timestamp);
            turnContexts.set(turnId, { model: currentModel, cwd: currentCwd });
          }
          return;
        }

        if (type === "response_item") {
          const payloadType = asNonEmptyString(payload.type);
          if (!payloadType || !currentTurnId) return;
          const turn = ensureTurn(currentTurnId, timestamp);
          if (TOOL_CALL_TYPES.has(payloadType)) {
            const callId =
              asNonEmptyString(payload.call_id) ??
              asNonEmptyString(payload.id) ??
              `line:${lineIndex}`;
            turn.toolCalls.add(callId);
          } else if (payloadType === "message" && payload.role === "assistant") {
            const text = extractAssistantMessageText(payload);
            if (text) turn.lastAssistantText = text;
          }
          return;
        }

        if (type === "token_usage_record") {
          hasUsageRecords = true;
          const threadId = asNonEmptyString(payload.thread_id);
          if (threadId && threadId !== sessionId) return;
          const turnId = asNonEmptyString(payload.turn_id) ?? currentTurnId;
          if (!turnId) return;
          currentTurnId = turnId;
          const usage = readTokenCounter(payload.usage);
          if (!usage) return;
          const total = readTokenCounter(payload.thread_token_usage);
          const turn = ensureTurn(turnId, timestamp);
          const responseId = asNonEmptyString(payload.response_id);
          const key = JSON.stringify([
            threadId ?? sessionId,
            turnId,
            responseId ?? lineIndex,
            total?.input ?? null,
            total?.output ?? null,
            usage.input,
            usage.output,
          ]);
          const turnContext = turnContexts.get(turnId);
          const model = asNonEmptyString(payload.model) ?? turnContext?.model ?? currentModel;
          const event: UsageEvent = {
            key,
            timestamp,
            model,
            turnId,
            cwd: turnContext?.cwd ?? currentCwd,
            inputTokens: usage.input,
            outputTokens: usage.output,
            tokens: usage.input + usage.output,
            cachedTokens: usage.cached,
            cacheCreationTokens: usage.cacheCreation,
            reasoningTokens: usage.reasoning,
          };
          turn.events.set(key, event);
          turn.modelCalls.add(responseId ?? key);
          if (total) pendingByTotal.set(totalKey(total), event);
          return;
        }

        const eventType = asNonEmptyString(payload.type);
        if (!eventType) return;

        if (eventType === "task_started") {
          const turnId = asNonEmptyString(payload.turn_id);
          if (!turnId) return;
          currentTurnId = turnId;
          ensureTurn(turnId, timestamp);
          return;
        }

        if (
          eventType === "task_complete" ||
          eventType === "turn_aborted" ||
          eventType === "task_failed"
        ) {
          const threadId = asNonEmptyString(payload.thread_id);
          if (threadId && threadId !== sessionId) return;
          const turnId = asNonEmptyString(payload.turn_id) ?? currentTurnId;
          if (!turnId) return;
          const turn = ensureTurn(turnId, timestamp);
          if (timestamp > 0) turn.endedAt = timestamp;
          if (eventType === "task_complete") {
            turn.state = "completed";
            const message = asNonEmptyString(payload.last_agent_message);
            turn.resultText = message ?? turn.lastAssistantText ?? turn.resultText;
          } else if (eventType === "turn_aborted") {
            turn.state = "canceled";
          } else {
            turn.state = "failed";
          }
          return;
        }

        if (eventType === "token_count") {
          const info = asRecord(payload.info);
          const total = readTokenCounter(info.total_token_usage);
          if (!total) return;
          const context = asRecord(payload.context);
          const pending = pendingByTotal.get(totalKey(total));
          const model =
            asNonEmptyString(context.model) ??
            asNonEmptyString(asRecord(context.contextUsage).model) ??
            pending?.model ??
            currentModel;
          if (pending) {
            pending.model = model;
            pendingByTotal.delete(totalKey(total));
          }
          if (!hasUsageRecords && currentTurnId) {
            const input = total.input - (previousTotal?.input ?? 0);
            const output = total.output - (previousTotal?.output ?? 0);
            if (input >= 0 && output >= 0 && input + output > 0) {
              const turn = ensureTurn(currentTurnId, timestamp);
              const cached = optionalDelta(total.cached, previousTotal?.cached, input);
              const cacheCreation = optionalDelta(
                total.cacheCreation,
                previousTotal?.cacheCreation,
                input,
              );
              const reasoning = optionalDelta(total.reasoning, previousTotal?.reasoning, output);
              const key = JSON.stringify([sessionId, currentTurnId, totalKey(total)]);
              if (!turn.events.has(key)) {
                const turnContext = turnContexts.get(currentTurnId);
                turn.events.set(key, {
                  key,
                  timestamp,
                  model: model ?? turnContext?.model ?? null,
                  turnId: currentTurnId,
                  cwd: turnContext?.cwd ?? currentCwd,
                  inputTokens: input,
                  outputTokens: output,
                  tokens: input + output,
                  cachedTokens: cached,
                  cacheCreationTokens: cacheCreation,
                  reasoningTokens: reasoning,
                });
                turn.modelCalls.add(key);
              }
            }
          }
          previousTotal = total;
        }
      });

      if (!read || !identified) return null;

      const snapshotTurns = new Map<string, TurnTranscriptTurn>();
      const allEvents: UsageEvent[] = [];
      for (const turnId of turnOrder) {
        const turn = turns.get(turnId)!;
        const events = [...turn.events.values()];
        allEvents.push(...events);
        const hasActivity = turn.modelCalls.size > 0 || turn.state !== "started";
        snapshotTurns.set(turnId, {
          turnId,
          startedAt: turn.startedAt,
          endedAt: turn.endedAt,
          state: turn.state,
          events,
          modelCallCount: hasActivity ? turn.modelCalls.size : null,
          toolCallCount: hasActivity ? turn.toolCalls.size : null,
          resultText: turn.resultText ?? turn.lastAssistantText,
        });
      }
      return { sessionId, turns: snapshotTurns, turnOrder, events: allEvents };
    },
  };
}
