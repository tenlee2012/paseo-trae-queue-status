import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { formatCost, formatTokens, formatUsageBreakdown } from "./model-usage.js";
import { webTooltipProps } from "./web.js";

type Theme = PluginHostProps["theme"];
const percentFormatter = new Intl.NumberFormat("en-US", {
  style: "percent",
  maximumFractionDigits: 1,
});

function MetricTrack({ theme, percent, color }: { theme: Theme; percent: number; color: string }) {
  return (
    <View
      accessible={false}
      style={{
        flex: 1,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          width: `${Math.min(percent, 100)}%`,
          height: "100%",
          borderRadius: 3,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

export function ModelLoadMeter({
  theme,
  value,
  compact = false,
}: {
  theme: Theme;
  value: number | null;
  compact?: boolean;
}) {
  const { colors } = theme;
  if (value === null)
    return <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>未提供</Text>;
  const color =
    value > 150 ? colors.statusDanger : value >= 100 ? colors.statusWarning : colors.statusSuccess;
  const label = value > 150 ? "高负载" : value >= 100 ? "繁忙" : "低负载";
  return (
    <View
      accessibilityLabel={`${value}% · ${label}`}
      style={{ flexDirection: "row", alignItems: "center", gap: compact ? 5 : 8 }}
    >
      <Text
        numberOfLines={1}
        style={{
          width: compact ? 32 : 40,
          flexShrink: 0,
          color: colors.foreground,
          fontSize: 12,
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}%
      </Text>
      <MetricTrack theme={theme} percent={value} color={color} />
      <View
        style={{
          flexShrink: 0,
          paddingHorizontal: compact ? 5 : 7,
          paddingVertical: 1,
          borderRadius: 10,
          backgroundColor: colors.surface2,
        }}
      >
        <Text
          numberOfLines={1}
          style={{ color, fontSize: compact ? 11 : 12, lineHeight: compact ? 16 : 18 }}
        >
          {label}
        </Text>
      </View>
    </View>
  );
}

export function QuotaMeter({ theme, value }: { theme: Theme; value: number | null }) {
  const { colors } = theme;
  if (value === null)
    return <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>未提供</Text>;
  const color =
    value <= 10 ? colors.statusDanger : value <= 30 ? colors.statusWarning : colors.statusSuccess;
  return (
    <View accessibilityLabel={`${value}%${value === 0 ? " · 已用尽" : ""}`} style={{ gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          style={{
            width: 40,
            color: value === 0 ? colors.statusDanger : colors.foreground,
            fontSize: 12,
            fontVariant: ["tabular-nums"],
          }}
        >
          {value}%
        </Text>
        <MetricTrack theme={theme} percent={value} color={color} />
      </View>
      {value === 0 ? (
        <Text style={{ color: colors.statusDanger, fontSize: 12 }}>已用尽</Text>
      ) : null}
    </View>
  );
}

export function TokenUsageCell({
  theme,
  tokens,
  cost,
  cachedTokens,
}: {
  theme: Theme;
  tokens: number;
  cost: number | null | undefined;
  cachedTokens: number | null;
}) {
  const { colors } = theme;
  const details = formatUsageBreakdown(tokens, cachedTokens);
  return (
    <View
      {...webTooltipProps(details)}
      accessibilityLabel={`${tokens.toLocaleString("en-US")} tokens | ${formatCost(cost)} · ${details}`}
      style={{ alignItems: "flex-end", gap: 4 }}
    >
      <View
        style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "flex-end", gap: 6 }}
      >
        <Text
          selectable
          style={{
            color: colors.foreground,
            fontSize: 12,
            lineHeight: 18,
            fontWeight: "600",
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatTokens(tokens)}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
          {formatCost(cost)}
        </Text>
      </View>
      {cachedTokens !== null ? (
        <>
          <View
            accessible={false}
            style={{
              width: "100%",
              maxWidth: 170,
              height: 6,
              borderRadius: 3,
              backgroundColor: colors.surface2,
              overflow: "hidden",
              flexDirection: "row",
            }}
          >
            <View
              style={{
                width: `${tokens > 0 ? (cachedTokens / tokens) * 100 : 0}%`,
                height: "100%",
                backgroundColor: colors.statusSuccess,
              }}
            />
            <View
              style={{
                width: `${tokens > 0 ? ((tokens - cachedTokens) / tokens) * 100 : 0}%`,
                height: "100%",
                backgroundColor: colors.statusSuccess,
                opacity: 0.25,
              }}
            />
          </View>
          <Text
            numberOfLines={1}
            style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}
          >{`缓存 ${percentFormatter.format(tokens > 0 ? cachedTokens / tokens : 0)} · 新增 ${formatTokens(tokens - cachedTokens)}`}</Text>
        </>
      ) : (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
          {details}
        </Text>
      )}
    </View>
  );
}

export function TokenShareCell({
  theme,
  tokens,
  total,
}: {
  theme: Theme;
  tokens: number;
  total: number;
}) {
  const share = total > 0 ? tokens / total : 0;
  const { colors } = theme;
  return (
    <View
      accessibilityLabel={`${tokens.toLocaleString("en-US")} tokens · ${percentFormatter.format(share)}`}
      style={{ alignItems: "flex-end", gap: 5 }}
    >
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
        <Text
          selectable
          accessibilityLabel={`${tokens.toLocaleString("en-US")} tokens`}
          style={{
            color: colors.foreground,
            fontSize: 12,
            fontWeight: "600",
            lineHeight: 18,
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatTokens(tokens)}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {percentFormatter.format(share)}
        </Text>
      </View>
      <View style={{ width: "100%", maxWidth: 150, flexDirection: "row" }}>
        <MetricTrack theme={theme} percent={share * 100} color={colors.statusSuccess} />
      </View>
    </View>
  );
}

export function ModelStatusNote({
  theme,
  compact,
  summary,
  children,
}: {
  theme: Theme;
  compact: boolean;
  summary: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const { colors } = theme;
  return (
    <View style={{ gap: 5 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="统计口径"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={{ minHeight: compact ? 44 : 28, flexDirection: "row", alignItems: "center", gap: 5 }}
      >
        <Text
          style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18, flexShrink: 1 }}
        >
          {summary} · 统计口径
        </Text>
        <Icon
          name={expanded ? "ChevronUp" : "ChevronDown"}
          color={colors.foregroundMuted}
          size={13}
        />
      </Pressable>
      {expanded ? <View style={{ gap: 5, paddingBottom: 6 }}>{children}</View> : null}
    </View>
  );
}
