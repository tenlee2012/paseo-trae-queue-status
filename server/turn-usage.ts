import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { queueStatusPluginId } from "../shared/queue-status.js";
import { turnUsageKind, type TurnUsageData, type TurnUsageTotals } from "../shared/turn-usage.js";
import { SessionUsageFile } from "./session-usage-file.js";
import type { UsageEvent, UsageRollout } from "./usage-rollout.js";
import type { TraeCallCounts, TurnCallCounts } from "./call-counts.js";
import type { NativeTurn } from "./native-turn-tracker.js";
import {
  emptyPriceCatalog,
  type ModelPriceCatalog,
  type ModelPricingSource,
} from "./model-pricing.js";
import { sumTurnUsage } from "./turn-cost.js";

interface Baseline {
  knownTurns: Set<string>;
  knownKeys: Set<string>;
  failed: boolean;
}

interface Turn extends Baseline {
  id: string;
  startedAt: number;
  endedAt?: number;
  historyTimestamp?: string;
  deadline?: number;
  outcome?: TurnUsageData["outcome"];
  signature?: string;
  nativeTurns: Set<string>;
  calls?: Pick<TurnCallCounts, "modelCallCount" | "toolCallCount">;
  waiters?: Set<() => void>;
  settled?: boolean;
  data?: TurnUsageData;
}

interface Session {
  nativeId: string;
  abort: AbortController;
  file: SessionUsageFile;
  turns: Map<string, Turn>;
  claimedTurns: Set<string>;
  prepared?: Baseline;
  pending?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  readError: boolean;
  historySince?: number;
}

interface TurnUsageOptions {
  env?: NodeJS.ProcessEnv;
  callCounts?: Pick<TraeCallCounts, "read"> & Partial<Pick<TraeCallCounts, "forget">>;
  now?: () => number;
  retryMs?: number;
  timeoutMs?: number;
  pricing?: ModelPricingSource;
}

// Paseo's turn IDs are synthetic ACP IDs. Match native IDs from the selected
// rollout and its request timestamps, never by ID equality or global totals.
export class TraeTurnUsage {
  private readonly sessions = new Map<string, Session>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly retryMs: number;
  private readonly timeoutMs: number;
  private readonly callCounts?: TurnUsageOptions["callCounts"];
  private readonly pricing?: ModelPricingSource;
  private prices = emptyPriceCatalog;
  private priceRefresh?: Promise<void>;

  constructor(
    private readonly emit: (event: ProviderEvent) => void,
    options: TurnUsageOptions = {},
  ) {
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.retryMs = options.retryMs ?? 250;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.callCounts = options.callCounts;
    this.pricing = options.pricing;
  }

  bind(sessionId: string, nativeId: string): void {
    if (this.sessions.get(sessionId)?.nativeId === nativeId) return;
    this.release(sessionId);
    const abort = new AbortController();
    this.sessions.set(sessionId, {
      nativeId,
      abort,
      file: new SessionUsageFile(nativeId, this.env, abort.signal),
      turns: new Map(),
      claimedTurns: new Set(),
      readError: false,
    });
  }

  // Called before forwarding a new prompt, so old records and cumulative legacy
  // counters are observed before the model can start. Steering skips this step.
  async prepare(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    await this.refresh(sessionId, session);
    session.prepared = {
      knownTurns: new Set(session.file.rollout.turns.keys()),
      knownKeys: new Set(session.file.rollout.events.keys()),
      failed: session.readError,
    };
  }

  observe(event: ProviderEvent, native?: NativeTurn): void {
    if (event.type === "session.ready") {
      const session = this.sessions.get(event.sessionId);
      if (session) session.historySince = undefined;
      return;
    }
    if (event.type === "session.closed") {
      this.release(event.sessionId);
      return;
    }
    if (event.type !== "session.turn") return;
    const session = this.sessions.get(event.sessionId);
    if (!session) {
      if (event.state !== "started")
        this.publish(event.sessionId, event.turnId, {
          state: "unavailable",
          outcome: event.state,
          cost: null,
          inputTokens: null,
          outputTokens: null,
          cachedInputTokens: null,
          cacheCreationInputTokens: null,
          reasoningOutputTokens: null,
          modelCallCount: null,
          toolCallCount: null,
        });
      return;
    }
    if (event.state === "started") {
      if (session.turns.has(event.turnId)) return;
      session.turns.set(event.turnId, {
        id: event.turnId,
        startedAt: native?.startedAt ?? this.now(),
        ...(session.prepared ?? {
          knownTurns: new Set(),
          knownKeys: new Set(),
          failed: native === undefined,
        }),
        nativeTurns: new Set(native ? [native.id] : []),
      });
      session.prepared = undefined;
      return;
    }
    const turn = session.turns.get(event.turnId);
    if (!turn || turn.outcome) return;
    if (native) {
      turn.nativeTurns.add(native.id);
      session.claimedTurns.add(native.id);
    }
    turn.endedAt = native?.endedAt ?? this.now();
    if (
      session.historySince !== undefined &&
      native?.endedAt !== undefined &&
      Number.isFinite(native.endedAt)
    )
      turn.historyTimestamp = new Date(native.endedAt).toISOString();
    turn.deadline = (native?.endedAt ?? this.now()) + this.timeoutMs;
    turn.outcome = event.state;
    this.update(event.sessionId, turn, null, false);
    void this.refresh(event.sessionId, session);
  }

