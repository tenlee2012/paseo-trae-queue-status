import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAntigravityTurnInsightAdapter } from "./antigravity-adapter.js";
import { createClaudeTurnInsightAdapter } from "./claude-adapter.js";
import { createCodexTurnInsightAdapter } from "./codex-adapter.js";
import { createTraeTurnInsightAdapter } from "./trae-adapter.js";

const row = (value: unknown) => JSON.stringify(value) + "\n";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "paseo-turn-insights-adapters-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("codex turn-insight adapter", () => {
  it("parses token_usage_record, tool calls, fork filtering, and task_complete result", async () => {
    const sessionId = "01a283d0-7539-7c42-a6ac-459297170a5e";
    const sessionsDir = join(root, "sessions", "2026", "12", "24");
    await mkdir(sessionsDir, { recursive: true });
    const file = join(sessionsDir, `rollout-2026-12-24T10-00-00-${sessionId}.jsonl`);
    await writeFile(
      file,
      row({ type: "session_meta", payload: { id: sessionId, cwd: "/repo" } }) +
        row({
          timestamp: "2026-12-24T10:00:01.000Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "codex-turn-1" },
        }) +
        row({
          timestamp: "2026-12-24T10:00:01.100Z",
          type: "turn_context",
          payload: { turn_id: "codex-turn-1", model: "gpt-5.4", cwd: "/repo" },
        }) +
        row({
          timestamp: "2026-12-24T10:00:02.000Z",
          type: "token_usage_record",
          payload: {
            thread_id: "other-parent-session",
            turn_id: "codex-turn-1",
            response_id: "resp-parent",
            model: "gpt-5.4",
            usage: { input_tokens: 99999, output_tokens: 999 },
          },
        }) +
        row({
          timestamp: "2026-12-24T10:00:03.000Z",
          type: "token_usage_record",
          payload: {
            thread_id: sessionId,
            turn_id: "codex-turn-1",
            response_id: "resp-1",
            model: "gpt-5.4",
            usage: {
              input_tokens: 1000,
              cached_input_tokens: 400,
              cache_write_input_tokens: 100,
              output_tokens: 200,
              reasoning_output_tokens: 50,
            },
          },
        }) +
        row({
          timestamp: "2026-12-24T10:00:04.000Z",
          type: "response_item",
          payload: { type: "function_call", call_id: "call-1", name: "exec_command" },
        }) +
        row({
          timestamp: "2026-12-24T10:00:04.100Z",
          type: "response_item",
          payload: { type: "function_call", call_id: "call-1", name: "exec_command" },
        }) +
        row({
          timestamp: "2026-12-24T10:00:05.000Z",
          type: "response_item",
          payload: { type: "custom_tool_call", call_id: "call-2", name: "apply_patch" },
        }) +
        row({
          timestamp: "2026-12-24T10:00:06.000Z",
          type: "token_usage_record",
          payload: {
            thread_id: sessionId,
            turn_id: "codex-turn-1",
            response_id: "resp-2",
            model: "gpt-5.4",
            usage: {
              input_tokens: 1200,
              cached_input_tokens: 800,
              cache_write_input_tokens: 0,
              output_tokens: 300,
              reasoning_output_tokens: 80,
            },
          },
        }) +
        row({
          timestamp: "2026-12-24T10:00:07.000Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "codex-turn-1",
            last_agent_message: "Codex 最终回答",
          },
        }),
    );

    const adapter = createCodexTurnInsightAdapter();
    expect(adapter.matchesProvider("codex")).toBe(true);
    expect(adapter.matchesProvider("traecli-queue")).toBe(false);
    expect(adapter.appendViaHook).toBe(true);

    const snapshot = await adapter.readSession(sessionId, {
      env: { CODEX_HOME: root },
      signal: new AbortController().signal,
    });
    expect(snapshot).not.toBeNull();
    const turn = snapshot!.turns.get("codex-turn-1");
    expect(turn).toBeDefined();
    expect(turn!.state).toBe("completed");
    expect(turn!.modelCallCount).toBe(2);
    expect(turn!.toolCallCount).toBe(2);
    expect(turn!.events).toHaveLength(2);
    expect(turn!.events.reduce((sum, item) => sum + item.inputTokens, 0)).toBe(2200);
    expect(turn!.events.reduce((sum, item) => sum + item.outputTokens, 0)).toBe(500);
    expect(turn!.resultText).toBe("Codex 最终回答");
  });

  it("falls back to cumulative token_count deltas and assistant response_item messages", async () => {
    const sessionId = "codex-legacy-session";
    await mkdir(join(root, "archived_sessions"), { recursive: true });
    const file = join(root, "archived_sessions", `${sessionId}.jsonl`);
    await writeFile(
      file,
      row({ type: "session_meta", payload: { id: sessionId } }) +
        row({
          timestamp: "2026-12-24T10:00:01.000Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "t1" },
        }) +
        row({
          timestamp: "2026-12-24T10:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            context: { model: "gpt-5.4" },
            info: {
              total_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 50,
                reasoning_output_tokens: 10,
              },
            },
          },
        }) +
        row({
          timestamp: "2026-12-24T10:00:02.500Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 50,
                reasoning_output_tokens: 10,
              },
            },
          },
        }) +
        row({
          timestamp: "2026-12-24T10:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "来自 response_item 的最终回答" }],
          },
        }) +
        row({
          timestamp: "2026-12-24T10:00:04.000Z",
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "t1" },
        }),
    );

    const adapter = createCodexTurnInsightAdapter();
    const snapshot = await adapter.readSession(sessionId, {
      env: { CODEX_HOME: root },
      signal: new AbortController().signal,
    });
    const turn = snapshot!.turns.get("t1");
    expect(turn!.modelCallCount).toBe(1);
    expect(turn!.toolCallCount).toBe(0);
    expect(turn!.events[0]).toMatchObject({
      model: "gpt-5.4",
      inputTokens: 500,
      cachedTokens: 100,
      outputTokens: 50,
      reasoningTokens: 10,
    });
    expect(turn!.resultText).toBe("来自 response_item 的最终回答");
  });
});

