import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTraeQueueStatusProvider } from "./provider.js";
import { TraeTurnUsage } from "./turn-usage.js";
import { TraeTurnResult } from "./turn-result.js";
import type { PaseoApi } from "@getpaseo/client";
import { queueStatusKind } from "../shared/queue-status.js";
import type { QueueStatusData } from "../shared/queue-status.js";
import { TraeLiveQueues } from "./live-queues.js";
import { TraeSessionUsage } from "./session-usage.js";

type TurnEvent = Extract<ProviderEvent, { type: "session.turn" }>;
type PromptResult = Extract<ProviderEvent, { type: "session.prompt_result" }>;
type NativeTerminal = "task_complete" | "turn_aborted" | "task_failed";
type QueueEvent = Extract<ProviderEvent, { type: "timeline.item" }> & {
  item: Extract<ProviderTimelineItem, { type: "plugin" }>;
};
interface JournalEntry {
  source: "acp" | "acp-response" | "rollout";
  method?: string;
  id?: string | number;
  params?: { sessionId?: string; prompt?: { type: string; text?: string }[] };
  type?: string;
  turn_id?: string;
  outcome?: string;
}

const sessionId = "session-1";
const pollOptions = { timeout: 5_000, interval: 25 };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      // eslint-disable-next-line no-await-in-loop -- Close the provider before removing its home.
      await cleanup();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

function prompt(
  clientMessageId: string,
  delivery: "auto" | "steer" = "auto",
): Extract<ProviderInput, { type: "session.prompt" }> {
  return {
    type: "session.prompt",
    sessionId,
    prompt: {
      clientMessageId,
      delivery,
      input: { type: "message", content: [{ type: "text", text: clientMessageId }] },
    },
  };
}

function track(operation: Promise<void>) {
  const result: { state: "pending" | "fulfilled" | "rejected"; error?: unknown } = {
    state: "pending",
  };
  const settled = operation.then(
    () => {
      result.state = "fulfilled";
      return undefined;
    },
    (error: unknown) => {
      result.state = "rejected";
      result.error = error;
    },
  );
  return { result, settled };
}

