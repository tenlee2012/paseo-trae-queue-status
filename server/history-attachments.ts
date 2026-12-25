import type { PaseoApi } from "@getpaseo/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  ProviderInputSchema,
  type ProviderContent,
  type ProviderEvent,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { imageSize } from "image-size";
import {
  historyAttachmentKind,
  type HistoryAttachment,
  type getHistoryImage,
} from "../shared/history-attachments.js";
import { queueStatusPluginId } from "../shared/queue-status.js";
import { parseScopedMessageId, unwrapScopedMessageId } from "./message-id-scope.js";
import { cleanTraePrompt } from "./prompt-text.js";
import { nativeSessionIdFromHandle } from "./session-persistence.js";
import { SessionRecordFile, type SessionRecordPosition } from "./session-record-file.js";

type TimelineEvent = Extract<ProviderEvent, { type: "timeline.item" }>;
interface AttachmentMessage {
  position: SessionRecordPosition;
  text: string;
  timestamp?: string;
  attachments: HistoryAttachment[];
}
interface AttachmentSession {
  file: SessionRecordFile;
  abort: AbortController;
  messages: Map<string, (AttachmentMessage | null)[]>;
  pending?: Promise<void>;
}
const BLOB = /^traex-rollout-blob:v1:sha256:([a-f0-9]{64}):([0-9]+)$/;

export function historyAttachmentItem(
  messageId: string,
  attachments: HistoryAttachment[],
): Extract<ProviderTimelineItem, { type: "plugin" }> {
  return {
    type: "plugin",
    id: JSON.stringify([historyAttachmentKind, messageId]),
    pluginId: queueStatusPluginId,
    kind: historyAttachmentKind,
    version: 1,
    data: { messageId, attachments },
  };
}

// Index metadata and record positions, never image bytes. A message's attachment
// index is its original content position, so mixed and repeated attachments keep order.
export class TraeHistoryAttachments {
  private readonly sessions = new Map<string, AttachmentSession>();

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async restoreHistory(
    nativeId: string,
    history: readonly TimelineEvent[],
  ): Promise<TimelineEvent[]> {
    const session = await this.load(nativeId);
    return history.flatMap((event) => {
      if (event.item.type !== "user_message" || !event.item.messageId) return [event];
      const message = lookupAttachmentMessage(session, event.item.messageId);
      if (!message) return [event];
      const timestamp = event.timestamp ?? message.timestamp;
      const user = {
        ...event,
        ...(timestamp ? { timestamp } : {}),
        item: { ...event.item, text: message.text },
      };
      return [
        user,
        {
          ...event,
          ...(timestamp ? { timestamp } : {}),
          item: historyAttachmentItem(event.item.messageId, message.attachments),
        },
      ];
    });
  }

  async getImage(
    paseo: PaseoApi,
    input: RpcInput<typeof getHistoryImage>,
  ): Promise<RpcOutput<typeof getHistoryImage>> {
    const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
    if (!agent || agent.provider !== "traecli-queue") throw new Error("历史图片所属会话不可用。");
    const nativeId =
      nativeSessionIdFromHandle(agent.persistence?.sessionId) ??
      nativeSessionIdFromHandle(agent.runtimeInfo?.sessionId);
    if (!nativeId) throw new Error("历史图片所属会话不可用。");
    const session = await this.load(nativeId);
    const message = lookupAttachmentMessage(session, input.messageId);
    if (!message?.attachments.some((part) => part.type === "image" && part.index === input.index))
      throw new Error("历史图片不存在。");
    const record = JSON.parse(await session.file.readRecord(message.position));
    if (record.payload?.id !== unwrapScopedMessageId(input.messageId))
      throw new Error("历史图片记录已变化。");
    const part = record.payload.content[input.index];
    let uri: string = part.image_url;
    const blob = BLOB.exec(uri);
    if (blob) {
      const directory = session.file.artifactDirectory;
      if (!directory) throw new Error("历史图片存储不可用。");
      const handle = await open(
        join(directory, "rollout-blobs", "sha256", blob[1].slice(0, 2), blob[1]),
        "r",
      );
      try {
        if ((await handle.stat()).size !== Number(blob[2])) throw new Error("历史图片大小不匹配。");
        const bytes = await handle.readFile({ signal: session.abort.signal });
        if (createHash("sha256").update(bytes).digest("hex") !== blob[1])
          throw new Error("历史图片摘要不匹配。");
        uri = bytes.toString("utf8");
      } finally {
        await handle.close();
      }
    }
    if (!/^data:image\/[^;,]+;base64,/.test(uri)) throw new Error("历史图片暂不可用，请重试。");
    return { uri, ...imageDimensions(uri) };
  }

