import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelStatus } from "../shared/model-status.js";
import type { ModelUsageSnapshot } from "../shared/model-usage.js";
import { ModelStatusOverview } from "./model-status-overview.js";
import { darkTheme, lightTheme, styleOf, themeCases } from "./__tests__/themes.js";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
const model = (id: string, loadPercent: number | null): ModelStatus => ({
  id,
  name: id === "alpha" ? "Alpha" : id,
  loadPercent,
  weeklyQuotaApplies: false,
  weeklyQuotaRemainingPercent: null,
});
const snapshot = (): ModelUsageSnapshot => ({
  models: [
    {
      model: "ALPHA__max",
      todayTokens: 1000,
      weekTokens: 8000,
      todayCost: 1,
      weekCost: 8,
      todayCachedTokens: 900,
    },
    {
      model: "retired",
      todayTokens: 2000,
      weekTokens: 4000,
      todayCost: 2,
      weekCost: 4,
      todayCachedTokens: 1800,
    },
  ],
  todayStart: Date.UTC(2026, 10, 19, 16),
  weekStart: Date.UTC(2026, 10, 15, 16),
  timeZone: "Asia/Singapore",
  refreshedAt: Date.UTC(2026, 10, 20, 3, 22, 33),
});
type Props = Parameters<typeof ModelStatusOverview>[0];
const defaults: Props = {
  theme: lightTheme,
  compact: false,
  models: [
    model("alpha", 99),
    model("beta", 100),
    model("gamma", 150),
    model("delta", 151),
    model("unknown", null),
  ],
  usage: snapshot(),
  modelError: null,
  usageError: null,
  isRefreshing: false,
};
let tree: ReactTestRenderer;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  vi.unstubAllGlobals();
});
async function render(props: Partial<Props> = {}) {
  await act(async () => {
    tree = create(<ModelStatusOverview {...defaults} {...props} />);
  });
}
const card = (id: string) => tree.root.findByProps({ testID: `trae-overview-${id}` });
const text = (id: string) =>
  card(id)
    .findAllByType(Text)
    .map((node) => [node.props.children].flat().join(""))
    .join(" ");
const grid = () => tree.root.findByProps({ testID: "trae-model-overview" });
const pairs = () =>
  ["first", "second"].map((position) =>
    tree.root.findByProps({ testID: `trae-model-overview-${position}-pair` }),
  );
async function layout(width: number) {
  await act(async () => grid().props.onLayout({ nativeEvent: { layout: { width } } }));
}

