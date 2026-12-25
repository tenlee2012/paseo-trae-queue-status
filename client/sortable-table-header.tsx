import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { SortDirection } from "./table-sort.js";
import { webTooltipProps } from "./web.js";

export function SortableTableHeader({
  id,
  indicatorId,
  label,
  active,
  direction,
  onSort,
  align = "left",
  theme,
  compact,
  tooltip,
}: {
  id: string;
  indicatorId: string;
  label: string;
  active: boolean;
  direction: SortDirection;
  onSort: () => void;
  align?: "left" | "right";
  theme: PluginHostProps["theme"];
  compact: boolean;
  tooltip?: string;
}) {
  const color = active ? theme.colors.foreground : theme.colors.foregroundMuted;
  return (
    <Pressable
      testID={id}
      accessibilityRole="button"
      accessibilityLabel={`${label}，${active ? (direction === "asc" ? "当前升序" : "当前降序") : "未排序"}`}
      accessibilityHint="点击按此列排序，再次点击切换升序或降序"
      {...(tooltip ? webTooltipProps(tooltip) : {})}
      onPress={onSort}
      style={{
        minHeight: compact ? 44 : 40,
        paddingVertical: 8,
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "stretch",
        justifyContent: align === "right" ? "flex-end" : "flex-start",
        gap: 6,
      }}
    >
      <Text style={{ color, fontSize: 12, lineHeight: 18, fontWeight: "500", flexShrink: 1 }}>
        {label}
      </Text>
      <View
        testID={indicatorId}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ flexShrink: 0, width: 14, height: 14 }}
      >
        <Icon
          name={active ? (direction === "asc" ? "ArrowUp" : "ArrowDown") : "ArrowUpDown"}
          size={14}
          color={color}
        />
      </View>
    </Pressable>
  );
}
