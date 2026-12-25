import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { TraeAcpPromptEvent } from "./acp-connector.js";
import { extractReasoningMessageId, parseScopedMessageId } from "./message-id-scope.js";
import { queueStatusNativeTurnId } from "./queue-status.js";
import { SessionRecordFile } from "./session-record-file.js";
import { historyAttachmentKind, historyAttachmentsSchema } from "../shared/history-attachments.js";
import { queueStatusPluginId } from "../shared/queue-status.js";

type TurnState = Extract<ProviderEvent, { type: "session.turn" }>["state"];

export interface NativeTurn {
  id: string;
  state: TurnState;
  source: "scheduled" | "notification" | "prompt" | "unknown";
  startedAt: number;
  endedAt?: number;
  finalMessageId?: string;
  finalTextLength?: number;
}

interface NativeItem {
  turnId: string;
  timestamp?: string;
}

type MessageKind = "assistant" | "user" | "reasoning" | "notification";

interface Session {
  nativeId: string;
  abort: AbortController;
  file: SessionRecordFile;
  ready: boolean;
  turn?: NativeTurn;
  turns: Map<string, NativeTurn>;
  nextTurns: Map<string, NativeTurn>;
  messages: Map<MessageKind, Map<string, NativeItem[]>>;
  completedMessages: Map<string, string>;
  calls: Map<string, NativeItem>;
  announced?: string;
  pending: Set<string>;
  queuePromptBoundary: number;
  reading?: Promise<NativeTurn | undefined>;
  timer?: ReturnType<typeof setTimeout>;
  waiters: Set<{ resolve(): void; reject(error: Error): void }>;
}

