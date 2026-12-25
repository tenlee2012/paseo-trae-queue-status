import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ModelLoadMeter,
  ModelStatusNote,
  QuotaMeter,
  TokenShareCell,
  TokenUsageCell,
} from "./model-status-metrics.js";
import { darkTheme, lightTheme, styleOf, themeCases } from "./__tests__/themes.js";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { OS: "web" },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));

let tree: ReactTestRenderer;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  vi.unstubAllGlobals();
});
const text = () =>
  tree.root
    .findAllByType(Text)
    .map((node) => [node.props.children].flat(Infinity).join(""))
    .join(" ");

describe("model status metrics", () => {
  it.each([
    [99, "低负载"],
    [100, "繁忙"],
    [150, "繁忙"],
    [151, "高负载"],
    [214, "高负载"],
  ] as const)("keeps the original load threshold and actual %s%% value", async (value, label) => {
    await act(async () => {
      tree = create(<ModelLoadMeter theme={lightTheme} value={value} />);
    });
    expect(text()).toContain(`${value}%`);
    expect(text()).toContain(label);
    const fill = tree.root
      .findAllByType(View)
      .find((node) => String(styleOf(node.props.style).width).endsWith("%"))!;
    expect(styleOf(fill.props.style).width).toBe(`${Math.min(value, 100)}%`);
  });

  it("keeps a missing quota distinct from a depleted quota", async () => {
    await act(async () => {
      tree = create(<QuotaMeter theme={lightTheme} value={null} />);
    });
    expect(text()).toBe("未提供");
    await act(async () => tree.update(<QuotaMeter theme={lightTheme} value={0} />));
    expect(text()).toContain("0%");
    expect(text()).toContain("已用尽");
  });

  it.each(themeCases)(
    "keeps complete counts, costs and cache details available in $name",
    async ({ theme }) => {
      await act(async () => {
        tree = create(
          <TokenUsageCell
            theme={theme}
            tokens={48_200_000}
            cost={50.2}
            cachedTokens={45_600_000}
          />,
        );
      });
      expect(text()).toContain("48.2M");
      expect(text()).toContain("$50.2");
      expect(text()).toContain("缓存 94.6% · 新增 2.6M");
      expect(tree.root.findAllByType(View)[0].props.title).toBe(
        "缓存 45.6M，新增 2.6M，缓存 94.6%",
      );
      expect(tree.root.findAllByType(View)[0].props.accessibilityLabel).toContain(
        "48,200,000 tokens",
      );
      for (const node of tree.root.findAllByType(Text))
        expect(Object.values(theme.colors)).toContain(styleOf(node.props.style).color);
    },
  );

  it("does not turn missing cache details or pricing into a known zero", async () => {
    await act(async () => {
      tree = create(
        <TokenUsageCell theme={lightTheme} tokens={1000} cost={null} cachedTokens={null} />,
      );
    });
    expect(text()).toContain("$—");
    expect(text()).toContain("缓存明细未提供");
    expect(text()).not.toContain("缓存 0%");
  });

  it("calculates a session share from exact token counts and handles an empty total", async () => {
    await act(async () => {
      tree = create(<TokenShareCell theme={lightTheme} tokens={1001} total={3000} />);
    });
    expect(text()).toContain("33.4%");
    expect(tree.root.findAllByType(View)[0].props.accessibilityLabel).toContain("1,001 tokens");
    await act(async () => tree.update(<TokenShareCell theme={lightTheme} tokens={0} total={0} />));
    expect(text()).toContain("0%");
    expect(text()).not.toContain("NaN");
  });

  it("expands current statistics and keeps its state when the theme changes", async () => {
    await act(async () => {
      tree = create(
        <ModelStatusNote theme={lightTheme} compact={false} summary="30 秒更新">
          <Text style={{ color: lightTheme.colors.foregroundMuted }}>完整统计说明</Text>
        </ModelStatusNote>,
      );
    });
    expect(text()).not.toContain("完整统计说明");
    const button = () => tree.root.findByProps({ accessibilityLabel: "统计口径" });
    await act(async () => button().props.onPress());
    expect(text()).toContain("完整统计说明");
    await act(async () =>
      tree.update(
        <ModelStatusNote theme={darkTheme} compact summary="新更新时间">
          <Text style={{ color: darkTheme.colors.foregroundMuted }}>更新后的统计说明</Text>
        </ModelStatusNote>,
      ),
    );
    expect(button().props.accessibilityState.expanded).toBe(true);
    expect(text()).toContain("更新后的统计说明");
    expect(styleOf(button().props.style).minHeight).toBe(44);
    await act(async () => button().props.onPress());
    expect(text()).not.toContain("更新后的统计说明");
  });
});
