import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { QueueStatusData } from "../shared/queue-status.js";
import {
  queueStatusStream,
  type QueueStatusStreamEvent,
  type QueueStatusStreamInput,
} from "../shared/queue-status-stream.js";

interface QueuePillProps extends PluginHostProps {
  agentId: string;
}

type Subscribe = (
  contract: NonNullable<typeof queueStatusStream>,
  input: QueueStatusStreamInput,
  onEvent: (event: QueueStatusStreamEvent) => void,
  options: { onClosed(): void },
) => (() => void) & { ready: Promise<void> };

export function contributeQueueStatusPill(client: PluginClientContext): () => void {
  const host = client as PluginClientContext & {
    addComposerPillItem?: (item: {
      id: string;
      title: string;
      Component: ComponentType<QueuePillProps>;
    }) => () => void;
    subscribe?: Subscribe;
  };
  const contract = queueStatusStream;
  if (!contract || !host.addComposerPillItem || !host.subscribe) return () => {};
  const subscribe = host.subscribe.bind(host);

  const QueueStatusPill = (props: QueuePillProps) => {
    const provider = useAgent(props.agentId, (agent) => agent.provider);
    if (provider !== "traecli-queue") return null;
    return (
      <LiveQueueStatus
        key={`${props.host.id}:${props.agentId}`}
        {...props}
        contract={contract}
        subscribe={subscribe}
      />
    );
  };

  return host.addComposerPillItem({
    id: "queue-status",
    title: "实时排队",
    Component: QueueStatusPill,
  });
}

function LiveQueueStatus({
  agentId,
  theme,
  contract,
  subscribe,
}: QueuePillProps & { contract: NonNullable<typeof queueStatusStream>; subscribe: Subscribe }) {
  const [status, setStatus] = useState<QueueStatusData | null>(null);
  useEffect(() => {
    let active = true;
    const reset = () => {
      if (active) setStatus(null);
    };
    let release: ReturnType<Subscribe>;
    try {
      release = subscribe(
        contract,
        { agentId },
        (event) => {
          if (active) setStatus(event.status);
        },
        { onClosed: reset },
      );
    } catch {
      reset();
      return;
    }
    void release.ready.catch(reset);
    return () => {
      active = false;
      release();
    };
  }, [agentId, contract, subscribe]);
  if (!status?.active) return null;
  const position = status.position ?? status.message.match(/\bqueue position is (\d+)\b/i)?.[1];
  const label = position === undefined ? "排队中" : `排队第 ${position} 位`;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        alignItems: "center",
        flexDirection: "row",
        gap: 6,
        minHeight: 28,
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 999,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Icon name="Hourglass" size={14} color={theme.colors.accent} />
      <Text numberOfLines={1} style={{ fontSize: 12, color: theme.colors.foreground }}>
        {label}
      </Text>
    </View>
  );
}
