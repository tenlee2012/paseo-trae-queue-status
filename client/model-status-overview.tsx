import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { ModelStatus } from "../shared/model-status.js";
import { normalizeUsageModel, type ModelUsageSnapshot } from "../shared/model-usage.js";
import { formatCost, formatTokens } from "./model-usage.js";

type Theme = PluginHostProps["theme"];
type OverviewProps = {
  theme: Theme;
  compact: boolean;
  models: readonly ModelStatus[] | undefined;
  usage: ModelUsageSnapshot | null | undefined;
  modelError: string | null;
  usageError: string | null;
  isRefreshing: boolean;
};

const percentage = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

function summarizeUsageCosts(usage: ModelUsageSnapshot | null | undefined) {
  if (!usage) return null;
  let todayTokens = 0;
  let todayCostSum = 0;
  let hasPricedToday = false;
  let todayUnpricedModels = 0;
  let weekCostSum = 0;
  let hasPricedWeek = false;
  let weekUnpricedModels = 0;

  for (const model of usage.models) {
    todayTokens += model.todayTokens;
    if (model.todayCost != null) {
      todayCostSum += model.todayCost;
      hasPricedToday = true;
    } else if (model.todayTokens > 0) {
      todayUnpricedModels += 1;
    }
    if (model.weekCost != null) {
      weekCostSum += model.weekCost;
      hasPricedWeek = true;
    } else if (model.weekTokens > 0) {
      weekUnpricedModels += 1;
    }
  }

  return {
    todayTokens,
    todayCost: hasPricedToday ? todayCostSum : todayUnpricedModels === 0 ? 0 : null,
    todayUnpricedModels,
    weekCost: hasPricedWeek ? weekCostSum : weekUnpricedModels === 0 ? 0 : null,
    weekUnpricedModels,
  };
}

function OverviewCard({
  theme,
  compact,
  title,
  annotation,
  id,
  children,
}: {
  theme: Theme;
  compact: boolean;
  title: string;
  annotation?: string;
  id: string;
  children: ReactNode;
}) {
  const { colors } = theme;
  return (
    <View
      testID={`trae-overview-${id}`}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        padding: 14,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        gap: compact ? 10 : 12,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: 12,
            lineHeight: 18,
            fontWeight: "600",
          }}
        >
          {title}
        </Text>
        {annotation ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {annotation}
          </Text>
        ) : null}
      </View>
      {children}
    </View>
  );
}

