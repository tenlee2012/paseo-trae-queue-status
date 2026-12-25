import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Platform, Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SessionUsageDetailsSnapshot,
  UsageDetailPeriod,
} from "../shared/session-usage-details.js";
import { SessionUsageDetails } from "./session-usage-details.js";
import { SessionUsagePeriodSelector } from "./session-usage-controls.js";
import { TokenShareCell } from "./model-status-metrics.js";
import { SortableTableHeader } from "./sortable-table-header.js";
import { contrast, darkTheme, lightTheme, styleOf, themeCases } from "./__tests__/themes.js";

const mock = vi.hoisted(() => ({ copy: vi.fn(), error: vi.fn() }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Loading: "Loading",
  ScrollView: "ScrollView",
  copyText: mock.copy,
  useToast: () => ({ error: mock.error }),
}));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { OS: "web" },
}));

const sessionId = "会话/a?b=c&d# x";
const subagentId = "subagent/a?b=c&d# x";
const responseSummary = (count: number, at: number) => ({
  count,
  firstAt: count > 0 ? at : null,
  lastAt: count > 0 ? at : null,
});
const responsePeriods = (today: number, yesterday: number, week: number) => ({
  today: responseSummary(today, Date.UTC(2026, 10, 20, 1)),
  yesterday: responseSummary(yesterday, Date.UTC(2026, 10, 19, 1)),
  week: responseSummary(week, Date.UTC(2026, 10, 17, 1)),
});
function snapshot(): SessionUsageDetailsSnapshot {
  return {
    sessions: [
      {
        sessionId,
        parentSessionId: null,
        title: "排查 Token 用量",
        model: "Alpha",
        cwd: "/work/a",
        isSubagent: false,
        todayTokens: 1001,
        yesterdayTokens: 0,
        weekTokens: 3000,
        responses: responsePeriods(2, 0, 4),
      },
      {
        sessionId: subagentId,
        parentSessionId: sessionId,
        title: "排查 Token 用量",
        model: "Beta",
        cwd: "/work/a",
        isSubagent: true,
        todayTokens: 1002,
        yesterdayTokens: 2000,
        weekTokens: 4000,
        responses: responsePeriods(3, 1, 4),
      },
      {
        sessionId,
        parentSessionId: null,
        title: "切换目录",
        model: "Alpha",
        cwd: "/work/b",
        isSubagent: false,
        todayTokens: 2000,
        yesterdayTokens: 10,
        weekTokens: 5000,
        responses: responsePeriods(1, 1, 3),
      },
      {
        sessionId: "missing",
        parentSessionId: null,
        title: null,
        model: "Gamma",
        cwd: null,
        isSubagent: false,
        todayTokens: 0,
        yesterdayTokens: 3000,
        weekTokens: 3000,
        responses: responsePeriods(0, 2, 2),
      },
    ],
    todayStart: Date.UTC(2026, 10, 19, 16),
    yesterdayStart: Date.UTC(2026, 10, 18, 16),
    weekStart: Date.UTC(2026, 10, 15, 16),
    timeZone: "Asia/Singapore",
    refreshedAt: Date.UTC(2026, 10, 20, 4),
  };
}
type DetailsProps = Parameters<typeof SessionUsageDetails>[0];
const defaultProps: DetailsProps = {
  theme: lightTheme,
  layout: { compact: false, platform: "web" },
  period: "today",
  sort: "tokens",
  sortDirection: "desc",
  onSort: () => {},
  snapshot: snapshot(),
  refreshError: null,
  isPending: false,
};
function ControlledDetails(props: DetailsProps) {
  const [period, setPeriod] = useState<UsageDetailPeriod>(props.period);
  const [sort, setSort] = useState(props.sort);
  const [direction, setDirection] = useState(props.sortDirection);
  return (
    <>
      <SessionUsagePeriodSelector
        theme={props.theme}
        compact={props.layout.compact}
        period={period}
        onPeriodChange={setPeriod}
      />
      <SessionUsageDetails
        {...props}
        period={period}
        sort={sort}
        sortDirection={direction}
        onSort={(key) => {
          setSort(key);
          setDirection(sort === key ? (direction === "asc" ? "desc" : "asc") : "desc");
          props.onSort(key);
        }}
      />
    </>
  );
}
let tree: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.copy.mockReset().mockResolvedValue(undefined);
  mock.error.mockReset();
  Platform.OS = "web";
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  vi.unstubAllGlobals();
});
async function render(overrides: Partial<DetailsProps> = {}) {
  Platform.OS = overrides.layout?.platform ?? "web";
  await act(async () => {
    tree = create(<ControlledDetails {...defaultProps} {...overrides} />);
  });
}
const rows = () => tree.root.findAllByProps({ testID: "trae-session-usage-row" });
const cell = (row: ReactTestInstance, column: string) =>
  row.find(
    (node) =>
      ["cell", "rowheader"].includes(node.props.role) && node.props.accessibilityLabel === column,
  );
const cellText = (row: ReactTestInstance, column: string) =>
  cell(row, column).findAllByType(Text)[0].props.children;
const cellTexts = () =>
  rows().map((row) => ({
    title: cellText(row, "会话主题"),
    model: cellText(row, "模型"),
    sessionId: cellText(row, "会话ID"),
    cwd: cellText(row, "工作目录"),
    tokens: cellText(row, "Token总量"),
    responseTime: cellText(row, "响应时间"),
    responseCount: cellText(row, "响应次数"),
  }));
