import type { PluginClientContext } from "@getpaseo/plugin/client";
import { turnUsageKind, turnUsageSchema } from "../../shared/turn-insights.js";
import { TurnUsageRow } from "./turn-usage.js";

export { TurnUsageRow } from "./turn-usage.js";
export { TurnTokenDetails, TurnTokenUsage } from "./turn-token-usage.js";
export { TurnResultCapture } from "./turn-result-capture.js";
export { useTurnUsageDetails, type TurnCostTarget } from "./turn-cost.js";

export function contributeTurnInsights(client: PluginClientContext): () => void {
  return client.addTimelineRenderer({
    kind: turnUsageKind,
    version: 1,
    schema: turnUsageSchema,
    Component: TurnUsageRow,
  });
}
