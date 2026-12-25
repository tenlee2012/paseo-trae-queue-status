import type { AcpStreamMessage, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { queueStatusKind, queueStatusPluginId, queueStatusSchema } from "../shared/queue-status.js";

export const QUEUE_STATUS_VENDOR_METHOD = "paseo/trae-queue-status";

export function queueStatusNativeTurnId(item: ProviderTimelineItem): string | undefined {
  if (item.type !== "plugin" || item.kind !== queueStatusKind) return undefined;
  return (item.data as z.output<typeof queueStatusSchema>).nativeTurnId;
}

const jsonObjectSchema = z.record(z.string(), z.unknown());

const queueStatusUpdateSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    method: z.literal("session/update"),
    params: z
      .object({
        sessionId: z.string(),
        update: z
          .object({
            sessionUpdate: z.literal("session_info_update"),
            _meta: z
              .object({
                trae: z
                  .object({
                    queueStatus: jsonObjectSchema,
                  })
                  .passthrough(),
              })
              .passthrough(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

const queueStatusVendorParamsSchema = z.object({
  sessionId: z.string(),
  queueStatus: jsonObjectSchema,
});

export function toQueueStatusVendorNotification(
  message: AcpStreamMessage,
): AcpStreamMessage | null {
  const parsed = queueStatusUpdateSchema.safeParse(message);
  if (!parsed.success) return null;
  return {
    jsonrpc: "2.0",
    method: QUEUE_STATUS_VENDOR_METHOD,
    params: {
      sessionId: parsed.data.params.sessionId,
      queueStatus: parsed.data.params.update._meta.trae.queueStatus,
    },
  };
}

interface ActiveQueueItem {
  item: Extract<ProviderTimelineItem, { type: "plugin" }>;
  signature: string;
}

interface QueueTurn {
  id: string;
  activeItem?: ActiveQueueItem;
}

// Consume projected turns in the provider's event lane, after native ownership
// and wire ordering have been resolved. Raw ACP snapshots never own card IDs.
export class TraeQueueStatus {
  private readonly turns = new Map<string, QueueTurn>();
  private sequence = 0;

  accept(event: ProviderEvent): ProviderEvent[] {
    if (event.type === "session.turn") {
      if (event.state === "started") {
        this.turns.set(event.sessionId, { id: event.turnId });
        return [event];
      }
      if (this.turns.get(event.sessionId)?.id !== event.turnId) return [event];
      return [...this.finish(event.sessionId, event.state), event];
    }
    if (event.type === "session.closed" || event.type === "session.runtime_failed")
      return [
        ...this.finish(event.sessionId, event.type === "session.closed" ? "closed" : "failed"),
        event,
      ];
    if (
      event.type !== "timeline.item" ||
      event.item.type !== "plugin" ||
      event.item.kind !== queueStatusKind
    )
      return [event];

    const turn = this.turns.get(event.sessionId);
    if (!turn) return [];
    const data = event.item.data as z.output<typeof queueStatusSchema>;
    const signature = JSON.stringify(data);
    let activeItem = turn.activeItem;
    if (!activeItem) {
      if (!data.active) return [];
      activeItem = {
        item: {
          ...event.item,
          id: `${queueStatusKind}:${event.sessionId}:${turn.id}:${++this.sequence}`,
        },
        signature: "",
      };
      turn.activeItem = activeItem;
    }
    if (activeItem.signature === signature) return [];
    activeItem.signature = signature;
    activeItem.item = { ...event.item, id: activeItem.item.id };
    if (!data.active) turn.activeItem = undefined;
    return [{ ...event, item: activeItem.item }];
  }

  clear(): void {
    this.turns.clear();
  }

  private finish(sessionId: string, state: string): ProviderEvent[] {
    const item = this.turns.get(sessionId)?.activeItem?.item;
    this.turns.delete(sessionId);
    if (!item) return [];
    return [
      {
        type: "timeline.item",
        sessionId,
        item: {
          ...item,
          data: {
            ...(item.data as z.output<typeof queueStatusSchema>),
            message: formatQueueState(state),
            state,
            position: null,
            active: false,
          },
        },
      },
    ];
  }
}

export function createQueueStatusTransformer(): AcpTransformer {
  let sequence = 0;
  return {
    notification(notification, context) {
      if (notification.method !== QUEUE_STATUS_VENDOR_METHOD) return null;
      if (isProbeSession(context.sessionId)) return null;
      const parsed = queueStatusVendorParamsSchema.safeParse(notification.params);
      if (!parsed.success) return null;

      const data = queueStatusData(parsed.data.queueStatus);
      return {
        type: "timeline" as const,
        item: {
          type: "plugin" as const,
          id: `${queueStatusKind}:snapshot:${context.sessionId}:${++sequence}`,
          pluginId: queueStatusPluginId,
          kind: queueStatusKind,
          version: 1,
          data,
        },
      };
    },
  };
}

function isProbeSession(sessionId: string): boolean {
  return sessionId === "capability-probe" || sessionId === "catalog" || sessionId === "sessions";
}

export function formatQueueStatus(queueStatus: Record<string, unknown>): string {
  const message = readString(queueStatus, "message");
  const state = readString(queueStatus, "state") ?? readString(queueStatus, "status");
  const position = readNumber(queueStatus, "position") ?? readNumber(queueStatus, "queuePosition");

  let summary = message ?? formatQueueState(state);
  if (position !== null && !summary.includes(String(position))) {
    summary = `${summary} · 当前第 ${position} 位`;
  }
  return summary;
}

function queueStatusData(queueStatus: Record<string, unknown>) {
  const state = readString(queueStatus, "state") ?? readString(queueStatus, "status");
  const nativeTurnId = readString(queueStatus, "turn_id");
  return queueStatusSchema.parse({
    message: formatQueueStatus(queueStatus),
    state,
    position: readNumber(queueStatus, "position") ?? readNumber(queueStatus, "queuePosition"),
    active: !isTerminalQueueState(state),
    ...(nativeTurnId ? { nativeTurnId } : {}),
  });
}

function isTerminalQueueState(state: string | null): boolean {
  if (!state) return false;
  return [
    "ready",
    "dequeued",
    "generating",
    "running",
    "idle",
    "completed",
    "complete",
    "finished",
    "queue_end",
    "ended",
    "canceled",
    "cancelled",
    "failed",
    "closed",
  ].includes(normalizeQueueState(state));
}

function formatQueueState(state: string | null): string {
  if (!state) return "模型排队状态已更新";
  switch (normalizeQueueState(state)) {
    case "queued":
    case "waiting":
    case "model_queue":
    case "awaiting_model":
    case "queue_begin":
    case "request_wait_in_queue":
      return "模型排队中";
    case "ready":
    case "dequeued":
    case "generating":
    case "running":
      return "排队结束 · 模型正在生成";
    case "idle":
    case "completed":
    case "complete":
    case "finished":
    case "queue_end":
    case "ended":
      return "模型排队结束";
    case "canceled":
    case "cancelled":
      return "模型排队已停止";
    case "failed":
      return "模型排队结束 · 请求失败";
    case "closed":
      return "模型排队结束 · 会话已关闭";
    default:
      return `模型队列状态：${state}`;
  }
}

function normalizeQueueState(state: string): string {
  return state.trim().toLowerCase().replaceAll("-", "_");
}

function readString(value: Record<string, unknown>, key: string): string | null {
  const candidate = value[key];
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function readNumber(value: Record<string, unknown>, key: string): number | null {
  const candidate = value[key];
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null;
}