const allText = () => JSON.stringify(tree.toJSON());
async function selectPeriod(label: string) {
  await act(async () =>
    tree.root
      .findByProps({ accessibilityRole: "radio", accessibilityLabel: label })
      .props.onPress(),
  );
}
async function selectSort(key: DetailsProps["sort"]) {
  await act(async () =>
    tree.root.findByProps({ testID: `trae-session-sort-${key}` }).props.onPress(),
  );
}

describe("session Token details", () => {
  it("toggles the selected sort, starts a new column descending and keeps labels unchanged", async () => {
    const onSort = vi.fn();
    await render({ onSort });
    const header = (key: DetailsProps["sort"]) =>
      tree.root.findByProps({ testID: `trae-session-sort-${key}` });
    const indicator = (key: DetailsProps["sort"]) =>
      tree.root.findByProps({ testID: `trae-session-sort-indicator-${key}` }).findByType(Icon);
    expect(tree.root.findAllByType(SortableTableHeader)).toHaveLength(2);
    for (const shared of tree.root.findAllByType(SortableTableHeader)) {
      expect(shared.props.testID).toBeUndefined();
      expect(tree.root.findAllByProps({ testID: shared.props.id })).toHaveLength(1);
      expect(tree.root.findAllByProps({ testID: shared.props.indicatorId })).toHaveLength(1);
    }
    expect(header("tokens").props.accessibilityLabel).toBe("Token总量，当前降序");
    expect(header("time").props.accessibilityLabel).toBe("响应时间，未排序");
    expect(header("tokens").props.title).toBe("按会话组 Token 总量排序，子会话随父会话展示");
    expect(header("time").props.title).toBe("按会话组末次响应时间排序，子会话随父会话展示");
    expect(indicator("tokens").props.name).toBe("ArrowDown");
    expect(indicator("time").props.name).toBe("ArrowUpDown");
    await selectSort("tokens");
    expect(header("tokens").props.accessibilityLabel).toBe("Token总量，当前升序");
    expect(indicator("tokens").props.name).toBe("ArrowUp");
    expect(cellTexts().map((row) => row.cwd)).toEqual([".../a", ".../b", ".../a"]);
    expect(header("tokens").props.title).toContain("Token 总量排序");
    await selectSort("time");
    expect(header("time").props.accessibilityLabel).toBe("响应时间，当前降序");
    expect(indicator("time").props.name).toBe("ArrowDown");
    expect(indicator("tokens").props.name).toBe("ArrowUpDown");
    expect(header("time").props.title).toContain("末次响应时间排序");
    expect(header("tokens").props.title).toContain("Token 总量排序");
    await selectSort("time");
    expect(header("time").props.accessibilityLabel).toBe("响应时间，当前升序");
    expect(indicator("time").props.name).toBe("ArrowUp");
    expect(header("time").props.title).toContain("末次响应时间排序");
    await selectSort("tokens");
    expect(header("tokens").props.accessibilityLabel).toBe("Token总量，当前降序");
    expect(onSort.mock.calls).toEqual([["tokens"], ["time"], ["time"], ["tokens"]]);
    expect(header("tokens").findByType(Text).props.children).toBe("Token总量");
    expect(header("time").findByType(Text).props.children).toBe("响应时间");
  });

  it("sorts by the last response instant with missing times last across time zones", async () => {
    const data = snapshot();
    const base = data.sessions[0];
    data.sessions = [
      {
        ...base,
        sessionId: "early",
        todayTokens: 100,
        responses: {
          ...base.responses,
          today: {
            count: 2,
            firstAt: Date.UTC(2026, 10, 20, 7),
            lastAt: Date.UTC(2026, 10, 20, 8),
          },
        },
      },
      {
        ...base,
        sessionId: "late",
        todayTokens: 10,
        responses: {
          ...base.responses,
          today: {
            count: 2,
            firstAt: Date.UTC(2026, 10, 19, 23),
            lastAt: Date.UTC(2026, 10, 20, 10),
          },
        },
      },
      {
        ...base,
        sessionId: "unknown",
        todayTokens: 50,
        responses: { ...base.responses, today: { count: 0, firstAt: null, lastAt: null } },
      },
    ];
    await render({ snapshot: data, sort: "time" });
    expect(cellTexts().map((row) => row.sessionId)).toEqual(["late", "early", "unknown"]);
    expect(cellText(rows()[0], "响应时间")).toBe("2026/11/20 07:00:00\n至 2026/11/20 18:00:00");
    expect(cellText(rows()[2], "响应时间")).toBe("未提供");
    await selectSort("time");
    expect(cellTexts().map((row) => row.sessionId)).toEqual(["early", "late", "unknown"]);
    await act(async () =>
      tree.update(
        <ControlledDetails
          {...defaultProps}
          sort="time"
          snapshot={{ ...data, timeZone: "America/Los_Angeles" }}
        />,
      ),
    );
    expect(cellTexts().map((row) => row.sessionId)).toEqual(["early", "late", "unknown"]);
    expect(cellText(rows()[1], "响应时间")).toBe("2026/11/19 15:00:00\n至 2026/11/20 02:00:00");
    expect(rows().map((row) => row.findByType(TokenShareCell).props.total)).toEqual([
      160, 160, 160,
    ]);
    expect(data.sessions.map((row) => row.sessionId)).toEqual(["early", "late", "unknown"]);
  });

  it("reorders the selected period and query without duplicating Tokens or losing the full denominator", async () => {
    const data = snapshot();
    const base = data.sessions[0];
    data.sessions = [
      {
        ...base,
        sessionId: "alpha",
        title: "匹配 A",
        todayTokens: 100,
        yesterdayTokens: 200,
        weekTokens: 300,
        responses: {
          today: responseSummary(1, Date.UTC(2026, 10, 20, 1)),
          yesterday: responseSummary(1, Date.UTC(2026, 10, 19, 3)),
          week: responseSummary(2, Date.UTC(2026, 10, 20, 1)),
        },
      },
      {
        ...base,
        sessionId: "beta",
        title: "匹配 B",
        todayTokens: 10,
        yesterdayTokens: 20,
        weekTokens: 30,
        responses: {
          today: responseSummary(1, Date.UTC(2026, 10, 20, 3)),
          yesterday: responseSummary(1, Date.UTC(2026, 10, 19, 1)),
          week: responseSummary(2, Date.UTC(2026, 10, 20, 3)),
        },
      },
      {
        ...base,
        sessionId: "hidden",
        title: "其他",
        todayTokens: 50,
        yesterdayTokens: 60,
        weekTokens: 110,
      },
    ];
    await render({ snapshot: data, query: "匹配", sort: "time" });
    const assertRows = (ids: string[], total: number, tokens: number[]) => {
      expect(cellTexts().map((row) => row.sessionId)).toEqual(ids);
      expect(rows().map((row) => row.findByType(TokenShareCell).props.tokens)).toEqual(tokens);
      expect(rows().map((row) => row.findByType(TokenShareCell).props.total)).toEqual(
        ids.map(() => total),
      );
    };
    assertRows(["beta", "alpha"], 160, [10, 100]);
    await selectPeriod("昨日");
    assertRows(["alpha", "beta"], 280, [200, 20]);
    await selectSort("time");
    assertRows(["beta", "alpha"], 280, [20, 200]);
    await selectPeriod("本周");
    assertRows(["alpha", "beta"], 440, [300, 30]);
    await act(async () =>
      tree.update(<ControlledDetails {...defaultProps} snapshot={data} query="匹配 B" />),
    );
    assertRows(["beta"], 440, [30]);
    expect(tree.root.findByType(SessionUsageDetails).props).toMatchObject({
      period: "week",
      sort: "time",
      sortDirection: "asc",
    });
    expect(data.sessions.map((row) => row.weekTokens)).toEqual([300, 30, 110]);
  });

  it.each([
    ["切换目录", "Alpha", ".../b"],
    ["  bETA  ", "Beta", ".../a"],
    ["subagent/a?b=c&d# x", "Beta", ".../a"],
    ["/WORK/B", "Alpha", ".../b"],
  ])("searches the full topic, model, ID or directory with %s", async (query, model, cwd) => {
    await render({ query });
    expect(rows()).toHaveLength(1);
    expect(cellTexts()[0]).toMatchObject({ model, cwd });
    expect(rows()[0].findByType(TokenShareCell).props.total).toBe(4003);
    expect(
      tree.root.findByProps({ accessibilityLabel: "今日Token总量：4,003 tokens" }),
    ).toBeDefined();
    expect(allText()).toContain("匹配 1 / 3 条明细");
  });

  it("keeps the period total when search has no matches and updates matching rows across periods", async () => {
    const data = snapshot();
    await render({ snapshot: data, query: "Gamma" });
    expect(rows()).toHaveLength(0);
    expect(allText()).toContain("没有匹配的会话，请调整搜索条件。");
    expect(
      tree.root.findByProps({ accessibilityLabel: "今日Token总量：4,003 tokens" }),
    ).toBeDefined();
    await selectPeriod("昨日");
    expect(cellTexts()).toMatchObject([{ sessionId: "missing", tokens: "3K", responseCount: "2" }]);
    expect(rows()[0].findByType(TokenShareCell).props.total).toBe(5010);
    expect(data.sessions).toHaveLength(4);
  });

  it("keeps the seven columns in their agreed order and exposes full title, directory and session ID content", async () => {
    const data = snapshot();
    const title = "排查 Token 消耗与响应时间，核对所有会话及模型切换记录。".repeat(8);
    const cwd = "/Users/developer/work/paseo-trae-queue-status";
    data.sessions[2].title = title;
    data.sessions[2].cwd = cwd;
    await render({ snapshot: data });
    expect(
      tree.root
        .findAllByProps({ role: "columnheader" })
        .map((header) => header.findByType(Text).props.children),
    ).toEqual(["会话主题", "模型", "会话ID", "工作目录", "Token总量", "响应时间", "响应次数"]);
    const row = rows()[0];
    const subject = cell(row, "会话主题").findByType(Text);
    expect(subject.props).toMatchObject({
      children: title,
      title,
      accessibilityLabel: title,
      selectable: true,
      numberOfLines: 2,
    });
    const directory = cell(row, "工作目录").findByType(Text);
    expect(directory.props).toMatchObject({
      title: cwd,
      accessibilityLabel: cwd,
      numberOfLines: 1,
      ellipsizeMode: "middle",
    });
    expect(directory.props.children).toBe(".../paseo-trae-queue-status");
    expect(directory.props.children).not.toContain("/Users/");
    const [prefix, suffix] = directory.props.children.split("/");
    expect(prefix).toBe("...");
    expect(cwd.endsWith(suffix)).toBe(true);
    expect(styleOf(directory.props.style).fontFamily).toBe("monospace");
    const copy = cell(row, "工作目录").findByType(Pressable);
    expect(copy.props).toMatchObject({ title: cwd, accessibilityLabel: `复制工作目录 ${cwd}` });
    await act(async () => copy.props.onPress());
    expect(mock.copy).toHaveBeenCalledWith(cwd);
    mock.copy.mockRejectedValueOnce(new Error("clipboard unavailable"));
    await act(async () => copy.props.onPress());
    expect(mock.error).toHaveBeenCalledWith("无法复制工作目录，请重试。");
    const idButton = cell(row, "会话ID").findByType(Pressable);
    expect(idButton.props.accessibilityLabel).toBe(`复制会话 ID ${sessionId}`);
    expect(idButton.findByType(Text).props).toMatchObject({
      children: sessionId,
      title: sessionId,
    });
    expect(styleOf(idButton.findByType(Text).props.style)).toMatchObject({
      fontSize: 12,
      fontFamily: "monospace",
    });
    expect(idButton.findByType(Text).props.numberOfLines).toBeUndefined();
    const childTitle = cell(rows()[2], "会话主题");
    expect(styleOf(childTitle.props.style).paddingLeft).toBeGreaterThan(
      styleOf(cell(row, "会话主题").props.style).paddingHorizontal as number,
    );
    expect(childTitle.findAllByType(Text).map((text) => text.props.children)).toContain("subagent");
  });

  it("uses exact selected-period tokens for every share and bar even when displayed totals round", async () => {
    await render();
    const tokenCell = cell(rows()[2], "Token总量");
    expect(tokenCell.findByType(TokenShareCell).props).toMatchObject({ tokens: 1002, total: 4003 });
    expect(tokenCell.findAllByType(Text).map((text) => text.props.children)).toEqual(["1K", "25%"]);
    const shareBar = tokenCell
      .findAllByType(View)
      .find((view) => styleOf(view.props.style).height === "100%")!;
    expect(styleOf(shareBar.props.style)).toMatchObject({
      width: `${(1002 / 4003) * 100}%`,
      backgroundColor: lightTheme.colors.statusSuccess,
    });
    expect(styleOf(shareBar.props.style).width).not.toBe("25%");
    await selectPeriod("昨日");
    for (const row of rows()) {
      const share = cell(row, "Token总量").findByType(TokenShareCell);
      expect(share.props.total).toBe(5010);
    }
    await selectPeriod("本周");
    expect(cell(rows()[0], "Token总量").findByType(TokenShareCell).props).toMatchObject({
      tokens: 5000,
      total: 15000,
    });
  });

  it("counts unique main sessions and subagents independently from model and directory detail rows", async () => {
    const data = snapshot();
    data.sessions.push(
      { ...data.sessions[0], model: "Delta", todayTokens: 5 },
      { ...data.sessions[1], cwd: "/work/subagent", todayTokens: 6 },
      { ...data.sessions[2], sessionId: "another-main", todayTokens: 7 },
    );
    await render({ snapshot: data });
    expect(allText()).toContain("6 条明细 · 3 个会话（2 个主会话 + 1 个 subagent）");
    await selectPeriod("昨日");
    expect(allText()).toContain("5 条明细 · 4 个会话（3 个主会话 + 1 个 subagent）");
  });

  it("preserves unavailable response times and valid zero response counts", async () => {
    const data = snapshot();
    data.sessions[2].responses.today = { firstAt: null, lastAt: null, count: 0 };
    await render({ snapshot: data });
    expect(cellText(rows()[0], "响应时间")).toBe("未提供");
    expect(cellText(rows()[0], "响应次数")).toBe("0");
  });

  it("formats response ranges in the statistics time zone and switches counts with the selected period", async () => {
    const data = snapshot();
    data.sessions[2].responses = {
      today: { count: 1234, firstAt: Date.UTC(2026, 10, 20, 0), lastAt: Date.UTC(2026, 10, 20, 2) },
      yesterday: {
        count: 2,
        firstAt: Date.UTC(2026, 10, 18, 18),
        lastAt: Date.UTC(2026, 10, 19, 15),
      },
      week: { count: 1236, firstAt: Date.UTC(2026, 10, 18, 18), lastAt: Date.UTC(2026, 10, 20, 2) },
    };
    const responseCells = () => {
      const row = rows().find(
        (item) => cell(item, "工作目录").findByType(Text).props.accessibilityLabel === "/work/b",
      )!;
      return { time: cellText(row, "响应时间"), count: cellText(row, "响应次数") };
    };
    await render({ snapshot: data });
    expect(allText()).toContain("响应时间");
    expect(allText()).toContain("响应次数");
    expect(responseCells()).toEqual({
      time: "2026/11/20 08:00:00\n至 2026/11/20 10:00:00",
      count: "1,234",
    });
    await selectPeriod("昨日");
    expect(responseCells()).toEqual({
      time: "2026/11/19 02:00:00\n至 2026/11/19 23:00:00",
      count: "2",
    });
    await selectPeriod("本周");
    expect(responseCells()).toEqual({
      time: "2026/11/19 02:00:00\n至 2026/11/20 10:00:00",
      count: "1,236",
    });
    await act(async () =>
      tree.update(<ControlledDetails {...defaultProps} snapshot={{ ...data, timeZone: "UTC" }} />),
    );
    expect(responseCells()).toEqual({
      time: "2026/11/18 18:00:00\n至 2026/11/20 02:00:00",
      count: "1,236",
    });
  });

  it("keeps each session's model and directory rows together before its subagents", async () => {
    const data = snapshot();
    Object.freeze(data.sessions);
    await render({ snapshot: data });
    expect(cellTexts()).toMatchObject([
      { sessionId, model: "Alpha", cwd: ".../b", tokens: "2K" },
      { sessionId, model: "Alpha", cwd: ".../a", tokens: "1K" },
      { sessionId: subagentId, model: "Beta", cwd: ".../a", tokens: "1K" },
    ]);
    expect(
      rows()[2]
        .findAllByType(Text)
        .some((node) => node.props.children === "subagent"),
    ).toBe(true);
    expect(
      rows()[0]
        .findAllByType(Text)
        .some((node) => node.props.children === "subagent"),
    ).toBe(false);
    expect(
      rows()[2]
        .findAllByType(Text)
        .some((node) => node.props.accessibilityLabel === "1,002 tokens"),
    ).toBe(true);
    expect(
      tree.root.findByProps({ accessibilityLabel: "今日Token总量：4,003 tokens" }).props.children,
    ).toBe("今日 Token 总量 · 4K");
    expect(data.sessions.map((row) => row.todayTokens)).toEqual([1001, 1002, 2000, 0]);
    expect(allText()).toContain("排查 Token 用量");
  });

  it("connects actual parent groups with continuous sibling and ancestor lines across detail rows", async () => {
    const data = snapshot();
    data.sessions[2].responses.today = responseSummary(1, Date.UTC(2026, 10, 20, 4));
    const secondChild = {
      ...data.sessions[1],
      sessionId: "second-child",
      title: "第二个子会话",
      todayTokens: 5000,
      responses: {
        ...data.sessions[1].responses,
        today: responseSummary(1, Date.UTC(2026, 10, 20, 5)),
      },
    };
    data.sessions.push(
      secondChild,
      {
        ...secondChild,
        model: "Delta",
        cwd: "/work/other",
        todayTokens: 50,
        responses: {
          ...secondChild.responses,
          today: responseSummary(1, Date.UTC(2026, 10, 20, 2)),
        },
      },
      {
        ...secondChild,
        sessionId: "grandchild",
        parentSessionId: secondChild.sessionId,
        title: "嵌套子会话",
        todayTokens: 100,
        responses: {
          ...secondChild.responses,
          today: responseSummary(1, Date.UTC(2026, 10, 20, 3)),
        },
      },
    );
    await render({ snapshot: data });
    expect(cellTexts().map((row) => row.sessionId)).toEqual([
      sessionId,
      sessionId,
      "second-child",
      "second-child",
      "grandchild",
      subagentId,
    ]);
    expect(rows()[0].findAllByProps({ testID: "trae-session-tree-lines" })).toHaveLength(0);
    expect(rows()[1].findAllByProps({ testID: "trae-session-tree-lines" })).toHaveLength(0);
    for (const row of rows()) {
      expect(styleOf(cell(row, "会话主题").props.style)).toMatchObject({
        alignSelf: "stretch",
        justifyContent: "center",
      });
      expect(row.findByType(TokenShareCell).props.total).toBe(9153);
    }
    const firstChild = rows()[2];
    expect(firstChild.findByProps({ testID: "trae-session-tree-lines" }).props).toMatchObject({
      "aria-hidden": true,
      pointerEvents: "none",
    });
    expect(
      styleOf(firstChild.findByProps({ testID: "trae-session-tree-branch" }).props.style),
    ).toMatchObject({
      left: 22,
      top: -1,
      bottom: "50%",
      width: 8,
      borderLeftWidth: 1.5,
      borderBottomWidth: 1.5,
      borderColor: lightTheme.colors.foregroundMuted,
    });
    expect(
      styleOf(firstChild.findByProps({ testID: "trae-session-tree-continuation" }).props.style),
    ).toMatchObject({ left: 22, top: "50%", bottom: 0 });
    const extraDetail = rows()[3];
    expect(extraDetail.findAllByProps({ testID: "trae-session-tree-branch" })).toHaveLength(0);
    expect(
      styleOf(extraDetail.findByProps({ testID: "trae-session-tree-continuation" }).props.style),
    ).toMatchObject({ left: 22, top: -1, bottom: 0 });
    const grandchild = rows()[4];
    expect(styleOf(cell(grandchild, "会话主题").props.style).paddingLeft).toBe(60);
    expect(
      styleOf(grandchild.findByProps({ testID: "trae-session-tree-ancestor" }).props.style),
    ).toMatchObject({ left: 22, top: -1, bottom: 0 });
    expect(
      styleOf(grandchild.findByProps({ testID: "trae-session-tree-branch" }).props.style),
    ).toMatchObject({ left: 46, borderBottomLeftRadius: 6 });
    const lastChild = rows()[5];
    expect(styleOf(cell(lastChild, "会话主题").props.style).paddingLeft).toBe(36);
    expect(lastChild.findAllByProps({ testID: "trae-session-tree-continuation" })).toHaveLength(0);
    expect(lastChild.findAllByProps({ testID: "trae-session-tree-ancestor" })).toHaveLength(0);
    expect(
      styleOf(lastChild.findByProps({ testID: "trae-session-tree-branch" }).props.style),
    ).toMatchObject({ left: 22, borderBottomLeftRadius: 6 });
    await selectSort("time");
    expect(cellTexts().map((row) => row.sessionId)).toEqual([
      sessionId,
      sessionId,
      "second-child",
      "second-child",
      "grandchild",
      subagentId,
    ]);
    expect(rows()[4].findAllByProps({ testID: "trae-session-tree-ancestor" })).toHaveLength(1);
    await selectSort("time");
    expect(cellTexts().map((row) => [row.sessionId, row.cwd])).toEqual([
      [sessionId, ".../a"],
      [sessionId, ".../b"],
      [subagentId, ".../a"],
      ["second-child", ".../other"],
      ["second-child", ".../a"],
      ["grandchild", ".../a"],
    ]);
    const firstSibling = rows()[2];
    expect(firstSibling.findAllByProps({ testID: "trae-session-tree-continuation" })).toHaveLength(
      1,
    );
    expect(
      styleOf(firstSibling.findByProps({ testID: "trae-session-tree-branch" }).props.style)
        .borderBottomLeftRadius,
    ).toBe(0);
    const finalSibling = rows()[3];
    expect(finalSibling.findAllByProps({ testID: "trae-session-tree-continuation" })).toHaveLength(
      0,
    );
    expect(
      styleOf(finalSibling.findByProps({ testID: "trae-session-tree-branch" }).props.style)
        .borderBottomLeftRadius,
    ).toBe(6);
    expect(rows()[4].findAllByProps({ testID: "trae-session-tree-branch" })).toHaveLength(0);
    expect(rows()[5].findAllByProps({ testID: "trae-session-tree-ancestor" })).toHaveLength(0);
    expect(
      styleOf(rows()[5].findByProps({ testID: "trae-session-tree-branch" }).props.style).left,
    ).toBe(46);
    expect(rows().map((row) => row.findByType(TokenShareCell).props.total)).toEqual([
      9153, 9153, 9153, 9153, 9153, 9153,
    ]);
  });

  it("keeps a filtered subagent separate when its parent is hidden", async () => {
    await render({ query: "Beta" });
    expect(cellTexts().map((row) => row.sessionId)).toEqual([subagentId]);
    expect(allText()).toContain("subagent");
    expect(tree.root.findAllByProps({ testID: "trae-session-tree-lines" })).toHaveLength(0);
    expect(rows()[0].findByType(TokenShareCell).props.total).toBe(4003);
    await act(async () =>
      tree.update(<ControlledDetails {...defaultProps} query="排查 Token 用量" />),
    );
    expect(cellTexts().map((row) => row.sessionId)).toEqual([sessionId, subagentId]);
    expect(tree.root.findAllByProps({ testID: "trae-session-tree-branch" })).toHaveLength(1);
    expect(rows()[0].findByType(TokenShareCell).props.total).toBe(4003);
  });

  it("does not connect a subagent to another session with the same title and directory", async () => {
    const data = snapshot();
    data.sessions[1].parentSessionId = "absent-parent";
    await render({ snapshot: data });
    expect(cellTexts().map((row) => row.sessionId)).toEqual([sessionId, sessionId, subagentId]);
    expect(allText()).toContain("subagent");
    expect(tree.root.findAllByProps({ testID: "trae-session-tree-lines" })).toHaveLength(0);
    data.sessions[1].parentSessionId = sessionId;
    data.sessions[0].todayTokens = 0;
    data.sessions[2].todayTokens = 0;
    await act(async () =>
      tree.update(<ControlledDetails {...defaultProps} snapshot={{ ...data }} />),
    );
    expect(cellTexts().map((row) => row.sessionId)).toEqual([subagentId]);
    expect(tree.root.findAllByProps({ testID: "trae-session-tree-lines" })).toHaveLength(0);
  });

  it("switches periods, totals and time boundaries and shows missing titles and directories", async () => {
    await render();
    expect(
      tree.root.findByProps({ accessibilityLabel: "今日" }).props.accessibilityState.checked,
    ).toBe(true);
    expect(allText()).toContain("Asia/Singapore");
    expect(allText()).toContain("今日起始：2026/11/20 00:00:00");
    expect(allText()).not.toContain("上次成功更新");
    expect(allText()).not.toContain("自动刷新开启");
    expect(allText()).not.toContain("按会话、模型和工作目录统计");
    await selectPeriod("昨日");
    expect(cellTexts()).toMatchObject([
      { sessionId: "missing", model: "Gamma", cwd: "未提供", tokens: "3K", responseCount: "2" },
      { sessionId, model: "Alpha", cwd: ".../b", tokens: "10", responseCount: "1" },
      { sessionId: subagentId, model: "Beta", cwd: ".../a", tokens: "2K", responseCount: "1" },
    ]);
    expect(rows()[0].findByProps({ role: "rowheader" }).findByType(Text).props.children).toBe(
      "未提供",
    );
    expect(
      tree.root.findByProps({ accessibilityLabel: "昨日Token总量：5,010 tokens" }),
    ).toBeDefined();
    expect(allText()).toContain("昨日起始：2026/11/19 00:00:00");
    await selectPeriod("本周");
    expect(rows()).toHaveLength(4);
    expect(cellTexts()[0]).toMatchObject({
      sessionId,
      model: "Alpha",
      cwd: ".../b",
      tokens: "5K",
    });
    expect(
      tree.root.findByProps({ accessibilityLabel: "本周Token总量：15,000 tokens" }),
    ).toBeDefined();
    expect(allText()).toContain("本周起始：2026/11/16 00:00:00");
  });

  it("copies the session ID directly and reports clipboard failures", async () => {
    await render();
    const idButton = cell(rows()[0], "会话ID").findByType(Pressable);
    await act(async () => idButton.props.onPress());
    expect(mock.copy).toHaveBeenCalledWith(sessionId);
    expect(mock.error).not.toHaveBeenCalled();
    mock.copy.mockRejectedValueOnce(new Error("cannot copy"));
    await act(async () => idButton.props.onPress());
    expect(mock.error).toHaveBeenCalledWith("无法复制会话 ID，请重试。");
  });

  it.each(themeCases)(
    "uses valid theme colors and scrollable native components in $name",
    async ({ theme, compact }) => {
      await render({ theme, layout: { compact, platform: compact ? "ios" : "web" } });
      const allowed = Object.values(theme.colors);
      for (const node of tree.root.findAllByType(Text))
        expect(allowed).toContain(styleOf(node.props.style).color);
      for (const branch of tree.root.findAllByProps({ testID: "trae-session-tree-branch" })) {
        const color = styleOf(branch.props.style).borderColor as string;
        expect(color).toBe(theme.colors.foregroundMuted);
        expect(contrast(color, theme.colors.surface0)).toBeGreaterThanOrEqual(3);
      }
      for (const button of tree.root.findAllByType(Pressable)) {
        for (const pressed of [false, true]) {
          const style = styleOf(
            typeof button.props.style === "function"
              ? button.props.style({ pressed })
              : button.props.style,
          );
          if (style.backgroundColor) expect(allowed).toContain(style.backgroundColor);
          if (style.borderColor) expect(allowed).toContain(style.borderColor);
          if (compact) {
            const extraHeight =
              button.props.accessibilityRole === "radio"
                ? button.props.hitSlop.top + button.props.hitSlop.bottom
                : 0;
            expect(Number(style.minHeight) + extraHeight).toBeGreaterThanOrEqual(44);
          }
        }
      }
      expect(tree.root.findByType(ScrollView).props.horizontal).toBe(true);
      expect(styleOf(tree.root.findByProps({ role: "table" }).props.style).minWidth).toBe(1080);
      const widths = {
        会话主题: 190,
        模型: 125,
        会话ID: 220,
        工作目录: 155,
        Token总量: 135,
        响应时间: 180,
        响应次数: 75,
      };
      const headers = tree.root.findAllByProps({ role: "columnheader" });
      const tokenHeader = headers.find((node) => node.props.accessibilityLabel === "Token总量")!;
      expect(styleOf(tokenHeader.props.style).alignItems).toBe("flex-end");
      expect(styleOf(tokenHeader.findByType(Pressable).props.style)).toMatchObject({
        alignSelf: "stretch",
        justifyContent: "flex-end",
      });
      expect(
        headers.reduce((sum, header) => sum + (styleOf(header.props.style).width as number), 0),
      ).toBe(1080);
      for (const [column, width] of Object.entries(widths)) {
        const header = headers.find((node) => node.props.accessibilityLabel === column)!;
        expect(styleOf(header.props.style)).toMatchObject({
          width,
          paddingHorizontal: 12,
          paddingVertical: 0,
          minHeight: compact ? 44 : 40,
          justifyContent: "center",
        });
        for (const row of rows()) {
          const bodyCell = cell(row, column);
          expect(styleOf(bodyCell.props.style)).toMatchObject({
            width,
            paddingHorizontal: 12,
            paddingVertical: compact ? 12 : 10,
          });
        }
      }
      for (const row of rows()) {
        expect(styleOf(cell(row, "响应时间").findByType(Text).props.style)).toMatchObject({
          fontSize: 12,
          lineHeight: 18,
        });
      }
      expect(styleOf(tree.root.findByProps({ role: "table" }).props.style).borderRadius).toBe(12);
      const summary = tree.root.findByProps({ testID: "trae-session-usage-summary" });
      expect(styleOf(summary.props.style).flexDirection).toBe(compact ? "column" : "row");
      expect(styleOf(summary.props.style).justifyContent).toBe("space-between");
      const total = tree.root.findByProps({ accessibilityLabel: "今日Token总量：4,003 tokens" });
      expect(styleOf(total.props.style)).toMatchObject({
        fontSize: 16,
        fontVariant: ["tabular-nums"],
      });
      const segment = tree.root.findByProps({ accessibilityRole: "radiogroup" });
      expect(styleOf(segment.props.style).backgroundColor).toBe(theme.colors.surface2);
      for (const radio of segment.findAllByType(Pressable)) {
        const selected = radio.props.accessibilityState.checked;
        const style = styleOf(radio.props.style({ pressed: false }));
        expect(style.backgroundColor).toBe(
          selected ? theme.colors.surface0 : theme.colors.surface2,
        );
        expect(style.borderWidth ?? 0).toBe(0);
      }
      expect(
        tree.root
          .findAll((node) => typeof node.type === "string")
          .every((node) =>
            ["View", "Text", "Pressable", "ScrollView", "Icon"].includes(node.type as string),
          ),
      ).toBe(true);
    },
  );

  it.each(["android", "ios"] as const)(
    "renders details on native %s",
    async (platform: PluginHostProps["layout"]["platform"]) => {
      await render({ theme: darkTheme, layout: { compact: true, platform } });
      expect(rows()).toHaveLength(3);
      await selectPeriod("昨日");
      expect(cellTexts()[0].sessionId).toBe("missing");
      for (const row of rows()) {
        expect(styleOf(cell(row, "会话ID").findByType(Text).props.style).fontFamily).toBe(
          platform === "ios" ? "Menlo" : "monospace",
        );
        expect(styleOf(cell(row, "工作目录").findByType(Text).props.style).fontFamily).toBe(
          platform === "ios" ? "Menlo" : "monospace",
        );
      }
    },
  );

  it("updates colors when the live theme changes", async () => {
    await render();
    await act(async () => tree.update(<ControlledDetails {...defaultProps} theme={darkTheme} />));
    for (const node of tree.root.findAllByType(Text))
      expect(Object.values(darkTheme.colors)).toContain(styleOf(node.props.style).color);
    for (const node of tree.root.findAllByType(View)) {
      const background = styleOf(node.props.style).backgroundColor;
      if (background) expect(Object.values(darkTheme.colors)).toContain(background);
    }
  });

  it("reads live colors again when the theme and colors objects retain their identity", async () => {
    let current = lightTheme.colors;
    const theme = {
      colors: new Proxy(lightTheme.colors, {
        get: (_target, key) => current[key as keyof typeof current],
      }),
    };
    await render({ theme });
    current = darkTheme.colors;
    await act(async () => tree.update(<ControlledDetails {...defaultProps} theme={theme} />));
    for (const text of tree.root.findAllByType(Text))
      expect(Object.values(darkTheme.colors)).toContain(styleOf(text.props.style).color);
    expect(styleOf(tree.root.findByProps({ role: "table" }).props.style)).toMatchObject({
      backgroundColor: darkTheme.colors.surface0,
      borderColor: darkTheme.colors.border,
    });
    const segment = tree.root.findByProps({ accessibilityRole: "radiogroup" });
    expect(styleOf(segment.props.style).backgroundColor).toBe(darkTheme.colors.surface2);
    for (const radio of segment.findAllByType(Pressable)) {
      expect(styleOf(radio.props.style({ pressed: false })).backgroundColor).toBe(
        radio.props.accessibilityState.checked
          ? darkTheme.colors.surface0
          : darkTheme.colors.surface2,
      );
    }
  });

  it("shows initial loading without presenting zero usage or empty results", async () => {
    await render({ snapshot: null, isPending: true });
    expect(allText()).toContain('"type":"Loading"');
    expect(allText()).not.toContain("暂无Token消耗明细");
    expect(allText()).toContain("—");
    expect(allText()).not.toContain("0 条明细");
    expect(allText()).not.toContain("0 个会话");
    expect(
      tree.root.findByProps({ accessibilityLabel: "今日Token总量：未获取" }).props.children,
    ).toBe("今日 Token 总量 · —");
    expect(rows()).toHaveLength(0);
  });

  it.each([
    { name: "no records", sessions: [] },
    {
      name: "records with zero selected-period tokens",
      sessions: [{ ...snapshot().sessions[0], todayTokens: 0 }],
    },
  ])("shows an empty selected period with $name", async ({ sessions }) => {
    await render({ snapshot: { ...snapshot(), sessions } });
    expect(allText()).toContain("暂无Token消耗明细");
    expect(tree.root.findByProps({ accessibilityLabel: "今日Token总量：0 tokens" })).toBeDefined();
    expect(allText()).toContain("0 条明细 · 0 个会话（0 个主会话 + 0 个 subagent）");
    expect(rows()).toHaveLength(0);
  });

  it("shows initial RPC failure and a server refresh error without a snapshot", async () => {
    await render({ snapshot: null, refreshError: "宿主读取失败" });
    expect(tree.root.findAllByProps({ accessibilityRole: "alert" })).toHaveLength(1);
    expect(allText()).toContain("暂时无法统计会话Token消耗明细。");
    expect(allText()).toContain("宿主读取失败");
    expect(allText()).not.toContain("暂无Token消耗明细");
  });

  it("keeps a returned snapshot visible during refreshing and server refresh failure", async () => {
    await render({ isPending: true, refreshError: "明细读取失败" });
    expect(rows()).toHaveLength(3);
    expect(allText()).toContain("明细读取遇到问题，以下为已获取的数据。");
    expect(allText()).toContain("明细读取失败");
    expect(allText()).not.toContain('"type":"Loading"');
    await selectPeriod("昨日");
    expect(cellTexts()[0].sessionId).toBe("missing");
  });

  it("shows fresh tokens and cached titles when only title reading fails", async () => {
    const data = snapshot();
    data.sessions[0].todayTokens = 10_000;
    await render({
      snapshot: data,
      refreshError: "会话主题读取失败，已保留本次用量明细及已缓存的主题。",
    });
    expect(cellTexts()[0]).toMatchObject({
      sessionId,
      model: "Alpha",
      cwd: ".../a",
      tokens: "10K",
    });
    expect(rows()[0].findByProps({ role: "rowheader" }).findByType(Text).props.children).toBe(
      "排查 Token 用量",
    );
    expect(allText()).toContain("明细读取遇到问题，以下为已获取的数据。");
    expect(allText()).toContain("会话主题读取失败，已保留本次用量明细及已缓存的主题。");
    expect(
      tree.root.findByProps({ accessibilityLabel: "今日Token总量：13,002 tokens" }),
    ).toBeDefined();
  });
});
