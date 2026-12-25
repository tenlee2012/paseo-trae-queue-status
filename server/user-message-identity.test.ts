import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { UserMessageIdentity } from "./user-message-identity.js";

type UserMessageItem = Extract<ProviderTimelineItem, { type: "user_message" }>;

const liveMessage = (clientMessageId: string, text: string): UserMessageItem => ({
  type: "user_message",
  id: clientMessageId,
  clientMessageId,
  text,
});

const replayedMessage = (nativeMessageId: string, text: string): UserMessageItem => ({
  type: "user_message",
  id: JSON.stringify(["user_message_chunk", nativeMessageId]),
  messageId: nativeMessageId,
  text,
});

describe("UserMessageIdentity", () => {
  it("normalizes replayed user messages to the live clientMessageId while retaining messageId", () => {
    const identity = new UserMessageIdentity();
    identity.bindSession("session-1", "native-1");

    const live = liveMessage("client-l1", "执行 L1 测评");
    expect(identity.normalize("session-1", live, undefined, "acp:client-l1")).toBe(live);
    identity.associateTurn("session-1", "acp:client-l1", "turn-l1");

    const replayed = replayedMessage("msg_u1", "执行 L1 测评");
    expect(identity.normalize("session-1", replayed, "turn-l1")).toEqual({
      type: "user_message",
      id: "client-l1",
      clientMessageId: "client-l1",
      messageId: "msg_u1",
      text: "执行 L1 测评",
    });

    // Repeated replays match deterministically by nativeMessageId even without nativeTurnId.
    expect(identity.normalize("session-1", replayed)).toEqual({
      type: "user_message",
      id: "client-l1",
      clientMessageId: "client-l1",
      messageId: "msg_u1",
      text: "执行 L1 测评",
    });
  });

  it("keeps identical prompt texts in separate turns distinct via turn association", () => {
    const identity = new UserMessageIdentity();
    identity.bindSession("session-1", "native-1");

    identity.normalize("session-1", liveMessage("client-1", "继续"), undefined, "acp:client-1");
    identity.associateTurn("session-1", "acp:client-1", "turn-1");
    identity.normalize("session-1", liveMessage("client-2", "继续"), undefined, "acp:client-2");
    identity.associateTurn("session-1", "acp:client-2", "turn-2");

    expect(identity.normalize("session-1", replayedMessage("msg_u2", "继续"), "turn-2")).toEqual({
      type: "user_message",
      id: "client-2",
      clientMessageId: "client-2",
      messageId: "msg_u2",
      text: "继续",
    });
    expect(identity.normalize("session-1", replayedMessage("msg_u1", "继续"), "turn-1")).toEqual({
      type: "user_message",
      id: "client-1",
      clientMessageId: "client-1",
      messageId: "msg_u1",
      text: "继续",
    });
  });

  it("preserves correlation across session close and reopen for the same native session", () => {
    const identity = new UserMessageIdentity();
    identity.bindSession("session-a", "native-1");
    identity.normalize("session-a", liveMessage("client-a", "检查日志"), undefined, "acp:client-a");
    identity.associateTurn("session-a", "acp:client-a", "turn-a");
    identity.unbindSession("session-a");

    identity.bindSession("session-b", "native-1");
    expect(
      identity.normalize("session-b", replayedMessage("msg_ua", "检查日志"), "turn-a"),
    ).toEqual({
      type: "user_message",
      id: "client-a",
      clientMessageId: "client-a",
      messageId: "msg_ua",
      text: "检查日志",
    });

    identity.clear();
    identity.bindSession("session-b", "native-1");
    const unknown = replayedMessage("msg_ua", "检查日志");
    expect(identity.normalize("session-b", unknown, "turn-a")).toBe(unknown);
  });
});
