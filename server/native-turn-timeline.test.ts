import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { queueStatusKind, queueStatusPluginId } from "../shared/queue-status.js";
import { NativeTurnTimeline } from "./native-turn-timeline.js";
import type { NativeTurn } from "./native-turn-tracker.js";
import { queueStatusNativeTurnId } from "./queue-status.js";

const sessionId = "session";
const turn = (
  id: string,
  state: NativeTurn["state"],
  source: NativeTurn["source"],
): NativeTurn => ({
  id,
  state,
  source,
  startedAt: 1000,
  ...(state === "started" ? {} : { endedAt: 2000 }),
});
const state = (turnId: string, status: NativeTurn["state"]): ProviderEvent => ({
  type: "session.turn",
  sessionId,
  turnId,
  state: status,
});
const message = (messageId: string, text: string): ProviderEvent => ({
  type: "timeline.item",
  sessionId,
  item: { type: "assistant_message", id: messageId, messageId, text },
});
const queueSnapshot = (id: string, nativeTurnId: string): ProviderEvent => ({
  type: "timeline.item",
  sessionId,
  item: {
    type: "plugin",
    id,
    pluginId: queueStatusPluginId,
    kind: queueStatusKind,
    version: 1,
    data: { message: "模型排队中", state: "queued", position: 2, active: true, nativeTurnId },
  },
});

function fixture(
  first = turn("first", "completed", "prompt"),
  second = turn("second", "started", "notification"),
  latest = second,
) {
  const items = new Map<string, NativeTurn>([
    ["msg_85", first],
    ["msg_91", second],
  ]);
  const nativeTurns = new Map([first, second, latest].map((native) => [native.id, native]));
  const turnsBeforePrompt = new Set<string>();
  const timeline = new NativeTurnTimeline({
    current: () => latest,
    turnForItem: (_sessionId: string, item: ProviderTimelineItem) => {
      const nativeId = queueStatusNativeTurnId(item);
      return nativeId === undefined ? items.get(item.id) : nativeTurns.get(nativeId);
    },
    turnForMessage: (_sessionId: string, messageId: string) => items.get(messageId),
    nextTurn: (_sessionId: string, turnId: string) => (turnId === first.id ? second : undefined),
    queueTurnIsBeforePrompt: (_sessionId, native) => turnsBeforePrompt.has(native.id),
  });
  return { timeline, first, second, items, turnsBeforePrompt };
}

