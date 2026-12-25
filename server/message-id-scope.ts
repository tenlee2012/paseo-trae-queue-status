import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

export type ChunkUpdateKind = "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";

const SCOPED_MESSAGE_ID_PATTERN = /^trae-msg-occurrence:([2-9]\d*):([\s\S]+)$/;

interface ActiveChunk {
  rawId: string;
  scopedId: string;
}

interface SessionScope {
  active: Map<ChunkUpdateKind, ActiveChunk>;
  counts: Map<string, number>;
  replaySnapshot?: Map<string, number>;
  lastQueueTurnId?: string;
}

export function formatScopedMessageId(rawId: string, occurrence: number): string {
  if (occurrence <= 1) return rawId;
  return `trae-msg-occurrence:${occurrence}:${rawId}`;
}

export function parseScopedMessageId(messageId: string): { rawId: string; occurrence: number } {
  const match = SCOPED_MESSAGE_ID_PATTERN.exec(messageId);
  if (!match) return { rawId: messageId, occurrence: 1 };
  return { rawId: match[2], occurrence: Number(match[1]) };
}

export function unwrapScopedMessageId(messageId: string): string {
  return parseScopedMessageId(messageId).rawId;
}

export function isScopedMessageId(messageId: string): boolean {
  return SCOPED_MESSAGE_ID_PATTERN.test(messageId);
}

export function extractReasoningMessageId(itemId: string): string {
  if (!itemId.startsWith('["agent_thought_chunk",')) return itemId;
  try {
    const parsed: unknown = JSON.parse(itemId);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed[0] === "agent_thought_chunk" &&
      typeof parsed[1] === "string" &&
      JSON.stringify(parsed) === itemId
    )
      return parsed[1];
  } catch {
    return itemId;
  }
  return itemId;
}

// Scope repeated ACP messageIds per session so cross-turn ID reuse (e.g. msg_812)
// never concatenates into an older message inside the SDK's accumulator or overwrites
// an earlier timeline item.
export class TraeMessageIdBridge {
  private readonly sessions = new Map<string, SessionScope>();

  beginReplay(sessionId: string): void {
    const scope = this.session(sessionId);
    scope.active.clear();
    scope.replaySnapshot = new Map(scope.counts);
  }

  commitReplay(sessionId: string): void {
    const scope = this.sessions.get(sessionId);
    if (!scope) return;
    scope.active.clear();
    scope.replaySnapshot = undefined;
  }

  abortReplay(sessionId: string): void {
    const scope = this.sessions.get(sessionId);
    if (!scope) return;
    scope.active.clear();
    if (scope.replaySnapshot) {
      scope.counts = scope.replaySnapshot;
      scope.replaySnapshot = undefined;
    }
  }

  endActive(sessionId: string): void {
    this.sessions.get(sessionId)?.active.clear();
  }

  clearChunkKind(sessionId: string, kind: ChunkUpdateKind): void {
    this.sessions.get(sessionId)?.active.delete(kind);
  }

  resolveChunk(sessionId: string, kind: ChunkUpdateKind, rawId: string): string {
    const scope = this.session(sessionId);
    const current = scope.active.get(kind);
    if (current?.rawId === rawId) return current.scopedId;
    if (kind === "user_message_chunk") {
      scope.active.delete("agent_message_chunk");
      scope.active.delete("agent_thought_chunk");
    }
    const countKey = `${kind}\0${rawId}`;
    const nextCount = (scope.counts.get(countKey) ?? 0) + 1;
    scope.counts.set(countKey, nextCount);
    const scopedId = formatScopedMessageId(rawId, nextCount);
    scope.active.set(kind, { rawId, scopedId });
    return scopedId;
  }

  outgoing(message: AcpStreamMessage): void {
    if (!("method" in message) || message.method !== "session/prompt") return;
    const sessionId = asRecord(message.params)?.sessionId;
    if (typeof sessionId === "string") this.endActive(sessionId);
  }

  incoming(message: AcpStreamMessage): AcpStreamMessage {
    if (!("method" in message) || "id" in message || message.method !== "session/update")
      return message;
    const params = asRecord(message.params);
    const sessionId = params?.sessionId;
    const update = asRecord(params?.update);
    if (typeof sessionId !== "string" || !update) return message;
    const sessionUpdate = update.sessionUpdate;
    if (sessionUpdate === "session_info_update") {
      const turnId = readQueueTurnId(update);
      if (turnId !== undefined) {
        const scope = this.session(sessionId);
        if (scope.lastQueueTurnId !== undefined && scope.lastQueueTurnId !== turnId)
          scope.active.clear();
        scope.lastQueueTurnId = turnId;
      }
      return message;
    }
    if (sessionUpdate === "tool_call") {
      this.endActive(sessionId);
      return message;
    }
    if (!isChunkUpdateKind(sessionUpdate)) return message;
    if (typeof update.messageId !== "string" || !update.messageId) {
      this.clearChunkKind(sessionId, sessionUpdate);
      return message;
    }
    const scopedId = this.resolveChunk(sessionId, sessionUpdate, update.messageId);
    if (scopedId === update.messageId) return message;
    return {
      ...message,
      params: {
        ...params,
        update: {
          ...update,
          messageId: scopedId,
        },
      },
    };
  }

  private session(sessionId: string): SessionScope {
    let scope = this.sessions.get(sessionId);
    if (!scope) {
      scope = { active: new Map(), counts: new Map() };
      this.sessions.set(sessionId, scope);
    }
    return scope;
  }
}

function isChunkUpdateKind(value: unknown): value is ChunkUpdateKind {
  return (
    value === "agent_message_chunk" ||
    value === "agent_thought_chunk" ||
    value === "user_message_chunk"
  );
}

function readQueueTurnId(update: Record<string, unknown>): string | undefined {
  const meta = asRecord(update._meta);
  const trae = asRecord(meta?.trae);
  const queueStatus = asRecord(trae?.queueStatus);
  const turnId = queueStatus?.turn_id;
  return typeof turnId === "string" && turnId ? turnId : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
