import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { getTurnResult } from "../../shared/turn-result.js";
import type { getTurnCost, getTurnUsage, TurnUsageData } from "../../shared/turn-usage.js";
import { addCosts, emptyPriceCatalog, type ModelPricingSource } from "../model-pricing.js";
import { nativeSessionIdFromHandle } from "../session-persistence.js";
import { sumTurnUsage } from "../turn-cost.js";
import type { UsageEvent } from "../usage-rollout.js";
import { createDefaultTurnInsightAdapters, findTurnInsightAdapter } from "./providers.js";
import type { TurnInsightAdapter, TurnTranscriptSnapshot } from "./types.js";

type TurnResultOutput = RpcOutput<typeof getTurnResult>;

export interface TraeTurnUsageDelegate {
  getTurnUsage(
    paseo: PaseoApi,
    input: RpcInput<typeof getTurnUsage>,
  ): Promise<RpcOutput<typeof getTurnUsage>>;
  getTurnCost(
    paseo: PaseoApi,
    input: RpcInput<typeof getTurnCost>,
  ): Promise<RpcOutput<typeof getTurnCost>>;
}

export interface TurnInsightsServiceOptions {
  adapters?: readonly TurnInsightAdapter[];
  pricing?: ModelPricingSource;
  env?: NodeJS.ProcessEnv;
  traeSessionUsage?: TraeTurnUsageDelegate;
}

class ResultUnavailable extends Error {}

function resolveVerifiedSessionIds(agent: PaseoAgent, adapter: TurnInsightAdapter): string[] {
  const direct = [
    nativeSessionIdFromHandle(agent.persistence?.sessionId),
    nativeSessionIdFromHandle(agent.runtimeInfo?.sessionId),
  ].filter((id): id is string => Boolean(id));
  if (direct.length) return direct;
  const fallback = adapter.resolveSessionId(agent);
  return fallback ? [fallback] : [];
}

function eventsForTurns(snapshot: TurnTranscriptSnapshot, turnIds: string[]): UsageEvent[] | null {
  const events: UsageEvent[] = [];
  for (const turnId of turnIds) {
    const turn = snapshot.turns.get(turnId);
    if (!turn || turn.events.length === 0) return null;
    events.push(...turn.events);
  }
  return events.length ? events : null;
}

function matchesUsageTotals(events: UsageEvent[], usage: TurnUsageData): boolean {
  const fields = [
    ["inputTokens", "inputTokens"],
    ["outputTokens", "outputTokens"],
    ["cachedInputTokens", "cachedTokens"],
    ["cacheCreationInputTokens", "cacheCreationTokens"],
    ["reasoningOutputTokens", "reasoningTokens"],
  ] as const;
  return fields.every(([expected, field]) => {
    if (usage[expected] == null) return true;
    let total = 0;
    for (const event of events) {
      const value = event[field];
      if (value === null) return false;
      total += value;
    }
    return Number.isSafeInteger(total) && total === usage[expected];
  });
}

function findSnapshotCostEvents(
  snapshot: TurnTranscriptSnapshot,
  usage: TurnUsageData,
  timestamp: number,
): UsageEvent[] | null {
  if (usage.state !== "ready" || usage.inputTokens === null || usage.outputTokens === null) {
    return null;
  }
  if (usage.source) {
    if (usage.source.sessionId !== snapshot.sessionId) return null;
    const events = eventsForTurns(snapshot, usage.source.turnIds);
    return events && matchesUsageTotals(events, usage) ? events : null;
  }
  const candidates = [...snapshot.turns.values()]
    .map((turn) => turn.events)
    .filter(
      (events) =>
        events.some((event) => event.timestamp <= timestamp) &&
        events.every((event) => event.timestamp <= timestamp + 5_000) &&
        matchesUsageTotals(events, usage),
    );
  return candidates.length === 1 ? candidates[0] : null;
}