describe("claude turn-insight adapter", () => {
  it("deduplicates streaming message.id chunks, computes total Anthropic input, and ignores tool_result user turns", async () => {
    const sessionId = "65e50940-904e-4e90-9662-3f5a6c11b1fc";
    const projectDir = join(root, "projects", "-repo-demo");
    await mkdir(projectDir, { recursive: true });
    const file = join(projectDir, `${sessionId}.jsonl`);
    await writeFile(
      file,
      row({
        type: "user",
        sessionId,
        promptId: "prompt-1",
        uuid: "u-1",
        cwd: "/repo/demo",
        timestamp: "2026-12-24T11:00:00.000Z",
        message: { role: "user", content: "检查代码" },
      }) +
        row({
          type: "assistant",
          sessionId,
          uuid: "a-1",
          timestamp: "2026-12-24T11:00:01.000Z",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-5-20250929",
            stop_reason: "tool_use",
            usage: {
              input_tokens: 100,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 700,
              output_tokens: 50,
            },
            content: [{ type: "thinking", thinking: "hmm" }],
          },
        }) +
        row({
          type: "assistant",
          sessionId,
          uuid: "a-2",
          timestamp: "2026-12-24T11:00:01.200Z",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-5-20250929",
            stop_reason: "tool_use",
            usage: {
              input_tokens: 100,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 700,
              output_tokens: 80,
            },
            content: [{ type: "tool_use", id: "toolu-1", name: "Read" }],
          },
        }) +
        row({
          type: "assistant",
          sessionId,
          isSidechain: true,
          uuid: "side-1",
          timestamp: "2026-12-24T11:00:01.500Z",
          message: {
            id: "msg-sidechain",
            model: "claude-sonnet-4-5-20250929",
            usage: { input_tokens: 9999, output_tokens: 999 },
            content: [{ type: "text", text: "不应计入" }],
          },
        }) +
        row({
          type: "user",
          sessionId,
          uuid: "u-tool-res",
          timestamp: "2026-12-24T11:00:02.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu-1", content: "ok" }],
          },
        }) +
        row({
          type: "assistant",
          sessionId,
          uuid: "a-3",
          timestamp: "2026-12-24T11:00:03.000Z",
          message: {
            id: "msg-2",
            model: "claude-sonnet-4-5-20250929",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 50,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 950,
              output_tokens: 120,
            },
            content: [{ type: "text", text: "Claude 最终回答" }],
          },
        }) +
        row({
          type: "system",
          subtype: "turn_duration",
          sessionId,
          timestamp: "2026-12-24T11:00:03.500Z",
          durationMs: 3500,
        }),
    );

    const adapter = createClaudeTurnInsightAdapter();
    expect(adapter.matchesProvider("claude")).toBe(true);
    expect(adapter.appendViaHook).toBe(true);

    const snapshot = await adapter.readSession(sessionId, {
      cwd: "/repo/demo",
      env: { CLAUDE_CONFIG_DIR: root },
      signal: new AbortController().signal,
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot!.turnOrder).toEqual(["prompt-1"]);
    const turn = snapshot!.turns.get("prompt-1")!;
    expect(turn.state).toBe("completed");
    expect(turn.modelCallCount).toBe(2);
    expect(turn.toolCallCount).toBe(1);
    expect(turn.events).toHaveLength(2);
    expect(turn.events[0]).toMatchObject({
      inputTokens: 1000,
      cachedTokens: 700,
      cacheCreationTokens: 200,
      outputTokens: 80,
    });
    expect(turn.events[1]).toMatchObject({
      inputTokens: 1000,
      cachedTokens: 950,
      cacheCreationTokens: 0,
      outputTokens: 120,
    });
    expect(turn.resultText).toBe("Claude 最终回答");
  });
});

