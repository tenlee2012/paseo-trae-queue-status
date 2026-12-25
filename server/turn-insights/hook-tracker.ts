import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  turnUsageKind,
  type TurnUsageData,
  type TurnUsageTotals,
} from "../../shared/turn-usage.js";
import {
  emptyPriceCatalog,
  type ModelPriceCatalog,
  type ModelPricingSource,
} from "../model-pricing.js";
import { sumTurnUsage } from "../turn-cost.js";
import { createDefaultTurnInsightAdapters, findTurnInsightAdapter } from "./providers.js";
import type { TurnInsightAdapter, TurnTranscriptSnapshot, TurnTranscriptTurn } from "./types.js";

interface TrackedTurn {
  key: string;
  paseoTurnId?: string;
  startedAt: number;
  endedAt?: number;
  deadline?: number;
  outcome?: TurnUsageData["outcome"];
  baselineReady: boolean;
  knownTurnIds: Set<string>;
  baselineTask?: Promise<void>;
  matchedTurnId?: string;
  signature?: string;
  polledOnce: boolean;
}

interface AgentTrackerState {
  adapter: TurnInsightAdapter;
  cwd: string;
  abort: AbortController;
  activeTurns: TrackedTurn[];
  pendingTurns: Map<string, TrackedTurn>;
  claimedTurnIds: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  flushing?: Promise<void>;
}

export interface HookTurnInsightsTrackerOptions {
  adapters?: readonly TurnInsightAdapter[];
  pricing?: ModelPricingSource;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  retryMs?: number;
  timeoutMs?: number;
}

const TIMESTAMP_START_SKEW_MS = 2_000;
const TIMESTAMP_END_SKEW_MS = 5_000;

export class HookTurnInsightsTracker {
  private readonly adapters: readonly TurnInsightAdapter[];
  private readonly pricing?: ModelPricingSource;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly retryMs: number;
  private readonly timeoutMs: number;
  private readonly agents = new Map<string, AgentTrackerState>();
  private readonly cleanup: Array<() => void>;
  private prices: ModelPriceCatalog = emptyPriceCatalog;
  private priceRefresh?: Promise<void>;
  private sequence = 0;
  private disposed = false;

  constructor(server: PluginServerContext, options: HookTurnInsightsTrackerOptions = {}) {
    this.adapters = options.adapters ?? createDefaultTurnInsightAdapters();
    this.pricing = options.pricing;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.retryMs = options.retryMs ?? 250;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.cleanup = [
      server.on("agent.turn_started", ({ agent, turnId }, { paseo }) => {
        this.onTurnStarted(agent.id, agent.provider, agent.cwd, turnId, paseo);
      }),
      server.on("agent.turn_ended", ({ agent, turnId, outcome }, { paseo }) => {
        this.onTurnEnded(agent.id, agent.provider, agent.cwd, turnId, outcome.kind, paseo);
      }),
      server.on("agent.closed", ({ agent }) => this.releaseAgent(agent.id)),
      server.on("agent.archived", ({ agent }) => this.releaseAgent(agent.id)),
    ];
  }

  dispose(): void {
    this.disposed = true;
    for (const remove of this.cleanup) remove();
    for (const agentId of this.agents.keys()) this.releaseAgent(agentId);
  }

  private findHookAdapter(provider: string): TurnInsightAdapter | undefined {
    const adapter = findTurnInsightAdapter(this.adapters, provider);
    return adapter?.appendViaHook ? adapter : undefined;
  }

  private ensureAgent(
    agentId: string,
    adapter: TurnInsightAdapter,
    cwd: string,
  ): AgentTrackerState {
    const existing = this.agents.get(agentId);
    if (existing && existing.adapter.id === adapter.id) {
      existing.cwd = cwd;
      return existing;
    }
    if (existing) this.releaseAgent(agentId);
    const state: AgentTrackerState = {
      adapter,
      cwd,
      abort: new AbortController(),
      activeTurns: [],
      pendingTurns: new Map(),
      claimedTurnIds: new Set(),
    };
    this.agents.set(agentId, state);
    return state;
  }

  private releaseAgent(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    this.agents.delete(agentId);
    state.abort.abort();
    if (state.timer) clearTimeout(state.timer);
    state.activeTurns.length = 0;
    state.pendingTurns.clear();
  }

  private onTurnStarted(
    agentId: string,
    provider: string,
    cwd: string,
    turnId: string | null,
    paseo: PaseoApi,
  ): void {
    if (this.disposed) return;
    const adapter = this.findHookAdapter(provider);
    if (!adapter) return;
    const state = this.ensureAgent(agentId, adapter, cwd);
    const key = turnId ?? `turn-${++this.sequence}`;
    const turn: TrackedTurn = {
      key,
      paseoTurnId: turnId ?? undefined,
      startedAt: this.now(),
      baselineReady: false,
      knownTurnIds: new Set(state.claimedTurnIds),
      polledOnce: false,
    };
    state.activeTurns.push(turn);
    turn.baselineTask = this.captureBaseline(agentId, state, turn, paseo);
  }

