import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelStatusPanel, ModelStatusScreen } from "./model-status-panel.js";
import { ModelStatusNote } from "./model-status-metrics.js";
import { SortableTableHeader } from "./sortable-table-header.js";
import type { ModelStatus } from "../shared/model-status.js";
import { contrast, darkTheme, lightTheme, styleOf, themeCases } from "./__tests__/themes.js";

const mock = vi.hoisted(() => {
  // Query timers are disabled in Node's server mode. Simulate a client runtime
  // before Query is imported so polling tests exercise its actual scheduler.
  vi.stubGlobal("window", {});
  return {
    status: vi.fn(),
    usage: vi.fn(),
    details: vi.fn(),
    update: vi.fn(),
    dismiss: vi.fn(),
    stopDismissal: vi.fn(),
    savedState: null as unknown,
  };
});
vi.mock("./web.js", async (original) => ({
  ...(await original<typeof import("./web.js")>()),
  observeWebDismissal: mock.dismiss,
}));
vi.mock("@getpaseo/plugin/client", async () => {
  const React = await import("react");
  return {
    useRpc: (contract: { name: string }) =>
      contract.name === "models.status"
        ? mock.status
        : contract.name === "plugin-update.status"
          ? mock.update
          : contract.name === "sessions.usage-details"
            ? mock.details
            : mock.usage,
    useTabState: (_tab: unknown, _schema: unknown, initial: unknown) => {
      const [state, setState] = React.useState(mock.savedState ?? initial);
      return [
        state,
        (next: unknown) => {
          mock.savedState = next;
          setState(next);
        },
      ];
    },
    useSettings: () => ({ status: "ready", values: { enabled: false }, saving: false }),
    openExternalUrl: vi.fn(),
  };
});
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { OS: "web" },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Loading: "Loading",
  ScrollView: "ScrollView",
  SettingsCard: "SettingsCard",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  TextInput: "TextInput",
  useToast: () => ({ error: vi.fn() }),
}));