describe("antigravity (agy) turn-insight adapter", () => {
  it("parses USER_INPUT turns, PLANNER_RESPONSE calls/tokens, and plugin persistence handles", async () => {
    const sessionId = "a65697e2-4331-4521-966a-91fb7c93e409";
    const logsDir = join(root, "brain", sessionId, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, "transcript.jsonl"),
      row({
        step_index: 1,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-24T12:00:00Z",
        content: "hi",
      }) +
        row({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-24T12:00:02Z",
          model: "gemini-2.5-pro",
          input_tokens: 500,
          cache_read_tokens: 1500,
          output_tokens: 200,
          tool_calls: [
            { name: "read_file", args: {} },
            { name: "grep_search", args: {} },
          ],
        }) +
        row({
          step_index: 7,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-24T12:00:05Z",
          model: "gemini-2.5-pro",
          input_tokens: 300,
          cache_read_tokens: 1700,
          output_tokens: 150,
          content: "Antigravity 最终回答",
          truncated_fields: ["content"],
        }),
    );

    const adapter = createAntigravityTurnInsightAdapter();
    expect(adapter.matchesProvider("antigravity")).toBe(true);
    expect(adapter.matchesProvider("agy")).toBe(true);
    expect(adapter.appendViaHook).toBe(true);
    expect(
      adapter.resolveSessionId({
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`,
        },
      } as never),
    ).toBe(sessionId);

    const snapshot = await adapter.readSession(sessionId, {
      env: { ANTIGRAVITY_HOME: root },
      signal: new AbortController().signal,
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot!.turnOrder).toEqual(["agy-step-1"]);
    const turn = snapshot!.turns.get("agy-step-1")!;
    expect(turn.state).toBe("completed");
    expect(turn.modelCallCount).toBe(2);
    expect(turn.toolCallCount).toBe(2);
    expect(turn.events).toHaveLength(2);
    expect(turn.events[0]).toMatchObject({
      model: "gemini-2.5-pro",
      inputTokens: 2000,
      cachedTokens: 1500,
      cacheCreationTokens: 0,
      outputTokens: 200,
    });
    expect(turn.resultText).toBe("Antigravity 最终回答");
    expect(turn.resultTruncated).toBe(true);
  });
});

describe("trae turn-insight adapter", () => {
  it("stays inline (appendViaHook=false) and reads TRAE session rollouts", async () => {
    const sessionId = "trae-native-session";
    await mkdir(join(root, "sessions"), { recursive: true });
    await writeFile(
      join(root, "sessions", `rollout-${sessionId}.jsonl`),
      row({ type: "session_meta", payload: { id: sessionId } }) +
        row({
          timestamp: "2026-12-24T12:00:00.000Z",
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "t1", last_agent_message: "TRAE 最终回答" },
        }),
    );

    const adapter = createTraeTurnInsightAdapter();
    expect(adapter.matchesProvider("traecli-queue")).toBe(true);
    expect(adapter.appendViaHook).toBe(false);
    const snapshot = await adapter.readSession(sessionId, {
      env: { TRAECLI_HOME: root },
      signal: new AbortController().signal,
    });
    expect(snapshot!.turns.get("t1")?.resultText).toBe("TRAE 最终回答");
  });
});
