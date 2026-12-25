import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useSyncExternalStore, type ComponentType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { darkTheme, lightTheme } from "./__tests__/themes.js";
import { contributeWorkspaceConversationCounts } from "./workspace-conversation-counts.js";

const {
  useAgents,
  useWorkspaceLayout,
  platformState,
  animatedLoop,
  animatedTiming,
  animatedStart,
  animatedStop,
  animatedSetValue,
  animatedInterpolate,
} = vi.hoisted(() => {
  const start = vi.fn();
  const stop = vi.fn();
  const setValue = vi.fn();
  const interpolate = vi.fn(() => "0deg");
  return {
    useAgents: vi.fn(),
    useWorkspaceLayout: vi.fn(),
    platformState: { OS: "web" as "web" | "ios" | "android" },
    animatedLoop: vi.fn(() => ({ start, stop })),
    animatedTiming: vi.fn((value, config) => ({ value, config })),
    animatedStart: start,
    animatedStop: stop,
    animatedSetValue: setValue,
    animatedInterpolate: interpolate,
  };
});
vi.mock("@getpaseo/plugin/client", () => ({ useAgents, useWorkspaceLayout }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  WorkspaceRowBadge: "WorkspaceRowBadge",
}));
vi.mock("react-native", () => ({
  Animated: {
    Value: class {
      value: number;
      constructor(value: number) {
        this.value = value;
      }
      setValue = animatedSetValue;
      interpolate = animatedInterpolate;
    },
    View: "AnimatedView",
    loop: animatedLoop,
    timing: animatedTiming,
  },
  Easing: { linear: "linear" },
  Platform: platformState,
  Text: "Text",
  View: "View",
}));

type Agent = Pick<
  PluginAgentSnapshot,
  "id" | "workspaceId" | "status" | "requiresAttention" | "attentionReason"
> & { hostId: string };
const host = { id: "local", label: "Local" };
const workspaceId = "hi";
const chat = (agentId: string) => ({ panelId: "paseo/agent", params: { agentId } });
const agent = (id: string, status: Agent["status"], extra: Partial<Agent> = {}): Agent => ({
  id,
  status,
  hostId: host.id,
  workspaceId,
  requiresAttention: false,
  attentionReason: null,
  ...extra,
});