const data = (): {
  models: ModelStatus[];
  refreshedAt: number;
  refreshError: null;
} => ({
  models: [
    {
      id: "alpha",
      name: "Alpha",
      loadPercent: 20,
      weeklyQuotaApplies: true,
      weeklyQuotaRemainingPercent: 40,
    },
    {
      id: "empty",
      name: "Empty",
      loadPercent: 80,
      weeklyQuotaApplies: true,
      weeklyQuotaRemainingPercent: 0,
    },
    {
      id: "unknown",
      name: "Unknown",
      loadPercent: null,
      weeklyQuotaApplies: false,
      weeklyQuotaRemainingPercent: null,
    },
  ],
  refreshedAt: 1000,
  refreshError: null,
});
const props = {
  workspaceId: "test-workspace",
  host: { id: "test-host", label: "Test host" },
  layout: { compact: false, platform: "web" },
  tab: {},
  openPluginSettings: vi.fn(),
  theme: {
    colors: {
      foreground: "black",
      foregroundMuted: "gray",
      surface0: "white",
      surface1: "white",
      accent: "green",
      border: "gray",
      statusDanger: "red",
      statusWarning: "orange",
      statusSuccess: "green",
    },
  },
} as unknown as PluginWorkspacePanelProps & {
  openPluginSettings: ReturnType<typeof vi.fn<() => void>>;
};
let tree: ReactTestRenderer;
let cache: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {});
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.status.mockReset().mockResolvedValue(data());
  mock.usage.mockReset().mockResolvedValue({ snapshot: null, refreshError: null });
  mock.update.mockReset().mockResolvedValue({ supported: false, phase: "disabled" });
  mock.details.mockReset().mockResolvedValue({ snapshot: null, refreshError: null });
  props.openPluginSettings.mockClear();
  mock.savedState = null;
  mock.stopDismissal.mockReset();
  mock.dismiss.mockReset().mockImplementation(() => mock.stopDismissal);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  cache.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function render(compact = false, theme = props.theme) {
  await act(async () => {
    tree = create(
      <QueryClientProvider client={cache}>
        <ModelStatusPanel {...props} theme={theme} layout={{ ...props.layout, compact }} />
      </QueryClientProvider>,
    );
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
const row = (id: string) => tree.root.findByProps({ testID: `trae-model-row-${id}` });
const rowIds = () =>
  tree.root
    .findAllByProps({ role: "row" })
    .map((node) => node.props.testID)
    .filter((id) => id !== "trae-model-list-header");
const filterControl = () => tree.root.findByProps({ testID: "trae-model-filter" });
async function chooseFilter(label: string) {
  await act(async () => filterControl().props.onPress());
  expect(filterControl().props.accessibilityState.expanded).toBe(true);
  await act(async () =>
    tree.root
      .findByProps({ accessibilityRole: "menuitem", accessibilityLabel: label })
      .props.onPress(),
  );
  expect(filterControl().props.accessibilityState.expanded).toBe(false);
}
const usageData = () => ({
  snapshot: {
    models: [
      {
        model: "alpha",
        todayTokens: 100,
        weekTokens: 200,
        todayCost: 1,
        weekCost: 2,
        todayCachedTokens: 80,
        weekCachedTokens: 160,
      },
    ],
    todayStart: Date.UTC(2026, 10, 20),
    weekStart: Date.UTC(2026, 10, 16),
    timeZone: "UTC",
    refreshedAt: Date.UTC(2026, 10, 20, 11),
  },
  refreshError: null as string | null,
});

const detailsData = () => ({
  snapshot: {
    sessions: [
      {
        sessionId: "session",
        parentSessionId: null as string | null,
        title: "分析模型",
        model: "alpha",
        cwd: "/work",
        isSubagent: false,
        todayTokens: 1001,
        yesterdayTokens: 2002,
        weekTokens: 3003,
        responses: {
          today: {
            count: 1,
            firstAt: Date.UTC(2026, 10, 20, 9),
            lastAt: Date.UTC(2026, 10, 20, 9),
          },
          yesterday: {
            count: 2,
            firstAt: Date.UTC(2026, 10, 19, 9),
            lastAt: Date.UTC(2026, 10, 19, 10),
          },
          week: { count: 3, firstAt: Date.UTC(2026, 10, 19, 9), lastAt: Date.UTC(2026, 10, 20, 9) },
        },
      },
    ],
    todayStart: Date.UTC(2026, 10, 20),
    yesterdayStart: Date.UTC(2026, 10, 19),
    weekStart: Date.UTC(2026, 10, 16),
    timeZone: "UTC",
    refreshedAt: Date.UTC(2026, 10, 20, 12),
  },
  refreshError: null,
});
async function pressTab(label: string) {
  await act(async () => {
    tree.root.findByProps({ accessibilityRole: "tab", accessibilityLabel: label }).props.onPress();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}
async function pressRefresh(label: string) {
  await act(async () => {
    tree.root.findByProps({ accessibilityLabel: label }).props.onPress();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

function expectTabs(selectedLabel: string, theme: typeof props.theme, compact: boolean) {
  const group = tree.root.findByProps({ accessibilityRole: "tablist" });
  const tabs = group.findAllByProps({ accessibilityRole: "tab" });
  expect(tabs.map((tab) => tab.props.accessibilityLabel)).toEqual(["模型状态", "Token消耗明细"]);
  expect(tabs.filter((tab) => tab.props.accessibilityState.selected)).toHaveLength(1);
  expect(styleOf(group.props.style)).toMatchObject({
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
  });
  for (const tab of tabs) {
    const selected = tab.props.accessibilityLabel === selectedLabel;
    const foreground = selected ? theme.colors.statusSuccess : theme.colors.foregroundMuted;
    const background = selected ? theme.colors.surface0 : theme.colors.surface2;
    const tabStyle = styleOf(tab.props.style({ pressed: false }));
    expect(tab.props.accessibilityState.selected).toBe(selected);
    expect(tabStyle.backgroundColor).toBe(background);
    const icon = tab.findByType(Icon);
    expect(icon.props.name).toBe(
      tab.props.accessibilityLabel === "模型状态" ? "Server" : "ChartNoAxesColumn",
    );
    expect(icon.props.color).toBe(foreground);
    expect(contrast(icon.props.color, background)).toBeGreaterThanOrEqual(3);
    const [label, count] = tab.findAllByType(Text);
    expect(styleOf(label.props.style)).toMatchObject({
      color: foreground,
      fontSize: 12,
      lineHeight: 18,
    });
    const badgeBackground = styleOf(count.parent!.props.style).backgroundColor;
    expect(badgeBackground).toBe(selected ? theme.colors.surface2 : theme.colors.surface1);
    expect(styleOf(count.props.style).color).toBe(foreground);
    expect(contrast(foreground, badgeBackground as string)).toBeGreaterThanOrEqual(4.5);
    if (compact)
      expect(
        Number(tabStyle.minHeight) + tab.props.hitSlop.top + tab.props.hitSlop.bottom,
      ).toBeGreaterThanOrEqual(44);
  }
}

describe("model and session usage tabs", () => {
  it.each(themeCases)(
    "keeps shared controls aligned and unique session badges across tab switches in $name",
    async ({ theme, compact }) => {
      const result = detailsData();
      const original = result.snapshot.sessions[0];
      result.snapshot.sessions.push(
        { ...original, model: "beta" },
        {
          ...original,
          sessionId: "child",
          parentSessionId: "session",
          model: "beta",
          title: "子任务",
          isSubagent: true,
        },
        { ...original, sessionId: "yesterday-only", todayTokens: 0 },
      );
      mock.details.mockResolvedValue(result);
      mock.usage.mockResolvedValue({
        snapshot: {
          models: [
            {
              model: "alpha",
              todayTokens: 3000,
              weekTokens: 9000,
              todayCost: 1,
              weekCost: 3,
              todayCachedTokens: 2000,
            },
          ],
          todayStart: 0,
          weekStart: 0,
          timeZone: "UTC",
          refreshedAt: 1000,
        },
        refreshError: null,
      });
      await render(compact, theme);
      expectTabs("模型状态", theme, compact);
      const expectControls = () => {
        const toolbar = tree.root.findByProps({ testID: "trae-model-list-toolbar" });
        const search = toolbar.findByType(TextInput);
        expect(styleOf(toolbar.props.style).flexWrap).toBe("wrap");
        expect(styleOf(search.parent!.props.style)).toMatchObject({
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
          maxWidth: "100%",
          flexWrap: "wrap",
          justifyContent: "flex-end",
        });
        expect(styleOf(search.props.style)).toMatchObject({
          minWidth: 0,
          maxWidth: 320,
          flexShrink: 1,
          fontSize: 12,
        });
        const inputStyle = styleOf(search.props.style);
        const tabs = toolbar.findByProps({ accessibilityRole: "tablist" });
        expect(styleOf(tabs.props.style)).toMatchObject({
          height: inputStyle.height,
          borderRadius: inputStyle.borderRadius,
        });
        for (const periods of toolbar.findAllByProps({ accessibilityRole: "radiogroup" }))
          expect(styleOf(periods.props.style)).toMatchObject({
            height: inputStyle.height,
            borderRadius: inputStyle.borderRadius,
          });
        if (!compact) expect(styleOf(search.parent!.props.style).flexBasis).toBe(320);
        if (compact) expect(styleOf(search.props.style).minHeight).toBeGreaterThanOrEqual(44);
      };
      expectControls();
      expect(tree.root.findByProps({ testID: "trae-tab-count-models" }).props.children).toBe(3);
      expect(tree.root.findByProps({ testID: "trae-tab-count-usage-details" }).props.children).toBe(
        "—",
      );
      await act(async () => tree.root.findByType(TextInput).props.onChangeText("empty"));
      await chooseFilter("有周额度的模型");
      expect(tree.root.findByProps({ testID: "trae-tab-count-models" }).props.children).toBe(3);
      expectControls();
      await pressTab("Token消耗明细");
      expectTabs("Token消耗明细", theme, compact);
      expectControls();
      const toolbar = tree.root.findByProps({ testID: "trae-model-list-toolbar" });
      expect(toolbar.findAllByType(TextInput)).toHaveLength(1);
      expect(toolbar.findAllByProps({ accessibilityRole: "radiogroup" })).toHaveLength(1);
      expect(tree.root.findByProps({ testID: "trae-tab-count-usage-details" }).props.children).toBe(
        2,
      );
      await act(async () => tree.root.findByType(TextInput).props.onChangeText("beta"));
      expect(tree.root.findAllByProps({ testID: "trae-session-usage-row" })).toHaveLength(2);
      expect(tree.root.findByProps({ accessibilityLabel: "今日总量 3,000 tokens" })).toBeDefined();
      await act(async () => tree.root.findByType(TextInput).props.onChangeText("missing"));
      expect(tree.root.findAllByProps({ testID: "trae-session-usage-row" })).toHaveLength(0);
      expect(tree.root.findByProps({ testID: "trae-tab-count-usage-details" }).props.children).toBe(
        2,
      );
      await act(async () => tree.root.findByProps({ accessibilityLabel: "昨日" }).props.onPress());
      expect(tree.root.findByProps({ testID: "trae-tab-count-usage-details" }).props.children).toBe(
        3,
      );
      expect(tree.root.findAllByProps({ testID: "trae-session-usage-row" })).toHaveLength(0);
      await pressTab("模型状态");
      expectTabs("模型状态", theme, compact);
      expectControls();
      expect(tree.root.findByType(TextInput).props.value).toBe("empty");
      await pressTab("Token消耗明细");
      expectTabs("Token消耗明细", theme, compact);
      expect(tree.root.findByType(TextInput).props.value).toBe("missing");
    },
  );

  it("preserves model search, filtering and sorting across tab and period switches", async () => {
    mock.details.mockResolvedValue(detailsData());
    await render(true, darkTheme);
    expect(mock.details).not.toHaveBeenCalled();
    await act(async () => tree.root.findByType(TextInput).props.onChangeText("empty"));
    await chooseFilter("有周额度的模型");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-model-sort-week" }).props.onPress(),
    );
    await pressTab("Token消耗明细");
    expect(mock.details).toHaveBeenCalledWith({});
    expect(tree.root.findAllByType(TextInput)).toHaveLength(1);
    expect(tree.root.findByType(TextInput).props.value).toBe("");
    expect(
      tree.root.findByProps({ accessibilityLabel: "今日" }).props.accessibilityState.checked,
    ).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain("1K");
    await act(async () => tree.root.findByProps({ accessibilityLabel: "昨日" }).props.onPress());
    expect(JSON.stringify(tree.toJSON())).toContain("2K");
    expect(mock.details).toHaveBeenCalledTimes(1);
    await pressTab("模型状态");
    expect(tree.root.findByType(TextInput).props.value).toBe("empty");
    expect(filterControl().props.accessibilityLabel).toBe("显示：有周额度的模型");
    expect(
      tree.root.findByProps({ testID: "trae-model-sort-week" }).props.accessibilityLabel,
    ).toContain("当前降序");
    expect(tree.root.findAllByProps({ role: "row" }).map((node) => node.props.testID)).toEqual([
      "trae-model-list-header",
      "trae-model-row-empty",
    ]);
    await pressTab("Token消耗明细");
    expect(
      tree.root.findByProps({ accessibilityLabel: "昨日" }).props.accessibilityState.checked,
    ).toBe(true);
    for (const tab of tree.root.findAllByProps({ accessibilityRole: "tab" })) {
      expect(
        Number(styleOf(tab.props.style({ pressed: false })).minHeight) +
          tab.props.hitSlop.top +
          tab.props.hitSlop.bottom,
      ).toBe(44);
    }
  });

  it("restores a persisted details tab and period and defaults legacy tabs to models", async () => {
    mock.savedState = {
      query: "alpha",
      filter: "all",
      sort: "load",
      view: "usage-details",
      usagePeriod: "week",
    };
    mock.details.mockResolvedValue(detailsData());
    await render();
    expect(
      tree.root.findByProps({ accessibilityLabel: "本周" }).props.accessibilityState.checked,
    ).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain("3K");
    expect(
      tree.root.findByProps({ testID: "trae-session-sort-tokens" }).props.accessibilityLabel,
    ).toBe("Token总量，当前降序");
    expect(
      tree.root.findByProps({ testID: "trae-session-sort-time" }).props.accessibilityLabel,
    ).toBe("响应时间，未排序");
    await pressTab("模型状态");
    expect(tree.root.findByType(TextInput).props.value).toBe("alpha");
  });

  it("keeps detail sorting independent through tab switches and panel reopening", async () => {
    mock.details.mockResolvedValue(detailsData());
    await render();
    await act(async () => tree.root.findByType(TextInput).props.onChangeText("alpha"));
    await chooseFilter("有周额度的模型");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-model-sort-week" }).props.onPress(),
    );
    await pressTab("Token消耗明细");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-session-sort-time" }).props.onPress(),
    );
    await act(async () =>
      tree.root.findByProps({ testID: "trae-session-sort-time" }).props.onPress(),
    );
    await act(async () => tree.root.findByType(TextInput).props.onChangeText("分析"));
    await act(async () => tree.root.findByProps({ accessibilityLabel: "昨日" }).props.onPress());
    expect(mock.savedState).toMatchObject({
      query: "alpha",
      filter: "quota",
      sort: "week",
      sortDirection: "desc",
      detailSort: "time",
      detailSortDirection: "asc",
      detailQuery: "分析",
      usagePeriod: "yesterday",
    });
    await pressTab("模型状态");
    expect(
      tree.root.findByProps({ testID: "trae-model-sort-week" }).props.accessibilityLabel,
    ).toContain("当前降序");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-model-sort-week" }).props.onPress(),
    );
    await pressTab("Token消耗明细");
    expect(
      tree.root.findByProps({ testID: "trae-session-sort-time" }).props.accessibilityLabel,
    ).toBe("响应时间，当前升序");
    await act(async () => tree.unmount());
    await render();
    expect(
      tree.root.findByProps({ testID: "trae-session-sort-time" }).props.accessibilityLabel,
    ).toBe("响应时间，当前升序");
    expect(tree.root.findByType(TextInput).props.value).toBe("分析");
    expect(
      tree.root.findByProps({ accessibilityLabel: "昨日" }).props.accessibilityState.checked,
    ).toBe(true);
    await pressTab("模型状态");
    expect(tree.root.findByType(TextInput).props.value).toBe("alpha");
    expect(filterControl().props.accessibilityLabel).toBe("显示：有周额度的模型");
    expect(
      tree.root.findByProps({ testID: "trae-model-sort-week" }).props.accessibilityLabel,
    ).toContain("当前升序");
  });

  it("updates the statistics note with the sort direction and keeps each tooltip about its column", async () => {
    mock.details.mockResolvedValue(detailsData());
    await render();
    await pressTab("Token消耗明细");
    await act(async () =>
      tree.root.findByProps({ accessibilityLabel: "统计口径" }).props.onPress(),
    );
    const noteText = () =>
      tree.root
        .findByType(ModelStatusNote)
        .findAllByType(Text)
        .map((node) => node.props.children)
        .flat(Infinity)
        .join("");
    expect(noteText()).toContain("按 Token 总量降序排列");
    expect(tree.root.findByProps({ testID: "trae-session-sort-time" }).props.title).toBe(
      "按会话组末次响应时间排序，子会话随父会话展示",
    );
    await act(async () =>
      tree.root.findByProps({ testID: "trae-session-sort-tokens" }).props.onPress(),
    );
    expect(noteText()).toContain("按 Token 总量升序排列");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-session-sort-time" }).props.onPress(),
    );
    expect(noteText()).toContain("按末次响应时间降序排列");
    expect(noteText()).not.toContain("按 Token 总量降序排列");
    expect(tree.root.findByProps({ testID: "trae-session-sort-time" }).props.title).toBe(
      "按会话组末次响应时间排序，子会话随父会话展示",
    );
    await act(async () =>
      tree.root.findByProps({ testID: "trae-session-sort-time" }).props.onPress(),
    );
    expect(noteText()).toContain("按末次响应时间升序排列");
    expect(tree.root.findByProps({ testID: "trae-session-sort-tokens" }).props.title).toContain(
      "Token 总量排序",
    );
    expect(noteText()).toContain("次数按去重后的响应用量记录统计");
  });

  it.each(themeCases)(
    "shares model and detail header styling in $name",
    async ({ theme, compact }) => {
      mock.details.mockResolvedValue(detailsData());
      await render(compact, theme);
      const expectHeader = (
        id: string,
        indicatorId: string,
        label: string,
        active: boolean,
        direction: "asc" | "desc",
        align: "left" | "right",
      ) => {
        const button = tree.root.findByProps({ testID: id });
        expect(button.type).toBe(Pressable);
        expect(tree.root.findAllByProps({ testID: id })).toHaveLength(1);
        const color = active ? theme.colors.foreground : theme.colors.foregroundMuted;
        expect(button.props.accessibilityRole).toBe("button");
        expect(button.props.accessibilityHint).toBe("点击按此列排序，再次点击切换升序或降序");
        expect(styleOf(button.props.style)).toMatchObject({
          minHeight: compact ? 44 : 40,
          flexDirection: "row",
          alignItems: "center",
          alignSelf: "stretch",
          justifyContent: align === "right" ? "flex-end" : "flex-start",
          gap: 6,
        });
        expect(button.findByType(Text).props.children).toBe(label);
        expect(styleOf(button.findByType(Text).props.style)).toMatchObject({
          color,
          fontSize: 12,
          lineHeight: 18,
          fontWeight: "500",
          flexShrink: 1,
        });
        const indicator = button.findByProps({ testID: indicatorId });
        expect(tree.root.findAllByProps({ testID: indicatorId })).toHaveLength(1);
        expect(indicator.props).toMatchObject({
          accessibilityElementsHidden: true,
          importantForAccessibility: "no-hide-descendants",
        });
        expect(styleOf(indicator.props.style)).toEqual({ flexShrink: 0, width: 14, height: 14 });
        expect(indicator.findByType(Icon).props).toMatchObject({
          name: active ? (direction === "asc" ? "ArrowUp" : "ArrowDown") : "ArrowUpDown",
          size: 14,
          color,
        });
        return {
          button: styleOf(button.props.style),
          label: styleOf(button.findByType(Text).props.style),
          indicator: styleOf(indicator.props.style),
        };
      };
      expect(tree.root.findAllByType(SortableTableHeader)).toHaveLength(5);
      for (const shared of tree.root.findAllByType(SortableTableHeader))
        expect(shared.props.testID).toBeUndefined();
      const numericInactive = expectHeader(
        "trae-model-sort-today",
        "trae-model-sort-indicator-today",
        "今日用量",
        false,
        "desc",
        "right",
      );
      const leftInactive = expectHeader(
        "trae-model-sort-load",
        "trae-model-sort-indicator-load",
        "负载",
        false,
        "desc",
        "left",
      );
      await act(async () =>
        tree.root.findByProps({ testID: "trae-model-sort-today" }).props.onPress(),
      );
      const numericActive = expectHeader(
        "trae-model-sort-today",
        "trae-model-sort-indicator-today",
        "今日用量",
        true,
        "desc",
        "right",
      );
      await pressTab("Token消耗明细");
      expect(tree.root.findAllByType(SortableTableHeader)).toHaveLength(2);
      expect(
        expectHeader(
          "trae-session-sort-tokens",
          "trae-session-sort-indicator-tokens",
          "Token总量",
          true,
          "desc",
          "right",
        ),
      ).toEqual(numericActive);
      expect(
        expectHeader(
          "trae-session-sort-time",
          "trae-session-sort-indicator-time",
          "响应时间",
          false,
          "desc",
          "left",
        ),
      ).toEqual(leftInactive);
      await act(async () =>
        tree.root.findByProps({ testID: "trae-session-sort-time" }).props.onPress(),
      );
      expect(
        expectHeader(
          "trae-session-sort-tokens",
          "trae-session-sort-indicator-tokens",
          "Token总量",
          false,
          "desc",
          "right",
        ),
      ).toEqual(numericInactive);
      expectHeader(
        "trae-session-sort-time",
        "trae-session-sort-indicator-time",
        "响应时间",
        true,
        "desc",
        "left",
      );
      await act(async () =>
        tree.root.findByProps({ testID: "trae-session-sort-time" }).props.onPress(),
      );
      expectHeader(
        "trae-session-sort-time",
        "trae-session-sort-indicator-time",
        "响应时间",
        true,
        "asc",
        "left",
      );
    },
  );

  it("refreshes the visible data and stops details polling when its tab is closed", async () => {
    mock.details.mockResolvedValue(detailsData());
    await render();
    await pressRefresh("刷新模型状态");
    expect(mock.status).toHaveBeenCalledTimes(2);
    expect(mock.usage).toHaveBeenCalledTimes(2);
    expect(mock.details).not.toHaveBeenCalled();
    await pressTab("Token消耗明细");
    await pressRefresh("刷新Token消耗明细");
    expect(mock.details).toHaveBeenCalledTimes(2);
    expect(mock.status).toHaveBeenCalledTimes(3);
    expect(mock.usage).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.details).toHaveBeenCalledTimes(3);
    await pressTab("模型状态");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mock.details).toHaveBeenCalledTimes(3);
  });

  it("retains the last snapshot after an RPC refresh rejection", async () => {
    mock.details.mockResolvedValue(detailsData());
    await render();
    await pressTab("Token消耗明细");
    mock.details.mockRejectedValue(new Error("host disconnected"));
    await pressRefresh("刷新Token消耗明细");
    expect(tree.root.findAllByProps({ testID: "trae-session-usage-row" })).toHaveLength(1);
    expect(JSON.stringify(tree.toJSON())).toContain("明细读取遇到问题，以下为已获取的数据。");
    expect(tree.root.findByProps({ accessibilityLabel: "刷新Token消耗明细" }).props.disabled).toBe(
      false,
    );
  });

  it("opens legacy persisted model settings without a details request", async () => {
    mock.savedState = { query: "alpha", filter: "quota", sort: "name" };
    await render();
    expect(
      tree.root.findByProps({ accessibilityRole: "tab", accessibilityLabel: "模型状态" }).props
        .accessibilityState.selected,
    ).toBe(true);
    expect(tree.root.findByType(TextInput).props.value).toBe("alpha");
    expect(row("alpha")).toBeDefined();
    expect(mock.details).not.toHaveBeenCalled();
  });
});

describe("mobile model status screen", () => {
  it.each(["android", "ios"] as const)(
    "renders, sorts and searches on %s without Array.prototype.toSorted",
    async (platform) => {
      const original = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
      // Simulate the missing Hermes API only for this test, restoring it in finally.
      // oxlint-disable-next-line no-extend-native
      Object.defineProperty(Array.prototype, "toSorted", { configurable: true, value: undefined });
      const status = data();
      Object.freeze(status.models);
      mock.status.mockResolvedValue(status);
      try {
        await act(async () => {
          tree = create(
            <QueryClientProvider client={cache}>
              <ModelStatusScreen
                host={props.host}
                theme={darkTheme}
                layout={{ compact: true, platform }}
                params={{}}
                openPluginSettings={props.openPluginSettings}
              />
            </QueryClientProvider>,
          );
          await vi.advanceTimersByTimeAsync(0);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        const settings = tree.root.findByProps({ accessibilityLabel: "插件设置" });
        await act(async () => settings.props.onPress());
        expect(props.openPluginSettings).toHaveBeenCalledOnce();
        const ids = () =>
          tree.root
            .findAllByProps({ role: "row" })
            .map((view) => view.props.testID)
            .filter((id) => id !== "trae-model-list-header");
        expect(ids()).toEqual([
          "trae-model-row-alpha",
          "trae-model-row-empty",
          "trae-model-row-unknown",
        ]);
        await act(async () =>
          tree.root.findByProps({ testID: "trae-model-sort-quota" }).props.onPress(),
        );
        expect(ids()).toEqual([
          "trae-model-row-empty",
          "trae-model-row-alpha",
          "trae-model-row-unknown",
        ]);
        await act(async () => tree.root.findByType(TextInput).props.onChangeText("alpha"));
        expect(ids()).toEqual(["trae-model-row-alpha"]);
        expect(status.models.map((model) => model.id)).toEqual(["alpha", "empty", "unknown"]);
      } finally {
        // oxlint-disable-next-line no-extend-native
        if (original) Object.defineProperty(Array.prototype, "toSorted", original);
        else Reflect.deleteProperty(Array.prototype, "toSorted");
      }
    },
  );
});

describe("weekly quota panel", () => {
  it.each(themeCases)(
    "keeps text, inputs, and sorting controls readable in $name",
    async ({ theme, compact }) => {
      await render(compact, theme);
      const actions = tree.root.findByProps({ testID: "trae-model-heading-actions" });
      expect(actions.findAllByProps({ testID: "trae-plugin-auto-update-switch" })).toHaveLength(1);
      expect(actions.findAllByProps({ accessibilityLabel: "反馈 TraeX 使用问题" })).toHaveLength(1);
      expect(actions.findAllByProps({ accessibilityLabel: "刷新模型状态" })).toHaveLength(1);
      const settings = actions.findByProps({ accessibilityLabel: "插件设置" });
      expect(settings.findByType(Icon).props.name).toBe("Settings");
      await act(async () => settings.props.onPress());
      expect(props.openPluginSettings).toHaveBeenCalledOnce();
      const allowed = Object.values(theme.colors);
      for (const node of tree.root.findAllByType(Text))
        expect(allowed).toContain(styleOf(node.props.style).color);
      for (const node of tree.root.findAllByType(Icon)) expect(allowed).toContain(node.props.color);
      const search = tree.root.findByType(TextInput);
      expect(styleOf(search.props.style).color).toBe(theme.colors.foreground);
      expect(search.props.placeholderTextColor).toBe(theme.colors.foregroundMuted);
      for (const indicator of tree.root
        .findAllByType(View)
        .filter((node) => String(node.props.testID).startsWith("trae-model-sort-indicator-"))) {
        expect(styleOf(indicator.props.style).opacity ?? 1).toBe(1);
        const color = indicator.findByType(Icon).props.color;
        expect(contrast(color, theme.colors.surface1)).toBeGreaterThanOrEqual(3);
      }
    },
  );

  it("refreshes cached styles and highlights the active sort after live theme switches", async () => {
    mock.details.mockResolvedValue(detailsData());
    await render(false, lightTheme);
    for (const theme of [darkTheme, lightTheme]) {
      // oxlint-disable-next-line no-await-in-loop
      await act(async () =>
        tree.update(
          <QueryClientProvider client={cache}>
            <ModelStatusPanel {...props} theme={theme} />
          </QueryClientProvider>,
        ),
      );
      expect(tree.root.findAllByType(ScrollView)[0].props.style.backgroundColor).toBe(
        theme.colors.surface1,
      );
      expect(tree.root.findByType(TextInput).props.placeholderTextColor).toBe(
        theme.colors.foregroundMuted,
      );
      // oxlint-disable-next-line no-await-in-loop
      await act(async () =>
        tree.root.findByProps({ testID: "trae-model-sort-quota" }).props.onPress(),
      );
      expect(
        tree.root.findByProps({ testID: "trae-model-sort-indicator-quota" }).findByType(Icon).props
          .color,
      ).toBe(theme.colors.foreground);
      for (const node of tree.root.findAllByType(Text))
        expect(Object.values(theme.colors)).toContain(styleOf(node.props.style).color);
      expectTabs("模型状态", theme, false);
      // oxlint-disable-next-line no-await-in-loop
      await pressTab("Token消耗明细");
      expectTabs("Token消耗明细", theme, false);
      const nextTheme = theme === darkTheme ? lightTheme : darkTheme;
      // oxlint-disable-next-line no-await-in-loop
      await act(async () =>
        tree.update(
          <QueryClientProvider client={cache}>
            <ModelStatusPanel {...props} theme={nextTheme} />
          </QueryClientProvider>,
        ),
      );
      expectTabs("Token消耗明细", nextTheme, false);
      // oxlint-disable-next-line no-await-in-loop
      await pressTab("模型状态");
      expectTabs("模型状态", nextTheme, false);
    }
  });

  it.each([false, true])("shows weekly balances in compact=%s", async (compact) => {
    await render(compact);
    const cells = row("alpha").findAllByProps({ role: "cell" });
    expect(cells).toHaveLength(4);
    expect(cells[1].findByProps({ accessibilityLabel: "40%" })).toBeDefined();
    const empty = row("empty").findAllByProps({ role: "cell" })[1];
    expect(empty.findByProps({ accessibilityLabel: "0% · 已用尽" })).toBeDefined();
    expect(empty.findByProps({ children: "已用尽" }).props.style.color).toBe("red");
    expect(row("unknown").findAllByProps({ role: "cell" })[1].findByType(Text).props.children).toBe(
      "未提供",
    );
    expect(tree.root.findAllByType(ScrollView).some((view) => view.props.horizontal)).toBe(true);
  });

  it("sorts by weekly quota in both directions and filters only weekly-limited models", async () => {
    await render();
    const ids = () =>
      tree.root
        .findAllByProps({ role: "row" })
        .map((view) => view.props.testID)
        .filter((id) => id !== "trae-model-list-header");
    const sort = tree.root.findByProps({ testID: "trae-model-sort-quota" });
    expect(sort.props.accessibilityLabel).toContain("当前降序");
    expect(ids()).toEqual([
      "trae-model-row-alpha",
      "trae-model-row-empty",
      "trae-model-row-unknown",
    ]);
    await act(async () => sort.props.onPress());
    expect(ids()).toEqual([
      "trae-model-row-empty",
      "trae-model-row-alpha",
      "trae-model-row-unknown",
    ]);
    await act(async () => sort.props.onPress());
    expect(ids()).toEqual([
      "trae-model-row-alpha",
      "trae-model-row-empty",
      "trae-model-row-unknown",
    ]);
    await chooseFilter("有周额度的模型");
    expect(ids()).toEqual(["trae-model-row-alpha", "trae-model-row-empty"]);
  });
});

describe("usage breakdown panel", () => {
  it.each([
    { compact: false, dark: false },
    { compact: true, dark: false },
    { compact: false, dark: true },
    { compact: true, dark: true },
  ])(
    "shows daily and weekly cache details in $compact compact, $dark dark",
    async ({ compact, dark }) => {
      mock.usage.mockResolvedValue({
        snapshot: {
          models: [
            {
              model: "alpha",
              todayTokens: 48_200_000,
              weekTokens: 96_400_000,
              todayCost: 50.2,
              weekCost: 1234.56,
              todayCachedTokens: 45_600_000,
              weekCachedTokens: 91_200_000,
            },
            { model: "unknown", todayTokens: 100, weekTokens: 200 },
          ],
          todayStart: 0,
          weekStart: 0,
          timeZone: "UTC",
          refreshedAt: 1000,
        },
        refreshError: null,
      });
      const theme = dark
        ? {
            ...props.theme,
            colors: {
              ...props.theme.colors,
              foreground: "white",
              foregroundMuted: "silver",
              surface0: "black",
              surface1: "black",
            },
          }
        : props.theme;
      await render(compact, theme);
      const cells = row("alpha").findAllByProps({ role: "cell" });
      expect(cells[2].findAllByType(Text).map((text) => text.props.children)).toEqual([
        "48.2M",
        "$50.2",
        "缓存 94.6% · 新增 2.6M",
      ]);
      expect(cells[3].findAllByType(Text).map((text) => text.props.children)).toEqual([
        "96.4M",
        "$1.23K",
        "缓存 94.6% · 新增 5.2M",
      ]);
      const detail = cells[2].findAllByType(Text)[2];
      expect(detail.props.style.color).toBe(theme.colors.foregroundMuted);
      expect(detail.props.numberOfLines).toBe(1);
      expect(
        cells[2].findByProps({
          accessibilityLabel: "48,200,000 tokens | $50.2 · 缓存 45.6M，新增 2.6M，缓存 94.6%",
        }).props.title,
      ).toContain("缓存 45.6M");
      expect(
        cells[3].findByProps({
          accessibilityLabel: "96,400,000 tokens | $1.23K · 缓存 91.2M，新增 5.2M，缓存 94.6%",
        }),
      ).toBeDefined();
      expect(
        row("empty").findAllByProps({ role: "cell" })[2].findAllByType(Text)[2].props.children,
      ).toBe("缓存 0% · 新增 0");
      expect(
        row("unknown").findAllByProps({ role: "cell" })[2].findAllByType(Text)[2].props.children,
      ).toBe("缓存明细未提供");
    },
  );

  it("keeps the last cache details visible when a usage refresh fails", async () => {
    mock.usage.mockResolvedValue({
      snapshot: {
        models: [
          {
            model: "alpha",
            todayTokens: 100,
            weekTokens: 200,
            todayCachedTokens: 80,
            weekCachedTokens: 160,
          },
        ],
        todayStart: 0,
        weekStart: 0,
        timeZone: "UTC",
        refreshedAt: 1000,
      },
      refreshError: "本机用量读取失败",
    });
    await render();
    expect(tree.root.findAllByProps({ accessibilityRole: "alert" })).toHaveLength(1);
    expect(
      row("alpha")
        .findAllByProps({ role: "cell" })[2]
        .findByProps({ accessibilityLabel: "100 tokens | $— · 缓存 80，新增 20，缓存 80%" }),
    ).toBeDefined();
  });
});

describe("compact model controls and common statistics note", () => {
  it("closes the menu through outside or Escape dismissal and releases its listener", async () => {
    await render();
    expect(mock.dismiss).not.toHaveBeenCalled();
    await act(async () => filterControl().props.onPress());
    expect(mock.dismiss).toHaveBeenCalledOnce();
    expect(mock.dismiss.mock.calls[0][1]).toEqual(expect.any(Function));
    await act(async () => mock.dismiss.mock.calls[0][0]());
    expect(tree.root.findAllByProps({ accessibilityRole: "menu" })).toHaveLength(0);
    expect(mock.stopDismissal).toHaveBeenCalledOnce();
    await act(async () => filterControl().props.onPress());
    await act(async () => tree.root.findAllByType(ScrollView)[0].props.onScroll());
    expect(tree.root.findAllByProps({ accessibilityRole: "menu" })).toHaveLength(0);
    expect(mock.stopDismissal).toHaveBeenCalledTimes(2);
  });
  it.each([false, true])(
    "selects all quota filters and closes the menu in compact=%s",
    async (compact) => {
      const result = data();
      result.models[0].weeklyQuotaRemainingPercent = null;
      mock.status.mockResolvedValue(result);
      await render(compact, darkTheme);
      await act(async () => filterControl().props.onPress());
      expect(
        tree.root.findByProps({ accessibilityRole: "menu", accessibilityLabel: "显示模型" }),
      ).toBeDefined();
      const options = tree.root.findAllByProps({ accessibilityRole: "menuitem" });
      expect(options.map((option) => option.props.accessibilityLabel)).toEqual([
        "全部模型",
        "高负载（≥100%）",
        "有周额度的模型",
      ]);
      expect(options.filter((option) => option.props.accessibilityState.selected)).toHaveLength(1);
      if (compact) {
        expect(
          styleOf(filterControl().props.style({ pressed: false })).minHeight,
        ).toBeGreaterThanOrEqual(44);
        for (const option of options)
          expect(styleOf(option.props.style({ pressed: false })).minHeight).toBeGreaterThanOrEqual(
            44,
          );
      }
      await act(async () => filterControl().props.onAccessibilityEscape());
      expect(tree.root.findAllByProps({ accessibilityRole: "menu" })).toHaveLength(0);
      await chooseFilter("有周额度的模型");
      expect(rowIds()).toEqual(["trae-model-row-empty", "trae-model-row-alpha"]);
      expect(row("alpha").findAllByProps({ role: "cell" })[1].findByType(Text).props.children).toBe(
        "未提供",
      );
      await chooseFilter("高负载（≥100%）");
      expect(rowIds()).toEqual([]);
      expect(JSON.stringify(tree.toJSON())).toContain("没有匹配的模型，请调整搜索或筛选条件。");
      await chooseFilter("全部模型");
      expect(rowIds()).toEqual([
        "trae-model-row-empty",
        "trae-model-row-alpha",
        "trae-model-row-unknown",
      ]);
      await act(async () => filterControl().props.onPress());
      await act(async () => tree.root.findByType(TextInput).props.onChangeText("ALPHA"));
      expect(filterControl().props.accessibilityState.expanded).toBe(false);
      expect(rowIds()).toEqual(["trae-model-row-alpha"]);
    },
  );

  it("preserves load thresholds and keeps unknown loads last while toggling sorting", async () => {
    mock.savedState = { query: "", filter: "all", sort: "load", sortDirection: "asc" };
    const result = data();
    result.models = [
      ...[99, 100, 150, 151].map((loadPercent) =>
        Object.assign({}, result.models[0], {
          id: `load-${loadPercent}`,
          name: `Model ${loadPercent}`,
          loadPercent,
        }),
      ),
      result.models[2],
    ];
    mock.status.mockResolvedValue(result);
    await render();
    expect(row("load-99").findByProps({ accessibilityLabel: "99% · 低负载" })).toBeDefined();
    expect(row("load-100").findByProps({ accessibilityLabel: "100% · 繁忙" })).toBeDefined();
    expect(row("load-150").findByProps({ accessibilityLabel: "150% · 繁忙" })).toBeDefined();
    expect(row("load-151").findByProps({ accessibilityLabel: "151% · 高负载" })).toBeDefined();
    await chooseFilter("高负载（≥100%）");
    expect(rowIds()).toEqual([
      "trae-model-row-load-100",
      "trae-model-row-load-150",
      "trae-model-row-load-151",
    ]);
    await chooseFilter("全部模型");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-model-sort-load" }).props.onPress(),
    );
    expect(rowIds()).toEqual([
      "trae-model-row-load-151",
      "trae-model-row-load-150",
      "trae-model-row-load-100",
      "trae-model-row-load-99",
      "trae-model-row-unknown",
    ]);
    expect(
      tree.root.findByProps({ testID: "trae-model-sort-load" }).props.accessibilityLabel,
    ).toContain("当前降序");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-model-sort-name" }).props.onPress(),
    );
    expect(rowIds()).toEqual([
      "trae-model-row-load-100",
      "trae-model-row-load-150",
      "trae-model-row-load-151",
      "trae-model-row-load-99",
      "trae-model-row-unknown",
    ]);
    expect(
      tree.root.findByProps({ testID: "trae-model-sort-name" }).props.accessibilityLabel,
    ).toContain("当前升序");
    await act(async () =>
      tree.root.findByProps({ testID: "trae-model-sort-name" }).props.onPress(),
    );
    expect(rowIds()).toEqual([
      "trae-model-row-unknown",
      "trae-model-row-load-99",
      "trae-model-row-load-151",
      "trae-model-row-load-150",
      "trae-model-row-load-100",
    ]);
  });

  it.each([false, true])(
    "keeps statistics collapsible and shows the visible tab update time in compact=%s",
    async (compact) => {
      mock.usage.mockResolvedValue(usageData());
      mock.details.mockResolvedValue(detailsData());
      await render(compact, darkTheme);
      const noteControl = () => tree.root.findByProps({ accessibilityLabel: "统计口径" });
      const note = () => tree.root.findByType(ModelStatusNote);
      expect(noteControl().props.accessibilityState.expanded).toBe(false);
      expect(note().props.summary).toContain("每 30 秒更新一次");
      expect(note().props.summary).toContain(
        new Date(1000).toLocaleTimeString("zh-CN", { timeZone: "UTC" }),
      );
      expect(JSON.stringify(tree.toJSON())).not.toContain("缓存占比按");
      expect(JSON.stringify(tree.toJSON())).not.toContain("Models.dev");
      await act(async () => noteControl().props.onPress());
      expect(noteControl().props.accessibilityState.expanded).toBe(true);
      expect(JSON.stringify(tree.toJSON())).toContain("缓存占比按缓存输入 / 总用量计算");
      expect(JSON.stringify(tree.toJSON())).toContain("Models.dev");
      expect(JSON.stringify(tree.toJSON())).toContain("统计时区：UTC");
      await pressTab("Token消耗明细");
      expect(tree.root.findAllByType(ModelStatusNote)).toHaveLength(1);
      expect(note().props.summary).toContain("12:00:00");
      expect(noteControl().props.accessibilityState.expanded).toBe(true);
      expect(JSON.stringify(tree.toJSON())).toContain("次数按去重后的响应用量记录统计");
      await act(async () => noteControl().props.onPress());
      expect(noteControl().props.accessibilityState.expanded).toBe(false);
      expect(note().findAllByType(Text)).toHaveLength(1);
      if (compact) expect(styleOf(noteControl().props.style).minHeight).toBeGreaterThanOrEqual(44);
      await pressTab("模型状态");
      expect(noteControl().props.accessibilityState.expanded).toBe(false);
    },
  );

  it("keeps all error notices visible when the statistics note is collapsed", async () => {
    mock.status.mockResolvedValue({
      ...data(),
      refreshError: "模型读取失败",
    });
    mock.usage.mockResolvedValue({ ...usageData(), refreshError: "用量读取失败" });
    await render();
    expect(
      tree.root.findByProps({ accessibilityLabel: "统计口径" }).props.accessibilityState.expanded,
    ).toBe(false);
    expect(tree.root.findAllByProps({ accessibilityRole: "alert" })).toHaveLength(2);
    expect(JSON.stringify(tree.toJSON())).toContain("模型读取失败");
    expect(JSON.stringify(tree.toJSON())).toContain("用量读取失败");
    expect(row("alpha").findByProps({ accessibilityLabel: "20% · 低负载" })).toBeDefined();
    expect(
      row("alpha").findByProps({
        accessibilityLabel: "100 tokens | $1 · 缓存 80，新增 20，缓存 80%",
      }),
    ).toBeDefined();
  });

  it("keeps pending and unavailable usage distinct from recorded zero usage", async () => {
    let resolveUsage!: (value: ReturnType<typeof usageData>) => void;
    mock.usage.mockReturnValue(
      new Promise<ReturnType<typeof usageData>>((resolve) => {
        resolveUsage = resolve;
      }),
    );
    await render();
    const usageCells = () => row("empty").findAllByProps({ role: "cell" });
    expect(usageCells()[2].findByType(Text).props.children).toBe("统计中…");
    await act(async () => {
      resolveUsage(usageData());
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      usageCells()[2].findByProps({
        accessibilityLabel: "0 tokens | $0 · 缓存 0，新增 0，缓存 0%",
      }),
    ).toBeDefined();
    expect(styleOf(row("empty").props.style).opacity ?? 1).toBe(1);
    expect(
      styleOf(row("empty").findByProps({ role: "rowheader" }).findAllByType(Text)[0].props.style)
        .color,
    ).toBe(props.theme.colors.foregroundMuted);
    await act(async () => {
      cache.setQueryData(["trae-model-usage", props.host.id], {
        snapshot: null,
        refreshError: "暂不可用",
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(usageCells()[2].findByType(Text).props.children).toBe("暂不可用");
  });

  it("updates an open filter and expanded statistics note on a live theme switch", async () => {
    mock.usage.mockResolvedValue(usageData());
    await render(false, lightTheme);
    await chooseFilter("有周额度的模型");
    await act(async () => filterControl().props.onPress());
    await act(async () =>
      tree.root.findByProps({ accessibilityLabel: "统计口径" }).props.onPress(),
    );
    await act(async () =>
      tree.update(
        <QueryClientProvider client={cache}>
          <ModelStatusPanel
            {...props}
            theme={darkTheme}
            layout={{ ...props.layout, compact: true }}
          />
        </QueryClientProvider>,
      ),
    );
    expect(filterControl().props.accessibilityState.expanded).toBe(true);
    expect(filterControl().props.accessibilityLabel).toBe("显示：有周额度的模型");
    expect(
      tree.root.findByProps({ accessibilityLabel: "统计口径" }).props.accessibilityState.expanded,
    ).toBe(true);
    expect(tree.root.findByProps({ accessibilityRole: "menu" }).props.style.backgroundColor).toBe(
      darkTheme.colors.surface0,
    );
    for (const text of tree.root.findAllByType(Text))
      expect(Object.values(darkTheme.colors)).toContain(styleOf(text.props.style).color);
    expect(rowIds()).toEqual(["trae-model-row-alpha", "trae-model-row-empty"]);
    expect(
      styleOf(filterControl().props.style({ pressed: false })).minHeight,
    ).toBeGreaterThanOrEqual(44);
  });

  it("locks fixed column widths across header and data rows in compact mode so long model names stay aligned", async () => {
    mock.status.mockResolvedValue({
      ...data(),
      models: [
        { ...data().models[0], id: "fixture-model-alpha-pro", name: "Fixture-Model-Alpha-Pro" },
        {
          ...data().models[1],
          id: "fixture-model-beta-flash-1214",
          name: "Fixture-Model-Beta-Flash-1214",
        },
        {
          ...data().models[2],
          id: "fixture-model-gamma-turbo-max",
          name: "Fixture-Model-Gamma-Turbo",
        },
      ],
    });
    mock.usage.mockResolvedValue(usageData());
    await render(true, lightTheme);
    const table = tree.root.findByProps({ role: "table" });
    const header = tree.root.findByProps({ testID: "trae-model-list-header" });
    const headerCells = header.findAllByProps({ role: "columnheader" });
    const headerWidths = headerCells.map((cell) => styleOf(cell.props.style).width);
    expect(headerWidths.every((width) => typeof width === "number" && width > 0)).toBe(true);
    expect(styleOf(table.props.style).width).toBe(
      headerWidths.reduce<number>((sum, width) => sum + Number(width), 0),
    );
    for (const id of [
      "fixture-model-alpha-pro",
      "fixture-model-beta-flash-1214",
      "fixture-model-gamma-turbo-max",
    ]) {
      const cells = [
        row(id).findByProps({ role: "rowheader" }),
        ...row(id).findAllByProps({ role: "cell" }),
      ];
      expect(cells.map((cell) => styleOf(cell.props.style).width)).toEqual(headerWidths);
      for (const cell of cells) {
        expect(styleOf(cell.props.style)).toMatchObject({
          flexGrow: 0,
          flexShrink: 0,
          overflow: "hidden",
        });
      }
    }
  });
});