  preserveHistory(sessionId: string, since: number | undefined): void {
    const session = this.sessions.get(sessionId);
    if (session) session.historySince = since;
  }

  // Provider timeline rows inherit the host's current turn. Finish all usage
  // snapshots before publishing that turn's terminal or selecting the next one.
  async waitUntilSettled(sessionId: string, turnId: string): Promise<TurnUsageData | undefined> {
    const session = this.sessions.get(sessionId);
    const turn = session?.turns.get(turnId);
    if (!session || !turn || turn.settled) return turn?.data;
    let timer: ReturnType<typeof setTimeout>;
    await new Promise<void>((resolve) => {
      timer = setTimeout(
        () => {
          turn.settled = true;
          if (turn.data?.state !== "ready")
            this.update(sessionId, turn, null, true, session.nativeId);
          for (const waiter of turn.waiters ?? []) waiter();
          turn.waiters?.clear();
        },
        Math.max(this.retryMs, Math.min(this.timeoutMs, turn.deadline! - this.now())),
      );
      (turn.waiters ??= new Set()).add(resolve);
    }).finally(() => clearTimeout(timer));
    return turn.data;
  }

  release(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.abort.abort();
    if (session.timer) clearTimeout(session.timer);
    for (const turn of session.turns.values()) for (const resolve of turn.waiters ?? []) resolve();
    this.sessions.delete(sessionId);
  }

  dispose(): void {
    for (const id of this.sessions.keys()) this.release(id);
  }

  private refresh(sessionId: string, session: Session): Promise<void> {
    if (session.pending) return session.pending;
    session.pending = this.readAndUpdate(sessionId, session).finally(() => {
      session.pending = undefined;
      if (session.abort.signal.aborted || session.timer) return;
      if (![...session.turns.values()].some((turn) => turn.outcome)) return;
      session.timer = setTimeout(() => {
        session.timer = undefined;
        void this.refresh(sessionId, session);
      }, this.retryMs);
      session.timer.unref();
    });
    return session.pending;
  }

  private async readAndUpdate(sessionId: string, session: Session): Promise<void> {
    // The terminal waits only for local usage. A slow price refresh can leave an
    // estimate unavailable, and the usage popover can resolve that cost later.
    if (
      this.pricing &&
      !this.priceRefresh &&
      [...session.turns.values()].some((turn) => turn.outcome)
    ) {
      this.priceRefresh = this.pricing
        .getCatalog()
        .then(
          (prices) => {
            this.prices = prices;
            return undefined;
          },
          () => undefined,
        )
        .finally(() => {
          this.priceRefresh = undefined;
        });
    }
    if (session.abort.signal.aborted) return;
    const since = Math.min(
      this.now(),
      session.historySince ?? this.now(),
      ...[...session.turns.values()].map((turn) => turn.startedAt),
    );
    try {
      await session.file.read(since);
      session.readError = false;
    } catch {
      // Never expose conversation contents, local paths, or malformed records.
      session.readError = true;
    }
    if (session.abort.signal.aborted) return;
    const calls = await this.callCounts?.read(session.nativeId).catch(() => null);
    if (session.abort.signal.aborted) return;
    assignNativeTurns(session, calls);
    for (const turn of session.turns.values()) {
      if (!turn.outcome) continue;
      const expired = this.now() >= turn.deadline!;
      if (turn.settled) {
        if (expired) {
          session.turns.delete(turn.id);
          this.callCounts?.forget?.(session.nativeId, turn.nativeTurns);
        }
        continue;
      }
      const native = turn.nativeTurns.size === 1 ? calls?.get([...turn.nativeTurns][0]) : undefined;
      turn.calls = native?.complete ? native : undefined;
      const totals =
        turn.failed || session.readError
          ? null
          : totalsForTurn(turn, session.file.rollout, session.turns, this.prices);
      this.update(sessionId, turn, totals, expired, session.nativeId);
      if (expired || (turn.waiters?.size && totals && native?.complete)) {
        turn.settled = true;
        for (const resolve of turn.waiters ?? []) resolve();
        turn.waiters?.clear();
      }
      if (expired) {
        session.turns.delete(turn.id);
        this.callCounts?.forget?.(session.nativeId, turn.nativeTurns);
      }
    }
    const retainSince = Math.min(
      this.now(),
      session.historySince ?? this.now(),
      ...[...session.turns.values()].map((turn) => turn.startedAt),
    );
    session.file.rollout.prune(retainSince);
  }

