import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { cleanTraePrompt } from "./prompt-text.js";

type UserMessageItem = Extract<ProviderTimelineItem, { type: "user_message" }>;

const MAX_SESSIONS = 256;
const MAX_ENTRIES_PER_SESSION = 512;

interface UserMessageRecord {
  clientMessageId: string;
  text: string;
  sdkTurnId?: string;
  nativeTurnId?: string;
  nativeMessageId?: string;
}

// Live ACP prompts echo user messages with `id = clientMessageId`, whereas
// history replay emits `id = ["user_message_chunk", nativeMessageId]`.
// Correlate both forms per native session so dedup sees one canonical identity.
export class UserMessageIdentity {
  private readonly sessionNativeIds = new Map<string, string>();
  private readonly byNativeSession = new Map<string, UserMessageRecord[]>();

  bindSession(sessionId: string, nativeSessionId: string): void {
    this.sessionNativeIds.set(sessionId, nativeSessionId);
  }

  unbindSession(sessionId: string): void {
    this.sessionNativeIds.delete(sessionId);
  }

  recordLive(
    sessionId: string,
    item: UserMessageItem,
    sdkTurnId?: string,
    nativeTurnId?: string,
  ): void {
    if (!item.clientMessageId) return;
    const records = this.recordsForSession(sessionId);
    if (!records) return;
    const text = cleanTraePrompt(item.text);
    const existing = records.find((entry) => entry.clientMessageId === item.clientMessageId);
    if (existing) {
      existing.text = text;
      if (sdkTurnId && !existing.sdkTurnId) existing.sdkTurnId = sdkTurnId;
      if (nativeTurnId && !existing.nativeTurnId) existing.nativeTurnId = nativeTurnId;
      if (item.messageId && item.messageId !== item.clientMessageId && !existing.nativeMessageId)
        existing.nativeMessageId = item.messageId;
      return;
    }
    records.push({
      clientMessageId: item.clientMessageId,
      text,
      sdkTurnId: sdkTurnId ?? `acp:${item.clientMessageId}`,
      ...(nativeTurnId ? { nativeTurnId } : {}),
      ...(item.messageId && item.messageId !== item.clientMessageId
        ? { nativeMessageId: item.messageId }
        : {}),
    });
    while (records.length > MAX_ENTRIES_PER_SESSION) records.shift();
  }

  associateTurn(sessionId: string, sdkTurnId: string, nativeTurnId: string): void {
    const records = this.recordsForSession(sessionId, false);
    if (!records) return;
    for (const entry of records) {
      if (entry.sdkTurnId === sdkTurnId && !entry.nativeTurnId) entry.nativeTurnId = nativeTurnId;
    }
  }

  normalize(
    sessionId: string,
    item: UserMessageItem,
    nativeTurnId?: string,
    sdkTurnId?: string,
  ): UserMessageItem {
    if (item.clientMessageId) {
      this.recordLive(sessionId, item, sdkTurnId, nativeTurnId);
      return item;
    }
    const records = this.recordsForSession(sessionId, false);
    if (!records?.length) return item;
    const text = cleanTraePrompt(item.text);
    const nativeMessageId = item.messageId;
    let match = nativeMessageId
      ? records.find((entry) => entry.nativeMessageId === nativeMessageId)
      : undefined;
    if (!match && nativeTurnId) {
      match = records.find(
        (entry) =>
          entry.nativeTurnId === nativeTurnId &&
          entry.text === text &&
          (!entry.nativeMessageId || entry.nativeMessageId === nativeMessageId),
      );
    }
    if (!match) {
      match = records.find(
        (entry) =>
          !entry.nativeMessageId &&
          entry.text === text &&
          (!nativeTurnId || !entry.nativeTurnId || entry.nativeTurnId === nativeTurnId),
      );
    }
    if (!match) return item;
    if (nativeMessageId && !match.nativeMessageId) match.nativeMessageId = nativeMessageId;
    if (nativeTurnId && !match.nativeTurnId) match.nativeTurnId = nativeTurnId;
    return {
      ...item,
      id: match.clientMessageId,
      clientMessageId: match.clientMessageId,
    };
  }

  clear(): void {
    this.sessionNativeIds.clear();
    this.byNativeSession.clear();
  }

  private recordsForSession(sessionId: string, create = true): UserMessageRecord[] | undefined {
    const key = this.sessionNativeIds.get(sessionId) ?? sessionId;
    const existing = this.byNativeSession.get(key);
    if (existing) {
      this.byNativeSession.delete(key);
      this.byNativeSession.set(key, existing);
      return existing;
    }
    if (!create) return undefined;
    const created: UserMessageRecord[] = [];
    this.byNativeSession.set(key, created);
    while (this.byNativeSession.size > MAX_SESSIONS) {
      const oldest = this.byNativeSession.keys().next().value;
      if (oldest === undefined) break;
      this.byNativeSession.delete(oldest);
    }
    return created;
  }
}
