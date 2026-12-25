import type { PaseoApi } from "@getpaseo/client";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionRecordFile } from "./session-record-file.js";
import { TraeTurnResult } from "./turn-result.js";

const nativeId = "native-session";
const agentId = "paseo-agent";
const row = (type: string, payload: unknown) => JSON.stringify({ type, payload }) + "\n";
const meta = (id = nativeId) => row("session_meta", { id });
const event = (type: string, turnId = "selected-turn", extra = {}) =>
  row("event_msg", { type, turn_id: turnId, ...extra });
const complete = (turnId = "selected-turn", text: unknown = "本轮最终回答") =>
  event("task_complete", turnId, { last_agent_message: text });
const handle = (sessionId = nativeId, version = 2) =>
  `plugin:${JSON.stringify({ version, data: { sessionId, workspaceCwd: "/repo" } })}`;

let directory: string;
let path: string;
let service: TraeTurnResult;

function agent(extra = {}) {
  const refresh = vi.fn().mockResolvedValue({
    agent: {
      provider: "traecli-queue",
      archivedAt: null,
      persistence: { sessionId: handle() },
      ...extra,
    },
  });
  const ref = vi.fn().mockReturnValue({ refresh });
  return { paseo: { agents: { ref } } as unknown as PaseoApi, refresh, ref };
}
const read = (paseo = agent().paseo, turnIds = ["selected-turn"], sessionId = nativeId) =>
  service.getResult(paseo, { agentId, source: { sessionId, turnIds } });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "trae-turn-result-"));
  await mkdir(join(directory, "sessions"));
  path = join(directory, "sessions", `rollout-test-${nativeId}.jsonl`);
  await writeFile(path, meta());
  service = new TraeTurnResult({ env: { TRAECLI_HOME: directory } });
});