  private update(
    sessionId: string,
    turn: Turn,
    totals: TurnUsageTotals | null,
    expired: boolean,
    nativeId?: string,
  ): void {
    const data: TurnUsageData = {
      state: totals ? "ready" : expired ? "unavailable" : "pending",
      outcome: turn.outcome!,
      cost: totals?.cost ?? null,
      ...(nativeId && turn.nativeTurns.size
        ? {
            source: { sessionId: nativeId, turnIds: [...turn.nativeTurns] },
          }
        : {}),
      inputTokens: totals?.inputTokens ?? null,
      outputTokens: totals?.outputTokens ?? null,
      cachedInputTokens: totals?.cachedInputTokens ?? null,
      cacheCreationInputTokens: totals?.cacheCreationInputTokens ?? null,
      reasoningOutputTokens: totals?.reasoningOutputTokens ?? null,
      modelCallCount: turn.calls?.modelCallCount ?? null,
      toolCallCount: turn.calls?.toolCallCount ?? null,
    };
    const signature = JSON.stringify(data);
    turn.data = data;
    if (turn.signature === signature) return;
    turn.signature = signature;
    this.publish(sessionId, turn.id, data, turn.historyTimestamp);
  }

  private publish(
    sessionId: string,
    turnId: string,
    data: TurnUsageData,
    timestamp?: string,
  ): void {
    this.emit({
      type: "timeline.item",
      sessionId,
      ...(timestamp === undefined ? {} : { timestamp }),
      item: {
        type: "plugin",
        id: `${turnUsageKind}:${turnId}`,
        pluginId: queueStatusPluginId,
        kind: turnUsageKind,
        version: 1,
        data,
      },
    });
  }
}

function assignNativeTurns(session: Session, calls?: Map<string, TurnCallCounts> | null): void {
  const nativeTurns = new Map(session.file.rollout.turns);
  for (const [id, turn] of calls ?? []) nativeTurns.set(id, turn.startedAt);
  for (const [id, timestamp] of nativeTurns) {
    if (session.claimedTurns.has(id)) continue;
    const candidates = [...session.turns.values()].filter(
      (turn) =>
        turn.nativeTurns.size === 0 &&
        !turn.knownTurns.has(id) &&
        timestamp >= turn.startedAt &&
        (turn.endedAt === undefined || timestamp <= turn.endedAt),
    );
    // One ACP session/prompt creates one native turn. Ambiguous timestamps must
    // not attribute the same native request to two adjacent Paseo turns.
    if (candidates.length !== 1) continue;
    candidates[0].nativeTurns.add(id);
    session.claimedTurns.add(id);
  }
}

function totalsForTurn(
  turn: Turn,
  rollout: UsageRollout,
  turns: Map<string, Turn>,
  prices: ModelPriceCatalog,
) {
  const withinTurn = (timestamp: number) =>
    timestamp >= turn.startedAt && timestamp <= turn.endedAt!;
  const events: UsageEvent[] = [];
  for (const event of rollout.events.values()) {
    if (turn.knownKeys.has(event.key)) continue;
    if (event.turnId) {
      if (!turn.nativeTurns.has(event.turnId)) continue;
    } else {
      if (!withinTurn(event.timestamp)) continue;
      if (
        [...turns.values()].some(
          (other) =>
            other !== turn &&
            !other.knownKeys.has(event.key) &&
            event.timestamp >= other.startedAt &&
            (other.endedAt === undefined || event.timestamp <= other.endedAt),
        )
      )
        return null;
    }
    events.push(event);
  }
  return events.length ? sumTurnUsage(events, prices) : null;
}
