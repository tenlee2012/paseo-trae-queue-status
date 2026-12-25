import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queueStatusKind, queueStatusPluginId } from "../shared/queue-status.js";
import { NativeTurnTracker, nativeTurnId } from "./native-turn-tracker.js";
import { NativeTurnTimeline } from "./native-turn-timeline.js";
import { historyAttachmentItem } from "./history-attachments.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  vi.useRealTimers();
});

function record(
  type: string,
  payload: Record<string, unknown>,
  timestamp = new Date().toISOString(),
): string {
  return JSON.stringify({ timestamp, type, payload }) + "\n";
}

function assistant(messageId: string): ProviderTimelineItem {
  return { type: "assistant_message", id: `timeline-${messageId}`, messageId, text: "Same reply" };
}

function tool(callId: string): ProviderTimelineItem {
  return {
    type: "tool_call",
    id: `timeline-${callId}`,
    callId,
    name: "exec_command",
    status: "completed",
    error: null,
    detail: { type: "shell", command: "pwd" },
  };
}

function queue(turnId: string): ProviderTimelineItem {
  return {
    type: "plugin",
    id: `queue-${turnId}`,
    pluginId: queueStatusPluginId,
    kind: queueStatusKind,
    version: 1,
    data: {
      message: "模型排队中",
      state: "queued",
      position: 2,
      active: true,
      nativeTurnId: turnId,
    },
  };
}

function turnEvent(
  turnId: string,
  state: Extract<ProviderEvent, { type: "session.turn" }>["state"],
): ProviderEvent {
  return { type: "session.turn", sessionId: "session-1", turnId, state };
}

function queueEvent(turnId: string): ProviderEvent {
  return { type: "timeline.item", sessionId: "session-1", item: queue(turnId) };
}

function notification(id: string): string {
  return (
    record("event_msg", { type: "task_started", turn_id: id }) +
    record("event_msg", {
      type: "item_completed",
      turn_id: id,
      item: { type: "TaskNotification", id: `note-${id}` },
    })
  );
}

function start(id: string, scheduled = true): string {
  return (
    record("event_msg", { type: "task_started", turn_id: id }) +
    (scheduled
      ? record("response_item", {
          type: "message",
          id: null,
          role: "user",
          content: [
            {
              type: "input_text",
              text: '<scheduled-task id="cron-test">Continue the task</scheduled-task>',
            },
          ],
        })
      : record("event_msg", { type: "user_message", turn_id: id, message: "Normal input" }))
  );
}