let agents: Agent[];
let tabs: ReturnType<typeof chat>[];
let tree: ReactTestRenderer | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function notify() {
  for (const listener of listeners) listener();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  platformState.OS = "web";
  agents = [];
  tabs = [];
  useWorkspaceLayout.mockImplementation(function useTestWorkspaceLayout(_id, select) {
    return select({ tabs: useSyncExternalStore(subscribe, () => tabs) });
  });
  useAgents.mockImplementation(function useTestAgents({
    hosts,
    where,
    groupBy,
  }: {
    hosts: string[];
    where: (item: Agent) => boolean;
    groupBy: (item: Agent) => string[];
  }) {
    const snapshot = useSyncExternalStore(subscribe, () => agents);
    const groups = new Map<string, Agent[]>();
    for (const item of snapshot) {
      if (!hosts.includes(item.hostId) || !where(item)) continue;
      for (const key of groupBy(item)) {
        const group = groups.get(key);
        if (group) group.push(item);
        else groups.set(key, [item]);
      }
    }
    return Array.from(groups, ([key, items]) => ({ key, items }));
  });
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function registerBadge() {
  const remove = vi.fn();
  const addWorkspaceRowBadgeItem = vi.fn(
    (_item: { Component: ComponentType<PluginHostProps & { workspaceId: string }> }) => remove,
  );
  const dispose = contributeWorkspaceConversationCounts({
    addWorkspaceRowBadgeItem,
  } as unknown as PluginClientContext);
  const { Component } = addWorkspaceRowBadgeItem.mock.calls[0][0];
  return { Component, dispose, remove };
}

type RenderedNode = {
  type: string;
  props: Record<string, unknown>;
  children?: (RenderedNode | string)[] | null;
};

function badgeNodes(): RenderedNode[] {
  const rendered = tree?.toJSON() as RenderedNode | RenderedNode[] | null | undefined;
  return Array.isArray(rendered) ? rendered : rendered ? [rendered] : [];
}

function badges() {
  return badgeNodes().map((node) => {
    const [iconNode, textNode] = (node.children ?? []) as [RenderedNode, RenderedNode];
    const iconName =
      iconNode.type === "Icon"
        ? (iconNode.props.name as string)
        : (iconNode.children?.length ?? 0) === 3
          ? "StatusRing"
          : "StatusDot";
    const color = (textNode.props.style as { color: string }).color;
    const label = String(textNode.children?.[0] ?? "");
    return {
      icon: iconName,
      color,
      label,
      accessibilityLabel: node.props.accessibilityLabel as string,
    };
  });
}

describe("sidebar workspace conversation counts", () => {
  it("counts only this host and workspace's open conversation tabs", async () => {
    agents = [
      agent("running", "running"),
      agent("completed", "idle"),
      agent("unread", "idle", { requiresAttention: true, attentionReason: "finished" }),
      agent("failed", "error", { requiresAttention: true, attentionReason: "error" }),
      agent("read-error", "error", { requiresAttention: false, attentionReason: null }),
      agent("pending", "running", { requiresAttention: true, attentionReason: "permission" }),
      agent("initializing", "initializing"),
      agent("no-tab", "running"),
      agent("other-workspace", "running", { workspaceId: "other" }),
      agent("running", "running", { hostId: "remote" }),
      agent("file", "idle"),
    ];
    tabs = [
      chat("running"),
      chat("completed"),
      chat("unread"),
      chat("failed"),
      chat("read-error"),
      chat("pending"),
      chat("initializing"),
      chat("other-workspace"),
      { panelId: "paseo/file", params: { agentId: "file" } },
    ];
    const { Component, dispose, remove } = registerBadge();
    await act(async () => {
      tree = create(
        <Component
          workspaceId={workspaceId}
          host={host}
          layout={{ compact: false, platform: "web" }}
          theme={lightTheme}
        />,
      );
    });
    expect(badges()).toEqual([
      { icon: "CircleAlert", color: "#b37824", label: "1", accessibilityLabel: "待处理 1" },
      { icon: "CircleX", color: "#f12e2f", label: "1", accessibilityLabel: "失败 1" },
      { icon: "StatusRing", color: "#268ae0", label: "1", accessibilityLabel: "运行中 1" },
      { icon: "StatusDot", color: "#299f51", label: "1", accessibilityLabel: "未读 1" },
      {
        icon: "StatusDot",
        color: lightTheme.colors.foregroundMuted,
        label: "1",
        accessibilityLabel: "已完成 1",
      },
    ]);
    expect(useWorkspaceLayout).toHaveBeenCalledWith(workspaceId, expect.any(Function));
    dispose();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("uses Paseo dark statusDot colors on dark themes", async () => {
    agents = [
      agent("pending", "running", { requiresAttention: true, attentionReason: "permission" }),
      agent("failed", "error", { requiresAttention: true, attentionReason: "error" }),
      agent("running", "running"),
      agent("unread", "idle", { requiresAttention: true, attentionReason: "finished" }),
      agent("completed", "idle"),
    ];
    tabs = [chat("pending"), chat("failed"), chat("running"), chat("unread"), chat("completed")];
    const { Component } = registerBadge();
    await act(async () => {
      tree = create(
        <Component
          workspaceId={workspaceId}
          host={host}
          layout={{ compact: false, platform: "web" }}
          theme={darkTheme}
        />,
      );
    });
    expect(badges()).toEqual([
      { icon: "CircleAlert", color: "#db932e", label: "1", accessibilityLabel: "待处理 1" },
      { icon: "CircleX", color: "#f7796d", label: "1", accessibilityLabel: "失败 1" },
      { icon: "StatusRing", color: "#5caaf6", label: "1", accessibilityLabel: "运行中 1" },
      { icon: "StatusDot", color: "#35c264", label: "1", accessibilityLabel: "未读 1" },
      {
        icon: "StatusDot",
        color: darkTheme.colors.foregroundMuted,
        label: "1",
        accessibilityLabel: "已完成 1",
      },
    ]);
  });

  it("updates on status changes, reading a result, and closing the chat tab", async () => {
    const { Component } = registerBadge();
    const badge = (
      <Component
        workspaceId={workspaceId}
        host={host}
        layout={{ compact: true, platform: "ios" }}
        theme={lightTheme}
      />
    );
    agents = [agent("chat", "running", { attentionReason: "permission" })];
    tabs = [chat("chat")];
    await act(async () => {
      tree = create(badge);
    });
    expect(badges()).toMatchObject([
      { icon: "CircleAlert", color: "#b37824", label: "1", accessibilityLabel: "待处理 1" },
    ]);

    await act(async () => {
      agents = [agent("chat", "error", { requiresAttention: true, attentionReason: "error" })];
      notify();
    });
    expect(badges()).toMatchObject([
      { icon: "CircleX", color: "#f12e2f", label: "1", accessibilityLabel: "失败 1" },
    ]);

    await act(async () => {
      agents = [agent("chat", "idle", { requiresAttention: true, attentionReason: "finished" })];
      notify();
    });
    expect(badges()).toMatchObject([
      { icon: "StatusDot", color: "#299f51", label: "1", accessibilityLabel: "未读 1" },
    ]);

    await act(async () => {
      agents = [agent("chat", "idle")];
      notify();
    });
    expect(badges()).toMatchObject([
      {
        icon: "StatusDot",
        color: lightTheme.colors.foregroundMuted,
        label: "1",
        accessibilityLabel: "已完成 1",
      },
    ]);

    await act(async () => {
      agents = [agent("chat", "running")];
      notify();
    });
    expect(badges()).toMatchObject([
      { icon: "StatusRing", color: "#268ae0", label: "1", accessibilityLabel: "运行中 1" },
    ]);

    await act(async () => {
      tabs = [];
      notify();
    });
    expect(tree?.toJSON()).toBeNull();
  });

  it("renders Paseo-aligned spinning ring on web and 6px unread green dot", async () => {
    const { Component } = registerBadge();
    agents = [
      agent("running", "running"),
      agent("unread", "idle", { requiresAttention: true, attentionReason: "finished" }),
    ];
    tabs = [chat("running"), chat("unread")];
    const cancel = vi.fn();
    const animate = vi.fn(() => ({ cancel }));
    await act(async () => {
      tree = create(
        <Component
          workspaceId={workspaceId}
          host={host}
          layout={{ compact: false, platform: "web" }}
          theme={lightTheme}
        />,
        {
          createNodeMock: (element) => {
            const props = element.props as { style?: { borderTopColor?: string } } | undefined;
            return element.type === "View" && props?.style?.borderTopColor ? { animate } : null;
          },
        },
      );
    });
    const [runningBadge, unreadBadge] = badgeNodes();
    expect(runningBadge.children?.[0]).toMatchObject({
      type: "View",
      props: { style: { width: 12, height: 12, alignItems: "center", justifyContent: "center" } },
      children: [
        {
          type: "View",
          props: { style: expect.objectContaining({ borderColor: "#268ae0", opacity: 0.3 }) },
        },
        {
          type: "View",
          props: { style: expect.objectContaining({ borderTopColor: "#268ae0", opacity: 0.9 }) },
        },
        {
          type: "View",
          props: {
            style: expect.objectContaining({ width: 6, height: 6, backgroundColor: "#268ae0" }),
          },
        },
      ],
    });
    expect(animate).toHaveBeenCalledWith(
      [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
      { duration: 900, iterations: Number.POSITIVE_INFINITY },
    );
    expect(unreadBadge.children?.[0]).toMatchObject({
      type: "View",
      props: { style: { width: 12, height: 12, alignItems: "center", justifyContent: "center" } },
      children: [
        {
          type: "View",
          props: {
            style: { width: 6, height: 6, borderRadius: 3, backgroundColor: "#299f51" },
          },
        },
      ],
    });
    await act(async () => tree?.unmount());
    tree = undefined;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("animates the running status ring on native and stops on unmount", async () => {
    platformState.OS = "ios";
    const { Component } = registerBadge();
    agents = [agent("running", "running")];
    tabs = [chat("running")];
    await act(async () => {
      tree = create(
        <Component
          workspaceId={workspaceId}
          host={host}
          layout={{ compact: true, platform: "ios" }}
          theme={lightTheme}
        />,
      );
    });
    expect(badgeNodes()[0].children?.[0]).toMatchObject({
      type: "View",
      props: { style: { width: 12, height: 12, alignItems: "center", justifyContent: "center" } },
      children: [
        {
          type: "View",
          props: { style: expect.objectContaining({ borderColor: "#268ae0", opacity: 0.3 }) },
        },
        {
          type: "AnimatedView",
          props: {
            style: [
              expect.objectContaining({ borderTopColor: "#268ae0", opacity: 0.9 }),
              { transform: [{ rotate: "0deg" }] },
            ],
          },
        },
        {
          type: "View",
          props: {
            style: expect.objectContaining({ width: 6, height: 6, backgroundColor: "#268ae0" }),
          },
        },
      ],
    });
    expect(animatedSetValue).toHaveBeenCalledWith(0);
    expect(animatedTiming).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        toValue: 1,
        duration: 900,
        easing: "linear",
        useNativeDriver: true,
      }),
    );
    expect(animatedLoop).toHaveBeenCalledOnce();
    expect(animatedStart).toHaveBeenCalledOnce();
    await act(async () => tree?.unmount());
    tree = undefined;
    expect(animatedStop).toHaveBeenCalledOnce();
  });

  it("hides the entire badge group while every count is zero", async () => {
    const { Component } = registerBadge();
    agents = [agent("starting", "initializing")];
    tabs = [chat("starting")];
    await act(async () => {
      tree = create(
        <Component
          workspaceId={workspaceId}
          host={host}
          layout={{ compact: false, platform: "web" }}
          theme={lightTheme}
        />,
      );
    });
    expect(tree?.toJSON()).toBeNull();
  });

  it("counts pending user input / approval from live agent pendingPermissions even when attentionReason is null", async () => {
    type Handlers = {
      snapshot: (result: {
        entries: { agent: { id: string; pendingPermissions: { id: string }[] } }[];
        pageInfo: { hasMore: boolean };
      }) => void;
      update: (message: {
        type: "agent_update";
        payload:
          | { kind: "upsert"; agent: { id: string; pendingPermissions: { id: string }[] } }
          | { kind: "remove"; agentId: string };
      }) => void;
    };
    let handlers: Handlers | undefined;
    const unsubscribe = vi.fn();
    const release = vi.fn();
    const list = vi.fn().mockResolvedValue({
      subscription: {
        subscribe: vi.fn((next: Handlers) => {
          handlers = next;
          return unsubscribe;
        }),
        release,
      },
    });
    const remove = vi.fn();
    const addWorkspaceRowBadgeItem = vi.fn(
      (_item: { Component: ComponentType<PluginHostProps & { workspaceId: string }> }) => remove,
    );
    const dispose = contributeWorkspaceConversationCounts({
      addWorkspaceRowBadgeItem,
      paseo: { agents: { list } },
    } as unknown as PluginClientContext);
    const { Component } = addWorkspaceRowBadgeItem.mock.calls[0][0];

    // Live Paseo leaves status="running" and attentionReason=null while focused on a question card.
    agents = [agent("ask", "running", { requiresAttention: false, attentionReason: null })];
    tabs = [chat("ask")];
    await act(async () => {
      tree = create(
        <Component
          workspaceId={workspaceId}
          host={host}
          layout={{ compact: false, platform: "web" }}
          theme={lightTheme}
        />,
      );
      await Promise.resolve();
    });
    expect(badges()).toMatchObject([
      { icon: "StatusRing", color: "#268ae0", label: "1", accessibilityLabel: "运行中 1" },
    ]);

    await act(async () => {
      handlers?.snapshot({
        entries: [{ agent: { id: "ask", pendingPermissions: [{ id: "trae-question:1" }] } }],
        pageInfo: { hasMore: false },
      });
      await Promise.resolve();
    });
    expect(badges()).toMatchObject([
      { icon: "CircleAlert", color: "#b37824", label: "1", accessibilityLabel: "待处理 1" },
    ]);

    await act(async () => {
      handlers?.update({
        type: "agent_update",
        payload: { kind: "upsert", agent: { id: "ask", pendingPermissions: [] } },
      });
    });
    expect(badges()).toMatchObject([
      { icon: "StatusRing", color: "#268ae0", label: "1", accessibilityLabel: "运行中 1" },
    ]);

    dispose();
    expect(remove).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("can load on a client without workspace row badges", () => {
    expect(() => contributeWorkspaceConversationCounts({} as PluginClientContext)()).not.toThrow();
  });
});
