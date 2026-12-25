import type { PaseoAgent } from "@getpaseo/client";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { nativeSessionIdFromHandle } from "../session-persistence.js";
import type { UsageEvent } from "../usage-rollout.js";

export type TurnTranscriptState = "started" | "completed" | "canceled" | "failed";

export interface TurnTranscriptTurn {
  turnId: string;
  startedAt: number;
  endedAt?: number;
  state: TurnTranscriptState;
  events: UsageEvent[];
  modelCallCount: number | null;
  toolCallCount: number | null;
  resultText?: string;
  resultTruncated?: boolean;
}

export interface TurnTranscriptSnapshot {
  sessionId: string;
  turns: Map<string, TurnTranscriptTurn>;
  turnOrder: string[];
  events: UsageEvent[];
}

export interface TurnInsightReadOptions {
  cwd?: string | null;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

export interface TurnInsightAdapter {
  readonly id: string;
  readonly appendViaHook: boolean;
  matchesProvider(provider: string): boolean;
  resolveSessionId(agent: PaseoAgent): string | undefined;
  readSession(
    sessionId: string,
    options: TurnInsightReadOptions,
  ): Promise<TurnTranscriptSnapshot | null>;
}

export function resolveDefaultSessionId(agent: PaseoAgent): string | undefined {
  return (
    nativeSessionIdFromHandle(agent.persistence?.sessionId) ??
    nativeSessionIdFromHandle(agent.runtimeInfo?.sessionId) ??
    nativeSessionIdFromHandle(agent.persistence?.nativeHandle)
  );
}

export function isMissingFsError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export async function readJsonlFile(
  path: string,
  signal: AbortSignal,
  consume: (line: string) => void,
): Promise<boolean> {
  if (signal.aborted) return false;
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
  if (!info.isFile() || info.size === 0) return info.isFile();
  const stream = createReadStream(path, {
    start: 0,
    end: info.size - 1,
    signal,
  });
  let remainder = Buffer.alloc(0);
  for await (const chunk of stream) {
    const buffer = Buffer.concat([remainder, chunk]);
    let start = 0;
    let newline: number;
    while ((newline = buffer.indexOf(10, start)) !== -1) {
      const line = buffer.toString("utf8", start, newline).trim();
      if (line) consume(line);
      start = newline + 1;
    }
    remainder = buffer.subarray(start);
  }
  const trailing = remainder.toString("utf8").trim();
  if (trailing) {
    try {
      JSON.parse(trailing);
      consume(trailing);
    } catch {
      // Ignore a trailing half-flushed line until the next poll.
    }
  }
  return true;
}