  dispose(): void {
    for (const session of this.sessions.values()) session.abort.abort();
    this.sessions.clear();
  }

  private async load(nativeId: string): Promise<AttachmentSession> {
    let session = this.sessions.get(nativeId);
    if (!session) {
      if (this.sessions.size >= 64) {
        const oldest = this.sessions.keys().next().value!;
        this.sessions.get(oldest)!.abort.abort();
        this.sessions.delete(oldest);
      }
      const abort = new AbortController();
      session = {
        abort,
        file: new SessionRecordFile(nativeId, this.env, abort.signal),
        messages: new Map(),
      };
    }
    this.sessions.delete(nativeId);
    this.sessions.set(nativeId, session);
    const current = session;
    current.pending ??= current.file
      .read((line, position) => {
        if (!/"type"\s*:\s*"response_item"/.test(line.slice(0, 250))) return;
        const record = JSON.parse(line);
        const payload = record.payload;
        if (
          payload?.type !== "message" ||
          payload.role !== "user" ||
          typeof payload.id !== "string" ||
          !Array.isArray(payload.content)
        )
          return;
        const attachments: HistoryAttachment[] = [];
        const text: string[] = [];
        for (const [index, part] of payload.content.entries()) {
          if (part.type === "input_image") {
            attachments.push({ type: "image", index });
          } else if (part.type === "input_text") {
            const attachment = decodeTextAttachment(part.text, nativeId, payload.id);
            if (attachment) attachments.push(toHistoryAttachment(attachment, index));
            else text.push(part.text);
          }
        }
        let occurrences = current.messages.get(payload.id);
        if (!occurrences) {
          occurrences = [];
          current.messages.set(payload.id, occurrences);
        }
        occurrences.push(
          attachments.length
            ? {
                position,
                text: cleanTraePrompt(text.join("\n")),
                attachments,
                ...(typeof record.timestamp === "string" ? { timestamp: record.timestamp } : {}),
              }
            : null,
        );
      })
      .then(() => undefined)
      .finally(() => {
        current.pending = undefined;
      });
    await current.pending;
    return current;
  }
}

function lookupAttachmentMessage(
  session: AttachmentSession,
  messageId: string,
): AttachmentMessage | undefined {
  const { rawId, occurrence } = parseScopedMessageId(messageId);
  return session.messages.get(rawId)?.[occurrence - 1] ?? undefined;
}

type TextAttachment = Exclude<
  ProviderContent,
  { type: "image" } | { type: "text"; mimeType?: never }
>;

// The ACP adapter serializes AgentAttachment blocks as JSON text. Decode only
// complete blocks accepted by the same public Provider input contract.
function decodeTextAttachment(
  text: string,
  sessionId: string,
  messageId: string,
): TextAttachment | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  const parsed = ProviderInputSchema.safeParse({
    type: "session.prompt",
    sessionId,
    prompt: {
      clientMessageId: messageId,
      delivery: "auto",
      input: { type: "message", content: [value] },
    },
  });
  if (
    !parsed.success ||
    parsed.data.type !== "session.prompt" ||
    parsed.data.prompt.input.type !== "message"
  )
    return;
  const part = parsed.data.prompt.input.content[0];
  if (part.type === "image" || (part.type === "text" && !("mimeType" in part))) return;
  return part as TextAttachment;
}

function toHistoryAttachment(part: TextAttachment, index: number): HistoryAttachment {
  if (part.type === "uploaded_file") return { ...part, index };
  if (part.type === "text")
    return {
      type: part.type,
      index,
      title: part.title ?? "文本附件",
      text: part.text,
      ...(part.externalResource?.url ? { url: part.externalResource.url } : {}),
    };
  if (part.type === "review")
    return {
      type: part.type,
      index,
      title: "代码审查",
      text: [
        part.cwd,
        part.baseRef ?? part.mode,
        ...part.comments.map(
          (comment) =>
            `${comment.filePath}:${comment.lineNumber} (${comment.side})\n${comment.body}\n${comment.context.hunkHeader}`,
        ),
      ].join("\n\n"),
    };
  return {
    type: part.type,
    index,
    title: `#${part.number} ${part.title}`,
    text: part.body ?? "",
    url: part.url,
  };
}

function imageDimensions(uri: string): { width: number; height: number } | undefined {
  try {
    const size = imageSize(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"));
    const rotated =
      typeof size.orientation === "number" && size.orientation >= 5 && size.orientation <= 8;
    return rotated
      ? { width: size.height, height: size.width }
      : { width: size.width, height: size.height };
  } catch {
    return;
  }
}
