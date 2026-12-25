import { createAntigravityTurnInsightAdapter } from "./antigravity-adapter.js";
import { createClaudeTurnInsightAdapter } from "./claude-adapter.js";
import { createCodexTurnInsightAdapter } from "./codex-adapter.js";
import { createTraeTurnInsightAdapter } from "./trae-adapter.js";
import type { TurnInsightAdapter } from "./types.js";

export function createDefaultTurnInsightAdapters(): TurnInsightAdapter[] {
  return [
    createTraeTurnInsightAdapter(),
    createCodexTurnInsightAdapter(),
    createClaudeTurnInsightAdapter(),
    createAntigravityTurnInsightAdapter(),
  ];
}

export function findTurnInsightAdapter(
  adapters: readonly TurnInsightAdapter[],
  provider: string,
): TurnInsightAdapter | undefined {
  return adapters.find((adapter) => adapter.matchesProvider(provider));
}
