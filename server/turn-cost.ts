import type { TurnUsageData, TurnUsageTotals } from "../shared/turn-usage.js";
import { addCosts, type ModelPriceCatalog } from "./model-pricing.js";
import type { UsageEvent, UsageRollout } from "./usage-rollout.js";

export function findAttributedTurnEvents(
  rollout: UsageRollout,
  turnIds: string[],
): UsageEvent[] | null {
  const wanted = new Set(turnIds);
  const matched = new Set<string>();
  const events: UsageEvent[] = [];
  for (const event of rollout.events.values()) {
    if (!event.turnId || !wanted.has(event.turnId)) continue;
    matched.add(event.turnId);
    events.push(event);
  }
  return matched.size === wanted.size && events.length ? events : null;
}

export function sumTurnUsage(events: UsageEvent[], prices: ModelPriceCatalog): TurnUsageTotals {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens: number | null = 0;
  let cacheCreationInputTokens: number | null = 0;
  let reasoningOutputTokens: number | null = 0;
  let cost: number | null = 0;
  for (const event of events) {
    inputTokens += event.inputTokens;
    outputTokens += event.outputTokens;
    cachedInputTokens = addOptionalTokens(cachedInputTokens, event.cachedTokens);
    cacheCreationInputTokens = addOptionalTokens(
      cacheCreationInputTokens,
      event.cacheCreationTokens,
    );
    reasoningOutputTokens = addOptionalTokens(reasoningOutputTokens, event.reasoningTokens);
    cost = addCosts(cost, prices.cost(event));
  }
  return {
    cost,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningOutputTokens,
  };
}

function addOptionalTokens(total: number | null, value: number | null): number | null {
  return total === null || value === null ? null : total + value;
}

// Resolve only a whole native turn with matching counters. Never use the
// session's current model or prorate its lifetime cost to repair a historical row.
export function findTurnCostEvents(
  rollout: UsageRollout,
  sessionId: string,
  usage: TurnUsageData,
  timestamp: number,
): UsageEvent[] | null {
  if (usage.state !== "ready" || usage.inputTokens === null || usage.outputTokens === null)
    return null;
  if (usage.source) {
    if (usage.source.sessionId !== sessionId) return null;
    const events = findAttributedTurnEvents(rollout, usage.source.turnIds);
    return events && matches(events, usage) ? events : null;
  }
  const groups = new Map<string, UsageEvent[]>();
  for (const event of rollout.events.values()) {
    if (!event.turnId) continue;
    const group = groups.get(event.turnId) ?? [];
    group.push(event);
    groups.set(event.turnId, group);
  }
  // Older timeline rows have no native ID. Recover only an exact, unique token
  // breakdown from this session's past turns. Allow the existing 5s flush window;
  // repeated totals or future turns cannot silently select another turn's price.
  const candidates = [...groups.values()].filter(
    (events) =>
      events.some((event) => event.timestamp <= timestamp) &&
      events.every((event) => event.timestamp <= timestamp + 5_000) &&
      matches(events, usage),
  );
  return candidates.length === 1 ? candidates[0] : null;
}

function matches(events: UsageEvent[], usage: TurnUsageData): boolean {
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
