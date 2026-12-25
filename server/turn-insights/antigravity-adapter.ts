import { stat } from "node:fs/promises";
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

interface AntigravityStep {
  stepKey: string;
  timestamp: number;
  status: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheCreationTokens: number | null;
  reasoningTokens: number | null;
  toolCallCount: number;
  content?: string;
  contentTruncated: boolean;
}

interface MutableAntigravityTurn {
  turnId: string;
  startedAt: number;
  endedAt?: number;
  steps: Map<string, AntigravityStep>;
  stepOrder: string[];
  followedByNextTurn: boolean;
}

function candidateTranscriptPaths(sessionId: string, env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  if (env.ANTIGRAVITY_HOME) roots.push(resolve(env.ANTIGRAVITY_HOME));
  if (env.AGY_HOME) roots.push(resolve(env.AGY_HOME));
  if (!roots.length) {
    const gemini = join(homedir(), ".gemini");
    roots.push(join(gemini, "antigravity-cli"), join(gemini, "antigravity"));
  }
  return [...new Set(roots)].map((root) =>
    join(root, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"),
  );
}

async function resolveTranscriptPath(
  sessionId: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | null> {
  for (const candidate of candidateTranscriptPaths(sessionId, env)) {
    if (signal.aborted) return null;
    try {
      // oxlint-disable-next-line no-await-in-loop
      if ((await stat(candidate)).isFile()) return candidate;
    } catch (error) {
      if (!isMissingFsError(error)) throw error;
    }
  }
  return null;
}

function inferState(turn: MutableAntigravityTurn): TurnTranscriptState {
  if (turn.followedByNextTurn && turn.stepOrder.length > 0) return "completed";
  const lastKey = turn.stepOrder[turn.stepOrder.length - 1];
  if (!lastKey) return "started";
  const last = turn.steps.get(lastKey)!;
  const status = last.status?.toUpperCase() ?? "";
  if (status === "CANCELED" || status === "CANCELLED") return "canceled";
  if (status === "ERROR" || status === "FAILED") return "failed";
  if (status === "DONE" && last.toolCallCount === 0) return "completed";
  return "started";
}

export function createAntigravityTurnInsightAdapter(): TurnInsightAdapter {
  return {
    id: "antigravity",
    appendViaHook: true,
    matchesProvider(provider: string): boolean {
      return provider === "antigravity" || provider === "agy";
    },
    resolveSessionId: resolveDefaultSessionId,
    async readSession(sessionId, { cwd, env, signal }): Promise<TurnTranscriptSnapshot | null> {
      const filePath = await resolveTranscriptPath(sessionId, env, signal);
      if (!filePath || signal.aborted) return null;

      let lineIndex = 0;
      let turnCounter = 0;
      let currentTurn: MutableAntigravityTurn | null = null;
      const turns = new Map<string, MutableAntigravityTurn>();
      const turnOrder: string[] = [];

      const startTurn = (turnId: string, startedAt: number): MutableAntigravityTurn => {
        if (currentTurn) currentTurn.followedByNextTurn = true;
        const id = turns.has(turnId) ? `${turnId}:${++turnCounter}` : turnId;
        const turn: MutableAntigravityTurn = {
          turnId: id,
          startedAt,
          steps: new Map(),
          stepOrder: [],
          followedByNextTurn: false,
        };
        turns.set(id, turn);
        turnOrder.push(id);
        currentTurn = turn;
        return turn;
      };

      const read = await readJsonlFile(filePath, signal, (line) => {
        lineIndex += 1;
        const header = line.slice(0, 320);
        const type = /"type"\s*:\s*"([^"]+)"/.exec(header)?.[1];
        if (type !== "USER_INPUT" && type !== "PLANNER_RESPONSE") return;

        let record: Record<string, unknown>;
        try {
          record = asRecord(JSON.parse(line));
        } catch {
          return;
        }
        const timestamp = parseTimestampMs(record.created_at) ?? 0;

        if (type === "USER_INPUT") {
          const stepIndex = nonNegativeInt(record.step_index);
          const turnId = stepIndex !== null ? `agy-step-${stepIndex}` : `agy-turn-${++turnCounter}`;
          startTurn(turnId, timestamp);
          return;
        }

        const turn = currentTurn ?? startTurn(`agy-turn-${++turnCounter}`, timestamp);
        const stepIndex = nonNegativeInt(record.step_index);
        const stepKey = stepIndex !== null ? String(stepIndex) : `line:${lineIndex}`;
        const nonCachedInput = nonNegativeInt(record.input_tokens);
        const output = nonNegativeInt(record.output_tokens);
        const cacheRead = nonNegativeInt(record.cache_read_tokens) ?? 0;
        const cacheCreation = nonNegativeInt(record.cache_creation_tokens) ?? 0;
        const thinking = nonNegativeInt(record.thinking_tokens);
        const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls.length : 0;
        const content =
          typeof record.content === "string" && record.content.trim() ? record.content : undefined;
        const truncatedFields = Array.isArray(record.truncated_fields)
          ? record.truncated_fields
          : [];
        const contentTruncated = truncatedFields.includes("content");

        if (!turn.steps.has(stepKey)) turn.stepOrder.push(stepKey);
        turn.steps.set(stepKey, {
          stepKey,
          timestamp,
          status: asNonEmptyString(record.status),
          model: asNonEmptyString(record.model),
          inputTokens: nonCachedInput !== null ? nonCachedInput + cacheRead + cacheCreation : null,
          outputTokens: output,
          cachedTokens: nonCachedInput !== null ? cacheRead : null,
          cacheCreationTokens: nonCachedInput !== null ? cacheCreation : null,
          reasoningTokens: thinking,
          toolCallCount: toolCalls,
          content,
          contentTruncated,
        });
        if (timestamp > 0) turn.endedAt = timestamp;
      });

      if (!read || turnOrder.length === 0) return null;

      const snapshotTurns = new Map<string, TurnTranscriptTurn>();
      const allEvents: UsageEvent[] = [];
      for (const turnId of turnOrder) {
        const turn = turns.get(turnId)!;
        const events: UsageEvent[] = [];
        let toolCallCount = 0;
        let resultText: string | undefined;
        let resultTruncated = false;
        for (const stepKey of turn.stepOrder) {
          const step = turn.steps.get(stepKey)!;
          toolCallCount += step.toolCallCount;
          if (step.content) {
            resultText = step.content;
            resultTruncated = step.contentTruncated;
          }
          if (step.inputTokens !== null && step.outputTokens !== null) {
            const event: UsageEvent = {
              key: JSON.stringify([sessionId, turnId, step.stepKey]),
              timestamp: step.timestamp || turn.startedAt,
              model: step.model,
              turnId,
              cwd: cwd ?? null,
              inputTokens: step.inputTokens,
              outputTokens: step.outputTokens,
              tokens: step.inputTokens + step.outputTokens,
              cachedTokens: step.cachedTokens,
              cacheCreationTokens: step.cacheCreationTokens,
              reasoningTokens: step.reasoningTokens,
            };
            events.push(event);
            allEvents.push(event);
          }
        }
        const state = inferState(turn);
        const hasActivity = turn.stepOrder.length > 0 || state !== "started";
        snapshotTurns.set(turnId, {
          turnId,
          startedAt: turn.startedAt,
          endedAt: turn.endedAt,
          state,
          events,
          modelCallCount: hasActivity ? turn.stepOrder.length : null,
          toolCallCount: hasActivity ? toolCallCount : null,
          resultText,
          ...(resultTruncated ? { resultTruncated: true } : {}),
        });
      }
      return { sessionId, turns: snapshotTurns, turnOrder, events: allEvents };
    },
  };
}