async function fixture(initial = "") {
  const root = await mkdtemp(join(tmpdir(), "trae-native-turns-"));
  await mkdir(join(root, "sessions"));
  const path = join(root, "sessions", "native-1.jsonl");
  await writeFile(path, record("session_meta", { id: "native-1" }) + initial);
  const tracker = new NativeTurnTracker({ TRAECLI_HOME: root });
  const events: ProviderEvent[] = [];
  tracker.setEmitter((event) => events.push(event));
  tracker.bind("session-1", "native-1");
  cleanups.push(async () => {
    tracker.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return { tracker, events, path };
}

describe("native scheduled turn tracking", () => {
  it("looks up original history timestamps by native item identity", async () => {
    const userAt = "2026-11-18T06:54:00.000Z";
    const thoughtAt = "2026-11-18T06:54:10.000Z";
    const toolAt = "2026-11-18T06:54:20.000Z";
    const replyAt = "2026-11-18T06:55:24.374233857Z";
    const { tracker } = await fixture(
      start("one", false) +
        record(
          "event_msg",
          {
            type: "item_completed",
            turn_id: "one",
            item: { type: "UserMessage", id: "native-user" },
          },
          userAt,
        ) +
        record("response_item", { type: "reasoning", id: "native-thought" }, thoughtAt) +
        record(
          "event_msg",
          {
            type: "item_completed",
            turn_id: "one",
            item: { type: "CommandExecution", id: "native-command" },
          },
          toolAt,
        ) +
        record(
          "event_msg",
          {
            type: "item_completed",
            turn_id: "one",
            item: { type: "AgentMessage", id: "native-reply" },
          },
          replyAt,
        ),
    );
    await tracker.refresh("session-1");
    expect(
      tracker.timestampForItem("session-1", {
        type: "user_message",
        id: "normalized-client-id",
        messageId: "native-user",
        text: "Normal input",
      }),
    ).toBe(userAt);
    const attachments = historyAttachmentItem("native-user", [{ type: "image", index: 0 }]);
    expect(tracker.timestampForItem("session-1", attachments)).toBe(userAt);
    expect(tracker.turnForItem("session-1", attachments)?.id).toBe("one");
    expect(
      tracker.timestampForItem("session-1", {
        type: "reasoning",
        id: JSON.stringify(["agent_thought_chunk", "native-thought"]),
        text: "Thought",
      }),
    ).toBe(thoughtAt);
    expect(tracker.timestampForItem("session-1", tool("native-command"))).toBe(toolAt);
    expect(tracker.timestampForItem("session-1", assistant("native-reply"))).toBe(replyAt);
    expect(tracker.timestampForItem("session-1", assistant("unmatched"))).toBeUndefined();
  });
  it("restores the current scheduled turn without replaying finished history", async () => {
    const { tracker, events } = await fixture(
      start("finished") +
        record("event_msg", { type: "task_complete", turn_id: "finished" }) +
        start("current"),
    );
    await tracker.ready("session-1");
    await tracker.refresh("session-1");
    expect(events).toEqual([
      {
        type: "session.turn",
        sessionId: "session-1",
        turnId: nativeTurnId("current"),
        state: "started",
      },
    ]);
  });

  it.each([
    ["task_complete", "completed"],
    ["turn_aborted", "canceled"],
    ["task_failed", "failed"],
  ])("uses the real %s event to end a scheduled turn", async (type, state) => {
    const { tracker, events, path } = await fixture();
    await tracker.ready("session-1");
    await appendFile(path, start("one"));
    await tracker.refresh("session-1");
    const waiting = tracker.waitUntilIdle("session-1");
    await appendFile(path, record("event_msg", { type, turn_id: "one" }));
    await tracker.refresh("session-1");
    await waiting;
    await tracker.refresh("session-1");
    expect(
      events.map((event) => (event.type === "session.turn" ? event.state : event.type)),
    ).toEqual(["started", state]);
  });

  it("does not publish a nearby ordinary SDK turn as an autonomous turn", async () => {
    const { tracker, events, path } = await fixture();
    await tracker.ready("session-1");
    tracker.observePrompt({ sessionId: "native-1", requestId: "request-1", state: "started" });
    await appendFile(path, start("sdk-owned", false));
    await tracker.refresh("session-1");
    expect(tracker.hasPendingPrompt("session-1")).toBe(true);
    tracker.observePrompt({ sessionId: "native-1", requestId: "request-1", state: "settled" });
    await tracker.refresh("session-1");
    expect(events).toEqual([]);
    expect(tracker.current("session-1")?.state).toBe("started");
  });

  it("keeps a scheduled turn's source when steering appends another user message", async () => {
    const { tracker, events, path } = await fixture(start("one"));
    await tracker.ready("session-1");
    await appendFile(
      path,
      record("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Steered input" }],
      }),
    );
    await tracker.refresh("session-1");
    expect(tracker.current("session-1")?.source).toBe("scheduled");
    await appendFile(path, record("event_msg", { type: "task_complete", turn_id: "one" }));
    await tracker.refresh("session-1");
    expect(
      events.map((event) => (event.type === "session.turn" ? event.state : event.type)),
    ).toEqual(["started", "completed"]);
  });

  it("uses native turn identity and task-input metadata to identify autonomous input", async () => {
    const { tracker, events, path } = await fixture(
      record("event_msg", { type: "task_started", turn_id: "one" }),
    );
    await tracker.ready("session-1");
    await appendFile(
      path,
      record("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "A task input" }],
        internal_chat_message_metadata_passthrough: {
          turn_id: "other",
          content_item_kinds: ["extension.task_input"],
        },
      }),
    );
    await tracker.refresh("session-1");
    expect(events).toEqual([]);
    await appendFile(
      path,
      record("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "A task input" }],
        internal_chat_message_metadata_passthrough: {
          turn_id: "one",
          content_item_kinds: ["extension.task_input"],
        },
      }),
    );
    await tracker.refresh("session-1");
    expect(events).toEqual([
      {
        type: "session.turn",
        sessionId: "session-1",
        turnId: nativeTurnId("one"),
        state: "started",
      },
    ]);
  });

  it("waits for a complete JSONL record and ignores another turn's terminal", async () => {
    const { tracker, events, path } = await fixture();
    await tracker.ready("session-1");
    const message = start("one");
    await appendFile(path, message.slice(0, -2));
    await tracker.refresh("session-1");
    expect(events).toEqual([]);
    await appendFile(
      path,
      message.slice(-2) + record("event_msg", { type: "task_complete", turn_id: "other" }),
    );
    await tracker.refresh("session-1");
    expect(tracker.current("session-1")?.state).toBe("started");
    expect(events).toHaveLength(1);
  });

  it("does not resolve an idle wait when the next scheduled turn starts in the same batch", async () => {
    const { tracker, events, path } = await fixture(start("one"));
    await tracker.ready("session-1");
    let idle = false;
    const waiting = tracker.waitUntilIdle("session-1").then(() => {
      idle = true;
      return undefined;
    });
    await appendFile(
      path,
      record("event_msg", { type: "task_complete", turn_id: "one" }) + start("two"),
    );
    await tracker.refresh("session-1");
    expect(idle).toBe(false);
    expect(
      events.map((event) => (event.type === "session.turn" ? event.state : event.type)),
    ).toEqual(["started", "completed", "started"]);
    await appendFile(path, record("event_msg", { type: "task_complete", turn_id: "two" }));
    await tracker.refresh("session-1");
    await waiting;
    expect(idle).toBe(true);
  });

  it("retains busy after a rewritten file and releases outstanding waits on close", async () => {
    const { tracker, events, path } = await fixture(start("one"));
    await tracker.ready("session-1");
    const waiting = tracker.waitUntilIdle("session-1");
    const rejected = expect(waiting).rejects.toThrow("原生轮次状态读取已停止");
    await tracker.refresh("session-1");
    await writeFile(path, record("session_meta", { id: "native-1" }));
    await expect(tracker.refresh("session-1")).rejects.toThrow(
      /Native session file (?:changed|was rewritten)/,
    );
    expect(tracker.current("session-1")?.state).toBe("started");
    expect(events).toHaveLength(1);
    tracker.release("session-1");
    await rejected;
    expect(events).toHaveLength(1);
  });
});