describe("native turn timeline boundaries", () => {
  it("drops a stopped native turn's first queue when the previous SDK turn was never associated", () => {
    const { timeline, first, turnsBeforePrompt } = fixture(turn("first", "canceled", "prompt"));
    timeline.accept(state("acp:old", "started"));
    timeline.accept(state("acp:old", "canceled"));
    expect(timeline.nativeForTurn(sessionId, "acp:old")).toBeUndefined();
    turnsBeforePrompt.add(first.id);
    timeline.accept(state("acp:new", "started"));
    expect(timeline.accept(queueSnapshot("late-first-queue", first.id))).toEqual([]);
    expect(timeline.nativeForTurn(sessionId, "acp:new")).toBeUndefined();
  });

  it.each(["completed", "canceled", "failed"] as const)(
    "drops an old queue after %s and after the next SDK turn starts without rebinding it",
    (terminal) => {
      const { timeline, first, second } = fixture(
        turn("first", terminal, "prompt"),
        turn("second", "started", "prompt"),
      );
      const oldQueue = queueSnapshot("old-queue", first.id);
      timeline.accept(state("acp:old", "started"));
      expect(timeline.accept(oldQueue)).toEqual([oldQueue]);
      expect(timeline.nativeForTurn(sessionId, "acp:old")).toBe(first);
      expect(timeline.accept(state("acp:old", terminal))).toEqual([state("acp:old", terminal)]);
      const lateQueue = queueSnapshot("late-old-queue", first.id);
      expect(timeline.accept(lateQueue)).toEqual([]);
      expect(timeline.accept(state("acp:new", "started"))).toEqual([state("acp:new", "started")]);
      expect(timeline.accept(lateQueue)).toEqual([]);
      expect(timeline.nativeForTurn(sessionId, "acp:new")).toBeUndefined();
      const newQueue = queueSnapshot("new-queue", second.id);
      expect(timeline.accept(newQueue)).toEqual([newQueue]);
      expect(timeline.nativeForTurn(sessionId, "acp:new")).toBe(second);
      expect(timeline.accept(lateQueue)).toEqual([]);
      expect(timeline.nativeForTurn(sessionId, "acp:new")).toBe(second);
      expect(timeline.nativeForTurn(sessionId, "acp:old")).toBe(first);
    },
  );

  it("drops an unindexed explicit queue identity without guessing an autonomous turn", () => {
    const { timeline, second } = fixture();
    const unknown = queueSnapshot("unknown-queue", "not-indexed");
    expect(timeline.accept(unknown)).toEqual([]);
    expect(timeline.nativeForTurn(sessionId, "trae-native:second")).toBeUndefined();
    timeline.accept(state("acp:prompt", "started"));
    timeline.accept(message("msg_85", "第一轮结论"));
    expect(timeline.accept(unknown)).toEqual([]);
    expect(timeline.nativeForTurn(sessionId, "trae-native:second")).toBeUndefined();
    const known = queueSnapshot("known-queue", second.id);
    expect(timeline.accept(known)).toEqual([
      state("acp:prompt", "completed"),
      state("trae-native:second", "started"),
      known,
    ]);
  });

  it.each(["scheduled", "notification"] as const)(
    "files an explicit %s queue after the final chunk without jumping to the read-ahead turn",
    (source) => {
      const first = {
        ...turn("first", "completed", "prompt"),
        finalMessageId: "msg_85",
        finalTextLength: 4,
      };
      const second = turn("second", "started", source);
      const third = turn("third", "started", "notification");
      const { timeline } = fixture(first, second, third);
      const waiting = queueSnapshot("queue-waiting", second.id);
      const update = queueSnapshot("queue-update", second.id);
      timeline.accept(state("acp:prompt", "started"));
      timeline.accept(message("msg_85", "完整"));
      expect(timeline.accept(waiting)).toEqual([]);
      expect(timeline.accept(update)).toEqual([]);
      expect(timeline.nativeForTurn(sessionId, "acp:prompt")).toBe(first);
      expect(timeline.nativeForTurn(sessionId, "trae-native:second")).toBeUndefined();
      expect(timeline.accept(message("msg_85", "完整结论"))).toEqual([
        message("msg_85", "完整结论"),
        state("acp:prompt", "completed"),
        state("trae-native:second", "started"),
        waiting,
        update,
      ]);
      expect(timeline.nativeForTurn(sessionId, "trae-native:second")).toBe(second);
      expect(timeline.nativeForTurn(sessionId, "trae-native:third")).toBeUndefined();
    },
  );

  it("keeps explicit queue snapshots behind the preceding running tool", () => {
    const { timeline, first, second, items } = fixture();
    items.set("old-tool", first);
    const tool = (status: "running" | "completed"): ProviderEvent => ({
      type: "timeline.item",
      sessionId,
      item: {
        type: "tool_call",
        id: "old-tool",
        callId: "old-tool",
        name: "Read",
        status,
        error: null,
        detail: { type: "unknown", input: null, output: status === "completed" ? "result" : null },
      },
    });
    const waiting = queueSnapshot("queue-waiting", second.id);
    const update = queueSnapshot("queue-update", second.id);
    timeline.accept(state("acp:prompt", "started"));
    timeline.accept(tool("running"));
    timeline.accept(message("msg_85", "第一轮结论"));
    expect(timeline.accept(waiting)).toEqual([]);
    expect(timeline.accept(update)).toEqual([]);
    expect(timeline.nativeForTurn(sessionId, "trae-native:second")).toBeUndefined();
    expect(timeline.accept(tool("completed"))).toEqual([
      tool("completed"),
      state("acp:prompt", "completed"),
      state("trae-native:second", "started"),
      waiting,
      update,
    ]);
    expect(timeline.nativeForTurn(sessionId, "trae-native:second")).toBe(second);
  });

  it("uses the direct native successor for an unrecorded streaming reply even when later tasks are already indexed", () => {
    const first = {
      ...turn("first", "completed", "prompt"),
      finalMessageId: "msg_660",
      finalTextLength: 4,
    };
    const second = turn("second", "started", "notification");
    const third = turn("third", "started", "notification");
    const messages = new Map<string, NativeTurn>();
    const timeline = new NativeTurnTimeline({
      current: () => third,
      turnForItem: (_sessionId, item) =>
        "messageId" in item && item.messageId ? messages.get(item.messageId) : undefined,
      turnForMessage: (_sessionId, id) => messages.get(id),
      nextTurn: (_sessionId, id) =>
        id === first.id ? second : id === second.id ? third : undefined,
      queueTurnIsBeforePrompt: () => false,
    });
    timeline.accept(state("acp:prompt", "started"));
    expect(timeline.accept(message("msg_660", "完整结论"))).toEqual([
      message("msg_660", "完整结论"),
    ]);
    messages.set("msg_660", first);
    expect(timeline.accept(message("msg_663", "流式补充"))).toEqual([
      state("acp:prompt", "completed"),
      state("trae-native:second", "started"),
      message("msg_663", "流式补充"),
    ]);
  });

  it("waits for an earlier final's last chunk before forwarding an unrecorded successor", () => {
    const first = {
      ...turn("first", "completed", "prompt"),
      finalMessageId: "msg_85",
      finalTextLength: 4,
    };
    const { timeline } = fixture(first);
    const thought: ProviderEvent = {
      type: "timeline.item",
      sessionId,
      item: { type: "reasoning", id: "unrecorded", text: "后台补充" },
    };
    timeline.accept(state("acp:prompt", "started"));
    timeline.accept(message("msg_85", "完整"));
    expect(timeline.accept(thought)).toEqual([]);
    expect(timeline.accept(message("msg_85", "完整结论"))).toEqual([
      message("msg_85", "完整结论"),
      state("acp:prompt", "completed"),
      state("trae-native:second", "started"),
      thought,
    ]);
  });

  it("does not use a later task's queue card to move unseen foreground content", () => {
    const first = {
      ...turn("first", "completed", "prompt"),
      finalMessageId: "msg_85",
      finalTextLength: 4,
    };
    const { timeline } = fixture(first, turn("second", "completed", "notification"));
    const queue: ProviderEvent = {
      type: "timeline.item",
      sessionId,
      item: {
        type: "plugin",
        id: "queue",
        pluginId: "trae-queue-status",
        kind: "trae-queue-status",
        version: 1,
        data: {},
      },
    };
    timeline.accept(state("acp:prompt", "started"));
    expect(timeline.accept(queue)).toEqual([queue]);
    timeline.accept(message("msg_85", "完整"));
    expect(timeline.accept(queue)).toEqual([queue]);
    timeline.accept(message("msg_85", "完整结论"));
    expect(timeline.accept(queue)).toEqual([
      state("acp:prompt", "completed"),
      state("trae-native:second", "started"),
      queue,
    ]);
  });
  it("keeps the first conclusion in its SDK turn and starts a separate notification turn", () => {
    const { timeline } = fixture(undefined, turn("second", "completed", "notification"));
    const events = [
      ...timeline.accept(state("acp:prompt", "started")),
      ...timeline.accept(message("msg_85", "完整审查结论")),
      ...timeline.accept(message("msg_91", "补充检索")),
      ...timeline.accept(state("acp:prompt", "completed")),
    ];
    expect(events).toEqual([
      state("acp:prompt", "started"),
      message("msg_85", "完整审查结论"),
      state("acp:prompt", "completed"),
      state("trae-native:second", "started"),
      message("msg_91", "补充检索"),
      state("trae-native:second", "completed"),
    ]);
    expect(timeline.nativeForTurn(sessionId, "acp:prompt")?.id).toBe("first");
    expect(timeline.nativeForTurn(sessionId, "trae-native:second")?.id).toBe("second");
  });

  it("does not close an autonomous turn before its final chunk arrives", () => {
    const native = {
      ...turn("second", "completed", "notification"),
      finalMessageId: "msg_91",
      finalTextLength: "补充结论".length,
    };
    const { timeline } = fixture(undefined, native);
    const events = timeline.accept(message("msg_91", "补充"));
    expect(events).toEqual([state("trae-native:second", "started"), message("msg_91", "补充")]);
    expect(
      timeline.observeNative(
        state("trae-native:second", "completed") as Extract<
          ProviderEvent,
          { type: "session.turn" }
        >,
        native,
      ),
    ).toEqual([]);
    expect(timeline.accept(message("msg_91", "补充结论"))).toEqual([
      message("msg_91", "补充结论"),
      state("trae-native:second", "completed"),
    ]);
  });

  it("retains a late SDK failure after the notification's native final was displayed", () => {
    const native = {
      ...turn("second", "completed", "notification"),
      finalMessageId: "msg_91",
      finalTextLength: "补充结论".length,
    };
    const { timeline } = fixture(undefined, native);
    timeline.accept(state("acp:prompt", "started"));
    timeline.accept(message("msg_85", "第一轮结论"));
    timeline.accept(message("msg_91", "补充结论"));
    expect(
      timeline.accept({
        ...state("acp:prompt", "failed"),
        error: { message: "ACP failed" },
      } as ProviderEvent),
    ).toEqual([
      {
        type: "timeline.item",
        sessionId,
        item: { type: "error", id: "trae-acp-error:acp:prompt", message: "ACP failed" },
      },
      { ...state("acp:prompt", "failed"), error: { message: "ACP failed" } },
    ]);
  });

  it("keeps a still-running autonomous turn active when the earlier SDK request returns", () => {
    const { timeline, second } = fixture();
    timeline.accept(state("acp:prompt", "started"));
    timeline.accept(message("msg_85", "第一轮结论"));
    timeline.accept(message("msg_91", "后台任务进行中"));
    expect(timeline.accept(state("acp:prompt", "completed"))).toEqual([]);
    second.state = "completed";
    expect(
      timeline.observeNative(
        state("trae-native:second", "completed") as Extract<
          ProviderEvent,
          { type: "session.turn" }
        >,
        second,
      ),
    ).toEqual([state("trae-native:second", "completed")]);
  });

  it("keeps a completed native turn open until its final chunks arrive after an earlier SDK response", () => {
    const native = {
      ...turn("second", "completed", "notification"),
      finalMessageId: "msg_91",
      finalTextLength: 4,
    };
    const { timeline } = fixture(undefined, native);
    timeline.accept(state("acp:prompt", "started"));
    timeline.accept(message("msg_85", "第一轮结论"));
    timeline.accept(message("msg_91", "补充"));
    expect(timeline.accept(state("acp:prompt", "completed"))).toEqual([]);
    expect(timeline.accept(message("msg_91", "补充结论"))).toEqual([
      message("msg_91", "补充结论"),
      state("trae-native:second", "completed"),
    ]);
  });

  it("files a late running tool's completed snapshot before switching to the follow-up", () => {
    const { timeline, first, items } = fixture(
      undefined,
      turn("second", "completed", "notification"),
    );
    items.set("old-tool", first);
    const tool = (status: "running" | "completed"): ProviderEvent => ({
      type: "timeline.item",
      sessionId,
      item: {
        type: "tool_call",
        id: "old-tool",
        callId: "old-tool",
        name: "Read",
        status,
        error: null,
        detail: {
          type: "unknown",
          input: null,
          output: status === "completed" ? "late result" : null,
        },
      },
    });
    timeline.accept(state("acp:prompt", "started"));
    timeline.accept(tool("running"));
    timeline.accept(message("msg_85", "第一轮结论"));
    expect(timeline.accept(message("msg_91", "补充结论"))).toEqual([]);
    expect(timeline.accept(tool("completed"))).toEqual([
      tool("completed"),
      state("acp:prompt", "completed"),
      state("trae-native:second", "started"),
      message("msg_91", "补充结论"),
    ]);
  });

  it("reconstructs completed history with distinct identities and no SDK admission", () => {
    const { timeline } = fixture(undefined, turn("second", "completed", "notification"));
    expect([
      ...timeline.accept(message("msg_85", "第一轮结论")),
      ...timeline.accept(message("msg_91", "第二轮结论")),
      ...timeline.accept({ type: "session.ready", sessionId }),
    ]).toEqual([
      state("trae-native:first", "started"),
      message("msg_85", "第一轮结论"),
      state("trae-native:first", "completed"),
      state("trae-native:second", "started"),
      message("msg_91", "第二轮结论"),
      state("trae-native:second", "completed"),
      { type: "session.ready", sessionId },
    ]);
  });

  it("isolates replayHistory from live lifecycle and drops stray frames from completed historical turns", () => {
    const first = {
      ...turn("01a216f5-old", "completed", "prompt"),
      finalMessageId: "msg_85",
      finalTextLength: "旧回合结论".length,
    };
    const current = turn("01a216f5-current", "started", "prompt");
    const items = new Map<string, NativeTurn>([
      ["msg_u1", first],
      ["msg_85", first],
      ["msg_cur", current],
    ]);
    const terminalIds = new Set<string>([first.id]);
    const timeline = new NativeTurnTimeline({
      current: () => current,
      turnForItem: (_sessionId, item) => {
        if ("messageId" in item && item.messageId) return items.get(item.messageId);
        return items.get(item.id);
      },
      turnForMessage: (_sessionId, id) => items.get(id),
      nextTurn: (_sessionId, id) => (id === first.id ? current : undefined),
      queueTurnIsBeforePrompt: () => false,
      terminalTurnIds: () => terminalIds,
    });

    const oldUser: Extract<ProviderEvent, { type: "timeline.item" }> = {
      type: "timeline.item",
      sessionId,
      item: {
        type: "user_message",
        id: "client-l1",
        clientMessageId: "client-l1",
        messageId: "msg_u1",
        text: "执行旧 L1 测评",
      },
    };
    const oldAnswer: Extract<ProviderEvent, { type: "timeline.item" }> = {
      type: "timeline.item",
      sessionId,
      item: { type: "assistant_message", id: "msg_85", messageId: "msg_85", text: "旧回合结论" },
    };

    expect(timeline.replayHistory(sessionId, [oldUser, oldAnswer])).toEqual([
      state("trae-native:01a216f5-old", "started"),
      oldUser,
      oldAnswer,
      state("trae-native:01a216f5-old", "completed"),
    ]);
    expect(timeline.accept({ type: "session.ready", sessionId })).toEqual([
      { type: "session.ready", sessionId },
    ]);

    // Idle stray replay frames for the completed historical turn must not emit started or re-show instructions.
    expect(timeline.accept(oldUser)).toEqual([]);
    expect(timeline.accept(oldAnswer)).toEqual([]);

    // Active unbound SDK prompt must not be hijacked by stray frames from the completed historical turn.
    expect(timeline.accept(state("acp:current", "started"))).toEqual([
      state("acp:current", "started"),
    ]);
    expect(timeline.accept(oldUser)).toEqual([]);
    expect(timeline.accept(oldAnswer)).toEqual([]);
    expect(timeline.nativeForTurn(sessionId, "acp:current")).toBeUndefined();

    // The current SDK prompt binds cleanly to its own native turn afterwards.
    expect(timeline.accept(message("msg_cur", "当前请求回复"))).toEqual([
      message("msg_cur", "当前请求回复"),
    ]);
    expect(timeline.nativeForTurn(sessionId, "acp:current")).toBe(current);
  });

  it("seals pre-ready completed turns on session.ready even when history was skipped", () => {
    const oldTurn = turn("01a216f5-old", "completed", "prompt");
    const newTurn = turn("01a216f5-new", "started", "prompt");
    const items = new Map<string, NativeTurn>([
      ["msg_old", oldTurn],
      ["msg_new", newTurn],
    ]);
    const timeline = new NativeTurnTimeline({
      current: () => newTurn,
      turnForItem: (_sessionId, item) => items.get(item.id),
      turnForMessage: (_sessionId, id) => items.get(id),
      nextTurn: (_sessionId, id) => (id === oldTurn.id ? newTurn : undefined),
      queueTurnIsBeforePrompt: () => false,
      terminalTurnIds: () => new Set([oldTurn.id]),
    });

    expect(timeline.accept({ type: "session.ready", sessionId })).toEqual([
      { type: "session.ready", sessionId },
    ]);
    // Idle stray frame for pre-ready completed turn must not emit started.
    expect(timeline.accept(message("msg_old", "旧结果"))).toEqual([]);
    // Unbound new SDK prompt must not bind to the pre-ready completed turn.
    expect(timeline.accept(state("acp:new", "started"))).toEqual([state("acp:new", "started")]);
    expect(timeline.accept(message("msg_old", "旧结果"))).toEqual([]);
    expect(timeline.nativeForTurn(sessionId, "acp:new")).toBeUndefined();
    expect(timeline.accept(message("msg_new", "新结果"))).toEqual([message("msg_new", "新结果")]);
    expect(timeline.nativeForTurn(sessionId, "acp:new")).toBe(newTurn);
  });

  it("prevents an already-mapped completed turn from binding to a new unbound SDK turn while still allowing delayed live final chunks", () => {
    const first = {
      ...turn("first", "completed", "prompt"),
      finalMessageId: "msg_85",
      finalTextLength: "完整最终结论".length,
    };
    const second = turn("second", "started", "prompt");
    const { timeline, items } = fixture(first, second);
    items.set("msg_85_late_tool", first);

    expect(timeline.accept({ type: "session.ready", sessionId })).toEqual([
      { type: "session.ready", sessionId },
    ]);
    timeline.accept(state("acp:first", "started"));
    // Partial chunk arrives before SDK turn completes.
    expect(timeline.accept(message("msg_85", "完整"))).toEqual([message("msg_85", "完整")]);
    expect(timeline.nativeForTurn(sessionId, "acp:first")).toBe(first);
    expect(timeline.accept(state("acp:first", "completed"))).toEqual([
      state("acp:first", "completed"),
    ]);

    // A genuinely delayed final chunk for the completed live turn is still delivered without reopening a turn.
    expect(timeline.accept(message("msg_85", "完整最终结论"))).toEqual([
      message("msg_85", "完整最终结论"),
    ]);

    // Once delivered, further repeats or non-final items from the old turn are dropped and cannot hijack acp:second.
    expect(timeline.accept(state("acp:second", "started"))).toEqual([
      state("acp:second", "started"),
    ]);
    expect(timeline.accept(message("msg_85", "完整最终结论"))).toEqual([]);
    expect(timeline.accept(message("msg_85_late_tool", "旧内容"))).toEqual([]);
    expect(timeline.nativeForTurn(sessionId, "acp:second")).toBeUndefined();
    expect(timeline.accept(message("msg_91", "第二轮内容"))).toEqual([
      message("msg_91", "第二轮内容"),
    ]);
    expect(timeline.nativeForTurn(sessionId, "acp:second")).toBe(second);
  });

  it("preserves live autonomous turns that finish on disk before their final chunk drains without leaving them stuck running", () => {
    const liveAuto = {
      ...turn("live-notify", "completed", "notification"),
      finalMessageId: "msg_auto",
      finalTextLength: "后台最终结论".length,
    };
    const items = new Map<string, NativeTurn>([["msg_auto", liveAuto]]);
    const timeline = new NativeTurnTimeline({
      current: () => liveAuto,
      turnForItem: (_sessionId, item) => items.get(item.id),
      turnForMessage: (_sessionId, id) => items.get(id),
      nextTurn: () => undefined,
      queueTurnIsBeforePrompt: () => false,
      terminalTurnIds: () => new Set(),
    });

    // Session is already live before liveAuto occurs.
    expect(timeline.accept({ type: "session.ready", sessionId })).toEqual([
      { type: "session.ready", sessionId },
    ]);
    expect(timeline.accept(message("msg_auto", "后台"))).toEqual([
      state("trae-native:live-notify", "started"),
      message("msg_auto", "后台"),
    ]);
    expect(timeline.accept(message("msg_auto", "后台最终结论"))).toEqual([
      message("msg_auto", "后台最终结论"),
      state("trae-native:live-notify", "completed"),
    ]);
  });

  it("delivers a scoped reused messageId on a new live turn without being dropped by an earlier turn or sharing finalMessages", () => {
    const first: NativeTurn = {
      ...turn("first", "completed", "prompt"),
      finalMessageId: "msg_812",
      finalTextLength: "上午报告".length,
    };
    const second: NativeTurn = {
      ...turn("second", "started", "prompt"),
    };
    const byScoped = new Map<string, NativeTurn>([
      ["msg_812", first],
      ["msg_673", second],
    ]);
    const byRaw = new Map<string, NativeTurn[]>([
      ["msg_812", [first]],
      ["msg_673", [second]],
    ]);
    const timeline = new NativeTurnTimeline({
      current: () => second,
      turnForItem: (_sessionId, item) =>
        item.type === "assistant_message" && item.messageId
          ? byScoped.get(item.messageId)
          : undefined,
      turnsForItem: (_sessionId, item) => {
        if (item.type !== "assistant_message" || !item.messageId) return [];
        const raw = item.messageId.replace(/^trae-msg-occurrence:\d+:/, "");
        return byRaw.get(raw) ?? [];
      },
      turnForMessage: (_sessionId, messageId) => byScoped.get(messageId),
      turnsForMessage: (_sessionId, messageId) =>
        byRaw.get(messageId.replace(/^trae-msg-occurrence:\d+:/, "")) ?? [],
      nextTurn: (_sessionId, id) => (id === first.id ? second : undefined),
      queueTurnIsBeforePrompt: () => false,
      terminalTurnIds: () => new Set([first.id]),
    });

    timeline.replayHistory(sessionId, [
      {
        type: "timeline.item",
        sessionId,
        item: { type: "assistant_message", id: "msg_812", messageId: "msg_812", text: "上午报告" },
      },
    ]);
    timeline.accept({ type: "session.ready", sessionId });

    expect(timeline.accept(state("acp:second", "started"))).toEqual([
      state("acp:second", "started"),
    ]);
    expect(timeline.accept(message("msg_673", "进度更新"))).toEqual([
      message("msg_673", "进度更新"),
    ]);
    expect(timeline.nativeForTurn(sessionId, "acp:second")).toBe(second);

    // Reused msg_812 arrives on ACP before rollout polling indexes second's msg_812.
    const partial = message("trae-msg-occurrence:2:msg_812", "下午最终");
    expect(timeline.accept(partial)).toEqual([partial]);

    // Rollout now records second's completion with the same raw finalMessageId and same length as first if not isolated.
    second.state = "completed";
    second.finalMessageId = "msg_812";
    second.finalTextLength = "下午最终完整报告".length;
    byScoped.set("trae-msg-occurrence:2:msg_812", second);
    byRaw.set("msg_812", [first, second]);

    // Partial text length has not reached finalTextLength yet, so observeNative must wait.
    expect(
      timeline.observeNative(
        { type: "session.turn", sessionId, turnId: "trae-native:second", state: "completed" },
        second,
      ),
    ).toEqual([]);

    const final = message("trae-msg-occurrence:2:msg_812", "下午最终完整报告");
    expect(timeline.accept(final)).toEqual([final]);
    expect(timeline.accept(state("acp:second", "completed"))).toEqual([
      state("acp:second", "completed"),
    ]);
  });

  it("prefers a fresh turn candidate when rollout occurrence count exceeds ACP count for a reused ID", () => {
    const oldTurn: NativeTurn = {
      ...turn("old", "completed", "prompt"),
      finalMessageId: "msg_812",
      finalTextLength: "旧文本".length,
    };
    const freshTurn: NativeTurn = {
      ...turn("fresh", "started", "prompt"),
    };
    const timeline = new NativeTurnTimeline({
      current: () => freshTurn,
      turnForItem: () => oldTurn,
      turnsForItem: () => [oldTurn, freshTurn],
      turnForMessage: () => oldTurn,
      turnsForMessage: () => [oldTurn, freshTurn],
      nextTurn: (_sessionId, id) => (id === oldTurn.id ? freshTurn : undefined),
      queueTurnIsBeforePrompt: () => false,
      terminalTurnIds: () => new Set([oldTurn.id]),
    });

    timeline.accept({ type: "session.ready", sessionId });
    timeline.accept(state("acp:fresh", "started"));
    const reply = message("msg_812", "新回合报告");
    expect(timeline.accept(reply)).toEqual([reply]);
    expect(timeline.nativeForTurn(sessionId, "acp:fresh")).toBe(freshTurn);
  });
});
