import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type {
  PluginHookAgent,
  PluginHookContext,
  PluginLifecycleEvents,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuestionFollowups } from "./question-followup.js";
import type { QuestionFollowup } from "./question-tool.js";

const agent: PluginHookAgent = {
  id: "paseo-agent",
  provider: "traecli-queue",
  cwd: "/workspace",
  workspaceId: "workspace",
  parentAgentId: null,
  title: "Test",
};
const answer: QuestionFollowup = {
  permissionId: "paseo-question:one",
  sessionId: "opaque-provider-session",
  input: {
    questions: [
      {
        header: "方案",
        question: "采用哪个方案？",
        options: [],
        multiSelect: false,
        allowOther: true,
      },
    ],
  },
  answers: { 方案: "方案 B" },
};
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function fixture() {
  type Handler = (event: never, context: PluginHookContext) => void | Promise<void>;
  const handlers = new Map<keyof PluginLifecycleEvents, Handler>();
  const refresh = vi.fn(async () => ({ agent: { status: "idle", archivedAt: null } }));
  const send = vi.fn(async () => {});
  const target = { id: agent.id, refresh, send } as unknown as PaseoAgentHandle;
  const ref = vi.fn(() => target);
  const context = {
    paseo: { agents: { ref } } as unknown as PaseoApi,
    signal: new AbortController().signal,
  };
  const on = vi.fn((name: keyof PluginLifecycleEvents, handler: Handler) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  });
  const followups = new QuestionFollowups({ on } as unknown as PluginServerContext);
  cleanup.push(() => followups.dispose());
  function emit<Name extends keyof PluginLifecycleEvents>(
    name: Name,
    event: PluginLifecycleEvents[Name],
  ) {
    void handlers.get(name)?.(event as never, context);
  }
  function bind(id = answer.permissionId, owner = agent) {
    emit("agent.permission_requested", {
      agent: owner,
      request: { id, provider: owner.provider, name: "AskUserQuestion", kind: "question" },
    });
  }
  function end(kind: "completed" | "failed" | "canceled" = "completed") {
    const outcome =
      kind === "failed"
        ? { kind, error: { message: "Tool timed out" } }
        : kind === "canceled"
          ? { kind, reason: "Stopped" }
          : { kind };
    emit("agent.turn_ended", { agent, turnId: "turn", timeline: [], outcome });
  }
  bind();
  return { followups, refresh, send, ref, handlers, emit, bind, end };
}

describe("Paseo late question followups", () => {
  it("sends original questions and answers to their owning agent with a stable message ID", async () => {
    const f = fixture();
    await f.followups.submit(answer);
    expect(f.ref).toHaveBeenCalledWith(agent.id);
    expect(f.ref).not.toHaveBeenCalledWith(answer.sessionId);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(
      "对刚才问题的回答：\n问题（方案）：采用哪个方案？\n回答：方案 B\n请根据这些回答继续处理原任务。",
      { messageId: answer.permissionId, activeTurnBehavior: "steer" },
    );
  });

  it.each(["completed", "failed"] as const)("waits for a running turn to be %s", async (kind) => {
    const f = fixture();
    f.emit("agent.turn_started", { agent, turnId: "turn" });
    const submission = f.followups.submit(answer);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.send).not.toHaveBeenCalled();
    f.end(kind);
    await submission;
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("waits for host finalization when the ended turn still reports running", async () => {
    const f = fixture();
    f.refresh.mockResolvedValueOnce({ agent: { status: "running", archivedAt: null } });
    await f.followups.submit(answer);
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(["permission", "closed", "archived", "canceled", "dispose"] as const)(
    "does not send a waiting answer after %s",
    async (cause) => {
      const f = fixture();
      f.emit("agent.turn_started", { agent, turnId: "turn" });
      const submission = f.followups.submit(answer);
      const rejected = expect(submission).rejects.toThrow("取消");
      if (cause === "permission") f.followups.cancel(answer.permissionId);
      else if (cause === "dispose") f.followups.dispose();
      else if (cause === "closed") f.emit("agent.closed", { agent });
      else if (cause === "archived") f.emit("agent.archived", { agent, archivedAt: "now" });
      else f.end("canceled");
      await rejected;
      f.end();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  it("allows retry after rejected delivery and preserves the deduplication ID", async () => {
    const f = fixture();
    f.send.mockRejectedValueOnce(new Error("Offline"));
    await expect(f.followups.submit(answer)).rejects.toThrow("Offline");
    await f.followups.submit(answer);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[0]).toEqual(f.send.mock.calls[1]);
  });

  it("rejects a duplicate submission while another is waiting", async () => {
    const f = fixture();
    f.emit("agent.turn_started", { agent, turnId: "turn" });
    const submission = f.followups.submit(answer);
    await expect(f.followups.submit(answer)).rejects.toThrow("重复");
    f.end();
    await submission;
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("serializes two late answers through separate turns", async () => {
    const f = fixture();
    f.bind("paseo-question:two");
    await f.followups.submit(answer);
    const second = f.followups.submit({ ...answer, permissionId: "paseo-question:two" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.send).toHaveBeenCalledTimes(1);
    f.end();
    await second;
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it("rechecks cancellation after an in-flight snapshot lookup", async () => {
    const f = fixture();
    let release!: () => void;
    f.refresh.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { agent: { status: "idle", archivedAt: null } };
    });
    const submission = f.followups.submit(answer);
    const rejected = expect(submission).rejects.toThrow("取消");
    await vi.waitFor(() => expect(f.refresh).toHaveBeenCalled());
    f.followups.cancel(answer.permissionId);
    release();
    await rejected;
    expect(f.send).not.toHaveBeenCalled();
  });

  it("does not route questions from another provider", async () => {
    const f = fixture();
    f.bind("paseo-question:foreign", { ...agent, provider: "codex" });
    await expect(
      f.followups.submit({ ...answer, permissionId: "paseo-question:foreign" }),
    ).rejects.toThrow("定位");
    expect(f.send).not.toHaveBeenCalled();
  });
});