async function fixture(surfaces?: { liveQueues: TraeLiveQueues; sessionUsage: TraeSessionUsage }) {
  const home = await mkdtemp(join(tmpdir(), "trae-native-turn-provider-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  // Some readers take process.env, while the ACP child takes launch.env. Both
  // must point at this test's home rather than the live host's sessions/traces.
  vi.stubEnv("TRAECLI_HOME", home);
  vi.stubEnv("TRAECLI_ROLLOUT_TRACE_ROOT", "");
  const directory = join(home, "sessions", "2026", "11", "20");
  await mkdir(directory, { recursive: true });
  const rolloutFile = join(directory, "rollout-2026-11-20T00-00-00-native-1.jsonl");
  const journalFile = join(home, "wire.jsonl");
  const controlFile = join(home, "control.json");
  await writeFile(
    rolloutFile,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: "session_meta",
      payload: { id: "native-1", cwd: home },
    }) + "\n",
  );
  await writeFile(journalFile, "");

  const registration = createTraeQueueStatusProvider(
    {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/native-turn-acp.cjs", import.meta.url))],
      env: {
        ...process.env,
        TRAECLI_HOME: home,
        TRAECLI_ROLLOUT_TRACE_ROOT: "",
        NATIVE_TURN_ROLLOUT: rolloutFile,
        NATIVE_TURN_JOURNAL: journalFile,
        NATIVE_TURN_CONTROL: controlFile,
        NATIVE_TURN_HISTORY: join(home, "history.json"),
      },
    },
    null,
    undefined,
    undefined,
    undefined,
    surfaces,
  );
  const connection: ProviderConnection = await registration.connect({
    versions: [1],
    capabilities: [
      "prompt.message",
      "prompt.steer",
      "session.persistence",
      "session.interrupt",
      ...(surfaces ? ["session.metrics"] : []),
    ],
  });
  cleanups.push(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open",
    sessionId,
    config: { cwd: home, env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await expect
    .poll(() => events.some((event) => event.type === "session.ready"), pollOptions)
    .toBe(true);
  const opened = events.find((event) => event.type === "session.opened");
  expect(opened).toMatchObject({ sessionId, persistence: { data: { sessionId: "native-1" } } });
  expect(connection.capabilities).toContain("prompt.steer");
  const control = async (command: Record<string, unknown>) => {
    const { url } = JSON.parse(await readFile(controlFile, "utf8")) as { url: string };
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 5_000);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
        signal: abort.signal,
      });
      expect(await response.json()).toEqual({ ok: true });
      expect(response.status).toBe(200);
    } finally {
      clearTimeout(timeout);
    }
  };
  const journal = async (): Promise<JournalEntry[]> =>
    (await readFile(journalFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const rollout = async (): Promise<
    { timestamp: string; type: string; payload: Record<string, unknown> }[]
  > =>
    (await readFile(rolloutFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const requests = async (method: string) =>
    (await journal()).filter((entry) => entry.source === "acp" && entry.method === method);
  const turns = (): TurnEvent[] =>
    events.filter(
      (event): event is TurnEvent => event.type === "session.turn" && event.sessionId === sessionId,
    );
  const results = (clientMessageId: string): PromptResult[] =>
    events.filter(
      (event): event is PromptResult =>
        event.type === "session.prompt_result" && event.clientMessageId === clientMessageId,
    );
  const waitResult = async (clientMessageId: string) => {
    await expect.poll(() => results(clientMessageId).length, pollOptions).toBe(1);
    return results(clientMessageId)[0];
  };
  const startNative = async (turnId: string) => {
    const starts = turns().filter((event) => event.state === "started").length;
    await control({ type: "start-native", turnId });
    await expect
      .poll(() => turns().filter((event) => event.state === "started").length, pollOptions)
      .toBe(starts + 1);
    return turns().filter((event) => event.state === "started")[starts];
  };
  const finishNative = (turnId: string, terminal: NativeTerminal, message = "fixture terminal") =>
    control({ type: "finish-native", turnId, terminal, message });
  const waitTerminal = async (turnId: string, state: TurnEvent["state"]) => {
    await expect
      .poll(
        () => turns().filter((event) => event.turnId === turnId && event.state !== "started"),
        pollOptions,
      )
      .toMatchObject([{ sessionId, turnId, state }]);
  };
  const noSdkAdmission = (clientMessageId: string) => {
    expect(results(clientMessageId).some((event) => event.result.type === "turn")).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "user_message" &&
          event.item.clientMessageId === clientMessageId,
      ),
    ).toBe(false);
  };
  return {
    home,
    opened,
    connection,
    events,
    control,
    journal,
    rollout,
    requests,
    turns,
    results,
    waitResult,
    startNative,
    finishNative,
    waitTerminal,
    noSdkAdmission,
  };
}

// Negative file-watcher assertions need an observation window: a poll that
// immediately finds "no event" could pass before the <=1s rollout scan occurs.
// Check on every poll for one scan interval instead of using a blind long sleep.
async function throughNativeScan(assertion: () => void | Promise<void>) {
  const deadline = Date.now() + 1_000;
  let failure: unknown;
  await expect
    .poll(async () => {
      try {
        await assertion();
      } catch (error) {
        failure ??= error;
      }
      return failure !== undefined || Date.now() >= deadline;
    }, pollOptions)
    .toBe(true);
  if (failure !== undefined) throw failure;
}

// Match the host's contract: a timeline item is filed under its active
// session.turn. Plugin snapshots adopt the latest update's turn metadata.
function attribution(events: ProviderEvent[]) {
  const ids = new Map<string, string | undefined>();
  let active: string | undefined;
  for (const event of events) {
    if (event.type === "session.turn") {
      if (event.state === "started") active = event.turnId;
      else if (active === event.turnId) active = undefined;
    } else if (event.type === "timeline.item") {
      ids.set(event.item.id, active);
    }
  }
  return ids;
}

function queueEvents(events: ProviderEvent[]): QueueEvent[] {
  return events.filter(
    (event): event is QueueEvent =>
      event.type === "timeline.item" &&
      event.item.type === "plugin" &&
      event.item.kind === queueStatusKind,
  );
}

function queueUpdate(nativeTurnId: string | undefined, position: number, state = "queued") {
  return {
    sessionUpdate: "session_info_update",
    _meta: {
      trae: {
        queueStatus: { state, position, ...(nativeTurnId ? { turn_id: nativeTurnId } : {}) },
      },
    },
  };
}

describe("native scheduled turns through the TRAE queue-status provider", () => {
  it("streams deduplicated queue changes and reports native stats for the completed turn", async () => {
    const liveQueues = new TraeLiveQueues();
    const sessionUsage = new TraeSessionUsage();
    cleanups.push(async () => sessionUsage.dispose());
    const f = await fixture({ liveQueues, sessionUsage });
    expect(f.connection.capabilities).toContain("session.metrics");
    expect(f.opened).toMatchObject({ capabilities: expect.arrayContaining(["session.metrics"]) });
    const turnId = "live-queue-and-stats";
    const turn = await f.startNative(turnId);
    await f.control({ type: "updates", updates: [queueUpdate(turnId, 5)] });
    await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(1);

    const positions: (number | null)[] = [];
    const otherSession: (QueueStatusData | null)[] = [];
    const unwatch = liveQueues.watch("native-1", (value) =>
      positions.push(value?.position ?? null),
    );
    const unwatchOther = liveQueues.watch("native-2", (value) => otherSession.push(value));
    cleanups.push(async () => {
      unwatch();
      unwatchOther();
    });
    expect(positions).toEqual([5]);
    await f.control({
      type: "updates",
      updates: [queueUpdate(turnId, 5), queueUpdate(turnId, 2)],
    });
    await expect.poll(() => positions, pollOptions).toEqual([5, 2]);
    await f.control({
      type: "final-message",
      messageId: "metrics-answer",
      text: "Fixture answer",
      inputTokens: 35_120,
    });
    await f.finishNative(turnId, "task_complete", "Fixture answer");
    await f.waitTerminal(turn.turnId, "completed");

    expect(positions).toEqual([5, 2, null]);
    expect(otherSession).toEqual([null]);
    const totals = expect.arrayContaining([
      { label: "Token 总量", value: "35.13K" },
      { label: "输入 Token", value: "35.12K" },
      { label: "输出 Token", value: "10" },
      { label: "缓存读取 Token", value: "50" },
    ]);
    expect(f.turns().find((event) => event.state === "completed")).toMatchObject({
      turnId: turn.turnId,
      metrics: totals,
    });
    await expect
      .poll(
        () => f.events.findLast((event) => String(event.type) === "session.metrics"),
        pollOptions,
      )
      .toMatchObject({ sessionId, metrics: totals });
  }, 15_000);

  it.each([
    ["turn_aborted", "canceled"],
    ["task_complete", "completed"],
    ["task_failed", "failed"],
  ] as const)(
    "settles the existing queue card before the native %s terminal",
    async (terminal, state) => {
      const f = await fixture();
      const nativeTurnId = "queue-terminal-" + terminal;
      const started = await f.startNative(nativeTurnId);
      await f.control({ type: "updates", updates: [queueUpdate(nativeTurnId, 5)] });
      await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(1);
      const initial = queueEvents(f.events)[0];
      expect(initial).toMatchObject({
        item: { data: { state: "queued", position: 5, active: true } },
      });
      expect(attribution(f.events).get(initial.item.id)).toBe(started.turnId);

      await f.finishNative(nativeTurnId, terminal);
      await f.waitTerminal(started.turnId, state);
      const snapshots = queueEvents(f.events);
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]).toMatchObject({
        item: { id: initial.item.id, data: { state, position: null, active: false } },
      });
      expect(f.events.indexOf(snapshots[1])).toBeLessThan(
        f.events.findIndex(
          (event) =>
            event.type === "session.turn" &&
            event.turnId === started.turnId &&
            event.state === state,
        ),
      );
      expect(attribution(f.events).get(initial.item.id)).toBe(started.turnId);
      await f.control({
        type: "updates",
        updates: [
          queueUpdate(nativeTurnId, 4),
          queueUpdate(nativeTurnId, 4),
          queueUpdate(nativeTurnId, 0, "running"),
          queueUpdate(undefined, 3),
        ],
      });
      await throughNativeScan(() => expect(queueEvents(f.events)).toEqual(snapshots));
    },
    15_000,
  );

  it("gives the next native queue a separate card and ignores identified late updates from the previous turn", async () => {
    const f = await fixture();
    const previous = await f.startNative("queue-previous");
    await f.control({
      type: "updates",
      updates: [
        queueUpdate("queue-previous", 5),
        queueUpdate("queue-previous", 5),
        queueUpdate("queue-previous", 4),
      ],
    });
    await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(2);
    const first = queueEvents(f.events)[0];
    expect(queueEvents(f.events).map((event) => event.item.id)).toEqual([
      first.item.id,
      first.item.id,
    ]);
    await f.finishNative("queue-previous", "task_complete");
    await f.waitTerminal(previous.turnId, "completed");
    const previousSnapshots = queueEvents(f.events).slice();

    const next = await f.startNative("queue-next");
    await f.control({ type: "updates", updates: [queueUpdate("queue-next", 7)] });
    await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(4);
    const nextCard = queueEvents(f.events).at(-1)!;
    expect(nextCard.item.id).not.toBe(first.item.id);
    expect(nextCard).toMatchObject({
      item: { data: { nativeTurnId: "queue-next", state: "queued", position: 7, active: true } },
    });
    const beforeLate = queueEvents(f.events).slice();
    await f.control({
      type: "updates",
      updates: [
        queueUpdate("queue-previous", 9),
        queueUpdate("queue-previous", 0, "completed"),
        queueUpdate("queue-previous", 0, "canceled"),
      ],
    });
    await throughNativeScan(() => expect(queueEvents(f.events)).toEqual(beforeLate));
    await f.control({ type: "updates", updates: [queueUpdate("queue-next", 2)] });
    await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(5);
    expect(queueEvents(f.events).at(-1)).toMatchObject({
      item: {
        id: nextCard.item.id,
        data: { nativeTurnId: "queue-next", position: 2, active: true },
      },
    });
    await f.finishNative("queue-next", "turn_aborted");
    await f.waitTerminal(next.turnId, "canceled");
    expect(queueEvents(f.events).slice(0, previousSnapshots.length)).toEqual(previousSnapshots);
    expect(queueEvents(f.events).at(-1)).toMatchObject({
      item: { id: nextCard.item.id, data: { state: "canceled", position: null, active: false } },
    });
    const ids = attribution(f.events);
    expect(ids.get(first.item.id)).toBe(previous.turnId);
    expect(ids.get(nextCard.item.id)).toBe(next.turnId);
  }, 15_000);

  it.each(["start-native", "start-notification"] as const)(
    "keeps the queue card in its background %s turn after the foreground turn",
    async (startCommand) => {
      const f = await fixture();
      await f.connection.send(prompt("queue-foreground"));
      await f.waitResult("queue-foreground");
      const request = (await f.requests("session/prompt"))[0];
      const foregroundNativeId = "sdk-" + request.id;
      await f.control({ type: "updates", updates: [queueUpdate(foregroundNativeId, 5)] });
      await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(1);
      const foreground = queueEvents(f.events)[0];
      await f.finishNative(foregroundNativeId, "task_complete");
      await f.control({ type: "settle-prompt" });
      await f.waitTerminal("acp:queue-foreground", "completed");

      const nativeId = "queue-background-" + startCommand;
      // Queue input can arrive before the rollout watcher sees the background
      // start. Its native identity must survive projection through eventLane.
      await f.control({ type: startCommand, turnId: nativeId });
      await f.control({ type: "updates", updates: [queueUpdate(nativeId, 6)] });
      await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(3);
      const background = queueEvents(f.events).at(-1)!;
      expect(background.item.id).not.toBe(foreground.item.id);
      expect(background).toMatchObject({
        item: { data: { nativeTurnId: nativeId, position: 6, active: true } },
      });
      await f.control({ type: "updates", updates: [queueUpdate(nativeId, 2)] });
      await expect.poll(() => queueEvents(f.events).length, pollOptions).toBe(4);
      expect(queueEvents(f.events).at(-1)).toMatchObject({
        item: { id: background.item.id, data: { position: 2, active: true } },
      });
      await f.finishNative(nativeId, "task_complete");
      await f.waitTerminal("trae-native:" + nativeId, "completed");
      const snapshots = queueEvents(f.events);
      expect(snapshots[1]).toMatchObject({
        item: {
          id: foreground.item.id,
          data: { state: "completed", position: null, active: false },
        },
      });
      expect(snapshots.at(-1)).toMatchObject({
        item: {
          id: background.item.id,
          data: { state: "completed", position: null, active: false },
        },
      });
      const ids = attribution(f.events);
      expect(ids.get(foreground.item.id)).toBe("acp:queue-foreground");
      expect(ids.get(background.item.id)).toBe("trae-native:" + nativeId);
      expect(f.turns().map(({ turnId, state }) => [turnId, state])).toEqual([
        ["acp:queue-foreground", "started"],
        ["acp:queue-foreground", "completed"],
        ["trae-native:" + nativeId, "started"],
        ["trae-native:" + nativeId, "completed"],
      ]);
    },
    15_000,
  );

  it("keeps phase-free streaming replies and usage in their native turns before message identities are written", async () => {
    const f = await fixture();
    await f.connection.send(prompt("phase-free"));
    await f.waitResult("phase-free");
    const request = (await f.requests("session/prompt"))[0];
    const firstId = "sdk-" + request.id;
    await f.control({ type: "stream-message", messageId: "msg_660", text: "完整" });
    await f.control({ type: "stream-message", messageId: "msg_660", text: "结论" });
    await expect
      .poll(
        () =>
          f.events.findLast(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "assistant_message" &&
              event.item.messageId === "msg_660",
          ),
        pollOptions,
      )
      .toMatchObject({ item: { text: "完整结论" } });
    expect((await f.rollout()).some((record) => record.payload.id === "msg_660")).toBe(false);
    await f.control({
      type: "persist-message",
      messageId: "msg_660",
      text: "完整结论",
      phase: null,
      inputTokens: 100,
    });
    await f.finishNative(firstId, "task_complete", "完整结论");
    await f.control({ type: "start-notification", turnId: "phase-free-follow-up" });
    await f.control({
      type: "stream-message",
      sessionUpdate: "agent_thought_chunk",
      messageId: "msg_662",
      text: "后台任务通知的补充思考",
    });
    await f.control({ type: "stream-message", messageId: "msg_663", text: "补充" });
    await f.control({ type: "stream-message", messageId: "msg_663", text: "说明" });
    await expect
      .poll(
        () =>
          f.events.findLast(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "assistant_message" &&
              event.item.messageId === "msg_663",
          ),
        pollOptions,
      )
      .toMatchObject({ item: { text: "补充说明" } });
    expect((await f.rollout()).some((record) => record.payload.id === "msg_663")).toBe(false);
    const beforeWrite = attribution(f.events);
    expect(beforeWrite.get("msg_660")).toBe("acp:phase-free");
    expect(beforeWrite.get("msg_662")).toBe("trae-native:phase-free-follow-up");
    expect(beforeWrite.get("msg_663")).toBe("trae-native:phase-free-follow-up");
    expect(
      (await f.journal()).some(
        (entry) => entry.source === "acp-response" && entry.method === "session/prompt",
      ),
    ).toBe(false);
    await f.control({
      type: "persist-message",
      messageId: "msg_663",
      text: "补充说明",
      phase: null,
      inputTokens: 200,
    });
    await f.finishNative("phase-free-follow-up", "task_complete", "补充说明");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal("trae-native:phase-free-follow-up", "completed");
    const ids = attribution(f.events);
    expect(ids.get("trae-turn-usage:acp:phase-free")).toBe("acp:phase-free");
    expect(ids.get("trae-turn-usage:trae-native:phase-free-follow-up")).toBe(
      "trae-native:phase-free-follow-up",
    );
    expect(
      f.events.findLast(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "plugin" &&
          event.item.id === "trae-turn-usage:acp:phase-free",
      ),
    ).toMatchObject({
      item: { data: { state: "ready", inputTokens: 100, source: { turnIds: [firstId] } } },
    });
    expect(
      f.events.findLast(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "plugin" &&
          event.item.id === "trae-turn-usage:trae-native:phase-free-follow-up",
      ),
    ).toMatchObject({
      item: {
        data: { state: "ready", inputTokens: 200, source: { turnIds: ["phase-free-follow-up"] } },
      },
    });
  }, 15_000);

  it("separates a completed conclusion from background notification follow-ups, including replay and screenshots", async () => {
    const f = await fixture();
    await f.connection.send(prompt("review"));
    await f.waitResult("review");
    const request = (await f.requests("session/prompt"))[0];
    const firstId = "sdk-" + request.id;
    await f.control({
      type: "final-message",
      messageId: "msg_85",
      text: "完整审查结论",
      inputTokens: 100,
    });
    await f.finishNative(firstId, "task_complete", "完整审查结论");
    await f.control({ type: "start-notification", turnId: "follow-up" });
    await f.control({ type: "read-tool", callId: "read-69895", path: "task_output-69895.txt" });
    await f.control({ type: "read-tool", callId: "read-48138", path: "task_output-48138.txt" });
    await f.control({
      type: "final-message",
      messageId: "msg_91",
      text: "补充检索结论",
      inputTokens: 200,
    });
    await f.finishNative("follow-up", "task_complete", "补充检索结论");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal("trae-native:follow-up", "completed");

    const ids = attribution(f.events);
    expect(ids.get("msg_85")).toBe("acp:review");
    expect(ids.get("read-69895")).toBe("trae-native:follow-up");
    expect(ids.get("read-48138")).toBe("trae-native:follow-up");
    expect(ids.get("msg_91")).toBe("trae-native:follow-up");
    expect(f.turns().map(({ turnId, state }) => [turnId, state])).toEqual([
      ["acp:review", "started"],
      ["acp:review", "completed"],
      ["trae-native:follow-up", "started"],
      ["trae-native:follow-up", "completed"],
    ]);
    const usage = (turnId: string) =>
      f.events.findLast(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "plugin" &&
          event.item.id === "trae-turn-usage:" + turnId,
      );
    await expect
      .poll(() => usage("acp:review"), pollOptions)
      .toMatchObject({
        item: {
          data: {
            state: "ready",
            inputTokens: 100,
            modelCallCount: 1,
            toolCallCount: 0,
            source: { sessionId: "native-1", turnIds: [firstId] },
          },
        },
      });
    await expect
      .poll(() => usage("trae-native:follow-up"), pollOptions)
      .toMatchObject({
        item: {
          data: {
            state: "ready",
            inputTokens: 200,
            modelCallCount: 1,
            toolCallCount: 2,
            source: { sessionId: "native-1", turnIds: ["follow-up"] },
          },
        },
      });
    const settledIds = attribution(f.events);
    expect(settledIds.get("trae-turn-usage:acp:review")).toBe("acp:review");
    expect(settledIds.get("trae-turn-usage:trae-native:follow-up")).toBe("trae-native:follow-up");
    const result = new TraeTurnResult({ env: { TRAECLI_HOME: f.home } });
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              provider: "traecli-queue",
              persistence: { sessionId: 'plugin:{"version":2,"data":{"sessionId":"native-1"}}' },
            },
          }),
        }),
      },
    } as unknown as PaseoApi;
    expect(
      await result.getResult(paseo, {
        agentId: "agent",
        source: { sessionId: "native-1", turnIds: [firstId] },
      }),
    ).toEqual({ text: "完整审查结论", turnId: firstId });
    expect(
      await result.getResult(paseo, {
        agentId: "agent",
        source: { sessionId: "native-1", turnIds: ["follow-up"] },
      }),
    ).toEqual({ text: "补充检索结论", turnId: "follow-up" });
    result.dispose();

    await f.control({
      type: "history",
      ageMs: 60_000,
      updates: [
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_85",
          content: { type: "text", text: "完整审查结论" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "read-69895",
          title: "Read",
          kind: "read",
          status: "completed",
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "read-48138",
          title: "Read",
          kind: "read",
          status: "completed",
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_91",
          content: { type: "text", text: "补充检索结论" },
        },
      ],
    });
    await f.connection.send({ type: "session.close", requestId: "close-for-replay", sessionId });
    await expect
      .poll(() => f.events.some((event) => event.type === "session.closed"), pollOptions)
      .toBe(true);
    const start = f.events.length;
    await f.connection.send({
      type: "session.open",
      requestId: "replay",
      sessionId,
      persistence: f.opened?.type === "session.opened" ? f.opened.persistence : undefined,
      config: { cwd: f.home, env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "replay",
    });
    await expect
      .poll(
        () => f.events.slice(start).some((event) => event.type === "session.ready"),
        pollOptions,
      )
      .toBe(true);
    const replay = f.events.slice(start);
    const recorded = await f.rollout();
    const finishAt = (turnId: string) =>
      recorded.find(
        ({ payload }) => payload.type === "task_complete" && payload.turn_id === turnId,
      )!.timestamp;
    const replayRows = replay.filter((event) => event.type === "timeline.item");
    expect(
      replayRows.find(
        ({ item }) => item.type === "assistant_message" && item.messageId === "msg_85",
      )?.timestamp,
    ).toBe(recorded.find(({ payload }) => payload.id === "msg_85")!.timestamp);
    expect(
      replayRows.find(({ item }) => item.type === "tool_call" && item.callId === "read-69895")
        ?.timestamp,
    ).toBe(recorded.find(({ payload }) => payload.call_id === "read-69895")!.timestamp);
    expect(usage("acp:review")).not.toHaveProperty("timestamp");
    const restored = attribution(replay);
    expect(restored.get('["agent_message_chunk","msg_85"]')).toBe("trae-native:" + firstId);
    expect(restored.get("read-69895")).toBe("trae-native:follow-up");
    expect(restored.get('["agent_message_chunk","msg_91"]')).toBe("trae-native:follow-up");
    expect(replay.findIndex((event) => event.type === "session.opened")).toBeLessThan(
      replay.findIndex((event) => event.type === "session.turn"),
    );
    expect(replay.filter((event) => event.type === "session.prompt_result")).toEqual([]);
    expect(
      replay.findLast(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "plugin" &&
          event.item.id === "trae-turn-usage:trae-native:" + firstId,
      ),
    ).toMatchObject({
      timestamp: finishAt(firstId),
      item: { data: { state: "ready", inputTokens: 100 } },
    });
    expect(
      replay.findLast(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "plugin" &&
          event.item.id === "trae-turn-usage:trae-native:follow-up",
      ),
    ).toMatchObject({
      timestamp: finishAt("follow-up"),
      item: { data: { state: "ready", inputTokens: 200 } },
    });
  }, 20_000);

  it("checks native state again when a Cron starts during asynchronous usage preparation", async () => {
    const f = await fixture();
    let nativeStart!: TurnEvent;
    const prepare = vi
      .spyOn(TraeTurnUsage.prototype, "prepare")
      .mockImplementationOnce(async () => {
        nativeStart = await f.startNative("cron-during-prepare");
      });
    try {
      const sending = track(f.connection.send(prompt("after-prepare")));
      await expect
        .poll(async () => (await f.requests("session/cancel")).length, pollOptions)
        .toBe(1);
      expect(await f.requests("session/prompt")).toEqual([]);
      await f.finishNative("cron-during-prepare", "turn_aborted");
      await f.waitTerminal(nativeStart.turnId, "canceled");
      await sending.settled;
      expect((await f.waitResult("after-prepare")).result.type).toBe("turn");
      const request = (await f.requests("session/prompt"))[0];
      await f.finishNative("sdk-" + request.id, "task_complete");
      await f.control({ type: "settle-prompt" });
      const sdkStart = f
        .turns()
        .find((event) => event.state === "started" && event.turnId !== nativeStart.turnId)!;
      await f.waitTerminal(sdkStart.turnId, "completed");
      expect(await f.requests("session/prompt")).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
  }, 15_000);
  it("starts autonomous turns from real Cron response_item inputs and only ends on matching real terminals", async () => {
    const f = await fixture();
    const terminals: [NativeTerminal, TurnEvent["state"]][] = [
      ["task_complete", "completed"],
      ["turn_aborted", "canceled"],
      ["task_failed", "failed"],
    ];
    /* eslint-disable no-await-in-loop -- Exercise successive native turns on one live session. */
    for (const [terminal, state] of terminals) {
      const nativeTurnId = "cron-" + terminal;
      const started = await f.startNative(nativeTurnId);
      const records = await f.rollout();
      expect(records.slice(-4).map((record) => record.type)).toEqual([
        "event_msg",
        "turn_context",
        "thread_settings_applied",
        "response_item",
      ]);
      expect(records.at(-1)).toMatchObject({
        type: "response_item",
        payload: {
          type: "message",
          id: null,
          role: "user",
          content: [
            {
              type: "input_text",
              text: '<scheduled-task id="cron-test">Run the scheduled check</scheduled-task>',
            },
          ],
          internal_chat_message_metadata_passthrough: {
            turn_id: nativeTurnId,
            content_item_kinds: ["extension.task_input"],
          },
        },
      });
      expect(records.at(-1)!.payload).not.toHaveProperty("turn_id");
      expect(
        records.filter(
          (record) => record.type === "event_msg" && record.payload.type === "user_message",
        ),
      ).toEqual([]);
      expect(await f.requests("session/prompt")).toEqual([]);
      await f.control({
        type: "updates",
        updates: [
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Scheduled reasoning " + terminal },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Scheduled output " + terminal },
          },
          {
            sessionUpdate: "tool_call",
            toolCallId: nativeTurnId,
            title: "Scheduled check",
            kind: "read",
            status: "in_progress",
          },
          { sessionUpdate: "tool_call_update", toolCallId: nativeTurnId, status: "completed" },
        ],
      });
      await expect
        .poll(
          () =>
            f.events.some(
              (event) =>
                event.type === "timeline.item" &&
                event.item.type === "assistant_message" &&
                event.item.text.includes("Scheduled output " + terminal),
            ),
          pollOptions,
        )
        .toBe(true);
      await f.finishNative("unrelated-turn", "task_complete");
      await throughNativeScan(() => {
        expect(f.turns().filter((event) => event.turnId === started.turnId)).toEqual([started]);
      });
      await f.finishNative(nativeTurnId, terminal);
      await f.waitTerminal(started.turnId, state);
    }
    /* eslint-enable no-await-in-loop */
    expect(f.turns().filter((event) => event.state === "started")).toHaveLength(3);
    expect(f.turns().filter((event) => event.state !== "started")).toHaveLength(3);
    expect(await f.requests("session/prompt")).toEqual([]);
    expect(await f.requests("session/cancel")).toEqual([]);
    expect(f.events.filter((event) => event.type === "session.prompt_result")).toEqual([]);
  }, 20_000);

  it("steers a native active turn with its injected receipt and rejects busy without retrying or opening an SDK turn", async () => {
    const f = await fixture();
    const started = await f.startNative("cron-steer");
    await f.connection.send(prompt("change-course", "steer"));
    expect(await f.waitResult("change-course")).toMatchObject({
      sessionId,
      result: { type: "steer", turnId: started.turnId },
    });
    expect(
      f.events.filter(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "user_message" &&
          event.item.clientMessageId === "change-course",
      ),
    ).toMatchObject([{ item: { text: "change-course", clientMessageId: "change-course" } }]);
    expect(await f.requests("_session/steering")).toMatchObject([
      { params: { sessionId: "native-1", prompt: [{ type: "text", text: "change-course" }] } },
    ]);
    expect(
      (await f.journal()).filter(
        (entry) => entry.source === "acp-response" && entry.method === "_session/steering",
      ),
    ).toMatchObject([{ outcome: "injected" }]);
    const afterInjection = await f.rollout();
    expect(afterInjection.at(-1)).toMatchObject({
      type: "response_item",
      payload: {
        type: "message",
        id: null,
        role: "user",
        content: [{ type: "input_text", text: "change-course" }],
        internal_chat_message_metadata_passthrough: {
          turn_id: "cron-steer",
          content_item_kinds: ["user.text"],
        },
      },
    });
    expect(afterInjection.at(-1)!.payload).not.toHaveProperty("turn_id");
    expect(
      afterInjection.filter(
        (record) => record.type === "event_msg" && record.payload.type === "task_started",
      ),
    ).toHaveLength(1);

    await f.control({ type: "steering-outcome", outcome: "busy" });
    await f.connection.send(prompt("busy-steer", "steer"));
    expect(await f.waitResult("busy-steer")).toMatchObject({
      result: { type: "failed", error: { message: expect.stringMatching(/busy/i) } },
    });
    await throughNativeScan(async () => {
      expect(await f.rollout()).toEqual(afterInjection);
      expect(await f.requests("_session/steering")).toHaveLength(2);
      expect(await f.requests("session/prompt")).toEqual([]);
      expect(await f.requests("session/cancel")).toEqual([]);
      expect(f.turns()).toEqual([started]);
      f.noSdkAdmission("busy-steer");
      expect(f.results("change-course")).toHaveLength(1);
      expect(f.results("busy-steer")).toHaveLength(1);
    });
    await f.finishNative("cron-steer", "task_complete");
    await f.waitTerminal(started.turnId, "completed");
    expect(f.turns().filter((event) => event.state === "started")).toEqual([started]);
  }, 15_000);

  it("cancels a native turn before auto input and waits for real turn_aborted before session/prompt", async () => {
    const f = await fixture();
    const started = await f.startNative("cron-auto");
    const sending = track(f.connection.send(prompt("after-cron")));
    await expect.poll(async () => (await f.requests("session/cancel")).length, pollOptions).toBe(1);
    expect(await f.requests("session/cancel")).toMatchObject([
      { params: { sessionId: "native-1" } },
    ]);
    await throughNativeScan(async () => {
      expect(await f.requests("session/prompt")).toEqual([]);
      expect(f.turns()).toEqual([started]);
      f.noSdkAdmission("after-cron");
    });
    await f.finishNative("cron-auto", "turn_aborted");
    await f.waitTerminal(started.turnId, "canceled");
    await expect.poll(async () => (await f.requests("session/prompt")).length, pollOptions).toBe(1);
    await expect.poll(() => sending.result.state, pollOptions).toBe("fulfilled");
    await sending.settled;
    const result = await f.waitResult("after-cron");
    expect(result.result.type).toBe("turn");
    const nextStart = f
      .turns()
      .find((event) => event.state === "started" && event.turnId !== started.turnId)!;
    expect(nextStart).toBeDefined();
    const canceled = f
      .turns()
      .find((event) => event.turnId === started.turnId && event.state === "canceled")!;
    expect(f.events.indexOf(canceled)).toBeLessThan(f.events.indexOf(nextStart));
    const journal = await f.journal();
    const cancelIndex = journal.findIndex(
      (entry) => entry.source === "acp" && entry.method === "session/cancel",
    );
    const abortIndex = journal.findIndex(
      (entry) =>
        entry.source === "rollout" &&
        entry.type === "turn_aborted" &&
        entry.turn_id === "cron-auto",
    );
    const promptIndex = journal.findIndex(
      (entry) => entry.source === "acp" && entry.method === "session/prompt",
    );
    expect(cancelIndex).toBeLessThan(abortIndex);
    expect(abortIndex).toBeLessThan(promptIndex);
    const sdkRequest = (await f.requests("session/prompt"))[0];
    await f.finishNative("sdk-" + sdkRequest.id, "task_complete");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal(nextStart.turnId, "completed");
    expect(await f.requests("session/prompt")).toHaveLength(1);
    expect(f.turns().filter((event) => event.state === "started")).toHaveLength(2);
  }, 15_000);

  it("releases auto input waiting on a native terminal when the provider connection closes", async () => {
    const f = await fixture();
    const started = await f.startNative("cron-close");
    const sending = track(f.connection.send(prompt("blocked-by-cron")));
    await expect.poll(async () => (await f.requests("session/cancel")).length, pollOptions).toBe(1);
    expect(await f.requests("session/prompt")).toEqual([]);
    const closing = track(f.connection.close());
    await expect.poll(() => closing.result.state, pollOptions).toBe("fulfilled");
    await expect.poll(() => sending.result.state, pollOptions).not.toBe("pending");
    await Promise.all([closing.settled, sending.settled]);
    expect(await f.requests("session/prompt")).toEqual([]);
    expect(f.turns().filter((event) => event.state === "started")).toEqual([started]);
    expect(f.turns().some((event) => event.state === "completed")).toBe(false);
    f.noSdkAdmission("blocked-by-cron");
  }, 15_000);

  it("does not duplicate ordinary SDK turns, waits for their ACP reply after native task_complete, and fails busy once", async () => {
    const f = await fixture();
    await f.connection.send(prompt("ordinary-sdk"));
    await expect.poll(async () => (await f.requests("session/prompt")).length, pollOptions).toBe(1);
    const firstResult = await f.waitResult("ordinary-sdk");
    expect(firstResult.result.type).toBe("turn");
    const firstStart = f.turns().find((event) => event.state === "started")!;
    const firstRequest = (await f.requests("session/prompt"))[0];
    await expect
      .poll(
        async () =>
          (await f.rollout()).filter(
            (record) => record.type === "event_msg" && record.payload.type === "user_message",
          ),
        pollOptions,
      )
      .toMatchObject([{ payload: { message: "ordinary-sdk" } }]);
    await f.finishNative("sdk-" + firstRequest.id, "task_complete");
    await throughNativeScan(() => expect(f.turns()).toEqual([firstStart]));

    const sending = track(f.connection.send(prompt("next-sdk")));
    await expect.poll(async () => (await f.requests("session/cancel")).length, pollOptions).toBe(1);
    await throughNativeScan(async () => {
      expect(await f.requests("session/prompt")).toHaveLength(1);
      expect(f.turns()).toEqual([firstStart]);
      f.noSdkAdmission("next-sdk");
    });
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal(firstStart.turnId, "completed");
    await expect.poll(async () => (await f.requests("session/prompt")).length, pollOptions).toBe(2);
    await expect.poll(() => sending.result.state, pollOptions).toBe("fulfilled");
    await sending.settled;
    expect((await f.waitResult("next-sdk")).result.type).toBe("turn");
    const nextStart = f.turns().filter((event) => event.state === "started")[1];
    const journal = await f.journal();
    const replyIndex = journal.findIndex(
      (entry) =>
        entry.source === "acp-response" &&
        entry.method === "session/prompt" &&
        entry.id === firstRequest.id,
    );
    const nextPromptIndex = journal.findIndex(
      (entry) =>
        entry.source === "acp" && entry.method === "session/prompt" && entry.id !== firstRequest.id,
    );
    expect(replyIndex).toBeGreaterThan(-1);
    expect(replyIndex).toBeLessThan(nextPromptIndex);
    const nextRequest = (await f.requests("session/prompt"))[1];
    await f.finishNative("sdk-" + nextRequest.id, "task_complete");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal(nextStart.turnId, "completed");

    await f.control({ type: "busy-next-prompt" });
    await f.connection.send(prompt("busy-sdk"));
    const busyResult = await f.waitResult("busy-sdk");
    // ACP admission can precede the reply. If admitted, its turn must fail;
    // a provider that detects busy before admission can report failed directly.
    expect(["turn", "failed"]).toContain(busyResult.result.type);
    if (busyResult.result.type === "turn") {
      const busyTurnId = busyResult.result.turnId;
      await f.waitTerminal(busyTurnId, "failed");
      expect(
        f.turns().find((event) => event.turnId === busyTurnId && event.state === "failed"),
      ).toMatchObject({ error: { message: expect.stringMatching(/busy/i) } });
    } else {
      expect(busyResult).toMatchObject({
        result: { type: "failed", error: { message: expect.stringMatching(/busy/i) } },
      });
    }
    await throughNativeScan(async () => {
      expect(await f.requests("session/prompt")).toHaveLength(3);
      expect(await f.requests("session/cancel")).toHaveLength(1);
      expect(await f.requests("session/load")).toEqual([]);
      expect(f.results("busy-sdk")).toHaveLength(1);
      expect(f.turns().filter((event) => event.state === "completed")).toHaveLength(2);
      expect(f.turns().filter((event) => event.state === "started")).toHaveLength(
        busyResult.result.type === "turn" ? 3 : 2,
      );
    });
  }, 20_000);

  it("defers autonomous start until the foreground SDK reply completes, then allows steering and real completion", async () => {
    const f = await fixture();
    await f.connection.send(prompt("foreground-sdk"));
    await expect.poll(async () => (await f.requests("session/prompt")).length, pollOptions).toBe(1);
    const sdkResult = await f.waitResult("foreground-sdk");
    expect(sdkResult.result.type).toBe("turn");
    const sdkStart = f.turns().find((event) => event.state === "started")!;
    expect(sdkStart).toBeDefined();
    const sdkRequest = (await f.requests("session/prompt"))[0];

    // The native SDK task is done, but its original ACP request still owns the
    // foreground turn. A scheduler starts a different turn in this reply gap.
    await f.finishNative("sdk-" + sdkRequest.id, "task_complete");
    await f.control({ type: "start-native", turnId: "cron-after-sdk" });
    await throughNativeScan(async () => {
      expect(f.turns()).toEqual([sdkStart]);
      expect(await f.requests("session/prompt")).toHaveLength(1);
      expect(
        (await f.journal()).filter(
          (entry) => entry.source === "acp-response" && entry.method === "session/prompt",
        ),
      ).toEqual([]);
    });

    await f.control({ type: "settle-prompt" });
    await f.waitTerminal(sdkStart.turnId, "completed");
    await expect
      .poll(() => f.turns().filter((event) => event.state === "started").length, pollOptions)
      .toBe(2);
    const nativeStart = f.turns().filter((event) => event.state === "started")[1];
    const sdkCompleted = f
      .turns()
      .find((event) => event.turnId === sdkStart.turnId && event.state === "completed")!;
    expect(nativeStart.turnId).not.toBe(sdkStart.turnId);
    expect(f.events.indexOf(sdkCompleted)).toBeLessThan(f.events.indexOf(nativeStart));
    expect(f.turns().map((event) => event.state)).toEqual(["started", "completed", "started"]);

    await f.connection.send(prompt("steer-after-sdk", "steer"));
    expect(await f.waitResult("steer-after-sdk")).toMatchObject({
      sessionId,
      result: { type: "steer", turnId: nativeStart.turnId },
    });
    expect(await f.requests("_session/steering")).toMatchObject([
      { params: { sessionId: "native-1", prompt: [{ type: "text", text: "steer-after-sdk" }] } },
    ]);
    expect((await f.rollout()).at(-1)).toMatchObject({
      type: "response_item",
      payload: {
        role: "user",
        internal_chat_message_metadata_passthrough: {
          turn_id: "cron-after-sdk",
          content_item_kinds: ["user.text"],
        },
      },
    });
    await f.finishNative("cron-after-sdk", "task_complete");
    await f.waitTerminal(nativeStart.turnId, "completed");
    expect(f.turns().map((event) => event.state)).toEqual([
      "started",
      "completed",
      "started",
      "completed",
    ]);
    expect(await f.requests("session/prompt")).toHaveLength(1);
    expect(await f.requests("session/cancel")).toEqual([]);
    expect(f.results("foreground-sdk")).toHaveLength(1);
    expect(f.results("steer-after-sdk")).toHaveLength(1);
  }, 15_000);

  it("normalizes live execute/webSearch tools and turns idle Warning chunks into notifications", async () => {
    const f = await fixture();
    await f.connection.send(prompt("live-tools"));
    await expect.poll(async () => (await f.requests("session/prompt")).length, pollOptions).toBe(1);
    const sdkStart = f.turns().find((event) => event.state === "started")!;
    const sdkRequest = (await f.requests("session/prompt"))[0];
    const script = "python3 - <<'PY'\nprint('hello')\nPY";
    await f.control({
      type: "updates",
      updates: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "exec-live-1",
          title: script,
          kind: "execute",
          status: "in_progress",
          rawInput: { command: script, cwd: "/workspace" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "exec-live-1",
          status: "completed",
          rawOutput: {
            call_id: "exec-live-1",
            command: ["/usr/bin/zsh", "-lc", script],
            stdout: "hello\n",
            stderr: "",
            aggregated_output: "hello\n",
            formatted_output: "Total output lines: 1\n\nhello\n",
            exit_code: 0,
          },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "ws-live-1",
          title: 'Searching for: "fixture-flash"',
          status: "completed",
          rawInput: {
            type: "webSearch",
            query: '"fixture-flash"',
            action: { type: "search", query: '"fixture-flash"', queries: null },
          },
          rawOutput: { results: null },
        },
      ],
    });
    await f.finishNative("sdk-" + sdkRequest.id, "task_complete", "Done");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal(sdkStart.turnId, "completed");

    // Emit a stray background CLI warning after the turn has ended.
    await f.control({
      type: "updates",
      updates: [
        {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Warning: Failed to update built-in plugin marketplace `traex-bd-plugins`: Git timed out\n\n",
          },
        },
      ],
    });

    await expect
      .poll(
        () =>
          f.events.some(
            (event) => event.type === "timeline.item" && event.item.type === "notification",
          ),
        pollOptions,
      )
      .toBe(true);

    const timeline = f.events.flatMap((event) =>
      event.type === "timeline.item" ? [event.item] : [],
    );
    expect(
      timeline.findLast((item) => item.type === "tool_call" && item.callId === "exec-live-1"),
    ).toEqual({
      type: "tool_call",
      id: "exec-live-1",
      callId: "exec-live-1",
      name: "shell",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: script,
        cwd: "/workspace",
        output: "hello\n",
        exitCode: 0,
      },
    });
    expect(
      timeline.findLast((item) => item.type === "tool_call" && item.callId === "ws-live-1"),
    ).toEqual({
      type: "tool_call",
      id: "ws-live-1",
      callId: "ws-live-1",
      name: "web_search",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        toolName: "web_search",
        query: '"fixture-flash"',
      },
    });
    expect(timeline.filter((item) => item.type === "notification")).toEqual([
      expect.objectContaining({
        type: "notification",
        level: "warning",
        message:
          "Warning: Failed to update built-in plugin marketplace `traex-bd-plugins`: Git timed out",
      }),
    ]);
    expect(
      timeline.some(
        (item) => item.type === "assistant_message" && item.text.includes("Warning: Failed"),
      ),
    ).toBe(false);
  }, 15_000);

  it("normalizes replayed user message IDs and prevents completed historical turns from reopening or hijacking a live prompt", async () => {
    const f = await fixture();
    await f.connection.send(prompt("l1-eval"));
    await f.waitResult("l1-eval");
    const firstRequest = (await f.requests("session/prompt"))[0];
    const firstNativeId = "sdk-" + firstRequest.id;
    await f.control({ type: "read-tool", callId: "l1-read", path: "eval.ts" });
    await f.control({
      type: "final-message",
      messageId: "msg_l1_ans",
      text: "L1 测评完成",
      inputTokens: 120,
    });
    await f.finishNative(firstNativeId, "task_complete", "L1 测评完成");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal("acp:l1-eval", "completed");

    // Configure history replay with a native user_message_chunk ID (different from clientMessageId).
    await f.control({
      type: "history",
      ageMs: 60_000,
      updates: [
        {
          sessionUpdate: "user_message_chunk",
          messageId: "msg_l1_user",
          content: { type: "text", text: "l1-eval" },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "l1-read",
          title: "Read",
          kind: "read",
          status: "completed",
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_l1_ans",
          content: { type: "text", text: "L1 测评完成" },
        },
      ],
    });

    // 1. Reopen with history: "replay" — user_message identity is normalized to clientMessageId
    //    and the completed historical turn is closed before session.ready.
    await f.connection.send({ type: "session.close", requestId: "close-1", sessionId });
    await expect
      .poll(() => f.events.some((event) => event.type === "session.closed"), pollOptions)
      .toBe(true);
    const replayStart = f.events.length;
    await f.connection.send({
      type: "session.open",
      requestId: "reopen-replay",
      sessionId,
      persistence: f.opened?.type === "session.opened" ? f.opened.persistence : undefined,
      config: { cwd: f.home, env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "replay",
    });
    await expect
      .poll(
        () => f.events.slice(replayStart).some((event) => event.type === "session.ready"),
        pollOptions,
      )
      .toBe(true);
    const replayEvents = f.events.slice(replayStart);
    const replayedUsers = replayEvents.filter(
      (
        event,
      ): event is Extract<ProviderEvent, { type: "timeline.item" }> & {
        item: Extract<ProviderTimelineItem, { type: "user_message" }>;
      } => event.type === "timeline.item" && event.item.type === "user_message",
    );
    expect(replayedUsers).toMatchObject([
      {
        item: {
          id: "l1-eval",
          clientMessageId: "l1-eval",
          messageId: "msg_l1_user",
          text: "l1-eval",
        },
      },
    ]);
    const replayTurns = replayEvents.filter(
      (event): event is TurnEvent => event.type === "session.turn",
    );
    expect(replayTurns.map(({ turnId, state }) => [turnId, state])).toEqual([
      ["trae-native:" + firstNativeId, "started"],
      ["trae-native:" + firstNativeId, "completed"],
    ]);

    // 2. Stray late updates from the already-completed historical turn while idle must not reopen it.
    const afterReady = f.events.length;
    await f.control({
      type: "updates",
      updates: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "l1-read",
          title: "Read",
          kind: "read",
          status: "completed",
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_l1_ans",
          content: { type: "text", text: "L1 测评完成" },
        },
      ],
    });
    await throughNativeScan(() => {
      expect(f.events.slice(afterReady).filter((event) => event.type === "session.turn")).toEqual(
        [],
      );
      expect(
        f.events
          .slice(afterReady)
          .filter(
            (event) =>
              event.type === "timeline.item" &&
              (event.item.id === "l1-read" ||
                ("messageId" in event.item && event.item.messageId === "msg_l1_ans")),
          ),
      ).toEqual([]);
    });

    // 3. Reopen with history: "skip" — no historical session.turn or timeline.item leaks before ready,
    //    and stray old-turn updates during a new live prompt cannot hijack the current request.
    const closeCount = f.events.filter((event) => event.type === "session.closed").length;
    await f.connection.send({ type: "session.close", requestId: "close-2", sessionId });
    await expect
      .poll(() => f.events.filter((event) => event.type === "session.closed").length, pollOptions)
      .toBe(closeCount + 1);
    const skipStart = f.events.length;
    await f.connection.send({
      type: "session.open",
      requestId: "reopen-skip",
      sessionId,
      persistence: f.opened?.type === "session.opened" ? f.opened.persistence : undefined,
      config: { cwd: f.home, env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await expect
      .poll(
        () => f.events.slice(skipStart).some((event) => event.type === "session.ready"),
        pollOptions,
      )
      .toBe(true);
    const skipEvents = f.events.slice(skipStart);
    expect(skipEvents.filter((event) => event.type === "session.turn")).toEqual([]);
    expect(skipEvents.filter((event) => event.type === "timeline.item")).toEqual([]);

    const liveStart = f.events.length;
    const secondNativeId = "01a216f5-current";
    await f.control({ type: "next-prompt-turn-id", turnId: secondNativeId });
    await f.connection.send(prompt("current-request"));
    await f.waitResult("current-request");
    // Inject stray frames belonging to the completed old turn while current-request is active.
    await f.control({
      type: "updates",
      updates: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "l1-read",
          title: "Read",
          kind: "read",
          status: "completed",
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_l1_ans",
          content: { type: "text", text: "L1 测评完成" },
        },
      ],
    });
    await f.control({
      type: "final-message",
      messageId: "msg_cur_ans",
      text: "当前任务完成",
      inputTokens: 150,
    });
    await f.finishNative(secondNativeId, "task_complete", "当前任务完成");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal("acp:current-request", "completed");

    const liveEvents = f.events.slice(liveStart);
    const liveTurns = liveEvents.filter(
      (event): event is TurnEvent => event.type === "session.turn",
    );
    expect(liveTurns.map(({ turnId, state }) => [turnId, state])).toEqual([
      ["acp:current-request", "started"],
      ["acp:current-request", "completed"],
    ]);
    expect(
      liveEvents.some(
        (event) =>
          event.type === "timeline.item" &&
          (event.item.id === "l1-read" ||
            ("messageId" in event.item && event.item.messageId === "msg_l1_ans")),
      ),
    ).toBe(false);
    await expect
      .poll(
        () =>
          liveEvents.findLast(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "plugin" &&
              event.item.id === "trae-turn-usage:acp:current-request",
          ),
        pollOptions,
      )
      .toMatchObject({
        item: {
          data: {
            state: "ready",
            inputTokens: 150,
            source: { sessionId: "native-1", turnIds: [secondNativeId] },
          },
        },
      });
  }, 25_000);

  it("preserves cross-turn reused messageIds during live streaming and after history reload", async () => {
    const f = await fixture();
    const firstTurnId = "01a27d76-morning";
    const secondTurnId = "01a27d76-afternoon";

    await f.control({ type: "next-prompt-turn-id", turnId: firstTurnId });
    await f.connection.send(prompt("morning-run"));
    await f.waitResult("morning-run");
    await f.control({
      type: "final-message",
      messageId: "msg_812",
      text: "上午旧报告",
      inputTokens: 120,
    });
    await f.finishNative(firstTurnId, "task_complete", "上午旧报告");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal("acp:morning-run", "completed");

    const secondStart = f.events.length;
    await f.control({ type: "next-prompt-turn-id", turnId: secondTurnId });
    await f.connection.send(prompt("afternoon-run"));
    await f.waitResult("afternoon-run");
    await f.control({
      type: "final-message",
      messageId: "msg_673",
      phase: null,
      text: "15:03:30 进度更新",
      inputTokens: 200,
    });
    // Stream reused msg_812 across chunks before persisting it to rollout.
    await f.control({ type: "stream-message", messageId: "msg_812", text: "走查基线：" });
    await f.control({ type: "stream-message", messageId: "msg_812", text: "最终 3416 字报告" });
    await expect
      .poll(
        () =>
          f.events
            .slice(secondStart)
            .some(
              (event) =>
                event.type === "timeline.item" &&
                event.item.type === "assistant_message" &&
                event.item.text === "走查基线：最终 3416 字报告",
            ),
        pollOptions,
      )
      .toBe(true);
    await f.control({
      type: "persist-message",
      messageId: "msg_812",
      text: "走查基线：最终 3416 字报告",
      inputTokens: 320,
    });
    await f.finishNative(secondTurnId, "task_complete", "走查基线：最终 3416 字报告");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal("acp:afternoon-run", "completed");

    const liveAssistants = f.events
      .slice(secondStart)
      .filter(
        (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
          event.type === "timeline.item" && event.item.type === "assistant_message",
      );
    const finalLive = liveAssistants.findLast(
      (event) => event.item.type === "assistant_message" && event.item.text.includes("走查基线"),
    );
    expect(finalLive?.item).toMatchObject({
      type: "assistant_message",
      messageId: "trae-msg-occurrence:2:msg_812",
      text: "走查基线：最终 3416 字报告",
    });
    expect(finalLive?.item.type === "assistant_message" ? finalLive.item.text : "").not.toContain(
      "上午旧报告",
    );

    // Reload the same session via history replay and confirm both turns retain separate msg_812 items.
    await f.control({
      type: "history",
      updates: [
        {
          sessionUpdate: "user_message_chunk",
          messageId: "msg_u1",
          content: { type: "text", text: "morning-run" },
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_812",
          content: { type: "text", text: "上午旧报告" },
        },
        {
          sessionUpdate: "user_message_chunk",
          messageId: "msg_u2",
          content: { type: "text", text: "afternoon-run" },
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_673",
          content: { type: "text", text: "15:03:30 进度更新" },
        },
        {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg_812",
          content: { type: "text", text: "走查基线：最终 3416 字报告" },
        },
      ],
    });
    await f.connection.send({ type: "session.close", requestId: "close-live", sessionId });
    await expect
      .poll(() => f.events.some((event) => event.type === "session.closed"), pollOptions)
      .toBe(true);

    const replayStart = f.events.length;
    await f.connection.send({
      type: "session.open",
      requestId: "reopen-replay",
      sessionId,
      persistence: f.opened?.type === "session.opened" ? f.opened.persistence : undefined,
      config: { cwd: f.home, env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "replay",
    });
    await expect
      .poll(
        () => f.events.slice(replayStart).some((event) => event.type === "session.ready"),
        pollOptions,
      )
      .toBe(true);

    const replayed = f.events.slice(replayStart);
    const replayedByTurn = new Map<string, string>();
    let activeTurn = "";
    for (const event of replayed) {
      if (event.type === "session.turn" && event.state === "started") activeTurn = event.turnId;
      if (event.type === "timeline.item" && event.item.type === "assistant_message") {
        replayedByTurn.set(event.item.id, activeTurn);
      }
    }
    expect(replayedByTurn.get('["agent_message_chunk","msg_812"]')).toBe(
      `trae-native:${firstTurnId}`,
    );
    expect(replayedByTurn.get('["agent_message_chunk","msg_673"]')).toBe(
      `trae-native:${secondTurnId}`,
    );
    expect(replayedByTurn.get('["agent_message_chunk","trae-msg-occurrence:2:msg_812"]')).toBe(
      `trae-native:${secondTurnId}`,
    );

    // After reload, a new live turn reusing msg_812 again gets occurrence 3 and renders cleanly.
    const thirdStart = f.events.length;
    const thirdTurnId = "01a27d76-evening";
    await f.control({ type: "next-prompt-turn-id", turnId: thirdTurnId });
    await f.connection.send(prompt("evening-run"));
    await f.waitResult("evening-run");
    await f.control({ type: "stream-message", messageId: "msg_812", text: "晚间复查结论" });
    await expect
      .poll(
        () =>
          f.events
            .slice(thirdStart)
            .some(
              (event) =>
                event.type === "timeline.item" &&
                event.item.type === "assistant_message" &&
                event.item.text === "晚间复查结论",
            ),
        pollOptions,
      )
      .toBe(true);
    await f.control({
      type: "persist-message",
      messageId: "msg_812",
      text: "晚间复查结论",
      inputTokens: 180,
    });
    await f.finishNative(thirdTurnId, "task_complete", "晚间复查结论");
    await f.control({ type: "settle-prompt" });
    await f.waitTerminal("acp:evening-run", "completed");

    const thirdReply = f.events
      .slice(thirdStart)
      .findLast(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "晚间复查结论",
      );
    expect(thirdReply).toMatchObject({
      item: {
        messageId: "trae-msg-occurrence:3:msg_812",
        text: "晚间复查结论",
      },
    });
  }, 25_000);
});