describe("model overview cards", () => {
  it("sums all recorded models including ones missing from the current catalog", async () => {
    await render();
    expect(text("tokens")).toContain("3K");
    expect(text("tokens")).toContain("缓存占比：90%");
    expect(text("tokens")).toContain("新增：300");
    expect(text("cost")).toContain("$3");
    expect(text("cost")).toContain("周累计 $12");
    expect(text("cost")).toContain("主要用量模型：retired");
  });
  it("uses catalog display names when a normalized usage model matches", async () => {
    const usage = snapshot();
    usage.models[0].todayTokens = 3000;
    await render({ usage });
    expect(text("cost")).toContain("主要用量模型：Alpha");
  });
  it("sums priced models while annotating unpriced models, and shows unknown only if all today models are unpriced", async () => {
    const usage = snapshot();
    usage.models[1].todayCost = null;
    delete usage.models[1].todayCachedTokens;
    await render({ usage });
    expect(text("tokens")).toContain("3K");
    expect(text("tokens")).toContain("缓存占比：未提供");
    expect(text("tokens")).toContain("新增：未提供");
    expect(text("cost")).toContain("$1");
    expect(text("cost")).toContain("未含 1 个未定价模型");
    expect(text("cost")).toContain("周累计 $12");

    usage.models[0].todayCost = null;
    await render({ usage });
    expect(text("cost")).toContain("$—");
  });
  it("distinguishes unqueried data from a confirmed empty successful scan", async () => {
    await render({ usage: null, models: undefined });
    expect(text("tokens")).toContain("—");
    expect(text("load")).toContain("等待模型数据");
    expect(text("sync")).toContain("等待更新");
    await act(async () =>
      tree.update(
        <ModelStatusOverview {...defaults} usage={{ ...snapshot(), models: [] }} models={[]} />,
      ),
    );
    expect(text("tokens")).toContain("缓存占比：0%");
    expect(text("cost")).toContain("$0");
    expect(text("cost")).toContain("暂无用量");
    expect(text("load")).toContain("0 个繁忙");
    expect(JSON.stringify(tree.toJSON())).not.toContain("NaN");
  });
  it("keeps unknown loads separate and preserves the busy boundary at 100 percent", async () => {
    await render();
    expect(text("load")).toContain("5 个模型");
    expect(text("load")).toContain("1 个低负载");
    expect(text("load")).toContain("3 个繁忙（≥100%）");
    expect(text("load")).not.toContain("模型未提供负载");
  });
  it("formats update time in the host time zone and keeps old values visible when queries fail", async () => {
    await render({ modelError: "failure", usageError: "failure", isRefreshing: true });
    expect(text("sync")).toContain("11:22:33");
    expect(text("sync")).not.toContain("时区：");
    expect(text("sync")).toContain("正在刷新");
    expect(text("sync")).toContain("部分数据读取失败");
    expect(text("tokens")).toContain("3K");
    expect(text("load")).toContain("上次成功数据");
  });
  it.each([false, true])(
    "reflows the same mounted cards using measured container widths with compact=%s",
    async (compact) => {
      await render({ compact });
      const initialGrid = grid();
      const initialPairs = pairs();
      const initialCards = ["tokens", "cost", "load", "sync"].map(card);
      const sizes = [
        { width: 1440, columns: 4 },
        { width: 1440.5, columns: 4 },
        { width: 1120, columns: 4 },
        { width: 1119.999, columns: 2 },
        { width: 1119, columns: 2 },
        { width: 900, columns: 2 },
        { width: 600, columns: 2 },
        { width: 599, columns: 2 },
        { width: 560, columns: 2 },
        { width: 414, columns: 2 },
        { width: 413.5, columns: 2 },
        { width: 600, columns: 2 },
        { width: 1119, columns: 2 },
        { width: 1120.001, columns: 4 },
        { width: 1440, columns: 4 },
      ];
      for (const { width, columns } of sizes) {
        // Resize the same rendered component sequentially.
        // oxlint-disable-next-line no-await-in-loop
        await layout(width);
        expect(grid()).toBe(initialGrid);
        const gridStyle = styleOf(grid().props.style);
        expect(gridStyle).toMatchObject({
          flexDirection: columns === 4 ? "row" : "column",
          flexWrap: "nowrap",
          gap: 14,
        });
        const cards = grid()
          .findAllByType(View)
          .filter((node) => String(node.props.testID).startsWith("trae-overview-"));
        expect(cards.map((node) => node.props.testID)).toEqual([
          "trae-overview-tokens",
          "trae-overview-cost",
          "trae-overview-load",
          "trae-overview-sync",
        ]);
        for (const [index, node] of cards.entries()) {
          expect(node).toBe(initialCards[index]);
          expect(node.parent?.parent).toBe(initialPairs[Math.floor(index / 2)]);
          expect(styleOf(node.props.style).width).toBeUndefined();
          expect(styleOf(node.props.style).flex).toBe(1);
        }
        for (const [index, pair] of pairs().entries()) {
          expect(pair).toBe(initialPairs[index]);
          expect(pair.parent).toBe(initialGrid);
          expect(styleOf(pair.props.style)).toMatchObject({
            flexDirection: "row",
            flexWrap: "nowrap",
            minWidth: 0,
            gap: 14,
          });
          expect(styleOf(pair.props.style).flex).toBe(columns === 4 ? 1 : undefined);
          const groupedCards = pair
            .findAllByType(View)
            .filter((node) => String(node.props.testID).startsWith("trae-overview-"));
          expect(groupedCards).toEqual(initialCards.slice(index * 2, index * 2 + 2));
        }
        expect(text("tokens")).toContain("3K");
        expect(text("cost")).toContain("$3");
        expect(text("load")).toContain("3 个繁忙（≥100%）");
      }
    },
  );
  it("keeps measured widths when the host compact flag changes", async () => {
    await render();
    await layout(560);
    await act(async () => tree.update(<ModelStatusOverview {...defaults} compact />));
    expect(styleOf(grid().props.style).flexDirection).toBe("column");
    expect(pairs()).toHaveLength(2);
    await layout(1440);
    await act(async () => tree.update(<ModelStatusOverview {...defaults} compact={false} />));
    expect(styleOf(grid().props.style).flexDirection).toBe("row");
    expect(pairs()).toHaveLength(2);
  });
  it("preserves KPI and detail sizes, card padding, and the token progress bar", async () => {
    await render();
    await layout(1120);
    for (const id of ["tokens", "cost", "load", "sync"]) {
      expect(styleOf(card(id).props.style).padding).toBe(14);
      const sizes = card(id)
        .findAllByType(Text)
        .map((node) => styleOf(node.props.style).fontSize);
      expect(sizes.filter((size) => size === 22)).toHaveLength(1);
      expect(sizes.every((size) => size === 22 || size === 12)).toBe(true);
    }
    const progress = card("tokens")
      .findAllByType(View)
      .find((node) => node.props.accessible === false);
    expect(progress).toBeDefined();
    expect(styleOf(progress!.props.style)).toMatchObject({
      height: 6,
      backgroundColor: lightTheme.colors.surface2,
    });
    expect(
      progress!.children.map((node) =>
        typeof node === "string" ? node : styleOf(node.props.style).backgroundColor,
      ),
    ).toEqual([lightTheme.colors.statusSuccess, lightTheme.colors.statusSuccess]);
  });
  it.each(themeCases)(
    "uses the host palette and adapts the grid in $name",
    async ({ theme, compact }) => {
      await render({ theme, compact });
      expect(
        tree.root
          .findAllByType(View)
          .filter((node) => String(node.props.testID).startsWith("trae-overview-")),
      ).toHaveLength(4);
      for (const node of tree.root.findAllByType(Text))
        expect(Object.values(theme.colors)).toContain(styleOf(node.props.style).color);
      expect(styleOf(grid().props.style)).toMatchObject({
        flexDirection: "column",
        flexWrap: "nowrap",
        gap: 14,
      });
      await layout(1120);
      for (const id of ["tokens", "cost", "load", "sync"]) {
        expect(styleOf(card(id).props.style)).toMatchObject({
          flex: 1,
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        });
      }
    },
  );
  it("reads new theme tokens even when the theme proxy identity does not change", async () => {
    let current = lightTheme.colors;
    const theme = {
      colors: new Proxy(lightTheme.colors, {
        get: (_target, key) => current[key as keyof typeof current],
      }),
    };
    await render({ theme });
    current = darkTheme.colors;
    await act(async () => tree.update(<ModelStatusOverview {...defaults} theme={theme} />));
    for (const node of tree.root.findAllByType(Text))
      expect(Object.values(darkTheme.colors)).toContain(styleOf(node.props.style).color);
    expect(styleOf(card("tokens").props.style).backgroundColor).toBe(darkTheme.colors.surface0);
  });
});
