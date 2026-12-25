import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueStatusCard } from "./queue-status.js";
import { contributeQueueStatusPill } from "./queue-status-pill.js";
import { contrast, darkTheme, lightTheme, themeCases } from "./__tests__/themes.js";
import type { QueueStatusStreamEvent } from "../shared/queue-status-stream.js";
vi.mock("react-native", () => ({ View: "View", Text: "Text" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (_id: string, select: (agent: { provider: string }) => unknown) =>
    select({ provider: "traecli-queue" }),
}));
vi.mock("@getpaseo/plugin", () => ({
  defineSubscription: <Contract,>(contract: Contract) => contract,
}));
let tree: ReactTestRenderer | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  vi.unstubAllGlobals();
});
function props(theme = lightTheme, active = true, compact = false) {
  return {
    theme,
    layout: { compact, platform: "web" },
    item: { data: { active, message: "测试排队状态" } },
  } as Parameters<typeof QueueStatusCard>[0];
}
describe("queue status themes", () => {
  it.each(themeCases)("adapts active and completed cards in $name", async ({ theme, compact }) => {
    await act(async () => {
      tree = create(<QueueStatusCard {...props(theme, true, compact)} />);
    });
    for (const active of [true, false]) {
      // oxlint-disable-next-line no-await-in-loop
      await act(async () => tree!.update(<QueueStatusCard {...props(theme, active, compact)} />));
      expect(tree!.root.findByType(Text).props.style.color).toBe(theme.colors.foreground);
      expect(tree!.root.findByType(Icon).props.color).toBe(
        active ? theme.colors.accent : theme.colors.foregroundMuted,
      );
      const card = tree!.root.findByType(View).props.style;
      expect(card.backgroundColor).toBe(theme.colors.surface1);
      expect(card.borderColor).toBe(theme.colors.border);
      expect(contrast(theme.colors.foreground, card.backgroundColor)).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("refreshes memoized colors on a live theme switch", async () => {
    await act(async () => {
      tree = create(<QueueStatusCard {...props()} />);
    });
    for (const theme of [darkTheme, lightTheme]) {
      // oxlint-disable-next-line no-await-in-loop
      await act(async () => tree!.update(<QueueStatusCard {...props(theme)} />));
      expect(tree!.root.findByType(Text).props.style.color).toBe(theme.colors.foreground);
      expect(tree!.root.findByType(Icon).props.color).toBe(theme.colors.accent);
      expect(tree!.root.findByType(View).props.style.backgroundColor).toBe(theme.colors.surface1);
    }
  });
});

describe("live queue composer pill", () => {
  it.each(themeCases)(
    "updates and clears beside the composer in $name",
    async ({ theme, compact }) => {
      const release = vi.fn();
      const remove = vi.fn();
      const subscribe = vi.fn(
        (_contract: unknown, _input: unknown, _receive: (event: QueueStatusStreamEvent) => void) =>
          Object.assign(release, { ready: Promise.resolve() }),
      );
      const addComposerPillItem = vi.fn(
        (_item: { Component: React.ComponentType<PluginHostProps & { agentId: string }> }) =>
          remove,
      );
      const dispose = contributeQueueStatusPill({
        subscribe,
        addComposerPillItem,
      } as unknown as PluginClientContext);
      const { Component } = addComposerPillItem.mock.calls[0][0];
      await act(async () => {
        tree = create(
          <Component
            agentId="fixture-agent"
            host={{ id: "fixture-host", label: "Fixture" }}
            layout={{ compact, platform: "web" }}
            theme={theme}
          />,
        );
      });
      expect(tree!.toJSON()).toBeNull();
      const [, input, receive] = subscribe.mock.calls[0];
      expect(input).toEqual({ agentId: "fixture-agent" });
      await act(async () => {
        receive({
          status: {
            active: true,
            message:
              "Too many current requests. Your queue position is 332. Please wait for a while.",
            position: null,
            state: "queued",
          },
        });
      });
      expect(tree!.root.findByType(Text).props.children).toBe("排队第 332 位");
      expect(tree!.root.findByType(View).props.style.backgroundColor).toBe(theme.colors.surface1);
      expect(contrast(theme.colors.foreground, theme.colors.surface1)).toBeGreaterThanOrEqual(4.5);
      await act(async () => {
        receive({
          status: { active: true, message: "Queue position 3", position: 3, state: "queued" },
        });
      });
      expect(tree!.root.findByType(Text).props.children).toBe("排队第 3 位");
      await act(async () => receive({ status: null }));
      expect(tree!.toJSON()).toBeNull();
      await act(async () => tree!.unmount());
      expect(release).toHaveBeenCalledOnce();
      dispose();
      expect(remove).toHaveBeenCalledOnce();
    },
  );
});