  private async captureBaseline(
    agentId: string,
    state: AgentTrackerState,
    turn: TrackedTurn,
    paseo: PaseoApi,
  ): Promise<void> {
    try {
      const snapshot = (await paseo.agents.ref(agentId).refresh())?.agent;
      if (state.abort.signal.aborted || !snapshot || snapshot.archivedAt) return;
      const sessionId = state.adapter.resolveSessionId(snapshot);
      if (!sessionId) return;
      const transcript = await state.adapter.readSession(sessionId, {
        cwd: snapshot.cwd ?? state.cwd,
        env: this.env,
        signal: state.abort.signal,
      });
      if (state.abort.signal.aborted || !transcript) return;
      const baselineCutoff = turn.startedAt - TIMESTAMP_START_SKEW_MS;
      for (const id of transcript.turnOrder) {
        const existing = transcript.turns.get(id);
        if (!existing) continue;
        if (
          existing.state !== "started" &&
          existing.startedAt > 0 &&
          existing.startedAt < baselineCutoff
        ) {
          turn.knownTurnIds.add(id);
        }
      }
      turn.baselineReady = true;
    } catch {
      // Brand-new sessions may not have a transcript file before the first turn writes.
    }
  }

  private onTurnEnded(
    agentId: string,
    provider: string,
    cwd: string,
    turnId: string | null,
    outcome: TurnUsageData["outcome"],
    paseo: PaseoApi,
  ): void {
    if (this.disposed) return;
    const adapter = this.findHookAdapter(provider);
    if (!adapter) return;
    const state = this.ensureAgent(agentId, adapter, cwd);
    let turn: TrackedTurn | undefined;
    if (turnId) {
      const index = state.activeTurns.findIndex((candidate) => candidate.paseoTurnId === turnId);
      if (index !== -1) turn = state.activeTurns.splice(index, 1)[0];
    }
    if (!turn && state.activeTurns.length > 0) {
      turn = state.activeTurns.shift();
    }
    const endedAt = this.now();
    if (!turn) {
      const key = turnId ?? `turn-${++this.sequence}`;
      turn = {
        key,
        paseoTurnId: turnId ?? undefined,
        startedAt: endedAt,
        baselineReady: false,
        knownTurnIds: new Set(state.claimedTurnIds),
        polledOnce: false,
      };
    } else if (turnId && !turn.paseoTurnId) {
      turn.paseoTurnId = turnId;
      turn.key = turnId;
    }
    turn.endedAt = endedAt;
    turn.outcome = outcome;
    turn.deadline = endedAt + this.timeoutMs;
    state.pendingTurns.set(turn.key, turn);
    this.scheduleFlush(agentId, state, paseo, 0);
  }

  private scheduleFlush(
    agentId: string,
    state: AgentTrackerState,
    paseo: PaseoApi,
    delayMs: number,
  ): void {
    if (this.disposed || state.abort.signal.aborted || state.timer) return;
    const timer = setTimeout(() => {
      state.timer = undefined;
      this.triggerFlush(agentId, state, paseo);
    }, delayMs);
    timer.unref?.();
    state.timer = timer;
  }

  private triggerFlush(agentId: string, state: AgentTrackerState, paseo: PaseoApi): void {
    if (this.disposed || state.abort.signal.aborted || state.flushing) return;
    const task = this.flushAgent(agentId, state, paseo)
      .catch(() => {})
      .finally(() => {
        if (state.flushing === task) state.flushing = undefined;
        if (!this.disposed && !state.abort.signal.aborted && state.pendingTurns.size > 0) {
          this.scheduleFlush(agentId, state, paseo, this.retryMs);
        }
      });
    state.flushing = task;
  }

  private async ensurePrices(): Promise<ModelPriceCatalog> {
    if (!this.pricing) return this.prices;
    this.priceRefresh ??= (async () => {
      try {
        this.prices = await this.pricing!.getCatalog();
      } catch {
        // Keep the previous catalog when pricing refresh fails.
      } finally {
        this.priceRefresh = undefined;
      }
    })();
    await this.priceRefresh;
    return this.prices;
  }