describe("native timeline attribution", () => {
  it.each([
    ["task_complete", "completed"],
    ["turn_aborted", "canceled"],
    ["task_failed", "failed"],
  ] as const)(
    "rejects the first old queue after %s at the next prompt's native record boundary",
    async (terminal, status) => {
      const { tracker, path } = await fixture();
      await tracker.ready("session-1");
      const timeline = new NativeTurnTimeline(tracker);
      tracker.observePrompt({ sessionId: "native-1", requestId: "old", state: "started" });
      timeline.accept(turnEvent("acp:old", "started"));
      await appendFile(path, start("old", false));
      await tracker.refresh("session-1");
      const old = tracker.current("session-1")!;
      expect(tracker.queueTurnIsBeforePrompt("session-1", old)).toBe(false);
      await appendFile(path, record("event_msg", { type: terminal, turn_id: old.id }));
      await tracker.refresh("session-1");
      tracker.observePrompt({ sessionId: "native-1", requestId: "old", state: "settled" });
      timeline.accept(turnEvent("acp:old", status));
      expect(timeline.nativeForTurn("session-1", "acp:old")).toBeUndefined();

      tracker.observePrompt({ sessionId: "native-1", requestId: "new", state: "started" });
      timeline.accept(turnEvent("acp:new", "started"));
      expect(tracker.turnForItem("session-1", queue(old.id))).toBe(old);
      expect(tracker.queueTurnIsBeforePrompt("session-1", old)).toBe(true);
      expect(timeline.accept(queueEvent(old.id))).toEqual([]);
      expect(timeline.nativeForTurn("session-1", "acp:new")).toBeUndefined();

      await appendFile(
        path,
        start("new", false) +
          record("event_msg", { type: "task_complete", turn_id: "new" }) +
          notification("read-ahead"),
      );
      await tracker.refresh("session-1");
      const currentPrompt = tracker.nextTurn("session-1", old.id)!;
      expect(tracker.current("session-1")?.id).toBe("read-ahead");
      expect(tracker.queueTurnIsBeforePrompt("session-1", currentPrompt)).toBe(false);
      expect(timeline.accept(queueEvent(currentPrompt.id))).toEqual([queueEvent(currentPrompt.id)]);
      expect(timeline.nativeForTurn("session-1", "acp:new")).toBe(currentPrompt);
      expect(timeline.accept(queueEvent(old.id))).toEqual([]);
      expect(timeline.nativeForTurn("session-1", "acp:new")).toBe(currentPrompt);
      expect(timeline.nativeForTurn("session-1", "trae-native:read-ahead")).toBeUndefined();
    },
  );

  it.each(["task_complete", "turn_aborted", "task_failed"])(
    "resolves explicit queue identities after %s and read-ahead without replacing turn references",
    async (terminal) => {
      const { tracker, path } = await fixture(start("prompt", false));
      await tracker.ready("session-1");
      const prompt = tracker.current("session-1");
      expect(tracker.turnForItem("session-1", queue("prompt"))).toBe(prompt);
      await appendFile(
        path,
        record("event_msg", { type: terminal, turn_id: "prompt" }) +
          start("scheduled") +
          record("event_msg", { type: "task_complete", turn_id: "scheduled" }) +
          notification("notification"),
      );
      await tracker.refresh("session-1");
      const scheduled = tracker.nextTurn("session-1", "prompt");
      const notificationTurn = tracker.current("session-1");
      expect(prompt?.state).toBe(
        terminal === "turn_aborted"
          ? "canceled"
          : terminal === "task_failed"
            ? "failed"
            : "completed",
      );
      expect(scheduled).toMatchObject({ id: "scheduled", source: "scheduled", state: "completed" });
      expect(notificationTurn).toMatchObject({ id: "notification", source: "notification" });
      expect(tracker.turnForItem("session-1", queue("prompt"))).toBe(prompt);
      expect(tracker.turnForItem("session-1", queue("scheduled"))).toBe(scheduled);
      expect(tracker.turnForItem("session-1", queue("notification"))).toBe(notificationTurn);
      expect(tracker.turnForItem("session-1", queue("missing"))).toBeUndefined();
      expect(tracker.turnForItem("missing", queue("prompt"))).toBeUndefined();
      tracker.release("session-1");
      expect(tracker.turnForItem("session-1", queue("prompt"))).toBeUndefined();
    },
  );

  it.each(["response_item", "item_completed"])(
    "confirms two phase-free %s messages only at task_complete",
    async (type) => {
      const { tracker, path } = await fixture(start("one", false));
      await tracker.ready("session-1");
      const first = tracker.current("session-1");
      async function complete(turnId: string, messageId: string) {
        const turn = tracker.current("session-1");
        const message = {
          id: messageId,
          content: [{ type: type === "response_item" ? "output_text" : "Text", text: "Partial" }],
        };
        const line =
          type === "response_item"
            ? record("response_item", {
                type: "message",
                role: "assistant",
                ...message,
                internal_chat_message_metadata_passthrough: { turn_id: turnId },
              })
            : record("event_msg", {
                type: "item_completed",
                turn_id: turnId,
                item: { type: "AgentMessage", ...message },
              });
        await appendFile(path, line);
        await tracker.refresh("session-1");
        expect(tracker.turnForMessage("session-1", messageId)).toBe(turn);
        expect(turn?.finalMessageId).toBeUndefined();
        expect(turn?.finalTextLength).toBeUndefined();
        await appendFile(
          path,
          record("event_msg", {
            type: "task_complete",
            turn_id: turnId,
            last_agent_message: "完整正文🙂",
          }),
        );
        await tracker.refresh("session-1");
        expect(turn).toMatchObject({
          state: "completed",
          finalMessageId: messageId,
          finalTextLength: "完整正文🙂".length,
        });
      }
      await complete("one", "msg660");
      await appendFile(path, start("two", false));
      await tracker.refresh("session-1");
      await complete("two", "msg663");
      expect(tracker.turnForMessage("session-1", "msg660")).toBe(first);
      expect(tracker.turnForMessage("session-1", "msg663")).toBe(tracker.current("session-1"));
    },
  );

  it("uses the last completed assistant, excluding started and user messages", async () => {
    const { tracker, path } = await fixture(start("one", false));
    await tracker.ready("session-1");
    await appendFile(
      path,
      record("response_item", {
        type: "message",
        role: "assistant",
        id: "earlier",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Earlier" }],
      }) +
        record("event_msg", {
          type: "item_completed",
          turn_id: "one",
          item: { type: "AgentMessage", id: "last", content: [{ type: "Text", text: "Last" }] },
        }) +
        record("event_msg", {
          type: "item_started",
          turn_id: "one",
          item: { type: "AgentMessage", id: "unfinished" },
        }) +
        record("response_item", {
          type: "message",
          role: "user",
          id: "user",
          content: [{ type: "input_text", text: "Steer" }],
        }),
    );
    await tracker.refresh("session-1");
    expect(tracker.current("session-1")?.state).toBe("started");
    const terminal = { type: "task_complete", turn_id: "one", last_agent_message: "" };
    await appendFile(path, record("event_msg", terminal));
    await tracker.refresh("session-1");
    expect(tracker.current("session-1")).toMatchObject({
      finalMessageId: "last",
      finalTextLength: 0,
    });
  });

  it("links only direct task_started successors in record order and keeps live references", async () => {
    const { tracker, path } = await fixture(
      record("event_msg", { type: "task_started", turn_id: "one" }, "2026-11-26T12:00:00Z") +
        record("event_msg", { type: "task_started", turn_id: "two" }, "2026-11-26T10:00:00Z") +
        record("event_msg", { type: "task_started", turn_id: "three" }, "2026-11-26T10:00:00Z"),
    );
    await tracker.ready("session-1");
    const third = tracker.nextTurn("session-1", "two");
    expect(tracker.nextTurn("session-1", "one")?.id).toBe("two");
    expect(third).toBe(tracker.current("session-1"));
    expect(tracker.nextTurn("session-1", "three")).toBeUndefined();
    expect(tracker.nextTurn("session-1", "missing")).toBeUndefined();
    expect(tracker.nextTurn("missing", "one")).toBeUndefined();
    await appendFile(path, record("event_msg", { type: "task_complete", turn_id: "three" }));
    await tracker.refresh("session-1");
    expect(third?.state).toBe("completed");
    expect(tracker.nextTurn("session-1", "two")).toBe(third);
  });

  it("resolves exact message IDs across turns even when old messages arrive late", async () => {
    const { tracker, path } = await fixture(start("one", false));
    await tracker.ready("session-1");
    const first = tracker.current("session-1");
    await appendFile(
      path,
      start("two", false) +
        ["msg663", "msg660"]
          .map((id) =>
            record("response_item", {
              type: "message",
              role: "assistant",
              id,
              content: [{ type: "output_text", text: "Same" }],
              internal_chat_message_metadata_passthrough: {
                turn_id: id === "msg660" ? "one" : "two",
              },
            }),
          )
          .join(""),
    );
    await tracker.refresh("session-1");
    const second = tracker.current("session-1");
    for (const [messageId, turn] of [
      ["msg660", first],
      ["msg663", second],
    ] as const) {
      expect(tracker.turnForMessage("session-1", messageId)).toBe(turn);
      expect(tracker.turnForItem("session-1", assistant(messageId))).toBe(turn);
    }
    expect(tracker.turnForMessage("session-1", "msg66")).toBeUndefined();
    expect(tracker.turnForMessage("missing", "msg660")).toBeUndefined();
    tracker.release("session-1");
    expect(tracker.turnForMessage("session-1", "msg660")).toBeUndefined();
    expect(tracker.nextTurn("session-1", "one")).toBeUndefined();
  });

  it("maps message, call and reasoning IDs across turns without changing stored object references", async () => {
    const { tracker, path } = await fixture(start("sdk", false));
    await tracker.ready("session-1");
    const first = tracker.current("session-1");
    await appendFile(
      path,
      record("response_item", {
        type: "message",
        role: "assistant",
        id: "sdk-message",
        content: [{ type: "output_text", text: "Same reply" }],
        internal_chat_message_metadata_passthrough: { turn_id: "sdk" },
      }) +
        record("response_item", {
          type: "custom_tool_call",
          id: "custom-item",
          call_id: "sdk-call",
          input: "pwd",
          internal_chat_message_metadata_passthrough: { turn_id: "sdk" },
        }) +
        record("response_item", {
          type: "reasoning",
          id: "sdk-thought",
          internal_chat_message_metadata_passthrough: { turn_id: "sdk" },
        }),
    );
    await tracker.refresh("session-1");
    expect(tracker.current("session-1")).toBe(first);
    const endedAt = "2026-11-25T10:00:00.000Z";
    const parsed = vi.spyOn(JSON, "parse");
    cleanups.push(async () => {
      parsed.mockRestore();
    });
    await appendFile(
      path,
      record("event_msg", { type: "task_complete", turn_id: "sdk" }, endedAt) +
        notification("next") +
        record("event_msg", {
          type: "item_started",
          turn_id: "next",
          item: { type: "AgentMessage", id: "next-message" },
        }) +
        record("event_msg", {
          type: "item_completed",
          turn_id: "next",
          item: {
            type: "CommandExecution",
            id: "next-call",
            aggregated_output: "x".repeat(2 * 1024 * 1024),
          },
        }) +
        record("response_item", {
          type: "function_call",
          call_id: "late-sdk-call",
          arguments: "{}",
          internal_chat_message_metadata_passthrough: { turn_id: "sdk" },
        }),
    );
    await tracker.refresh("session-1");
    expect(
      parsed.mock.calls.some(([line]) => /"aggregated_output"|"TaskNotification"/.test(line)),
    ).toBe(false);
    const next = tracker.current("session-1");
    const historyId = JSON.stringify(["agent_thought_chunk", "sdk-thought"]);
    const items: Array<[ProviderTimelineItem, typeof first]> = [
      [assistant("sdk-message"), first],
      [tool("sdk-call"), first],
      [assistant("next-message"), next],
      [tool("next-call"), next],
      [tool("late-sdk-call"), first],
      [{ type: "reasoning", id: "sdk-thought", text: "Same thought" }, first],
      [{ type: "reasoning", id: historyId, text: "Same thought" }, first],
    ];
    for (const [item, turn] of items) expect(tracker.turnForItem("session-1", item)).toBe(turn);
    expect(first).toMatchObject({ state: "completed", endedAt: Date.parse(endedAt) });
    expect(tracker.turnForItem("session-1", assistant("missing"))).toBeUndefined();
    expect(
      tracker.turnForItem("session-1", {
        type: "reasoning",
        id: "anonymous",
        text: "Same thought",
      }),
    ).toBeUndefined();
  });

  it.each([
    [
      "envelope",
      record("response_item", {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "<task-notification>Done</task-notification>" }],
      }),
    ],
    [
      "metadata",
      record("response_item", {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "Done" }],
        internal_chat_message_metadata_passthrough: {
          turn_id: "one",
          content_item_kinds: ["multi_agent.task_notification"],
        },
      }),
    ],
    [
      "item_completed",
      record("event_msg", {
        type: "item_completed",
        turn_id: "one",
        item: {
          type: "TaskNotification",
          id: "note",
          source_content_kinds: ["multi_agent.task_notification"],
        },
      }),
    ],
  ])("identifies %s notification input and announces its native boundary", async (_kind, input) => {
    const { tracker, events, path } = await fixture(
      record("event_msg", { type: "task_started", turn_id: "one" }),
    );
    await tracker.ready("session-1");
    await appendFile(path, input);
    await tracker.refresh("session-1");
    expect(tracker.current("session-1")?.source).toBe("notification");
    expect(events).toEqual([
      {
        type: "session.turn",
        sessionId: "session-1",
        turnId: nativeTurnId("one"),
        state: "started",
      },
    ]);
  });

  it.each(["response_item", "item_completed"])(
    "fills %s final metadata on the original turn after terminal",
    async (type) => {
      const { tracker, events, path } = await fixture(notification("one"));
      await tracker.ready("session-1");
      const first = tracker.current("session-1");
      await appendFile(
        path,
        record("event_msg", {
          type: "task_complete",
          turn_id: "one",
          last_agent_message: "No identity",
        }) + start("next", false),
      );
      await tracker.refresh("session-1");
      expect(first?.finalMessageId).toBeUndefined();
      expect(first?.finalTextLength).toBeUndefined();
      expect(
        events.map((event) => (event.type === "session.turn" ? event.state : event.type)),
      ).toEqual(["started", "completed"]);
      const textType = type === "response_item" ? "output_text" : "Text";
      const message = {
        id: "final-one",
        phase: "final_answer",
        content: [
          { type: textType, text: "Final " },
          { type: textType, text: "正文🙂" },
        ],
      };
      const final =
        type === "response_item"
          ? record("response_item", {
              type: "message",
              role: "assistant",
              ...message,
              internal_chat_message_metadata_passthrough: { turn_id: "one" },
            })
          : record("event_msg", {
              type: "item_completed",
              turn_id: "one",
              item: { type: "AgentMessage", ...message },
            });
      await appendFile(path, final);
      await tracker.refresh("session-1");
      expect(tracker.turnForItem("session-1", assistant("final-one"))).toBe(first);
      expect(first).toMatchObject({
        state: "completed",
        finalMessageId: "final-one",
        finalTextLength: "Final 正文🙂".length,
      });
      expect(tracker.current("session-1")?.id).toBe("next");
      expect(tracker.current("session-1")?.finalMessageId).toBeUndefined();
    },
  );

  it.each(["prompt", "notification"])(
    "preserves %s source when steering or a later notification arrives",
    async (source) => {
      const { tracker, events, path } = await fixture(
        source === "prompt" ? start("one", false) : notification("one"),
      );
      await tracker.ready("session-1");
      await appendFile(
        path,
        record("event_msg", { type: "user_message", turn_id: "one", message: "Steered input" }) +
          record("event_msg", {
            type: "item_completed",
            turn_id: "one",
            item: { type: "TaskNotification", id: "late-note" },
          }),
      );
      await tracker.refresh("session-1");
      expect(tracker.current("session-1")?.source).toBe(source);
      expect(events).toHaveLength(source === "prompt" ? 0 : 1);
    },
  );

  it("tracks cross-turn reused messageIds per occurrence without overwriting earlier turns", async () => {
    const firstAt = "2026-12-16T02:36:18.000Z";
    const secondAt = "2026-12-16T07:22:07.000Z";
    const { tracker, path } = await fixture(
      start("turn-1", false) +
        record(
          "response_item",
          {
            type: "message",
            id: "msg_812",
            role: "assistant",
            phase: "final_answer",
            content: [{ type: "output_text", text: "上午结论" }],
          },
          firstAt,
        ) +
        record("event_msg", {
          type: "task_complete",
          turn_id: "turn-1",
          last_agent_message: "上午结论",
        }) +
        start("turn-2", false),
    );
    await tracker.ready("session-1");

    expect(tracker.turnForItem("session-1", assistant("msg_812"))?.id).toBe("turn-1");
    expect(tracker.timestampForItem("session-1", assistant("msg_812"))).toBe(firstAt);
    expect(
      tracker.turnForItem("session-1", assistant("trae-msg-occurrence:2:msg_812")),
    ).toBeUndefined();

    await appendFile(
      path,
      record(
        "response_item",
        {
          type: "message",
          id: "msg_812",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "下午最终报告" }],
        },
        secondAt,
      ) +
        record("event_msg", {
          type: "task_complete",
          turn_id: "turn-2",
          last_agent_message: "下午最终报告",
        }),
    );
    await tracker.refresh("session-1");

    expect(tracker.turnForItem("session-1", assistant("msg_812"))?.id).toBe("turn-1");
    expect(tracker.timestampForItem("session-1", assistant("msg_812"))).toBe(firstAt);
    expect(tracker.turnForItem("session-1", assistant("trae-msg-occurrence:2:msg_812"))?.id).toBe(
      "turn-2",
    );
    expect(tracker.timestampForItem("session-1", assistant("trae-msg-occurrence:2:msg_812"))).toBe(
      secondAt,
    );
    expect(
      tracker
        .turnsForItem("session-1", assistant("trae-msg-occurrence:2:msg_812"))
        .map((turn) => turn.id),
    ).toEqual(["turn-1", "turn-2"]);
  });
});
