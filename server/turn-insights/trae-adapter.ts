import { SessionRecordFile } from "../session-record-file.js";
import { UsageRollout, type UsageEvent } from "../usage-rollout.js";
import {
  asNonEmptyString,
  asRecord,
  parseTimestampMs,
  resolveDefaultSessionId,
  type TurnInsightAdapter,
  type TurnTranscriptSnapshot,
  type TurnTranscriptState,
  type TurnTranscriptTurn,
} from "./types.js";

interface MutableTraeTurn {
  turnId: string;
  startedAt: number;
  endedAt?: number;
  state: TurnTranscriptState;
  order: number;
  resultText?: string;
}

export function createTraeTurnInsightAdapter(): TurnInsightAdapter {
  return {
    id: "traecli-queue",
    appendViaHook: false,
    matchesProvider(provider: string): boolean {
      return provider === "traecli-queue";
    },
    resolveSessionId: resolveDefaultSessionId,
    async readSession(sessionId, { env, signal }): Promise<TurnTranscriptSnapshot | null> {
      const file = new SessionRecordFile(sessionId, env, signal);
      const rollout = new UsageRollout(sessionId);
      const turns = new Map<string, MutableTraeTurn>();
      const turnOrder: string[] = [];
      let order = 0;

      const ensureTurn = (turnId: string, startedAt: number): MutableTraeTurn => {
        let turn = turns.get(turnId);
        if (!turn) {
          turn = { turnId, startedAt, state: "started", order: order++ };
          turns.set(turnId, turn);
          turnOrder.push(turnId);
        } else {
          turn.order = order++;
          if (startedAt > 0 && (turn.startedAt === 0 || startedAt < turn.startedAt)) {
            turn.startedAt = startedAt;
          }
        }
        return turn;
      };

      const identified = await file.read((line) => {
        rollout.consume(line, 0);
        const header = line.slice(0, 600);
        if (/"type"\s*:\s*"([^"]+)"/.exec(header)?.[1] !== "event_msg") return;
        if (!/"type"\s*:\s*"(?:task_started|task_complete|turn_aborted|task_failed)"/.test(header))
          return;
        let parsed: Record<string, unknown>;
        try {
          parsed = asRecord(JSON.parse(line));
        } catch {
          return;
        }
        const payload = asRecord(parsed.payload);
        const turnId = asNonEmptyString(payload.turn_id);
        const threadId = asNonEmptyString(payload.thread_id);
        if (!turnId || (threadId !== null && threadId !== sessionId)) return;
        const timestamp = parseTimestampMs(parsed.timestamp) ?? 0;
        const turn = ensureTurn(turnId, timestamp);
        switch (payload.type) {
          case "task_complete": {
            turn.state = "completed";
            if (timestamp > 0) turn.endedAt = timestamp;
            const text = asNonEmptyString(payload.last_agent_message);
            if (text) turn.resultText = text;
            break;
          }
          case "turn_aborted":
            turn.state = "canceled";
            if (timestamp > 0) turn.endedAt = timestamp;
            break;
          case "task_failed":
            turn.state = "failed";
            if (timestamp > 0) turn.endedAt = timestamp;
            break;
          case "task_started":
            turn.state = "started";
            break;
        }
      });

      if (!identified) return null;

      for (const [turnId, startedAt] of rollout.turns) {
        if (!turns.has(turnId)) {
          turns.set(turnId, { turnId, startedAt, state: "started", order: order++ });
          turnOrder.push(turnId);
        }
      }

      const eventsByTurn = new Map<string, UsageEvent[]>();
      const allEvents: UsageEvent[] = [];
      for (const event of rollout.events.values()) {
        allEvents.push(event);
        if (!event.turnId) continue;
        const list = eventsByTurn.get(event.turnId) ?? [];
        list.push(event);
        eventsByTurn.set(event.turnId, list);
      }

      const ordered = [...turns.values()].toSorted((left, right) => left.order - right.order);
      const snapshotTurns = new Map<string, TurnTranscriptTurn>();
      for (const turn of ordered) {
        snapshotTurns.set(turn.turnId, {
          turnId: turn.turnId,
          startedAt: turn.startedAt,
          endedAt: turn.endedAt,
          state: turn.state,
          events: eventsByTurn.get(turn.turnId) ?? [],
          modelCallCount: null,
          toolCallCount: null,
          resultText: turn.resultText,
        });
      }
      return {
        sessionId,
        turns: snapshotTurns,
        turnOrder: ordered.map((turn) => turn.turnId),
        events: allEvents,
      };
    },
  };
}
