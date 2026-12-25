import type { PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type {
  SessionUsageDetailsSnapshot,
  UsageDetailPeriod,
} from "../shared/session-usage-details.js";
import { formatTokens } from "./model-usage.js";
import { TokenShareCell } from "./model-status-metrics.js";
import { SortableTableHeader } from "./sortable-table-header.js";
import type { SortDirection } from "./table-sort.js";
import { webTooltipProps } from "./web.js";
import {
  groupSessionUsageDetails,
  selectSessionUsageDetails,
  usageDetailPeriods,
  type SessionUsageSortKey,
} from "./session-usage-state.js";

const treeIndent = 24;

function SessionUsageTreeLines({
  depth,
  ancestorContinues,
  isFirstDetail,
  isLastSibling,
  color,
}: {
  depth: number;
  ancestorContinues: boolean[];
  isFirstDetail: boolean;
  isLastSibling: boolean;
  color: string;
}) {
  const line = {
    position: "absolute" as const,
    borderLeftWidth: 1.5,
    borderColor: color,
  };
  const branchLeft = 22 + (depth - 1) * treeIndent;
  return (
    <View
      testID="trae-session-tree-lines"
      aria-hidden
      pointerEvents="none"
      style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
    >
      {ancestorContinues.map((continues, level) =>
        continues ? (
          <View
            key={level}
            testID="trae-session-tree-ancestor"
            style={[line, { left: 22 + level * treeIndent, top: -1, bottom: 0 }]}
          />
        ) : null,
      )}
      {isFirstDetail ? (
        <View
          testID="trae-session-tree-branch"
          style={[
            line,
            {
              left: branchLeft,
              top: -1,
              bottom: "50%",
              width: 8,
              borderBottomWidth: 1.5,
              borderBottomLeftRadius: isLastSibling ? 6 : 0,
            },
          ]}
        />
      ) : null}
      {!isLastSibling ? (
        <View
          testID="trae-session-tree-continuation"
          style={[line, { left: branchLeft, top: isFirstDetail ? "50%" : -1, bottom: 0 }]}
        />
      ) : null}
    </View>
  );
}

export function SessionUsageDetails({
  theme,
  layout,
  period,
  sort,
  sortDirection,
  onSort,
  query = "",
  snapshot,
  refreshError,
  isPending,
}: Pick<PluginHostProps, "theme" | "layout"> & {
  period: UsageDetailPeriod;
  sort: SessionUsageSortKey;
  sortDirection: SortDirection;
  onSort: (key: SessionUsageSortKey) => void;
  query?: string;
  snapshot: SessionUsageDetailsSnapshot | null;
  refreshError: string | null;
  isPending: boolean;
}) {
  const toast = useToast();
  const { colors } = theme;
  const responseTimeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat("zh-CN", {
        timeZone: snapshot?.timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }),
    [snapshot?.timeZone],
  );
  const selectedPeriod = usageDetailPeriods[period];
  const periodRows = useMemo(() => selectSessionUsageDetails(snapshot, period), [snapshot, period]);
  const rows = useMemo(
    () => selectSessionUsageDetails(snapshot, period, query),
    [snapshot, period, query],
  );
  const groupedRows = useMemo(
    () => groupSessionUsageDetails(rows, period, sort, sortDirection),
    [rows, period, sort, sortDirection],
  );
  const { total, mainSessions, subagents } = useMemo(() => {
    const mainSessionIds = new Set<string>();
    const subagentIds = new Set<string>();
    let periodTokens = 0;
    for (const row of periodRows) {
      periodTokens += row[selectedPeriod.tokens];
      (row.isSubagent ? subagentIds : mainSessionIds).add(row.sessionId);
    }
    return { total: periodTokens, mainSessions: mainSessionIds.size, subagents: subagentIds.size };
  }, [periodRows, selectedPeriod]);
  const styles = {
    content: { gap: 12 },
    summary: {
      flexDirection: layout.compact ? ("column" as const) : ("row" as const),
      justifyContent: "space-between" as const,
      alignItems: layout.compact ? ("stretch" as const) : ("center" as const),
      gap: 12,
    },
    summaryNumbers: { flex: 1, minWidth: 0, gap: 4 },
    text: { color: colors.foreground, fontSize: 12, lineHeight: 18 },
    total: {
      color: colors.foreground,
      fontSize: 16,
      lineHeight: 22,
      fontWeight: "600" as const,
      fontVariant: ["tabular-nums" as const],
    },
    muted: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
    monospace: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: 12 },
    numeric: { fontVariant: ["tabular-nums" as const] },
    responseTime: { fontSize: 12, lineHeight: 18 },
    notice: {
      backgroundColor: colors.surface1,
      borderLeftWidth: 3,
      borderLeftColor: colors.statusWarning,
      padding: 12,
      gap: 4,
    },
    scrollContent: { flexGrow: 1 },
    table: {
      flex: 1,
      minWidth: 1080,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      backgroundColor: colors.surface0,
      overflow: "hidden" as const,
    },
    header: { flexDirection: "row" as const, backgroundColor: colors.surface1 },
    headerCell: {
      minHeight: layout.compact ? 44 : 40,
      paddingHorizontal: 12,
      paddingVertical: 0,
      justifyContent: "center" as const,
    },
    row: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      borderTopWidth: 1,
      borderColor: colors.border,
    },
    cell: { paddingHorizontal: 12, paddingVertical: layout.compact ? 12 : 10, gap: 4 },
    titleColumn: {
      width: 190,
      flexGrow: 1,
      flexShrink: 1,
      alignSelf: "stretch" as const,
      justifyContent: "center" as const,
    },
    subagentTitle: { paddingLeft: 24 },
    idColumn: { width: 220 },
    modelColumn: { width: 125 },
    cwdColumn: { width: 155, flexGrow: 1, flexShrink: 1 },
    tokenColumn: { width: 135, alignItems: "flex-end" as const },
    responseTimeColumn: { width: 180 },
    responseCountColumn: { width: 75, alignItems: "flex-end" as const },
    link: { minHeight: layout.compact ? 44 : 36, justifyContent: "center" as const },
    badge: {
      alignSelf: "flex-start" as const,
      backgroundColor: colors.surface1,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
    },
    empty: { paddingVertical: 24 },
    loading: { minHeight: 120 },
  };

  return (
    <View style={styles.content}>
      <View style={styles.summary} testID="trae-session-usage-summary">
        <View style={styles.summaryNumbers}>
          <Text
            style={styles.total}
            accessibilityLabel={
              snapshot
                ? `${selectedPeriod.label}Token总量：${total.toLocaleString("en-US")} tokens`
                : `${selectedPeriod.label}Token总量：未获取`
            }
          >
            {`${selectedPeriod.label} Token 总量 · ${snapshot ? formatTokens(total) : "—"}`}
          </Text>
          <Text style={styles.muted}>
            {snapshot
              ? `${query.trim() ? `匹配 ${rows.length} / ${periodRows.length} 条明细` : `${periodRows.length} 条明细`} · ${mainSessions + subagents} 个会话（${mainSessions} 个主会话 + ${subagents} 个 subagent）`
              : `${selectedPeriod.label}Token总量`}
          </Text>
          {snapshot ? (
            <Text style={styles.muted}>
              {`${selectedPeriod.label}起始：${new Date(snapshot[selectedPeriod.start]).toLocaleString("zh-CN", { timeZone: snapshot.timeZone })} · ${snapshot.timeZone}`}
            </Text>
          ) : null}
        </View>
      </View>
      {refreshError ? (
        <View style={styles.notice} accessibilityRole="alert">
          <Text style={styles.text}>
            {snapshot
              ? "明细读取遇到问题，以下为已获取的数据。"
              : "暂时无法统计会话Token消耗明细。"}
          </Text>
          <Text style={styles.muted}>{refreshError}</Text>
        </View>
      ) : null}
      {isPending && !snapshot ? (
        <View style={styles.loading}>
          <Loading />
        </View>
      ) : rows.length > 0 ? (
        <ScrollView
          horizontal
          testID="trae-session-usage-table-scroll"
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <View role="table" accessibilityLabel="Token消耗明细" style={styles.table}>
            <View role="row" style={styles.header}>
              {[
                { label: "会话主题", column: styles.titleColumn },
                { label: "模型", column: styles.modelColumn },
                { label: "会话ID", column: styles.idColumn },
                { label: "工作目录", column: styles.cwdColumn },
                { label: "Token总量", column: styles.tokenColumn, sortKey: "tokens" as const },
                { label: "响应时间", column: styles.responseTimeColumn, sortKey: "time" as const },
                { label: "响应次数", column: styles.responseCountColumn },
              ].map(({ label, column, sortKey }) => (
                <View
                  key={label}
                  role="columnheader"
                  accessibilityLabel={label}
                  style={[column, styles.headerCell]}
                >
                  {sortKey ? (
                    <SortableTableHeader
                      id={`trae-session-sort-${sortKey}`}
                      indicatorId={`trae-session-sort-indicator-${sortKey}`}
                      label={label}
                      active={sort === sortKey}
                      direction={sortDirection}
                      onSort={() => onSort(sortKey)}
                      align={sortKey === "tokens" ? "right" : "left"}
                      theme={theme}
                      compact={layout.compact}
                      tooltip={`按会话组${sortKey === "tokens" ? " Token 总量" : "末次响应时间"}排序，子会话随父会话展示`}
                    />
                  ) : (
                    <Text
                      {...webTooltipProps(label)}
                      style={[styles.muted, label === "响应次数" ? { textAlign: "right" } : null]}
                    >
                      {label}
                    </Text>
                  )}
                </View>
              ))}
            </View>
            {groupedRows.map(({ row, depth, ancestorContinues, isFirstDetail, isLastSibling }) => {
              const tokens = row[selectedPeriod.tokens];
              const responses = row.responses[period];
              return (
                <View
                  key={JSON.stringify([row.sessionId, row.model, row.cwd])}
                  role="row"
                  testID="trae-session-usage-row"
                  style={styles.row}
                >
                  <View
                    role="rowheader"
                    accessibilityLabel="会话主题"
                    style={[
                      styles.titleColumn,
                      styles.cell,
                      depth > 0 && styles.subagentTitle,
                      depth > 0 && { paddingLeft: 12 + depth * treeIndent },
                    ]}
                  >
                    {depth > 0 ? (
                      <SessionUsageTreeLines
                        depth={depth}
                        ancestorContinues={ancestorContinues}
                        isFirstDetail={isFirstDetail}
                        isLastSibling={isLastSibling}
                        color={colors.foregroundMuted}
                      />
                    ) : null}
                    <Text
                      selectable
                      numberOfLines={2}
                      {...webTooltipProps(row.title ?? "未提供")}
                      accessibilityLabel={row.title ?? "未提供"}
                      style={styles.text}
                    >
                      {row.title ?? "未提供"}
                    </Text>
                    {row.isSubagent ? (
                      <View style={styles.badge}>
                        <Text style={styles.muted}>subagent</Text>
                      </View>
                    ) : null}
                  </View>
                  <View
                    role="cell"
                    accessibilityLabel="模型"
                    style={[styles.modelColumn, styles.cell]}
                  >
                    <Text selectable {...webTooltipProps(row.model)} style={styles.text}>
                      {row.model}
                    </Text>
                  </View>
                  <View
                    role="cell"
                    accessibilityLabel="会话ID"
                    style={[styles.idColumn, styles.cell]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`复制会话 ID ${row.sessionId}`}
                      {...webTooltipProps(row.sessionId)}
                      onPress={() => {
                        void copyText(row.sessionId).catch(() => {
                          toast.error("无法复制会话 ID，请重试。");
                        });
                      }}
                      style={styles.link}
                    >
                      <Text
                        selectable
                        {...webTooltipProps(row.sessionId)}
                        style={[styles.text, styles.monospace]}
                      >
                        {row.sessionId}
                      </Text>
                    </Pressable>
                  </View>
                  <View
                    role="cell"
                    accessibilityLabel="工作目录"
                    style={[styles.cwdColumn, styles.cell]}
                  >
                    {row.cwd !== null ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`复制工作目录 ${row.cwd}`}
                        {...webTooltipProps(row.cwd)}
                        onPress={() => {
                          void copyText(row.cwd!).catch(() => {
                            toast.error("无法复制工作目录，请重试。");
                          });
                        }}
                        style={styles.link}
                      >
                        <Text
                          numberOfLines={1}
                          ellipsizeMode="middle"
                          accessibilityLabel={row.cwd}
                          {...webTooltipProps(row.cwd)}
                          style={[styles.text, styles.monospace]}
                        >
                          {`.../${row.cwd.replace(/\/+$/, "").split("/").pop() ?? ""}`}
                        </Text>
                      </Pressable>
                    ) : (
                      <Text style={[styles.text, styles.monospace]}>未提供</Text>
                    )}
                  </View>
                  <View
                    role="cell"
                    accessibilityLabel="Token总量"
                    style={[styles.tokenColumn, styles.cell]}
                  >
                    <TokenShareCell theme={theme} tokens={tokens} total={total} />
                  </View>
                  <View
                    role="cell"
                    accessibilityLabel="响应时间"
                    style={[styles.responseTimeColumn, styles.cell]}
                  >
                    <Text selectable style={[styles.text, styles.numeric, styles.responseTime]}>
                      {responses.firstAt !== null && responses.lastAt !== null
                        ? `${responseTimeFormatter.format(responses.firstAt)}\n至 ${responseTimeFormatter.format(responses.lastAt)}`
                        : "未提供"}
                    </Text>
                  </View>
                  <View
                    role="cell"
                    accessibilityLabel="响应次数"
                    style={[styles.responseCountColumn, styles.cell]}
                  >
                    <Text selectable style={[styles.text, styles.numeric]}>
                      {responses.count.toLocaleString("en-US")}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        </ScrollView>
      ) : !refreshError || snapshot ? (
        <View style={styles.empty}>
          <Text style={styles.text}>
            {query.trim() && periodRows.length > 0
              ? "没有匹配的会话，请调整搜索条件。"
              : `${selectedPeriod.label}暂无Token消耗明细。`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