async function readTimelineFallbackResult(
  paseo: PaseoApi,
  agentId: string,
  paseoTurnId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const page = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 40,
    });
    if (signal.aborted) return undefined;
    let lastText: string | undefined;
    for (const entry of page.entries ?? []) {
      const record = entry as { turnId?: string; item?: { type?: string; text?: string } };
      if (record.turnId !== paseoTurnId) continue;
      if (
        record.item?.type === "assistant_message" &&
        typeof record.item.text === "string" &&
        record.item.text.trim()
      ) {
        lastText = record.item.text;
      }
    }
    return lastText;
  } catch {
    return undefined;
  }
}

export class TurnInsightsService {
  private readonly adapters: readonly TurnInsightAdapter[];
  private readonly pricing?: ModelPricingSource;
  private readonly env: NodeJS.ProcessEnv;
  private readonly traeSessionUsage?: TraeTurnUsageDelegate;
  private readonly reads = new Set<AbortController>();
  private disposed = false;

  constructor(options: TurnInsightsServiceOptions = {}) {
    this.adapters = options.adapters ?? createDefaultTurnInsightAdapters();
    this.pricing = options.pricing;
    this.env = options.env ?? process.env;
    this.traeSessionUsage = options.traeSessionUsage;
  }

  async getTurnUsage(
    paseo: PaseoApi,
    input: RpcInput<typeof getTurnUsage>,
  ): Promise<RpcOutput<typeof getTurnUsage>> {
    if (this.disposed) return null;
    const abort = new AbortController();
    this.reads.add(abort);
    try {
      const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
      if (abort.signal.aborted || !agent || agent.archivedAt) return null;
      if (agent.provider === "traecli-queue" && this.traeSessionUsage) {
        return await this.traeSessionUsage.getTurnUsage(paseo, input);
      }
      const adapter = findTurnInsightAdapter(this.adapters, agent.provider);
      if (!adapter) return null;
      const sessionIds = resolveVerifiedSessionIds(agent, adapter);
      if (!sessionIds.length || sessionIds.some((id) => id !== input.source.sessionId)) return null;
      const snapshot = await adapter.readSession(sessionIds[0], {
        cwd: agent.cwd,
        env: this.env,
        signal: abort.signal,
      });
      if (!snapshot || abort.signal.aborted) return null;
      const events = eventsForTurns(snapshot, input.source.turnIds);
      if (!events) return null;
      const prices = (await this.pricing?.getCatalog()) ?? emptyPriceCatalog;
      return abort.signal.aborted ? null : sumTurnUsage(events, prices);
    } catch {
      return null;
    } finally {
      abort.abort();
      this.reads.delete(abort);
    }
  }

  async getTurnCost(
    paseo: PaseoApi,
    input: RpcInput<typeof getTurnCost>,
  ): Promise<RpcOutput<typeof getTurnCost>> {
    const unavailable = { cost: null };
    if (this.disposed || input.usage.state !== "ready") return unavailable;
    const abort = new AbortController();
    this.reads.add(abort);
    try {
      const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
      if (abort.signal.aborted || !agent || agent.archivedAt) return unavailable;
      if (agent.provider === "traecli-queue" && this.traeSessionUsage) {
        return await this.traeSessionUsage.getTurnCost(paseo, input);
      }
      const adapter = findTurnInsightAdapter(this.adapters, agent.provider);
      if (!adapter) return unavailable;
      const sessionIds = resolveVerifiedSessionIds(agent, adapter);
      if (!sessionIds.length) return unavailable;
      if (input.usage.source && sessionIds.some((id) => id !== input.usage.source!.sessionId)) {
        return unavailable;
      }
      const snapshot = await adapter.readSession(sessionIds[0], {
        cwd: agent.cwd,
        env: this.env,
        signal: abort.signal,
      });
      if (!snapshot || abort.signal.aborted) return unavailable;
      const events = findSnapshotCostEvents(snapshot, input.usage, input.timestamp);
      if (!events) return unavailable;
      const prices = (await this.pricing?.getCatalog()) ?? emptyPriceCatalog;
      if (abort.signal.aborted) return unavailable;
      return {
        cost: events.reduce<number | null>((cost, event) => addCosts(cost, prices.cost(event)), 0),
      };
    } catch {
      return unavailable;
    } finally {
      abort.abort();
      this.reads.delete(abort);
    }
  }

