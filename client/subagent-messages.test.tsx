import type {
  PluginClientContext,
  PluginTimelineItemProps,
  PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { Pressable, Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributeSubagentMessages, SubagentMessageRow } from "./subagent-messages.js";
import { subagentMessageSchema, type SubagentMessageSource } from "../shared/subagent-messages.js";
import { styleOf, themeCases } from "./__tests__/themes.js";

const mock = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  return { read: vi.fn(), status: "running" };
});
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => mock.read,
  useAgent: (_id: string, select: (agent: { status: string }) => unknown) =>
    select({ status: mock.status }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", Markdown: "Markdown" }));
vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable" }));

type Transformer = PluginTimelineTransformerContribution<"tool_call">;
const source = (
  messageId = "runtime-message",
  name = "Jason",
  threadId = "runtime",
): SubagentMessageSource => ({
  messageId,
  threadId,
  name,
  role: "worker",
});
const original = (messageId = "runtime-message", sender = "parent", extra = {}) =>
  ({
    type: "tool_call",
    callId: `paseo-agent-message:${messageId}`,
    name: "agent_message",
    status: "completed",
    error: null,
    detail: {
      type: "plain_text",
      text: "Worker update\n\nFull **details** remain available.",
      icon: "bot",
    },
    agentMessage: {
      event: "message",
      sender: { id: sender, title: "https://example.test/parent-title" },
      text: "Worker update\n\nFull **details** remain available.",
    },
    ...extra,
  }) as Parameters<Transformer["transform"]>[0]["item"];

let tree: ReactTestRenderer | undefined;
let cache: QueryClient;
const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {});
  mock.status = "running";
  mock.read.mockReset().mockResolvedValue({ sources: [source()], refreshError: null });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  if (tree) await act(async () => tree!.unmount());
  tree = undefined;
  cache.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const registrations: Array<{ contribution: Transformer; remove: ReturnType<typeof vi.fn> }> = [];
  const removeRenderer = vi.fn();
  const client = {
    addTimelineTransformer: vi.fn((contribution: Transformer) => {
      const registration = { contribution, remove: vi.fn() };
      registrations.push(registration);
      return registration.remove;
    }),
    addTimelineRenderer: vi.fn(() => removeRenderer),
  } as unknown as PluginClientContext;
  const contribution = contributeSubagentMessages(client);
  cleanups.push(contribution.dispose);
  return {
    ...contribution,
    registrations,
    removeRenderer,
    transform(item = original()) {
      return registrations.at(-1)!.contribution.transform({ item, phase: "complete" });
    },
  };
}
async function mount(element: ReactNode) {
  await act(async () => {
    tree = create(<QueryClientProvider client={cache}>{element}</QueryClientProvider>);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
}

describe("subagent message presentation", () => {
  it("replaces only receipt-linked rows, preserving unrelated messages and tool calls", async () => {
    const fixture = setup();
    expect(fixture.transform()).toBeUndefined();
    await mount(<fixture.Observer agentId="parent" hostId="host" sessionKey="native" />);
    const result = fixture.transform()!;
    expect(subagentMessageSchema.parse(result.items[0].data)).toEqual({
      source: source(),
      text: original().agentMessage!.text,
    });
    expect(fixture.transform(original("same-prose-without-receipt"))).toBeUndefined();
    expect(fixture.transform(original("runtime-message", "another-agent"))).toBeUndefined();
    expect(
      fixture.transform(
        original("runtime-message", "parent", {
          agentMessage: undefined,
          name: "ordinary-tool",
        }),
      ),
    ).toBeUndefined();
    expect(
      fixture.transform(original("runtime-message", "parent", { callId: "ordinary-tool" })),
    ).toBeUndefined();
    const remote = original();
    remote.agentMessage!.sender.serverId = "another-host";
    expect(fixture.transform(remote)).toBeUndefined();
  });

  it("attributes actual Paseo 0.15.1 projected rows after agentMessage is omitted", async () => {
    const fixture = setup();
    await mount(<fixture.Observer agentId="parent" hostId="host" sessionKey="native" />);
    const persisted = original();
    const projected = {
      type: persisted.type,
      callId: persisted.callId,
      name: persisted.name,
      detail: persisted.detail,
      status: persisted.status,
      error: persisted.error,
    } as Parameters<Transformer["transform"]>[0]["item"];
    expect(projected.agentMessage).toBeUndefined();
    const result = fixture.transform(projected)!;
    expect(subagentMessageSchema.parse(result.items[0].data)).toEqual({
      source: source(),
      text: persisted.agentMessage!.text,
    });
    expect(
      fixture.transform({ ...projected, callId: "paseo-agent-message:unknown" }),
    ).toBeUndefined();
    expect(fixture.transform({ ...projected, detail: { type: "plain_text" } })).toBeUndefined();
  });

  it("keeps concurrent workers distinct and coalesces visible observers into one host-scoped query", async () => {
    mock.read.mockResolvedValue({
      sources: [source(), source("api-message", "Huygens", "api")],
      refreshError: null,
    });
    const fixture = setup();
    await mount(
      <>
        <fixture.Observer agentId="parent" hostId="host" sessionKey="native" />
        <fixture.Observer agentId="parent" hostId="host" sessionKey="native" />
      </>,
    );
    expect(mock.read).toHaveBeenCalledOnce();
    expect(fixture.transform(original("runtime-message"))!.items[0].data).toMatchObject({
      source: { name: "Jason" },
    });
    expect(fixture.transform(original("api-message"))!.items[0].data).toMatchObject({
      source: { name: "Huygens" },
    });
    expect(cache.getQueryCache().findAll()[0].queryKey).toEqual([
      "trae-subagent-message-sources",
      "host",
      "parent",
      "native",
    ]);
  });

  it("finds late receipts after the parent becomes idle and retains proven names on read failures", async () => {
    mock.read.mockResolvedValueOnce({ sources: [], refreshError: null });
    const fixture = setup();
    await mount(<fixture.Observer agentId="parent" hostId="host" sessionKey="native" />);
    expect(fixture.transform()).toBeUndefined();
    mock.status = "idle";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_001);
    });
    expect(fixture.transform()!.items[0].data).toMatchObject({ source: { name: "Jason" } });
    mock.read.mockResolvedValue({ sources: [], refreshError: "unavailable" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_001);
    });
    expect(fixture.transform()!.items[0].data).toMatchObject({ source: { name: "Jason" } });
    fixture.dispose();
    expect(fixture.registrations.at(-1)!.remove).toHaveBeenCalledOnce();
    expect(fixture.removeRenderer).toHaveBeenCalledOnce();
  });

  it.each(themeCases)(
    "shows a compact attributed summary and expands the exact full message ($name)",
    async ({ theme, compact }) => {
      const text = original().agentMessage!.text;
      const props = {
        agentId: "parent",
        host: { id: "host", label: "Host" },
        item: {
          type: "plugin",
          kind: "trae-subagent-message",
          version: 1,
          data: { source: source(), text },
        },
        timestamp: new Date(),
        layout: { compact, platform: "web" },
        theme,
      } as PluginTimelineItemProps<{ source: SubagentMessageSource; text: string }>;
      await mount(<SubagentMessageRow {...props} />);
      const button = tree!.root.findByType(Pressable);
      expect(button.props.accessibilityState).toEqual({ expanded: false });
      expect(tree!.root.findAllByType(Markdown)).toHaveLength(0);
      expect(
        tree!.root
          .findAllByType(Text)
          .flatMap((node) => node.props.children)
          .join(" "),
      ).toContain("Jason · worker");
      for (const node of tree!.root.findAllByType(Text))
        expect([theme.colors.foreground, theme.colors.foregroundMuted]).toContain(
          styleOf(node.props.style).color,
        );
      await act(async () => {
        button.props.onPress();
      });
      expect(tree!.root.findByType(Markdown).props.children).toBe(text);
      expect(button.props.accessibilityState).toEqual({ expanded: true });
    },
  );
});
