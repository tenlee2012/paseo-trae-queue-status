import { formatTokens } from "../shared/format-tokens.js";
import type { SessionUsageSnapshot } from "../shared/session-usage.js";
import type { TurnUsageData } from "../shared/turn-usage.js";

export const sessionMetricsCapability = "session.metrics";

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumSignificantDigits: 4,
});

export function usageMetrics(usage?: TurnUsageData | SessionUsageSnapshot) {
  if (!usage || ("state" in usage && usage.state !== "ready")) return [];
  const { inputTokens, outputTokens } = usage;
  const total =
    "tokens" in usage
      ? usage.tokens
      : inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : null;
  const rows = [
    ["Token 总量", total],
    ["输入 Token", inputTokens],
    ["输出 Token", outputTokens],
    ["缓存读取 Token", usage.cachedInputTokens],
    ["缓存创建 Token", usage.cacheCreationInputTokens],
    ["推理 Token", usage.reasoningOutputTokens],
    ["估算费用", usage.cost],
  ] as const;
  return rows.flatMap(([label, value]) =>
    value == null
      ? []
      : [{ label, value: label === "估算费用" ? dollars.format(value) : formatTokens(value) }],
  );
}
