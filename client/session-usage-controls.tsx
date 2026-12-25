import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { UsageDetailPeriod } from "../shared/session-usage-details.js";
import { modelStatusToolbarMetrics } from "./model-status-toolbar.js";
import { usageDetailPeriods } from "./session-usage-state.js";

export function SessionUsagePeriodSelector({
  theme,
  compact,
  period,
  onPeriodChange,
}: {
  theme: PluginHostProps["theme"];
  compact: boolean;
  period: UsageDetailPeriod;
  onPeriodChange: (period: UsageDetailPeriod) => void;
}) {
  const { colors } = theme;
  const toolbar = modelStatusToolbarMetrics(compact);
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel="Token统计时段"
      style={{
        flexDirection: "row",
        alignSelf: "flex-start",
        height: toolbar.height,
        padding: toolbar.segmentPadding,
        borderWidth: toolbar.segmentBorderWidth,
        borderColor: colors.border,
        borderRadius: toolbar.radius,
        backgroundColor: colors.surface2,
      }}
    >
      {(["today", "yesterday", "week"] as const).map((value) => {
        const selected = value === period;
        return (
          <Pressable
            key={value}
            accessibilityRole="radio"
            accessibilityLabel={usageDetailPeriods[value].label}
            accessibilityState={{ checked: selected }}
            hitSlop={{
              top: toolbar.segmentPadding + toolbar.segmentBorderWidth,
              bottom: toolbar.segmentPadding + toolbar.segmentBorderWidth,
            }}
            onPress={() => onPeriodChange(value)}
            style={({ pressed }) => ({
              height: toolbar.segmentHeight,
              minHeight: toolbar.segmentHeight,
              minWidth: compact ? 64 : 68,
              paddingHorizontal: 14,
              paddingVertical: 4,
              justifyContent: "center",
              alignItems: "center",
              borderRadius: toolbar.segmentRadius,
              backgroundColor: selected
                ? colors.surface0
                : pressed
                  ? colors.surface1
                  : colors.surface2,
            })}
          >
            <Text
              style={{
                fontSize: 12,
                lineHeight: 18,
                fontWeight: selected ? "600" : "400",
                color: selected ? colors.foreground : colors.foregroundMuted,
              }}
            >
              {usageDetailPeriods[value].label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
