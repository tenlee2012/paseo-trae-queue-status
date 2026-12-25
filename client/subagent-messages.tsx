import type {
  PluginClientContext,
  PluginTimelineItemProps,
  PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { z } from "zod";
import {
  getSubagentMessageSources,
  subagentMessageKind,
  subagentMessageSchema,
  type SubagentMessageSource,
} from "../shared/subagent-messages.js";

export interface SubagentMessageObserverProps {
  agentId: string;
  hostId: string;
  sessionKey: string | null;
}

// Source queries follow the existing visible composer pill's lifetime. Only
// proven message IDs are replaced, leaving all other providers/messages intact.
export function contributeSubagentMessages(client: PluginClientContext) {
  const sources = new Map<
    string,
    { hostId: string; signature: string; rows: SubagentMessageSource[] }
  >();
  let removeTransformer: (() => void) | undefined;
  let disposed = false;

  const register = () => {
    const snapshot = new Map<
      string,
      { agentId: string; hostId: string; source: SubagentMessageSource }
    >();
    const ambiguous = new Set<string>();
    for (const [agentId, value] of sources) {
      for (const source of value.rows) {
        const previous = snapshot.get(source.messageId);
        if (
          previous &&
          (previous.agentId !== agentId ||
            previous.hostId !== value.hostId ||
            previous.source.threadId !== source.threadId)
        )
          ambiguous.add(source.messageId);
        snapshot.set(source.messageId, { agentId, hostId: value.hostId, source });
      }
    }
    const contribution: PluginTimelineTransformerContribution<"tool_call"> = {
      id: "trae-subagent-messages",
      query: { itemType: "tool_call" },
      transform({ item }) {
        const message = item.agentMessage;
        if (!item.callId.startsWith("paseo-agent-message:")) return;
        const messageId = item.callId.slice("paseo-agent-message:".length);
        const match = snapshot.get(messageId);
        if (!match || ambiguous.has(messageId)) return;
        if (
          message &&
          (message.event !== "message" ||
            message.sender.id !== match.agentId ||
            (message.sender.serverId && message.sender.serverId !== match.hostId))
        )
          return;
        // Paseo 0.15.1's stream projection omits agentMessage before invoking
        // transformers, retaining callId/name/detail. The successful receipt
        // still identifies this row exactly; its plain-text detail is the body.
        if (!message && item.name !== "agent_message") return;
        const text =
          message?.text ?? (item.detail.type === "plain_text" ? item.detail.text : undefined);
        if (typeof text !== "string") return;
        return {
          items: [
            {
              type: "plugin",
              kind: subagentMessageKind,
              version: 1,
              data: { source: match.source, text },
            },
          ],
        };
      },
    };
    removeTransformer?.();
    removeTransformer = client.addTimelineTransformer(contribution);
  };
  register();
  const removeRenderer = client.addTimelineRenderer({
    kind: subagentMessageKind,
    version: 1,
    schema: subagentMessageSchema,
    Component: SubagentMessageRow,
  });

  function Observer({ agentId, hostId, sessionKey }: SubagentMessageObserverProps) {
    const querySources = useRpc(getSubagentMessageSources);
    const status = useAgent(agentId, (agent) => agent.status);
    const previousStatus = useRef(status);
    const { data, refetch } = useQuery({
      queryKey: ["trae-subagent-message-sources", hostId, agentId, sessionKey],
      queryFn: () => querySources({ agentId }),
      refetchInterval: 5_000,
      staleTime: 2_000,
      gcTime: 30_000,
      retry: false,
    });
    useEffect(() => {
      if (disposed || !data || data.refreshError) return;
      const signature = JSON.stringify([hostId, data.sources]);
      if (sources.get(agentId)?.signature === signature) return;
      sources.delete(agentId);
      sources.set(agentId, { hostId, signature, rows: data.sources });
      while (sources.size > 64) sources.delete(sources.keys().next().value!);
      register();
    }, [agentId, hostId, data]);
    useEffect(() => {
      if (previousStatus.current === status) return;
      previousStatus.current = status;
      void refetch();
    }, [status, refetch]);
    return null;
  }

  return {
    Observer,
    dispose() {
      if (disposed) return;
      disposed = true;
      removeTransformer?.();
      removeRenderer?.();
      sources.clear();
    },
  };
}

export function SubagentMessageRow({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<z.output<typeof subagentMessageSchema>>) {
  const [expanded, setExpanded] = useState(false);
  const { source, text } = item.data;
  const sender = `${source.name}${source.role ? ` · ${source.role}` : ""}`;
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: layout.compact ? 10 : 12,
        gap: 8,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${expanded ? "收起" : "展开"} ${source.name} 的协作消息`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28 }}
      >
        <Icon name="Bot" size={16} color={theme.colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }}
        >
          由 {sender} 发送
        </Text>
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={16}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>
      {expanded ? (
        <Markdown>{text}</Markdown>
      ) : (
        <Text
          numberOfLines={2}
          style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}
        >
          {text.replace(/\s+/g, " ").trim()}
        </Text>
      )}
    </View>
  );
}
