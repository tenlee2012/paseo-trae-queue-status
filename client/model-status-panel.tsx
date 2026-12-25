import {
  openExternalUrl,
  useRpc,
  useTabState,
  type PluginWorkspacePanelProps,
  type PluginHostProps,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getModelStatus } from "../shared/model-status.js";
import { getModelUsage } from "../shared/model-usage.js";
import { getSessionUsageDetails } from "../shared/session-usage-details.js";
import { usageForModel } from "./model-usage.js";
import { modelStatusIcon } from "./icons.js";
import { PluginAutoUpdate } from "./plugin-auto-update.js";
import { modelStatusToolbarMetrics } from "./model-status-toolbar.js";
import { SessionUsageDetails } from "./session-usage-details.js";
import { SortableTableHeader } from "./sortable-table-header.js";
import { SessionUsagePeriodSelector } from "./session-usage-controls.js";
import { selectSessionUsageDetails } from "./session-usage-state.js";
import { ModelStatusOverview } from "./model-status-overview.js";
import { observeWebDismissal } from "./web.js";
import {
  ModelLoadMeter,
  ModelStatusNote,
  QuotaMeter,
  TokenUsageCell,
} from "./model-status-metrics.js";
import {
  defaultModelStatusPanelState,
  modelStatusPanelStateSchema,
  modelSortDirection,
  selectModels,
  toggleModelSort,
  toggleSessionUsageSort,
  type ModelStatusPanelState,
} from "./model-status-state.js";

const FEEDBACK_URL = "https://github.com/tenlee2012/paseo-trae-queue-status/issues";

const MODEL_COLUMNS: { key: ModelStatusPanelState["sort"]; label: string }[] = [
  { key: "name", label: "模型" },
  { key: "load", label: "负载" },
  { key: "quota", label: "周额度剩余" },
  { key: "today", label: "今日用量" },
  { key: "week", label: "本周用量" },
];

const MODEL_FILTERS: { value: ModelStatusPanelState["filter"]; label: string }[] = [
  { value: "all", label: "全部模型" },
  { value: "busy", label: "高负载（≥100%）" },
  { value: "quota", label: "有周额度的模型" },
];

type ModelStatusActions = { openPluginSettings: () => void };

export function ModelStatusPanel(props: PluginWorkspacePanelProps & ModelStatusActions) {
  const [state, setState] = useTabState(
    props.tab,
    modelStatusPanelStateSchema,
    defaultModelStatusPanelState,
  );
  return <ModelStatusView {...props} state={state} setState={setState} />;
}

export function ModelStatusScreen(props: PluginScreenProps & ModelStatusActions) {
  const [state, setState] = useState(defaultModelStatusPanelState);
  return <ModelStatusView {...props} state={state} setState={setState} />;
}

