import type { PaseoAgentListResult } from "@getpaseo/client";
import type { PluginAgentSnapshot, PluginCleanup, PluginTheme } from "@getpaseo/plugin";
import * as clientSdk from "@getpaseo/plugin/client";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import type { PluginIconProps } from "@getpaseo/plugin/client/ui";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
} from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";

const SPIN_DURATION_MS = 900;
const BADGE_ICON_SIZE = 12;
const STATUS_DOT_SIZE = 6;

interface WebAnimationHandle {
  cancel(): void;
}

interface AnimatableElement {
  animate?: (
    keyframes: readonly { transform: string }[],
    options: { duration: number; iterations: number },
  ) => WebAnimationHandle;
}

function RunningStatusRingIcon({ size, color }: PluginIconProps) {
  const webRef = useRef<View | null>(null);
  const [spin] = useState(() => (Platform.OS === "web" ? null : new Animated.Value(0)));
  const rotate = useMemo(
    () =>
      spin?.interpolate({
        inputRange: [0, 1],
        outputRange: ["0deg", "360deg"],
      }),
    [spin],
  );

  useEffect(() => {
    if (Platform.OS === "web") {
      const element = webRef.current as AnimatableElement | null;
      if (typeof element?.animate !== "function") return;
      const animation = element.animate(
        [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
        { duration: SPIN_DURATION_MS, iterations: Number.POSITIVE_INFINITY },
      );
      return () => {
        animation.cancel();
      };
    }

    if (!spin) return;
    spin.setValue(0);
    const animation = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: SPIN_DURATION_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    animation.start();
    return () => {
      animation.stop();
    };
  }, [spin]);

  const radius = size / 2;
  const strokeWidth = Math.max(1.5, size * 0.125);
  const dotSize = Math.max(4, Math.round(size * 0.5));
  const boxStyle = {
    width: size,
    height: size,
    alignItems: "center" as const,
    justifyContent: "center" as const,
  };
  const ringStyle = {
    position: "absolute" as const,
    width: size,
    height: size,
    borderRadius: radius,
    borderWidth: strokeWidth,
  };
  const trackStyle = {
    ...ringStyle,
    borderColor: color,
    opacity: 0.3,
  };
  const arcStyle = {
    ...ringStyle,
    borderColor: "transparent",
    borderTopColor: color,
    opacity: 0.9,
  };
  const centerDotStyle = {
    width: dotSize,
    height: dotSize,
    borderRadius: dotSize / 2,
    backgroundColor: color,
  };

  return (
    <View style={boxStyle}>
      <View style={trackStyle} />
      {Platform.OS === "web" ? (
        <View ref={webRef} style={arcStyle} />
      ) : (
        <Animated.View style={[arcStyle, rotate ? { transform: [{ rotate }] } : null]} />
      )}
      <View style={centerDotStyle} />
    </View>
  );
}

function StatusDotIcon({ size, color }: PluginIconProps) {
  return (
    <View
      style={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        style={{
          width: STATUS_DOT_SIZE,
          height: STATUS_DOT_SIZE,
          borderRadius: STATUS_DOT_SIZE / 2,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

const statusBadges = [
  { status: "pending", name: "待处理", icon: "CircleAlert" },
  { status: "failed", name: "失败", icon: "CircleX" },
  { status: "running", name: "运行中", icon: RunningStatusRingIcon },
  { status: "unread", name: "未读", icon: StatusDotIcon },
  { status: "completed", name: "已完成", icon: StatusDotIcon },
] as const;
type ConversationStatus = (typeof statusBadges)[number]["status"];

// Match Paseo's statusDot* palette (lightStatusDotColors / darkStatusDotColors) rather than
// WorkspaceRowBadge's muted metadata statusSuccess/Warning/Danger band.
const LIGHT_STATUS_COLORS: Record<Exclude<ConversationStatus, "completed">, string> = {
  pending: "#b37824",
  failed: "#f12e2f",
  running: "#268ae0",
  unread: "#299f51",
};
const DARK_STATUS_COLORS: Record<Exclude<ConversationStatus, "completed">, string> = {
  pending: "#db932e",
  failed: "#f7796d",
  running: "#5caaf6",
  unread: "#35c264",
};

function isDarkColor(color: string): boolean {
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  let r: number;
  let g: number;
  let b: number;
  if (hex) {
    if (hex.length === 3) {
      r = Number.parseInt(hex[0] + hex[0], 16);
      g = Number.parseInt(hex[1] + hex[1], 16);
      b = Number.parseInt(hex[2] + hex[2], 16);
    } else {
      r = Number.parseInt(hex.slice(0, 2), 16);
      g = Number.parseInt(hex.slice(2, 4), 16);
      b = Number.parseInt(hex.slice(4, 6), 16);
    }
  } else {
    const rgb = color.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!rgb) return false;
    r = Number(rgb[1]);
    g = Number(rgb[2]);
    b = Number(rgb[3]);
  }
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

function statusPalette(theme: PluginTheme): Record<ConversationStatus, string> {
  const active = isDarkColor(theme.colors.surface0) ? DARK_STATUS_COLORS : LIGHT_STATUS_COLORS;
  return {
    ...active,
    completed: theme.colors.foregroundMuted,
  };
}
type Conversation = Pick<
  PluginAgentSnapshot,
  "id" | "workspaceId" | "status" | "requiresAttention" | "attentionReason"
>;
interface WorkspaceLayoutState {
  tabs: readonly {
    panelId: string;
    params: Readonly<Record<string, string | number | undefined>>;
  }[];
}
type WorkspaceRowBadgeProps = PluginHostProps & { workspaceId: string };

function conversationTabIds({ tabs }: WorkspaceLayoutState): string[] {
  const ids: string[] = [];
  for (const { panelId, params } of tabs) {
    if (panelId === "paseo/agent" && typeof params.agentId === "string") ids.push(params.agentId);
  }
  return ids;
}

function conversationStatuses(
  agent: Conversation,
  hasPendingPermission: boolean,
): ConversationStatus[] {
  // Align with Paseo's deriveAgentStateBucket priority and exclusivity.
  if (hasPendingPermission || agent.attentionReason === "permission") return ["pending"];
  if (agent.requiresAttention && agent.attentionReason === "error") return ["failed"];
  if (agent.status === "running") return ["running"];
  if (agent.requiresAttention) return ["unread"];
  if (agent.status === "idle") return ["completed"];
  return [];
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function createPendingPermissionsStore(client: PluginClientContext) {
  let pendingIds: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = () => pendingIds;
  const replace = (next: ReadonlySet<string>) => {
    if (sameStringSet(pendingIds, next)) return;
    pendingIds = next;
    for (const listener of listeners) listener();
  };
  const setAgentPending = (agentId: string, pending: boolean) => {
    if (pendingIds.has(agentId) === pending) return;
    const next = new Set(pendingIds);
    if (pending) next.add(agentId);
    else next.delete(agentId);
    pendingIds = next;
    for (const listener of listeners) listener();
  };

  const agentsApi = client.paseo?.agents;
  if (!agentsApi?.list) {
    return { subscribe, getSnapshot, dispose: () => {} };
  }

  const lifetime = new AbortController();
  let unsubscribe: (() => void) | undefined;
  let revision = 0;
  let changed = new Set<string>();

  const reconcile = async (first: PaseoAgentListResult) => {
    const current = ++revision;
    const updates = new Set<string>();
    changed = updates;
    const next = new Set<string>();
    const cursors = new Set<string>();
    let page = first;
    while (!lifetime.signal.aborted) {
      if (current !== revision) return;
      for (const { agent } of page.entries) {
        if (updates.has(agent.id)) {
          if (pendingIds.has(agent.id)) next.add(agent.id);
        } else if ((agent.pendingPermissions?.length ?? 0) > 0) {
          next.add(agent.id);
        }
      }
      if (!page.pageInfo.hasMore) {
        for (const id of updates) if (pendingIds.has(id)) next.add(id);
        replace(next);
        return;
      }
      const cursor = page.pageInfo.nextCursor;
      if (!cursor || cursors.has(cursor)) throw new Error("Incomplete agent directory page");
      cursors.add(cursor);
      // oxlint-disable-next-line no-await-in-loop
      page = await agentsApi.list({
        includeBackground: true,
        page: { limit: 200, cursor },
        signal: lifetime.signal,
      });
    }
  };

  void agentsApi
    .list({
      subscribe: {},
      includeBackground: true,
      page: { limit: 200 },
      signal: lifetime.signal,
    })
    .then(({ subscription }) => {
      if (lifetime.signal.aborted) {
        subscription.release();
        return undefined;
      }
      unsubscribe = subscription.subscribe({
        snapshot: (snapshot) => {
          void reconcile(snapshot).catch((error: unknown) => {
            if (!lifetime.signal.aborted)
              console.warn("Workspace conversation pending permissions refresh failed", error);
          });
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          if (message.payload.kind === "upsert") {
            changed.add(message.payload.agent.id);
            setAgentPending(
              message.payload.agent.id,
              (message.payload.agent.pendingPermissions?.length ?? 0) > 0,
            );
          } else {
            changed.add(message.payload.agentId);
            setAgentPending(message.payload.agentId, false);
          }
        },
      });
      lifetime.signal.addEventListener("abort", () => subscription.release(), { once: true });
      return undefined;
    })
    .catch((error: unknown) => {
      if (!lifetime.signal.aborted)
        console.warn("Workspace conversation pending permissions observation failed", error);
    });

  return {
    subscribe,
    getSnapshot,
    dispose: () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      unsubscribe?.();
      listeners.clear();
    },
  };
}

export function contributeWorkspaceConversationCounts(client: PluginClientContext): PluginCleanup {
  // These client capabilities postdate the baseline SDK and come from the running app.
  const sidebar = client as PluginClientContext & {
    addWorkspaceRowBadgeItem?: (item: {
      id: string;
      title: string;
      icon: string;
      Component: ComponentType<WorkspaceRowBadgeProps>;
    }) => PluginCleanup;
  };
  const { useWorkspaceLayout, useAgents } = clientSdk as typeof clientSdk & {
    useWorkspaceLayout?: (
      workspaceId: string,
      select: (state: WorkspaceLayoutState) => string[],
    ) => string[];
    useAgents?: (query: {
      hosts: string[];
      where: (agent: Conversation) => boolean;
      groupBy: (agent: Conversation) => ConversationStatus[];
    }) => readonly { key: string; items: readonly unknown[] }[];
  };
  if (!sidebar.addWorkspaceRowBadgeItem || !useWorkspaceLayout || !useAgents) return () => {};

  const pendingPermissions = createPendingPermissionsStore(client);

  const WorkspaceConversationCounts = ({ workspaceId, host, theme }: WorkspaceRowBadgeProps) => {
    const pendingIds = useSyncExternalStore(
      pendingPermissions.subscribe,
      pendingPermissions.getSnapshot,
    );
    const ids = new Set(useWorkspaceLayout(workspaceId, conversationTabIds));
    const groups = useAgents({
      hosts: [host.id],
      where: (agent) => agent.workspaceId === workspaceId && ids.has(agent.id),
      groupBy: (agent) => conversationStatuses(agent, pendingIds.has(agent.id)),
    });
    if (groups.length === 0) return null;

    const palette = statusPalette(theme);
    const fontSize = (theme as PluginTheme & { fontSize?: { sm?: number } }).fontSize?.sm ?? 12;
    const Icon = ui.Icon;

    return statusBadges.map(({ status, name, icon }) => {
      const count = groups.find((group) => group.key === status)?.items.length ?? 0;
      if (count === 0) return null;
      const color = palette[status];
      const Glyph = icon;
      return (
        <View
          key={status}
          accessibilityLabel={`${name} ${count}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            minWidth: 0,
            flexShrink: 1,
          }}
        >
          {typeof Glyph === "string" ? (
            Icon ? (
              <Icon name={Glyph} size={BADGE_ICON_SIZE} color={color} />
            ) : null
          ) : (
            <Glyph size={BADGE_ICON_SIZE} color={color} />
          )}
          <Text
            numberOfLines={1}
            style={{
              fontSize,
              lineHeight: 16,
              flexShrink: 1,
              color,
            }}
          >
            {String(count)}
          </Text>
        </View>
      );
    });
  };

  const removeBadge = sidebar.addWorkspaceRowBadgeItem({
    id: "workspace-conversation-counts",
    title: "对话状态计数",
    icon: "MessageSquare",
    Component: WorkspaceConversationCounts,
  });

  return () => {
    removeBadge();
    pendingPermissions.dispose();
  };
}