export function ModelStatusOverview({
  theme,
  compact,
  models,
  usage,
  modelError,
  usageError,
  isRefreshing,
}: OverviewProps) {
  const [containerWidth, setContainerWidth] = useState(0);
  const fourColumns = containerWidth >= 1120;
  const pairStyle = {
    flexDirection: "row" as const,
    flexWrap: "nowrap" as const,
    minWidth: 0,
    gap: 14,
    ...(fourColumns ? { flex: 1 } : {}),
  };
  const { colors } = theme;
  const valueStyle = {
    color: colors.foreground,
    fontSize: 22,
    lineHeight: 28,
    fontWeight: "700" as const,
    fontVariant: ["tabular-nums" as const],
  };
  const detailStyle = {
    color: colors.foregroundMuted,
    fontSize: 12,
    lineHeight: 18,
  };
  const costSummary = summarizeUsageCosts(usage);
  const total = costSummary?.todayTokens;
  const cached =
    usage?.models.reduce<number | null>(
      (sum, model) =>
        sum === null || model.todayCachedTokens == null ? null : sum + model.todayCachedTokens,
      0,
    ) ?? null;
  const cacheShare =
    total !== undefined && cached !== null ? (total > 0 ? cached / total : 0) : null;
  const top = usage?.models.reduce<ModelUsageSnapshot["models"][number] | undefined>(
    (best, model) => (model.todayTokens > (best?.todayTokens ?? 0) ? model : best),
    undefined,
  );
  const mainModel = top
    ? (models?.find((model) =>
        [model.id, model.name].some(
          (value) => normalizeUsageModel(value) === normalizeUsageModel(top.model),
        ),
      )?.name ?? top.model)
    : null;
  const low = models?.filter(
    (model) => model.loadPercent !== null && model.loadPercent < 100,
  ).length;
  const busy = models?.filter(
    (model) => model.loadPercent !== null && model.loadPercent >= 100,
  ).length;
  const clockOptions = usage ? { timeZone: usage.timeZone } : undefined;
  return (
    <View
      testID="trae-model-overview"
      onLayout={(event) => setContainerWidth(event.nativeEvent.layout.width)}
      style={{ flexDirection: fourColumns ? "row" : "column", flexWrap: "nowrap", gap: 14 }}
    >
      <View testID="trae-model-overview-first-pair" style={pairStyle}>
        <OverviewCard
          theme={theme}
          compact={compact}
          id="tokens"
          title="今日 Token 消耗"
          annotation={usageError ? "用量读取遇到问题" : undefined}
        >
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
            <Text
              selectable
              accessibilityLabel={
                total !== undefined
                  ? `今日总量 ${total.toLocaleString("en-US")} tokens`
                  : "今日总量未提供"
              }
              style={valueStyle}
            >
              {total !== undefined ? formatTokens(total) : "—"}
            </Text>
            <Text style={detailStyle}>Tokens</Text>
          </View>
          <View
            accessible={false}
            style={{
              height: 6,
              borderRadius: 3,
              overflow: "hidden",
              flexDirection: "row",
              backgroundColor: colors.surface2,
            }}
          >
            {cacheShare !== null ? (
              <>
                <View
                  style={{
                    width: `${cacheShare * 100}%`,
                    height: "100%",
                    backgroundColor: colors.statusSuccess,
                  }}
                />
                <View
                  style={{
                    width: `${total && total > 0 ? (1 - cacheShare) * 100 : 0}%`,
                    height: "100%",
                    backgroundColor: colors.statusSuccess,
                    opacity: 0.25,
                  }}
                />
              </>
            ) : null}
          </View>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              justifyContent: "space-between",
              gap: 6,
            }}
          >
            <Text
              style={detailStyle}
            >{`缓存占比：${cacheShare === null ? "未提供" : percentage.format(cacheShare)}`}</Text>
            <Text
              style={detailStyle}
            >{`新增：${total !== undefined && cached !== null ? formatTokens(total - cached) : "未提供"}`}</Text>
          </View>
        </OverviewCard>
        <OverviewCard
          theme={theme}
          compact={compact}
          id="cost"
          title="今日预估费用"
          annotation={`周累计 ${formatCost(costSummary?.weekCost)}`}
        >
          <Text selectable style={valueStyle}>
            {formatCost(costSummary?.todayCost)}
          </Text>
          <Text numberOfLines={2} style={detailStyle}>
            {`主要用量模型：${mainModel ?? (usage ? "暂无用量" : "未提供")}${
              costSummary && costSummary.todayCost !== null && costSummary.todayUnpricedModels > 0
                ? ` · 未含 ${costSummary.todayUnpricedModels} 个未定价模型`
                : ""
            }`}
          </Text>
        </OverviewCard>
      </View>
      <View testID="trae-model-overview-second-pair" style={pairStyle}>
        <OverviewCard
          theme={theme}
          compact={compact}
          id="load"
          title="模型负载"
          annotation={busy !== undefined ? `${busy} 个繁忙` : "等待模型数据"}
        >
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10 }}>
            <Text style={valueStyle}>{models ? models.length.toLocaleString("en-US") : "—"}</Text>
            <Text style={detailStyle}>个模型</Text>
          </View>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ ...detailStyle, color: colors.statusSuccess }}>
              {low === undefined ? "低负载：未提供" : `${low} 个低负载`}
            </Text>
            <Text style={{ ...detailStyle, color: colors.statusWarning }}>
              {busy === undefined ? "繁忙：未提供" : `${busy} 个繁忙（≥100%）`}
            </Text>
          </View>
          {modelError ? (
            <Text style={{ ...detailStyle, color: colors.statusWarning }}>
              {models ? "模型读取失败，显示上次成功数据" : "暂时无法读取模型数据"}
            </Text>
          ) : null}
        </OverviewCard>
        <OverviewCard
          theme={theme}
          compact={compact}
          id="sync"
          title="数据同步时效"
          annotation={isRefreshing ? "正在刷新" : "30s 周期"}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: 10 }}>
            <Text style={valueStyle}>
              {usage
                ? new Date(usage.refreshedAt).toLocaleTimeString("zh-CN", clockOptions)
                : "等待更新"}
            </Text>
            <Text style={detailStyle}>用量更新</Text>
          </View>
          {modelError || usageError ? (
            <Text style={detailStyle}>部分数据读取失败，请查看下方提示</Text>
          ) : null}
        </OverviewCard>
      </View>
    </View>
  );
}