// Native input metadata and envelopes identify scheduler and notification inputs. Ordinary ACP
// prompts remain owned by the SDK; a nearby task_started is not request attribution.
export class NativeTurnTracker {
  private readonly sessions = new Map<string, Session>();
  private readonly turnOrder = new WeakMap<NativeTurn, number>();
  private emit: (event: ProviderEvent) => void = () => {};

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly intervalMs = 1_000,
  ) {}

  setEmitter(emit: (event: ProviderEvent) => void): void {
    this.emit = emit;
  }

  bind(sessionId: string, nativeId: string): void {
    if (this.sessions.get(sessionId)?.nativeId === nativeId) return;
    this.release(sessionId);
    const abort = new AbortController();
    this.sessions.set(sessionId, {
      nativeId,
      abort,
      file: new SessionRecordFile(nativeId, this.env, abort.signal),
      ready: false,
      turns: new Map(),
      nextTurns: new Map(),
      messages: new Map(),
      completedMessages: new Map(),
      calls: new Map(),
      pending: new Set(),
      queuePromptBoundary: 0,
      waiters: new Set(),
    });
  }

  async ready(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    try {
      await this.refresh(sessionId);
    } finally {
      if (!session.abort.signal.aborted) {
        session.ready = true;
        this.schedule(sessionId, session);
      }
    }
    if (session.abort.signal.aborted) return;
    this.announce(sessionId, session);
  }

  observePrompt(event: TraeAcpPromptEvent): void {
    for (const session of this.sessions.values()) {
      if (session.nativeId !== event.sessionId) continue;
      if (event.state === "started") {
        session.pending.add(event.requestId);
        // The connector observes this before writing the new prompt. Existing
        // native tasks belong to earlier inputs, even if none of their items arrived.
        session.queuePromptBoundary = session.turns.size;
      } else session.pending.delete(event.requestId);
    }
  }

  hasPendingPrompt(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.pending.size ?? 0) > 0;
  }

  current(sessionId: string): NativeTurn | undefined {
    return this.sessions.get(sessionId)?.turn;
  }

  historyStartedAt(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.turns.values().next().value?.startedAt;
  }

  turnForMessage(sessionId: string, messageId: string): NativeTurn | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const record = this.lookupAnyMessageRecord(session, messageId);
    return record === undefined ? undefined : session.turns.get(record.turnId);
  }

  turnsForMessage(sessionId: string, messageId: string): NativeTurn[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    const { rawId } = parseScopedMessageId(messageId);
    const records = this.findAnyMessageRecords(session, rawId);
    return this.resolveTurns(session, records);
  }

  nextTurn(sessionId: string, turnId: string): NativeTurn | undefined {
    return this.sessions.get(sessionId)?.nextTurns.get(turnId);
  }

  queueTurnIsBeforePrompt(sessionId: string, turn: NativeTurn): boolean {
    const order = this.turnOrder.get(turn);
    return order !== undefined && order < (this.sessions.get(sessionId)?.queuePromptBoundary ?? 0);
  }

  terminalTurnIds(sessionId: string): ReadonlySet<string> {
    const session = this.sessions.get(sessionId);
    const ids = new Set<string>();
    if (!session) return ids;
    for (const turn of session.turns.values()) {
      if (turn.state !== "started") ids.add(turn.id);
    }
    return ids;
  }

  turnForItem(sessionId: string, item: ProviderTimelineItem): NativeTurn | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const queueTurnId = queueStatusNativeTurnId(item);
    if (queueTurnId !== undefined) return session.turns.get(queueTurnId);
    const record = this.itemRecord(session, item);
    return record === undefined ? undefined : session.turns.get(record.turnId);
  }

  turnsForItem(sessionId: string, item: ProviderTimelineItem): NativeTurn[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    const queueTurnId = queueStatusNativeTurnId(item);
    if (queueTurnId !== undefined) {
      const turn = session.turns.get(queueTurnId);
      return turn ? [turn] : [];
    }
    return this.resolveTurns(session, this.itemRecords(session, item));
  }

  timestampForItem(sessionId: string, item: ProviderTimelineItem): string | undefined {
    const session = this.sessions.get(sessionId);
    return session && this.itemRecord(session, item)?.timestamp;
  }

  private itemRecord(session: Session, item: ProviderTimelineItem): NativeItem | undefined {
    if (
      item.type === "plugin" &&
      item.pluginId === queueStatusPluginId &&
      item.kind === historyAttachmentKind &&
      item.version === 1
    ) {
      const source = historyAttachmentsSchema.safeParse(item.data);
      return source.success
        ? this.lookupMessageRecord(session, "user", source.data.messageId)
        : undefined;
    }
    if (item.type === "reasoning") {
      const messageId = extractReasoningMessageId(item.id);
      return this.lookupMessageRecord(session, "reasoning", messageId);
    }
    if (item.type === "assistant_message" && item.messageId)
      return this.lookupMessageRecord(session, "assistant", item.messageId);
    if (item.type === "user_message" && item.messageId)
      return this.lookupMessageRecord(session, "user", item.messageId);
    return item.type === "tool_call" ? session.calls.get(item.callId) : undefined;
  }

  private itemRecords(session: Session, item: ProviderTimelineItem): readonly NativeItem[] {
    if (
      item.type === "plugin" &&
      item.pluginId === queueStatusPluginId &&
      item.kind === historyAttachmentKind &&
      item.version === 1
    ) {
      const source = historyAttachmentsSchema.safeParse(item.data);
      return source.success
        ? this.messageRecords(session, "user", parseScopedMessageId(source.data.messageId).rawId)
        : [];
    }
    if (item.type === "reasoning") {
      const messageId = extractReasoningMessageId(item.id);
      return this.messageRecords(session, "reasoning", parseScopedMessageId(messageId).rawId);
    }
    if (item.type === "assistant_message" && item.messageId)
      return this.messageRecords(session, "assistant", parseScopedMessageId(item.messageId).rawId);
    if (item.type === "user_message" && item.messageId)
      return this.messageRecords(session, "user", parseScopedMessageId(item.messageId).rawId);
    if (item.type === "tool_call") {
      const record = session.calls.get(item.callId);
      return record ? [record] : [];
    }
    return [];
  }

  private recordMessage(
    session: Session,
    kind: MessageKind,
    rawId: string,
    turnId: string,
    timestamp?: string,
  ): void {
    let byId = session.messages.get(kind);
    if (!byId) {
      byId = new Map();
      session.messages.set(kind, byId);
    }
    let records = byId.get(rawId);
    if (!records) {
      records = [];
      byId.set(rawId, records);
    }
    const existing = records.find((entry) => entry.turnId === turnId);
    if (existing) {
      existing.timestamp = timestamp;
      return;
    }
    records.push({ turnId, timestamp });
  }

  private messageRecords(
    session: Session,
    kind: MessageKind,
    rawId: string,
  ): readonly NativeItem[] {
    return session.messages.get(kind)?.get(rawId) ?? [];
  }

  private lookupMessageRecord(
    session: Session,
    kind: MessageKind,
    scopedId: string,
  ): NativeItem | undefined {
    const { rawId, occurrence } = parseScopedMessageId(scopedId);
    return this.messageRecords(session, kind, rawId)[occurrence - 1];
  }

  private lookupAnyMessageRecord(session: Session, scopedId: string): NativeItem | undefined {
    const { rawId, occurrence } = parseScopedMessageId(scopedId);
    for (const kind of ["assistant", "reasoning", "user", "notification"] as const) {
      const records = this.messageRecords(session, kind, rawId);
      if (records.length) return records[occurrence - 1];
    }
    return undefined;
  }

  private findAnyMessageRecords(session: Session, rawId: string): readonly NativeItem[] {
    for (const kind of ["assistant", "reasoning", "user", "notification"] as const) {
      const records = this.messageRecords(session, kind, rawId);
      if (records.length) return records;
    }
    return [];
  }

  private resolveTurns(session: Session, records: readonly NativeItem[]): NativeTurn[] {
    const turns: NativeTurn[] = [];
    for (const record of records) {
      const turn = session.turns.get(record.turnId);
      if (turn) turns.push(turn);
    }
    return turns;
  }

  async refresh(sessionId: string): Promise<NativeTurn | undefined> {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    // An input refresh must include its own stat/read, even if a poll captured
    // an earlier file size. Serialize access to the reader's offset.
    const reading = (session.reading ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        try {
          const identified = await session.file.read((line) =>
            this.consume(sessionId, session, line),
          );
          if (session.abort.signal.aborted) throw new Error("原生轮次状态读取已停止");
          if (!identified && session.turn?.state === "started")
            throw new Error("原生轮次记录暂不可读取，运行状态仍未结束");
          if (session.ready) this.announce(sessionId, session);
          if (session.turn?.state !== "started") {
            for (const waiter of session.waiters) waiter.resolve();
          }
          return session.turn;
        } finally {
          if (session.reading === reading) session.reading = undefined;
        }
      });
    session.reading = reading;
    return reading;
  }

  async waitUntilIdle(sessionId: string, timeoutMs = 10_000): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    await this.refresh(sessionId);
    if (session.abort.signal.aborted) throw new Error("原生轮次状态读取已停止");
    if (session.turn?.state !== "started") return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        session.waiters.delete(waiter);
        if (error) reject(error);
        else resolve();
      };
      const waiter = { resolve: () => finish(), reject: (error: Error) => finish(error) };
      const timeout = setTimeout(
        () => finish(new Error("未确认原生任务已结束，未发送新输入。")),
        timeoutMs,
      );
      session.waiters.add(waiter);
    });
  }

  release(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    session.abort.abort();
    if (session.timer) clearTimeout(session.timer);
    for (const waiter of session.waiters) waiter.reject(new Error("原生轮次状态读取已停止"));
  }

  dispose(): void {
    for (const sessionId of this.sessions.keys()) this.release(sessionId);
  }

  private consume(sessionId: string, session: Session, line: string): void {
    const header = line.slice(0, 600);
    const recordType = /"type"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    // Read identities and input provenance, skipping tool output records. When
    // metadata omits turn_id, the native task_started record owns following items.
    if (
      recordType === "response_item" &&
      /"type"\s*:\s*"(?:message|reasoning|function_call|custom_tool_call)"/.test(header)
    ) {
      const { payload, timestamp } = JSON.parse(line);
      const metadata = payload.internal_chat_message_metadata_passthrough;
      const turnId = metadata?.turn_id ?? session.turn?.id;
      if (turnId === undefined) return;
      if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        if (typeof payload.call_id === "string")
          session.calls.set(payload.call_id, { turnId, timestamp });
        return;
      }
      if (payload.type === "reasoning") {
        if (typeof payload.id === "string")
          this.recordMessage(session, "reasoning", payload.id, turnId, timestamp);
        return;
      }
      if (payload.type !== "message") return;
      if (payload.role === "assistant" || payload.role === "user") {
        if (typeof payload.id === "string") {
          this.recordMessage(session, payload.role, payload.id, turnId, timestamp);
          if (payload.role === "assistant") session.completedMessages.set(turnId, payload.id);
          const turn = session.turns.get(turnId);
          if (turn && payload.role === "assistant" && payload.phase === "final_answer") {
            turn.finalMessageId = payload.id;
            turn.finalTextLength = textContentLength(payload.content, "output_text");
          }
        }
      }
      if (payload.role !== "user" && payload.role !== "developer") return;
      if (metadata?.turn_id !== undefined && metadata.turn_id !== session.turn?.id) return;
      const message = payload.content.find(
        (part: { type: string; text?: string }) =>
          part.type === "input_text" || part.type === "text",
      )?.text;
      if (payload.role === "developer") {
        if (
          metadata?.content_item_kinds?.includes("multi_agent.task_notification") ||
          payload.content.some(
            (part: { type: string; text?: string }) =>
              (part.type === "input_text" || part.type === "text") &&
              typeof part.text === "string" &&
              /^\s*<task-notification(?:\s|>)/.test(part.text),
          )
        )
          this.observeSource(sessionId, session, "notification");
        return;
      }
      if (typeof message === "string")
        this.observeUserMessage(
          sessionId,
          session,
          message,
          metadata?.content_item_kinds === undefined
            ? undefined
            : metadata.content_item_kinds.includes("extension.task_input")
              ? "scheduled"
              : "prompt",
        );
      return;
    }
    if (recordType !== "event_msg") return;
    if (
      !/"type"\s*:\s*"(?:task_started|task_complete|turn_aborted|task_failed|user_message|item_started|item_completed)"/.test(
        header,
      )
    )
      return;
    if (/"type"\s*:\s*"item_(?:started|completed)"/.test(header)) {
      const item = /"item"\s*:\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(header);
      if (!item) return;
      const itemType = item[1];
      if (
        itemType === "CommandExecution" ||
        itemType === "WebSearch" ||
        itemType === "TaskNotification"
      ) {
        // Native item events put thread_id/turn_id before item, and command
        // identity immediately after item.type. Never parse their output bodies.
        const envelope = header.slice(0, item.index);
        const threadId = /"thread_id"\s*:\s*"([^"]+)"/.exec(envelope)?.[1];
        if (threadId !== undefined && threadId !== session.nativeId) return;
        const turnId = /"turn_id"\s*:\s*"([^"]+)"/.exec(envelope)?.[1];
        if (turnId === undefined) return;
        const itemId = /^\s*,\s*"id"\s*:\s*"([^"]+)"/.exec(
          header.slice(item.index + item[0].length),
        )?.[1];
        const timestamp = /"timestamp"\s*:\s*"([^"]+)"/.exec(envelope)?.[1];
        if (itemType === "CommandExecution" || itemType === "WebSearch") {
          if (itemId !== undefined) session.calls.set(itemId, { turnId, timestamp });
        } else {
          if (itemId !== undefined)
            this.recordMessage(session, "notification", itemId, turnId, timestamp);
          if (turnId === session.turn?.id) this.observeSource(sessionId, session, "notification");
        }
        return;
      }
      if (itemType !== "AgentMessage" && itemType !== "UserMessage" && itemType !== "Reasoning")
        return;
    }
    const record = JSON.parse(line);
    const payload = record.payload;
    if (payload.thread_id !== undefined && payload.thread_id !== session.nativeId) return;
    if (payload.type === "item_started" || payload.type === "item_completed") {
      if (typeof payload.turn_id !== "string") return;
      const item = payload.item;
      if (
        item.type === "AgentMessage" ||
        item.type === "UserMessage" ||
        item.type === "Reasoning"
      ) {
        if (typeof item.id === "string") {
          const kind: MessageKind =
            item.type === "AgentMessage"
              ? "assistant"
              : item.type === "UserMessage"
                ? "user"
                : "reasoning";
          this.recordMessage(session, kind, item.id, payload.turn_id, record.timestamp);
          if (payload.type === "item_completed" && item.type === "AgentMessage")
            session.completedMessages.set(payload.turn_id, item.id);
          const turn = session.turns.get(payload.turn_id);
          if (
            turn &&
            payload.type === "item_completed" &&
            item.type === "AgentMessage" &&
            item.phase === "final_answer"
          ) {
            turn.finalMessageId = item.id;
            turn.finalTextLength = textContentLength(item.content, "Text");
          }
        }
      }
      return;
    }
    if (payload.type === "user_message") {
      if (!session.turn || session.turn.state !== "started") return;
      if (payload.turn_id !== undefined && payload.turn_id !== session.turn.id) return;
      if (typeof payload.message !== "string") return;
      this.observeUserMessage(sessionId, session, payload.message);
      return;
    }
    if (typeof payload.turn_id !== "string") return;
    if (payload.type === "task_started") {
      const previous = session.turn;
      session.turn = {
        id: payload.turn_id,
        state: "started",
        source: "unknown",
        startedAt: Date.parse(record.timestamp),
      };
      this.turnOrder.set(session.turn, session.turns.size);
      session.turns.set(session.turn.id, session.turn);
      if (previous) session.nextTurns.set(previous.id, session.turn);
      return;
    }
    if (!session.turn || session.turn.id !== payload.turn_id) return;
    session.turn.state =
      payload.type === "turn_aborted"
        ? "canceled"
        : payload.type === "task_failed"
          ? "failed"
          : "completed";
    session.turn.endedAt = Date.parse(record.timestamp);
    if (payload.type === "task_complete" && typeof payload.last_agent_message === "string") {
      const messageId = session.completedMessages.get(payload.turn_id);
      if (messageId !== undefined) {
        session.turn.finalMessageId = messageId;
        session.turn.finalTextLength = payload.last_agent_message.length;
      }
    }
    if (session.ready) this.announce(sessionId, session);
  }

  private observeUserMessage(
    sessionId: string,
    session: Session,
    message: string,
    source?: "scheduled" | "prompt",
  ): void {
    this.observeSource(
      sessionId,
      session,
      source ?? (/^<scheduled-task(?:\s|>)/.test(message) ? "scheduled" : "prompt"),
    );
  }

  private observeSource(sessionId: string, session: Session, source: NativeTurn["source"]): void {
    if (!session.turn || session.turn.state !== "started") return;
    // Steering adds another user message to the existing turn; it does not
    // change the source of the input that started that turn.
    if (session.turn.source !== "unknown") return;
    session.turn.source = source;
    if (session.ready) this.announce(sessionId, session);
  }

  private announce(sessionId: string, session: Session): void {
    const turn = session.turn;
    if (!turn || (turn.source !== "scheduled" && turn.source !== "notification")) return;
    const turnId = nativeTurnId(turn.id);
    if (turn.state === "started") {
      if (session.announced === turnId) return;
      session.announced = turnId;
    } else {
      if (session.announced !== turnId) return;
      session.announced = undefined;
    }
    this.emit({ type: "session.turn", sessionId, turnId, state: turn.state });
  }

  private schedule(sessionId: string, session: Session): void {
    if (session.abort.signal.aborted) return;
    session.timer = setTimeout(() => {
      session.timer = undefined;
      void this.refresh(sessionId)
        .catch((error: unknown) => {
          if (!session.abort.signal.aborted)
            console.warn("TRAE native turn status refresh failed", { sessionId, error });
        })
        .finally(() => this.schedule(sessionId, session));
    }, this.intervalMs);
    session.timer.unref?.();
  }
}

export function nativeTurnId(nativeId: string): string {
  return `trae-native:${nativeId}`;
}

function textContentLength(
  content: readonly { type: string; text: string }[],
  textType: "output_text" | "Text",
): number {
  return content.reduce(
    (length, part) => length + (part.type === textType ? part.text.length : 0),
    0,
  );
}
