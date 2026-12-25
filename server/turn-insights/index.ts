import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getTurnCost, getTurnResult, getTurnUsage } from "../../shared/turn-insights.js";
import type { ModelPricingSource } from "../model-pricing.js";
import { HookTurnInsightsTracker } from "./hook-tracker.js";
import { createDefaultTurnInsightAdapters } from "./providers.js";
import { TurnInsightsService, type TraeTurnUsageDelegate } from "./service.js";
import type { TurnInsightAdapter } from "./types.js";

export { createAntigravityTurnInsightAdapter } from "./antigravity-adapter.js";
export { createClaudeTurnInsightAdapter } from "./claude-adapter.js";
export { createCodexTurnInsightAdapter } from "./codex-adapter.js";
export { createTraeTurnInsightAdapter } from "./trae-adapter.js";
export { createDefaultTurnInsightAdapters, findTurnInsightAdapter } from "./providers.js";
export { HookTurnInsightsTracker, type HookTurnInsightsTrackerOptions } from "./hook-tracker.js";
export {
  TurnInsightsService,
  type TraeTurnUsageDelegate,
  type TurnInsightsServiceOptions,
} from "./service.js";
export type {
  TurnInsightAdapter,
  TurnInsightReadOptions,
  TurnTranscriptSnapshot,
  TurnTranscriptState,
  TurnTranscriptTurn,
} from "./types.js";

export interface RegisterTurnInsightsOptions {
  adapters?: readonly TurnInsightAdapter[];
  pricing?: ModelPricingSource;
  env?: NodeJS.ProcessEnv;
  traeSessionUsage?: TraeTurnUsageDelegate;
}

export function registerTurnInsights(
  server: PluginServerContext,
  options: RegisterTurnInsightsOptions = {},
): () => void {
  const adapters = options.adapters ?? createDefaultTurnInsightAdapters();
  const service = new TurnInsightsService({
    adapters,
    pricing: options.pricing,
    env: options.env,
    traeSessionUsage: options.traeSessionUsage,
  });
  const tracker = new HookTurnInsightsTracker(server, {
    adapters,
    pricing: options.pricing,
    env: options.env,
  });
  server.handle(getTurnCost, (input, { paseo }) => service.getTurnCost(paseo, input));
  server.handle(getTurnUsage, (input, { paseo }) => service.getTurnUsage(paseo, input));
  server.handle(getTurnResult, (input, { paseo }) => service.getTurnResult(paseo, input));
  return () => {
    tracker.dispose();
    service.dispose();
  };
}
