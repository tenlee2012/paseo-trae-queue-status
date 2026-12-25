import { describe, expect, it } from "vitest";
import { UsageRollout, usageModel } from "./usage-rollout.js";

const record = (type: string, payload: unknown, time = "2026-11-02T10:00:00Z") =>
  JSON.stringify({ timestamp: time, type, payload });
const tokens = (input: number, output: number) => ({ input_tokens: input, output_tokens: output });
const request = (
  turnId: string,
  input: number,
  output: number,
  totalInput = input,
  totalOutput = output,
) =>
  record("token_usage_record", {
    thread_id: "native-session",
    turn_id: turnId,
    response_id: `response-${turnId}`,
    usage: tokens(input, output),
    thread_token_usage: tokens(totalInput, totalOutput),
  });

describe("usage rollout request metadata", () => {
  it("attributes delayed usage to the original turn model when token_count supplies no model", () => {
    const rollout = new UsageRollout("file");
    rollout.consume(record("session_meta", { id: "native-session", cwd: "/repo" }), 0);
    rollout.consume(
      record("turn_context", { turn_id: "old", model: "Fixture-Model-B", cwd: "/repo/old" }),
      0,
    );
    rollout.consume(
      record("turn_context", { turn_id: "new", model: "Fixture-Model-A", cwd: "/repo/new" }),
      0,
    );
    rollout.consume(request("new", 200, 20), 0);
    rollout.consume(request("old", 100, 10, 300, 30), 0);
    expect([...rollout.events.values()][1]).toMatchObject({
      model: "Fixture-Model-B",
      cwd: "/repo/old",
    });
    rollout.consume(
      record("event_msg", { type: "token_count", info: { total_token_usage: tokens(300, 30) } }),
      0,
    );
    expect([...rollout.events.values()][1]).toMatchObject({
      model: "Fixture-Model-B",
      cwd: "/repo/old",
    });
    expect(usageModel([...rollout.events.values()][0])).toBe("fixture-model-a");
    expect(usageModel([...rollout.events.values()][1])).toBe("fixture-model-b");
  });

  it("preserves a null original directory for delayed usage after a later turn gains a directory", () => {
    const rollout = new UsageRollout("file");
    rollout.consume(record("session_meta", { id: "native-session" }), 0);
    rollout.consume(record("turn_context", { turn_id: "old", model: "Fixture-Model-B" }), 0);
    rollout.consume(
      record("turn_context", { turn_id: "new", model: "Fixture-Model-B", cwd: "/repo/new" }),
      0,
    );
    rollout.consume(request("old", 100, 10), 0);
    expect([...rollout.events.values()][0]).toMatchObject({
      turnId: "old",
      cwd: null,
      tokens: 110,
    });
    expect(rollout.turns.get("old")).toBe(Date.parse("2026-11-02T10:00:00Z"));
  });

  it("starts with session metadata cwd and snapshots task_started before a later turn_context", () => {
    const rollout = new UsageRollout("file");
    rollout.consume(record("session_meta", { id: "native-session", cwd: "/repo/baseline" }), 0);
    rollout.consume(record("turn_context", { turn_id: "baseline", model: "Fixture-Model-B" }), 0);
    rollout.consume(request("baseline", 100, 10), 0);
    rollout.consume(record("event_msg", { type: "task_started", turn_id: "old" }), 0);
    rollout.consume(
      record("turn_context", { turn_id: "old", model: "Fixture-Model-B", cwd: "/repo/old" }),
      0,
    );
    rollout.consume(
      record("turn_context", { turn_id: "new", model: "Fixture-Model-B", cwd: "/repo/new" }),
      0,
    );
    rollout.consume(request("old", 200, 20, 300, 30), 0);
    expect([...rollout.events.values()].map((event) => event.cwd)).toEqual([
      "/repo/baseline",
      "/repo/old",
    ]);
  });

  it("clones turn directory snapshots independently and keeps pending model corrections", () => {
    const rollout = new UsageRollout("file");
    rollout.consume(
      record("session_meta", {
        id: "native-session",
        cwd: "/repo/baseline",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
      }),
      0,
    );
    rollout.consume(
      record("turn_context", { turn_id: "old", model: "Fixture-Model-A", cwd: "/repo/old" }),
      0,
    );
    rollout.consume(request("old", 100, 10), 0);
    const copy = rollout.clone();
    copy.consume(
      record("turn_context", { turn_id: "new", model: "Fixture-Model-A", cwd: "/repo/new" }),
      0,
    );
    copy.consume(
      record("event_msg", {
        type: "token_count",
        info: { total_token_usage: tokens(100, 10) },
        context: { model: "Fixture-Model-B__max" },
      }),
      0,
    );
    copy.consume(request("old", 200, 20, 300, 30), 0);
    expect([...copy.events.values()].map((event) => event.cwd)).toEqual(["/repo/old", "/repo/old"]);
    expect(usageModel([...copy.events.values()][0])).toBe("fixture-model-b");
    expect([...rollout.events.values()]).toHaveLength(1);
    expect(usageModel([...rollout.events.values()][0])).toBe("fixture-model-a");
    rollout.consume(request("old", 300, 30, 400, 40), 0);
    expect([...rollout.events.values()][1].cwd).toBe("/repo/old");
    expect(copy).toMatchObject({ parentSessionId: "parent", isSubagent: true });
    expect(rollout).toMatchObject({ parentSessionId: "parent", isSubagent: true });
  });

  it.each([
    [{ subagent: { thread_spawn: { parent_thread_id: "parent" } } }, true, "parent"],
    [{ subagent: { review: { parent_thread_id: "parent" } } }, false, null],
    ["cli", false, null],
    [undefined, false, null],
  ])("uses only thread_spawn metadata to identify a subagent: %j", (source, expected, parentId) => {
    const rollout = new UsageRollout("file");
    rollout.consume(
      record("session_meta", { id: "native-session", source, agent_nickname: "Reviewer" }),
      0,
    );
    expect(rollout.sessionId).toBe("native-session");
    expect(rollout.parentSessionId).toBe(parentId);
    expect(rollout.isSubagent).toBe(expected);
    expect(rollout.title).toBe("Reviewer");
  });

  it("keeps legacy window-before cumulative usage as the baseline while snapshotting cwd on each delta", () => {
    const rollout = new UsageRollout("file");
    const since = Date.parse("2026-11-01T00:00:00Z");
    const count = (time: string, input: number, output: number) =>
      record(
        "event_msg",
        {
          type: "token_count",
          info: { total_token_usage: tokens(input, output) },
        },
        time,
      );
    rollout.consume(record("session_meta", { id: "native-session", cwd: "/repo/old" }), since);
    rollout.consume(record("turn_context", { model: "Fixture-Model-B" }), since);
    rollout.consume(count("2026-10-31T23:00:00Z", 1000, 100), since);
    rollout.consume(count("2026-11-01T10:00:00Z", 1200, 120), since);
    rollout.consume(record("turn_context", { model: "Fixture-Model-B", cwd: "/repo/new" }), since);
    rollout.consume(count("2026-11-02T10:00:00Z", 1500, 150), since);
    rollout.consume(count("2026-11-02T11:00:00Z", 1500, 150), since);
    expect(
      [...rollout.events.values()].map(({ tokens: totalTokens, cwd }) => ({
        tokens: totalTokens,
        cwd,
      })),
    ).toEqual([
      { tokens: 220, cwd: "/repo/old" },
      { tokens: 330, cwd: "/repo/new" },
    ]);
  });
});