  async getTurnResult(
    paseo: PaseoApi,
    input: RpcInput<typeof getTurnResult>,
  ): Promise<TurnResultOutput> {
    if (this.disposed) throw new ResultUnavailable("最终回答读取已停止，请稍后重试。");
    if (this.reads.size >= 8) throw new ResultUnavailable("正在读取的最终回答过多，请稍后重试。");
    const abort = new AbortController();
    this.reads.add(abort);
    try {
      const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
      if (abort.signal.aborted) throw new ResultUnavailable("最终回答读取已取消。");
      const adapter = agent ? findTurnInsightAdapter(this.adapters, agent.provider) : undefined;
      if (!agent || !adapter || agent.archivedAt) {
        throw new ResultUnavailable("当前代理的最终回答不可读取，请检查代理状态。");
      }
      const sessionIds = resolveVerifiedSessionIds(agent, adapter);
      if (!sessionIds.length || sessionIds.some((id) => id !== input.source.sessionId)) {
        throw new ResultUnavailable("本轮来源与代理当前会话不一致，无法读取最终回答。");
      }
      const snapshot = await adapter.readSession(sessionIds[0], {
        cwd: agent.cwd,
        env: this.env,
        signal: abort.signal,
      });
      if (abort.signal.aborted) throw new ResultUnavailable("最终回答读取已取消。");
      if (!snapshot) {
        if (adapter.appendViaHook && input.source.paseoTurnId) {
          const fallbackText = await readTimelineFallbackResult(
            paseo,
            input.agentId,
            input.source.paseoTurnId,
            abort.signal,
          );
          if (fallbackText) {
            return { text: fallbackText, turnId: input.source.turnIds[0] };
          }
        }
        throw new ResultUnavailable("本轮会话记录尚未落盘，暂无法读取最终回答，请稍后重试。");
      }

      const wanted = new Set(input.source.turnIds);
      let result: { text: string; turnId: string; truncated: boolean } | undefined;
      let latestState: "started" | "completed" | "canceled" | "failed" | undefined;
      let latestTurnId: string | undefined;
      for (const turnId of snapshot.turnOrder) {
        if (!wanted.has(turnId)) continue;
        const turn = snapshot.turns.get(turnId);
        if (!turn) continue;
        latestState = turn.state;
        latestTurnId = turnId;
        if (turn.state === "completed" && turn.resultText) {
          result = {
            text: turn.resultText,
            turnId,
            truncated: Boolean(turn.resultTruncated),
          };
        }
      }

      if (result && !result.truncated) {
        return { text: result.text, turnId: result.turnId };
      }

      if (adapter.appendViaHook && input.source.paseoTurnId) {
        const fallbackText = await readTimelineFallbackResult(
          paseo,
          input.agentId,
          input.source.paseoTurnId,
          abort.signal,
        );
        if (fallbackText) {
          return {
            text: fallbackText,
            turnId: result?.turnId ?? latestTurnId ?? input.source.turnIds[0],
          };
        }
      }

      if (result) {
        return { text: result.text, turnId: result.turnId };
      }
      if (latestState === "canceled") {
        throw new ResultUnavailable("本轮已取消，未记录完整的最终回答。");
      }
      if (latestState === "failed") {
        throw new ResultUnavailable("本轮执行异常，未记录完整的最终回答。");
      }
      if (latestState === "completed") {
        throw new ResultUnavailable("本轮未记录非空的最终回答。");
      }
      throw new ResultUnavailable("本轮完整最终回答尚未落盘，请稍后重试。");
    } catch (error) {
      if (abort.signal.aborted) throw new ResultUnavailable("最终回答读取已取消。");
      if (error instanceof ResultUnavailable) throw error;
      throw new ResultUnavailable("最终回答读取异常，请检查本机会话记录后重试。");
    } finally {
      abort.abort();
      this.reads.delete(abort);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const abort of this.reads) abort.abort();
    this.reads.clear();
  }
}