  private async flushAgent(
    agentId: string,
    state: AgentTrackerState,
    paseo: PaseoApi,
  ): Promise<void> {
    if (state.pendingTurns.size === 0 || state.abort.signal.aborted) return;
    for (const turn of state.pendingTurns.values()) {
      if (turn.baselineTask) {
        // oxlint-disable-next-line no-await-in-loop
        await turn.baselineTask;
        turn.baselineTask = undefined;
      }
    }
    if (state.abort.signal.aborted) return;

    const prices = await this.ensurePrices();
    if (state.abort.signal.aborted) return;

    const refreshed = (
      await paseo.agents
        .ref(agentId)
        .refresh()
        .catch(() => null)
    )?.agent;
    if (state.abort.signal.aborted) return;
    if (!refreshed || refreshed.archivedAt || refreshed.status === "closed") {
      this.releaseAgent(agentId);
      return;
    }

    const sessionId = state.adapter.resolveSessionId(refreshed);
    let transcript: TurnTranscriptSnapshot | null = null;
    if (sessionId) {
      transcript = await state.adapter
        .readSession(sessionId, {
          cwd: refreshed.cwd ?? state.cwd,
          env: this.env,
          signal: state.abort.signal,
        })
        .catch(() => null);
    }
    if (state.abort.signal.aborted) return;

    for (const [key, turn] of state.pendingTurns.entries()) {
      const expired = this.now() >= turn.deadline!;
      const matched = transcript ? this.matchTurn(state, turn, transcript) : undefined;
      const totals: TurnUsageTotals | null =
        matched && matched.events.length > 0 ? sumTurnUsage(matched.events, prices) : null;
      const settled =
        expired ||
        Boolean(matched && totals && (matched.state !== "started" || turn.outcome !== "completed"));

      if (totals || expired || turn.polledOnce) {
        const data = buildTurnUsageData(turn, matched, totals, expired, sessionId);
        const signature = JSON.stringify(data);
        if (turn.signature !== signature) {
          turn.signature = signature;
          // oxlint-disable-next-line no-await-in-loop
          await paseo.agents
            .ref(agentId)
            .timeline.append({
              type: "plugin",
              id: `${turnUsageKind}:hook:${turn.key}`,
              kind: turnUsageKind,
              version: 1,
              data,
            })
            .catch(() => {});
        }
      }
      turn.polledOnce = true;
      if (settled) state.pendingTurns.delete(key);
    }
  }

  private matchTurn(
    state: AgentTrackerState,
    turn: TrackedTurn,
    transcript: TurnTranscriptSnapshot,
  ): TurnTranscriptTurn | undefined {
    if (turn.matchedTurnId) {
      return transcript.turns.get(turn.matchedTurnId);
    }
    if (
      turn.paseoTurnId &&
      transcript.turns.has(turn.paseoTurnId) &&
      !state.claimedTurnIds.has(turn.paseoTurnId)
    ) {
      turn.matchedTurnId = turn.paseoTurnId;
      state.claimedTurnIds.add(turn.paseoTurnId);
      return transcript.turns.get(turn.paseoTurnId);
    }

    const unclaimed = transcript.turnOrder
      .filter((id) => !state.claimedTurnIds.has(id) && !turn.knownTurnIds.has(id))
      .map((id) => transcript.turns.get(id)!)
      .filter(Boolean);
    if (unclaimed.length === 0) return undefined;

    const endBound = (turn.endedAt ?? this.now()) + TIMESTAMP_END_SKEW_MS;
    const startBound = turn.startedAt - TIMESTAMP_START_SKEW_MS;
    const inWindow = unclaimed.filter(
      (candidate) =>
        candidate.startedAt > 0 &&
        candidate.startedAt >= startBound &&
        candidate.startedAt <= endBound,
    );
    if (inWindow.length === 1) {
      turn.matchedTurnId = inWindow[0].turnId;
      state.claimedTurnIds.add(inWindow[0].turnId);
      return inWindow[0];
    }

    if (turn.baselineReady && unclaimed.length === 1) {
      turn.matchedTurnId = unclaimed[0].turnId;
      state.claimedTurnIds.add(unclaimed[0].turnId);
      return unclaimed[0];
    }

    if (!turn.baselineReady && transcript.turnOrder.length === 1) {
      const only = unclaimed[0];
      turn.matchedTurnId = only.turnId;
      state.claimedTurnIds.add(only.turnId);
      return only;
    }

    if (!turn.baselineReady && inWindow.length > 0) {
      const latest = inWindow[inWindow.length - 1];
      turn.matchedTurnId = latest.turnId;
      state.claimedTurnIds.add(latest.turnId);
      return latest;
    }

    return undefined;
  }
}

function buildTurnUsageData(
  turn: TrackedTurn,
  matched: TurnTranscriptTurn | undefined,
  totals: TurnUsageTotals | null,
  expired: boolean,
  sessionId: string | undefined,
): TurnUsageData {
  const source =
    sessionId && matched
      ? {
          sessionId,
          turnIds: [matched.turnId],
          ...(turn.paseoTurnId ? { paseoTurnId: turn.paseoTurnId } : {}),
        }
      : undefined;
  return {
    state: totals ? "ready" : expired ? "unavailable" : "pending",
    outcome: turn.outcome!,
    cost: totals?.cost ?? null,
    ...(source ? { source } : {}),
    inputTokens: totals?.inputTokens ?? null,
    outputTokens: totals?.outputTokens ?? null,
    cachedInputTokens: totals?.cachedInputTokens ?? null,
    cacheCreationInputTokens: totals?.cacheCreationInputTokens ?? null,
    reasoningOutputTokens: totals?.reasoningOutputTokens ?? null,
    modelCallCount: matched?.modelCallCount ?? null,
    toolCallCount: matched?.toolCallCount ?? null,
  };
}