afterEach(async () => {
  service.dispose();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe("native turn final results", () => {
  it("reads only the selected turn's full result rather than the latest session answer", async () => {
    const text = "  # 完整回答\n\n中文内容😀\n```ts\nconst answer = 42;\n```\n";
    const contents =
      meta() +
      complete("old-turn", "历史回答") +
      complete("selected-turn", text) +
      complete("latest-turn", "后续回答");
    await writeFile(path, contents);
    const { paseo, ref, refresh } = agent();
    expect(await read(paseo)).toEqual({ text, turnId: "selected-turn" });
    expect(ref).toHaveBeenCalledWith(agentId);
    expect(refresh).toHaveBeenCalledOnce();
    expect(await readFile(path, "utf8")).toBe(contents);
  });

  it("selects the last complete nonempty answer by record order within the specified turns", async () => {
    await appendFile(
      path,
      complete("first", "第一次回答") +
        complete("second", "中间回答") +
        complete("first", "最后完整回答") +
        complete("empty", " ") +
        event("turn_aborted", "canceled") +
        complete("unselected", "不属于本轮"),
    );
    expect(await read(agent().paseo, ["second", "empty", "first", "canceled", "first"])).toEqual({
      text: "最后完整回答",
      turnId: "first",
    });
  });

  it("does not infer results from assistant items, tools, inherited history or another thread", async () => {
    await appendFile(
      path,
      complete("old-turn") +
        row("response_item", { type: "message", role: "assistant", content: "可见回答" }) +
        row("history_mutation", { items: [{ text: "历史回答" }] }) +
        event("item_completed", "selected-turn", {
          item: { type: "AgentMessage", text: "可见消息" },
        }) +
        event("task_complete", "selected-turn", {
          thread_id: "another-thread",
          last_agent_message: "继承回答",
        }),
    );
    await expect(read()).rejects.toThrow("本轮完整最终回答尚未落盘");
  });

  it.each(["", " \n\t", null, undefined, 123])(
    "reports an empty or invalid final message: %j",
    async (text) => {
      await appendFile(path, event("task_complete", "selected-turn", { last_agent_message: text }));
      await expect(read()).rejects.toThrow("本轮未记录非空的最终回答");
    },
  );

  it("waits for a fully flushed record and rereads on the next click without stale caching", async () => {
    const record = complete();
    await appendFile(path, record.slice(0, -8));
    await expect(read()).rejects.toThrow("尚未落盘");
    await appendFile(path, record.slice(-8, -1));
    await expect(read()).rejects.toThrow("尚未落盘");
    await appendFile(path, "\n");
    expect(await read()).toEqual({ text: "本轮最终回答", turnId: "selected-turn" });
    await appendFile(path, complete("selected-turn", "更新后的最终回答"));
    expect(await read()).toEqual({ text: "更新后的最终回答", turnId: "selected-turn" });
  });

  it.each(["missing-file", "missing-meta", "unflushed-meta"])(
    "reports unavailable session records: %s",
    async (kind) => {
      if (kind === "missing-file") await rm(path);
      if (kind === "missing-meta") await writeFile(path, complete());
      if (kind === "unflushed-meta") await writeFile(path, meta().trimEnd());
      await expect(read()).rejects.toThrow("本轮会话记录尚未落盘");
    },
  );

  it.each([
    ["turn_aborted", "本轮已取消"],
    ["task_failed", "本轮执行异常"],
    ["task_started", "本轮完整最终回答尚未落盘"],
  ])("invalidates earlier results when the selected turn receives %s", async (type, message) => {
    await appendFile(path, complete() + event(type) + complete("unselected", "其他回答"));
    await expect(read()).rejects.toThrow(message);
  });

  it.each([
    { provider: "codex" },
    { archivedAt: 123 },
    { persistence: undefined, runtimeInfo: undefined },
    { persistence: { sessionId: "plugin:invalid" } },
    { persistence: { sessionId: handle("another-session") } },
    { runtimeInfo: { sessionId: "another-session" } },
    { persistence: { sessionId: handle("another-session") }, runtimeInfo: { sessionId: nativeId } },
  ])(
    "rejects unavailable or inconsistent agent identity before any record read: %j",
    async (extra) => {
      const fileRead = vi.spyOn(SessionRecordFile.prototype, "read");
      await expect(read(agent(extra).paseo)).rejects.toThrow(/[\u4e00-\u9fff]/);
      expect(fileRead).not.toHaveBeenCalled();
    },
  );

  it("rejects a missing agent and hides raw daemon failures", async () => {
    const fileRead = vi.spyOn(SessionRecordFile.prototype, "read");
    const { paseo, refresh } = agent();
    refresh.mockResolvedValueOnce(null);
    await expect(read(paseo)).rejects.toThrow("当前代理的最终回答不可读取");
    refresh.mockRejectedValueOnce(new Error(`${path}: private daemon error`));
    await expect(read(paseo)).rejects.toThrow(/^最终回答读取异常，请检查本机会话记录后重试。$/);
    expect(fileRead).not.toHaveBeenCalled();
  });

  it.each([
    { persistence: { sessionId: handle(nativeId, 1) } },
    { persistence: { sessionId: nativeId } },
    { persistence: undefined, runtimeInfo: { sessionId: nativeId } },
    { runtimeInfo: { sessionId: handle() } },
  ])("supports verified persistence and runtime native session identities: %j", async (extra) => {
    await appendFile(path, complete());
    expect(await read(agent(extra).paseo)).toEqual({
      text: "本轮最终回答",
      turnId: "selected-turn",
    });
  });

  it("rejects a client-supplied session even if it has a valid final answer", async () => {
    await writeFile(
      join(directory, "sessions", "other-session.jsonl"),
      meta("other-session") + complete(),
    );
    const fileRead = vi.spyOn(SessionRecordFile.prototype, "read");
    await expect(read(agent().paseo, ["selected-turn"], "other-session")).rejects.toThrow(
      "本轮来源与代理当前会话不一致",
    );
    expect(fileRead).not.toHaveBeenCalled();
  });

  it.each(["identity", "malformed"])(
    "hides %s record errors instead of returning a stale result",
    async (kind) => {
      await writeFile(
        path,
        kind === "identity"
          ? meta("another-session") + complete()
          : meta() + complete() + '{"type":"event_msg","payload":{"type":"task_complete",broken}\n',
      );
      await expect(read()).rejects.toThrow(/^最终回答读取异常，请检查本机会话记录后重试。$/);
    },
  );

  it("reads the explicit archived session and leaves other sessions and artifacts unread", async () => {
    await appendFile(path, complete());
    await mkdir(join(directory, "archived_sessions", "2026"), { recursive: true });
    await rename(path, join(directory, "archived_sessions", "2026", `${nativeId}.jsonl`));
    await writeFile(join(directory, "sessions", "unrelated.jsonl"), "not JSON\n");
    await mkdir(join(directory, "sessions", "private.artifacts"));
    await writeFile(
      join(directory, "sessions", "private.artifacts", `${nativeId}.jsonl`),
      "not JSON\n",
    );
    expect(await read()).toEqual({ text: "本轮最终回答", turnId: "selected-turn" });
  });

  it("bounds simultaneous reads and releases capacity after each request", async () => {
    await appendFile(path, complete());
    let resolve!: (value: unknown) => void;
    const { paseo, refresh } = agent();
    refresh.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const pending = Array.from({ length: 8 }, () => read(paseo));
    await expect(read(paseo)).rejects.toThrow("正在读取的最终回答过多");
    resolve({ agent: { provider: "traecli-queue", persistence: { sessionId: handle() } } });
    expect(await Promise.all(pending)).toEqual(
      Array.from({ length: 8 }, () => ({ text: "本轮最终回答", turnId: "selected-turn" })),
    );
    expect(await read()).toEqual({ text: "本轮最终回答", turnId: "selected-turn" });
  });

  it("aborts an active reader on disposal and rejects future reads", async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let signal!: AbortSignal;
    vi.spyOn(SessionRecordFile.prototype, "read").mockImplementation(
      function (this: SessionRecordFile) {
        signal = (this as unknown as { signal: AbortSignal }).signal;
        entered();
        return new Promise<boolean>((resolve) => {
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      },
    );
    const pending = read();
    await started;
    service.dispose();
    expect(signal.aborted).toBe(true);
    await expect(pending).rejects.toThrow("最终回答读取已取消");
    const { paseo, refresh } = agent();
    await expect(read(paseo)).rejects.toThrow("最终回答读取已停止");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not start a file read if disposed while refreshing the agent", async () => {
    let resolve!: (value: unknown) => void;
    const { paseo, refresh } = agent();
    refresh.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const fileRead = vi.spyOn(SessionRecordFile.prototype, "read");
    const pending = read(paseo);
    service.dispose();
    resolve({ agent: { provider: "traecli-queue", persistence: { sessionId: handle() } } });
    await expect(pending).rejects.toThrow("最终回答读取已取消");
    expect(fileRead).not.toHaveBeenCalled();
  });
});