function ModelStatusView({
  theme,
  layout,
  host,
  openPluginSettings,
  state,
  setState,
}: PluginHostProps &
  ModelStatusActions & {
    state: ModelStatusPanelState;
    setState: (state: ModelStatusPanelState) => void;
  }) {
  const toast = useToast();
  const [filterOpen, setFilterOpen] = useState(false);
  const filterContainer = useRef<View>(null);
  useEffect(() => {
    if (!filterOpen) return;
    return observeWebDismissal(
      () => setFilterOpen(false),
      () => filterContainer.current,
    );
  }, [filterOpen]);
  const readStatus = useRpc(getModelStatus);
  const readUsage = useRpc(getModelUsage);
  const readDetails = useRpc(getSessionUsageDetails);
  const isDetails = state.view === "usage-details";
  const details = useQuery({
    queryKey: ["trae-session-usage-details", host.id],
    queryFn: () => readDetails({}),
    enabled: isDetails,
    refetchInterval: isDetails ? 30_000 : false,
    staleTime: 15_000,
    retry: false,
  });
  const usage = useQuery({
    queryKey: ["trae-model-usage", host.id],
    queryFn: () => readUsage({}),
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: false,
  });
  const status = useQuery({
    queryKey: ["trae-model-status", host.id],
    queryFn: () => readStatus({}),
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: false,
  });
  const models = useMemo(
    () => selectModels(status.data?.models ?? [], state, usage.data?.snapshot),
    [status.data, state, usage.data?.snapshot],
  );
  const { colors } = theme;
  const usagePeriod = state.usagePeriod ?? "today";
  const detailSort = state.detailSort ?? "tokens";
  const detailSortDirection = state.detailSortDirection ?? "desc";
  const detailSessionCount = details.data?.snapshot
    ? new Set(
        selectSessionUsageDetails(details.data.snapshot, usagePeriod).map((row) => row.sessionId),
      ).size
    : undefined;
  const toolbar = modelStatusToolbarMetrics(layout.compact);
  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: colors.surface1 },
      content: {
        width: "100%" as const,
        maxWidth: 1600,
        alignSelf: "center" as const,
        padding: layout.compact ? 12 : 24,
        paddingBottom: layout.compact ? 32 : 48,
        gap: layout.compact ? 16 : 24,
      },
      heading: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        flexWrap: "wrap" as const,
        alignItems: layout.compact ? ("stretch" as const) : ("center" as const),
        gap: 12,
        padding: 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        borderRadius: 22,
      },
      headingIdentity: {
        flex: layout.compact ? undefined : 1,
        flexBasis: layout.compact ? undefined : 280,
        minWidth: 0,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      headingText: { flex: 1, minWidth: 0, gap: 6 },
      headingTitleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 12,
      },
      hostBadge: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 14,
        backgroundColor: colors.surface2,
        borderWidth: 1,
        borderColor: colors.border,
      },
      headingActions: {
        flexDirection: "row" as const,
        flexGrow: layout.compact ? 0 : 1,
        alignItems: "flex-start" as const,
        justifyContent: layout.compact ? ("flex-start" as const) : ("flex-end" as const),
        flexWrap: "wrap" as const,
        flexShrink: 1,
        maxWidth: "100%" as const,
        ...(layout.compact ? { width: "100%" as const } : {}),
        gap: toolbar.gap,
      },
      feedbackButton: {
        flexDirection: "row" as const,
        gap: layout.compact ? 4 : 6,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        ...(layout.compact ? { flexGrow: 1, flexBasis: 0, minWidth: 80 } : {}),
        minHeight: toolbar.height,
        paddingHorizontal: layout.compact ? 8 : toolbar.paddingHorizontal,
        paddingVertical: toolbar.paddingVertical,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: toolbar.radius,
      },
      feedbackLabel: {
        color: colors.foreground,
        fontSize: toolbar.fontSize,
        lineHeight: toolbar.lineHeight,
      },
      title: {
        color: colors.foreground,
        fontSize: 16,
        lineHeight: 22,
        fontWeight: "700" as const,
      },
      text: { color: colors.foreground, fontSize: 12, lineHeight: 18 },
      muted: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
      headingIconButton: {
        width: toolbar.height,
        height: toolbar.height,
        flexShrink: 0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: 6,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: toolbar.radius,
      },
      controls: {
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: layout.compact ? ("auto" as const) : 320,
        minWidth: 0,
        maxWidth: "100%" as const,
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 10,
        zIndex: 10,
      },
      contentCard: {
        padding: 14,
        borderRadius: 22,
        backgroundColor: colors.surface0,
        borderColor: colors.border,
        borderWidth: 1,
        gap: 12,
      },
      listToolbar: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        flexWrap: "wrap" as const,
        alignItems: layout.compact ? ("stretch" as const) : ("center" as const),
        gap: layout.compact ? 10 : 20,
        zIndex: 10,
      },
      tabs: {
        flexDirection: "row" as const,
        alignSelf: "flex-start" as const,
        maxWidth: "100%" as const,
        height: toolbar.height,
        gap: 2,
        padding: toolbar.segmentPadding,
        borderWidth: toolbar.segmentBorderWidth,
        borderColor: colors.border,
        borderRadius: toolbar.radius,
        backgroundColor: colors.surface2,
      },
      tab: {
        flexDirection: "row" as const,
        gap: 6,
        flexShrink: 1,
        minWidth: 0,
        height: toolbar.segmentHeight,
        minHeight: toolbar.segmentHeight,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: layout.compact ? 8 : 12,
        paddingVertical: 4,
        borderRadius: toolbar.segmentRadius,
      },
      tabLabel: { fontSize: 12, lineHeight: 18, flexShrink: 1 },
      tabBadge: {
        flexShrink: 0,
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 6,
        backgroundColor: colors.surface1,
      },
      search: {
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: layout.compact ? 120 : 200,
        minWidth: 0,
        maxWidth: 320,
        color: colors.foreground,
        backgroundColor: colors.surface0,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: toolbar.radius,
        paddingHorizontal: toolbar.paddingHorizontal,
        paddingVertical: toolbar.paddingVertical,
        fontSize: 12,
        lineHeight: toolbar.lineHeight,
        height: toolbar.height,
        minHeight: toolbar.height,
      },
      filter: { maxWidth: "100%" as const },
      filterButton: {
        minHeight: toolbar.height,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 6,
        paddingHorizontal: toolbar.paddingHorizontal,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: toolbar.radius,
      },
      filterLabel: { color: colors.foreground, fontSize: 12, lineHeight: 18, flexShrink: 1 },
      filterMenu: {
        position: "absolute" as const,
        right: 0,
        top: toolbar.height + 6,
        width: 210,
        maxWidth: layout.compact ? ("100%" as const) : undefined,
        padding: 6,
        gap: 2,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      },
      filterOption: {
        minHeight: layout.compact ? 44 : 36,
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        paddingHorizontal: 10,
        gap: 8,
        borderRadius: 6,
      },
      notice: {
        backgroundColor: colors.surface1,
        borderLeftWidth: 3,
        borderLeftColor: colors.statusWarning,
        padding: 12,
        gap: 4,
      },
      list: { gap: 8 },
      tableContent: { flexGrow: 1 },
      tableFrame: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        overflow: "hidden" as const,
      },
      table: layout.compact ? { width: 696 } : { flex: 1, minWidth: 940 },
      tableFooter: {
        paddingHorizontal: layout.compact ? 12 : 16,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: colors.border,
      },
      tableHeader: {
        flexDirection: "row" as const,
        backgroundColor: colors.surface1,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        borderTopWidth: 1,
        borderColor: colors.border,
      },
      nameColumn: layout.compact
        ? {
            width: 148,
            flexGrow: 0,
            flexShrink: 0,
            overflow: "hidden" as const,
            paddingHorizontal: 10,
          }
        : {
            flexGrow: 1.1,
            flexShrink: 0,
            flexBasis: 200,
            minWidth: 200,
            overflow: "hidden" as const,
            paddingHorizontal: 16,
          },
      loadColumn: layout.compact
        ? {
            width: 128,
            flexGrow: 0,
            flexShrink: 0,
            overflow: "hidden" as const,
            paddingHorizontal: 10,
          }
        : {
            flexGrow: 1.1,
            flexShrink: 0,
            flexBasis: 200,
            minWidth: 200,
            overflow: "hidden" as const,
            paddingHorizontal: 16,
          },
      metricColumn: layout.compact
        ? {
            width: 108,
            flexGrow: 0,
            flexShrink: 0,
            overflow: "hidden" as const,
            paddingHorizontal: 10,
          }
        : {
            flexGrow: 0.8,
            flexShrink: 0,
            flexBasis: 140,
            minWidth: 140,
            overflow: "hidden" as const,
            paddingHorizontal: 16,
          },
      usageColumn: layout.compact
        ? {
            width: 156,
            flexGrow: 0,
            flexShrink: 0,
            overflow: "hidden" as const,
            paddingHorizontal: 10,
          }
        : {
            flexGrow: 1.1,
            flexShrink: 0,
            flexBasis: 200,
            minWidth: 200,
            overflow: "hidden" as const,
            paddingHorizontal: 16,
          },
      cell: { paddingVertical: 12, gap: 2 },
      name: { color: colors.foreground, fontSize: 12, lineHeight: 18, fontWeight: "500" as const },
      unavailableUsage: {
        color: colors.foregroundMuted,
        fontSize: 12,
        textAlign: "right" as const,
      },
      empty: { paddingVertical: 24, gap: 8 },
      loading: { minHeight: 120 },
    }),
    [colors, layout.compact, toolbar],
  );
  const refreshError =
    status.data?.refreshError ??
    (status.isError ? "无法连接模型状态服务，请检查宿主连接后重试。" : null);
  const refreshedAt = status.data?.refreshedAt;
  const usageSnapshot = usage.data?.snapshot;
  const usageError =
    usage.data?.refreshError ?? (usage.isError ? "无法连接本机用量统计服务。" : null);
  const isRefreshing = status.isFetching || usage.isFetching || (isDetails && details.isFetching);
  const sortDirection = modelSortDirection(state);
  const currentSnapshot = isDetails ? details.data?.snapshot : usageSnapshot;
  const currentUpdatedAt = isDetails ? details.data?.snapshot?.refreshedAt : refreshedAt;
  const noteSummary = `自动刷新开启，每 30 秒更新一次${
    currentUpdatedAt != null
      ? ` · 上次更新 ${new Date(currentUpdatedAt).toLocaleTimeString("zh-CN", currentSnapshot ? { timeZone: currentSnapshot.timeZone } : undefined)}`
      : " · 等待数据更新"
  }`;

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      onScroll={() => setFilterOpen(false)}
    >
      <View style={styles.heading}>
        <View style={styles.headingIdentity}>
          <View
            style={{
              width: layout.compact ? 46 : 54,
              height: layout.compact ? 46 : 54,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 16,
              backgroundColor: colors.surface2,
            }}
          >
            <Icon icon={modelStatusIcon} size={36} color={colors.statusSuccess} />
          </View>
          <View style={styles.headingText}>
            <View style={styles.headingTitleRow}>
              <Text style={styles.title}>TraeX 模型状态</Text>
              <View style={styles.hostBadge}>
                <Text style={styles.text}>{host.label}</Text>
              </View>
            </View>
            <Text style={styles.muted}>当前宿主 · TRAE 模型与会话用量</Text>
          </View>
        </View>
        <View style={styles.headingActions} testID="trae-model-heading-actions">
          <PluginAutoUpdate theme={theme} host={host} compact={layout.compact}>
            <Pressable
              accessibilityRole="link"
              accessibilityLabel="反馈 TraeX 使用问题"
              accessibilityHint="打开 GitHub Issues"
              onPress={() => {
                void openExternalUrl(FEEDBACK_URL).catch(() => {
                  toast.error("无法打开反馈链接，请重试，或从 README 中打开。");
                });
              }}
              style={({ pressed }) => [
                styles.feedbackButton,
                { backgroundColor: pressed ? colors.surface1 : colors.surface0 },
              ]}
            >
              <Icon name="MessageCircle" size={14} color={colors.foreground} />
              <Text numberOfLines={1} style={styles.feedbackLabel}>
                问题反馈
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="插件设置"
              onPress={openPluginSettings}
              style={({ pressed }) => [
                styles.headingIconButton,
                { backgroundColor: pressed ? colors.surface1 : colors.surface0 },
              ]}
            >
              <Icon name="Settings" size={16} color={colors.foreground} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isDetails ? "刷新Token消耗明细" : "刷新模型状态"}
              accessibilityState={{ disabled: isRefreshing, busy: isRefreshing }}
              disabled={isRefreshing}
              onPress={() => {
                void status.refetch();
                void usage.refetch();
                if (isDetails) {
                  void details.refetch();
                }
              }}
              style={styles.headingIconButton}
            >
              <Icon
                name="RefreshCw"
                size={16}
                color={isRefreshing ? colors.foregroundMuted : colors.statusSuccess}
              />
            </Pressable>
          </PluginAutoUpdate>
        </View>
      </View>

      <ModelStatusOverview
        theme={theme}
        compact={layout.compact}
        models={status.data?.models}
        usage={usageSnapshot}
        modelError={refreshError}
        usageError={usageError}
        isRefreshing={status.isFetching || usage.isFetching}
      />
      <View style={styles.contentCard} testID="trae-model-content-card">
        <View style={styles.listToolbar} testID="trae-model-list-toolbar">
          <View style={styles.tabs} accessibilityRole="tablist">
            {(
              [
                { view: "models", label: "模型状态" },
                { view: "usage-details", label: "Token消耗明细" },
              ] as const
            ).map(({ view, label }) => {
              const selected = (state.view ?? "models") === view;
              const foreground = selected ? colors.statusSuccess : colors.foregroundMuted;
              return (
                <Pressable
                  key={view}
                  accessibilityRole="tab"
                  accessibilityLabel={label}
                  accessibilityState={{ selected }}
                  hitSlop={{
                    top: toolbar.segmentPadding + toolbar.segmentBorderWidth,
                    bottom: toolbar.segmentPadding + toolbar.segmentBorderWidth,
                  }}
                  onPress={() => {
                    setFilterOpen(false);
                    setState({ ...state, view });
                  }}
                  style={({ pressed }) => [
                    styles.tab,
                    {
                      backgroundColor: selected
                        ? colors.surface0
                        : pressed
                          ? colors.surface1
                          : colors.surface2,
                    },
                  ]}
                >
                  <Icon
                    name={view === "models" ? "Server" : "ChartNoAxesColumn"}
                    size={14}
                    color={foreground}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.tabLabel,
                      {
                        color: foreground,
                        fontWeight: selected ? "600" : "500",
                      },
                    ]}
                  >
                    {label}
                  </Text>
                  <View
                    style={[
                      styles.tabBadge,
                      { backgroundColor: selected ? colors.surface2 : colors.surface1 },
                    ]}
                  >
                    <Text
                      testID={`trae-tab-count-${view}`}
                      style={[styles.text, { color: foreground }]}
                    >
                      {view === "models"
                        ? (status.data?.models.length ?? "—")
                        : (detailSessionCount ?? "—")}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
          <View style={styles.controls}>
            <TextInput
              accessibilityLabel={isDetails ? "搜索模型、会话主题、ID 或目录" : "搜索模型名称或 ID"}
              placeholder={isDetails ? "搜索模型、ID 或会话…" : "搜索模型名称或 ID"}
              placeholderTextColor={colors.foregroundMuted}
              value={isDetails ? (state.detailQuery ?? "") : state.query}
              maxLength={200}
              onChangeText={(query) => {
                setFilterOpen(false);
                setState(isDetails ? { ...state, detailQuery: query } : { ...state, query });
              }}
              onFocus={() => setFilterOpen(false)}
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.search}
            />
            {isDetails ? (
              <SessionUsagePeriodSelector
                theme={theme}
                compact={layout.compact}
                period={usagePeriod}
                onPeriodChange={(period) => setState({ ...state, usagePeriod: period })}
              />
            ) : (
              <View ref={filterContainer} style={styles.filter}>
                <Pressable
                  testID="trae-model-filter"
                  accessibilityRole="button"
                  accessibilityLabel={`显示：${MODEL_FILTERS.find(({ value }) => value === state.filter)?.label}`}
                  accessibilityHint="选择全部、高负载或有周额度的模型"
                  accessibilityState={{ expanded: filterOpen }}
                  onPress={() => setFilterOpen(!filterOpen)}
                  onAccessibilityEscape={() => setFilterOpen(false)}
                  style={({ pressed }) => [
                    styles.filterButton,
                    { backgroundColor: pressed ? colors.surface1 : colors.surface0 },
                  ]}
                >
                  <Text style={styles.filterLabel}>
                    {MODEL_FILTERS.find(({ value }) => value === state.filter)?.label}
                  </Text>
                  <Icon
                    name={filterOpen ? "ChevronUp" : "ChevronDown"}
                    size={14}
                    color={colors.foregroundMuted}
                  />
                </Pressable>
                {filterOpen ? (
                  <View
                    accessibilityRole="menu"
                    accessibilityLabel="显示模型"
                    style={styles.filterMenu}
                  >
                    {MODEL_FILTERS.map(({ value, label }) => (
                      <Pressable
                        key={value}
                        accessibilityRole="menuitem"
                        accessibilityLabel={label}
                        accessibilityState={{ selected: state.filter === value }}
                        onAccessibilityEscape={() => setFilterOpen(false)}
                        onPress={() => {
                          setState({ ...state, filter: value });
                          setFilterOpen(false);
                        }}
                        style={({ pressed }) => [
                          styles.filterOption,
                          {
                            backgroundColor:
                              pressed || state.filter === value ? colors.surface1 : colors.surface0,
                          },
                        ]}
                      >
                        <Text style={styles.filterLabel}>{label}</Text>
                        {state.filter === value ? (
                          <Icon name="Check" size={14} color={colors.accent} />
                        ) : null}
                      </Pressable>
                    ))}
                  </View>
                ) : null}
              </View>
            )}
          </View>
        </View>

        <ModelStatusNote theme={theme} compact={layout.compact} summary={noteSummary}>
          <Text style={styles.muted}>
            用量按输入 + 输出统计，包含缓存；普通和 max 模式合计。顶部今日 Token
            消耗与今日费用按当前宿主全部本机 TRAE CLI 会话真实统计，不受会话过滤或页面筛选影响。
            新增为总用量减缓存输入，缓存占比按缓存输入 / 总用量计算。
          </Text>
          {isDetails ? (
            <Text style={styles.muted}>
              {`按会话、模型和工作目录统计，包含 subagent；按${detailSort === "tokens" ? " Token 总量" : "末次响应时间"}${detailSortDirection === "asc" ? "升序" : "降序"}排列。`}
              响应时间为所选时段的首次至末次响应时间，次数按去重后的响应用量记录统计。
            </Text>
          ) : (
            <Text style={styles.muted}>
              负载和周额度由 TRAE 提供；负载可能超过 100%，额度百分比不代表剩余请求数或 token 数。
            </Text>
          )}
          <Text style={styles.muted}>
            {currentSnapshot
              ? `统计时区：${currentSnapshot.timeZone} · 本周从周一 ${new Date(currentSnapshot.weekStart).toLocaleDateString("zh-CN", { timeZone: currentSnapshot.timeZone })} 00:00 起。\n用量更新：${new Date(currentSnapshot.refreshedAt).toLocaleString("zh-CN", { timeZone: currentSnapshot.timeZone })}`
              : "本周从宿主时区周一 00:00 起。"}
            {currentUpdatedAt != null
              ? `\n上次成功更新：${new Date(currentUpdatedAt).toLocaleString("zh-CN", currentSnapshot ? { timeZone: currentSnapshot.timeZone } : undefined)}`
              : ""}
          </Text>
          {!isDetails ? (
            <Text style={styles.muted}>
              费用按 Models.dev 价格估算（USD），价格缓存 24 小时；$— 表示价格或计费明细未提供。
            </Text>
          ) : null}
        </ModelStatusNote>

        {isDetails ? (
          <SessionUsageDetails
            theme={theme}
            layout={layout}
            period={usagePeriod}
            sort={detailSort}
            sortDirection={detailSortDirection}
            onSort={(key) => setState(toggleSessionUsageSort(state, key))}
            query={state.detailQuery ?? ""}
            snapshot={details.data?.snapshot ?? null}
            refreshError={
              details.data?.refreshError ??
              (details.isError ? "无法连接本机会话用量统计服务，请重试。" : null)
            }
            isPending={details.isPending}
          />
        ) : (
          <>
            {refreshError ? (
              <View style={styles.notice} accessibilityRole="alert">
                <Text style={styles.text}>
                  {refreshedAt != null
                    ? "刷新失败，以下为上次成功读取的数据。"
                    : "暂时无法读取模型状态。"}
                </Text>
                <Text style={styles.muted}>{refreshError}</Text>
              </View>
            ) : null}
            {usageError ? (
              <View style={styles.notice} accessibilityRole="alert">
                <Text style={styles.text}>
                  {usageSnapshot
                    ? "用量刷新失败，显示上次成功统计的用量。"
                    : "暂时无法统计本机用量。"}
                </Text>
                <Text style={styles.muted}>{usageError}</Text>
              </View>
            ) : null}

            {status.isPending ? (
              <View style={styles.loading}>
                <Loading />
              </View>
            ) : (
              <View style={styles.list}>
                <View style={styles.tableFrame}>
                  <ScrollView
                    horizontal
                    testID="trae-model-table-scroll"
                    contentContainerStyle={styles.tableContent}
                    keyboardShouldPersistTaps="handled"
                  >
                    <View role="table" accessibilityLabel="TraeX 模型状态" style={styles.table}>
                      <View role="row" testID="trae-model-list-header" style={styles.tableHeader}>
                        {MODEL_COLUMNS.map(({ key, label }) => {
                          const active = state.sort === key;
                          return (
                            <View
                              key={key}
                              role="columnheader"
                              style={
                                key === "name"
                                  ? styles.nameColumn
                                  : key === "load"
                                    ? styles.loadColumn
                                    : key === "today" || key === "week"
                                      ? styles.usageColumn
                                      : styles.metricColumn
                              }
                            >
                              <SortableTableHeader
                                id={`trae-model-sort-${key}`}
                                indicatorId={`trae-model-sort-indicator-${key}`}
                                label={label}
                                active={active}
                                direction={sortDirection}
                                onSort={() => setState(toggleModelSort(state, key))}
                                align={key === "today" || key === "week" ? "right" : "left"}
                                theme={theme}
                                compact={layout.compact}
                              />
                            </View>
                          );
                        })}
                      </View>
                      {models.map((model) => {
                        const load = model.loadPercent;
                        const quota = model.weeklyQuotaRemainingPercent;
                        const modelUsage = usageSnapshot
                          ? usageForModel(usageSnapshot, model)
                          : null;
                        const idle = modelUsage?.weekTokens === 0;
                        const unavailableUsage = usage.isPending ? "统计中…" : "暂不可用";
                        return (
                          <View
                            key={model.id}
                            testID={`trae-model-row-${model.id}`}
                            role="row"
                            style={styles.row}
                          >
                            <View role="rowheader" style={[styles.nameColumn, styles.cell]}>
                              <Text
                                selectable
                                numberOfLines={layout.compact ? 1 : undefined}
                                ellipsizeMode={layout.compact ? "tail" : undefined}
                                style={[
                                  styles.name,
                                  idle ? { color: colors.foregroundMuted } : null,
                                ]}
                              >
                                {model.name}
                              </Text>
                              {model.id !== model.name ? (
                                <Text
                                  selectable
                                  numberOfLines={layout.compact ? 1 : undefined}
                                  ellipsizeMode={layout.compact ? "tail" : undefined}
                                  style={styles.muted}
                                >
                                  {model.id}
                                </Text>
                              ) : null}
                            </View>
                            <View role="cell" style={[styles.loadColumn, styles.cell]}>
                              <ModelLoadMeter theme={theme} value={load} compact={layout.compact} />
                            </View>
                            <View role="cell" style={[styles.metricColumn, styles.cell]}>
                              <QuotaMeter theme={theme} value={quota} />
                            </View>
                            <View role="cell" style={[styles.usageColumn, styles.cell]}>
                              {modelUsage ? (
                                <TokenUsageCell
                                  theme={theme}
                                  tokens={modelUsage.todayTokens}
                                  cost={modelUsage.todayCost}
                                  cachedTokens={modelUsage.todayCachedTokens}
                                />
                              ) : (
                                <Text
                                  accessibilityLabel={unavailableUsage}
                                  style={styles.unavailableUsage}
                                >
                                  {unavailableUsage}
                                </Text>
                              )}
                            </View>
                            <View role="cell" style={[styles.usageColumn, styles.cell]}>
                              {modelUsage ? (
                                <TokenUsageCell
                                  theme={theme}
                                  tokens={modelUsage.weekTokens}
                                  cost={modelUsage.weekCost}
                                  cachedTokens={modelUsage.weekCachedTokens}
                                />
                              ) : (
                                <Text
                                  accessibilityLabel={unavailableUsage}
                                  style={styles.unavailableUsage}
                                >
                                  {unavailableUsage}
                                </Text>
                              )}
                            </View>
                          </View>
                        );
                      })}
                    </View>
                  </ScrollView>
                  <View style={styles.tableFooter}>
                    <Text style={styles.muted}>
                      {models.length} / {status.data?.models.length ?? 0} 个模型
                      {layout.compact ? " · 左右滑动查看完整列" : ""} · 模型名称弱化表示本周无用量 ·
                      切换模型请使用会话模型菜单
                    </Text>
                  </View>
                </View>
                {models.length === 0 && !refreshError ? (
                  <View style={styles.empty}>
                    <Text style={styles.text}>
                      {status.data?.models.length
                        ? "没有匹配的模型，请调整搜索或筛选条件。"
                        : "TRAE CLI 尚未返回模型。"}
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
          </>
        )}
      </View>
    </ScrollView>
  );
}
