import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { describe, expect, it } from "vitest";
import {
  TraeMessageIdBridge,
  extractReasoningMessageId,
  formatScopedMessageId,
  isScopedMessageId,
  parseScopedMessageId,
  unwrapScopedMessageId,
} from "./message-id-scope.js";

function chunkNotification(
  sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk",
  text: string,
  messageId?: string,
): AcpStreamMessage {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "native-1",
      update: {
        sessionUpdate,
        content: { type: "text", text },
        ...(messageId ? { messageId } : {}),
      },
    },
  };
}

function readMessageId(message: AcpStreamMessage): string | undefined {
  if (!("params" in message)) return undefined;
  const params = message.params as { update?: { messageId?: string } };
  return params.update?.messageId;
}

describe("message id scoping", () => {
  it("parses and unwraps scoped message IDs losslessly", () => {
    expect(formatScopedMessageId("msg_812", 1)).toBe("msg_812");
    expect(isScopedMessageId("msg_812")).toBe(false);
    expect(parseScopedMessageId("msg_812")).toEqual({ rawId: "msg_812", occurrence: 1 });

    const second = formatScopedMessageId("msg_812", 2);
    expect(second).toBe("trae-msg-occurrence:2:msg_812");
    expect(isScopedMessageId(second)).toBe(true);
    expect(parseScopedMessageId(second)).toEqual({ rawId: "msg_812", occurrence: 2 });
    expect(unwrapScopedMessageId(second)).toBe("msg_812");
    expect(extractReasoningMessageId(`["agent_thought_chunk","${second}"]`)).toBe(second);
  });

  it("keeps consecutive chunks on the same ID and scopes reused IDs across prompts", () => {
    const bridge = new TraeMessageIdBridge();

    expect(
      readMessageId(bridge.incoming(chunkNotification("agent_message_chunk", "一", "msg_812"))),
    ).toBe("msg_812");
    expect(
      readMessageId(bridge.incoming(chunkNotification("agent_message_chunk", "二", "msg_812"))),
    ).toBe("msg_812");

    bridge.outgoing({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: "native-1", prompt: [{ type: "text", text: "next" }] },
    });

    expect(
      readMessageId(bridge.incoming(chunkNotification("agent_message_chunk", "三", "msg_812"))),
    ).toBe("trae-msg-occurrence:2:msg_812");
    expect(
      readMessageId(bridge.incoming(chunkNotification("agent_message_chunk", "四", "msg_812"))),
    ).toBe("trae-msg-occurrence:2:msg_812");
  });

  it("scopes IDs reused after another message, tool_call, queue turn change, or committed replay", () => {
    const bridge = new TraeMessageIdBridge();

    bridge.beginReplay("native-1");
    expect(bridge.resolveChunk("native-1", "agent_message_chunk", "msg_812")).toBe("msg_812");
    bridge.commitReplay("native-1");

    expect(
      readMessageId(bridge.incoming(chunkNotification("agent_message_chunk", "live", "msg_812"))),
    ).toBe("trae-msg-occurrence:2:msg_812");

    bridge.incoming({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native-1",
        update: { sessionUpdate: "tool_call", toolCallId: "call_1", title: "Read" },
      },
    });
    expect(
      readMessageId(
        bridge.incoming(chunkNotification("agent_message_chunk", "after-tool", "msg_812")),
      ),
    ).toBe("trae-msg-occurrence:3:msg_812");

    bridge.incoming({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native-1",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { trae: { queueStatus: { state: "queued", turn_id: "turn-a" } } },
        },
      },
    });
    expect(
      readMessageId(
        bridge.incoming(chunkNotification("agent_message_chunk", "same-turn", "msg_812")),
      ),
    ).toBe("trae-msg-occurrence:3:msg_812");

    bridge.incoming({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native-1",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { trae: { queueStatus: { state: "queued", turn_id: "turn-b" } } },
        },
      },
    });
    expect(
      readMessageId(
        bridge.incoming(chunkNotification("agent_message_chunk", "next-turn", "msg_812")),
      ),
    ).toBe("trae-msg-occurrence:4:msg_812");
  });

  it("rolls back replay counts when session/load fails", () => {
    const bridge = new TraeMessageIdBridge();
    bridge.beginReplay("native-1");
    expect(bridge.resolveChunk("native-1", "agent_message_chunk", "msg_812")).toBe("msg_812");
    bridge.abortReplay("native-1");

    expect(
      readMessageId(bridge.incoming(chunkNotification("agent_message_chunk", "first", "msg_812"))),
    ).toBe("msg_812");
  });
});
