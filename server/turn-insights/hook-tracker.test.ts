import type { PaseoApi } from "@getpaseo/client";
import type { PluginLifecycleEvents, PluginServerContext } from "@getpaseo/plugin/server";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getTurnCost,
  getTurnResult,
  getTurnUsage,
  turnUsageKind,
} from "../../shared/turn-insights.js";
import { HookTurnInsightsTracker } from "./hook-tracker.js";
import { registerTurnInsights } from "./index.js";

const row = (value: unknown) => JSON.stringify(value) + "\n";

type ListenerMap = {
  [K in keyof PluginLifecycleEvents]?: Array<
    (event: PluginLifecycleEvents[K], context: { paseo: PaseoApi; signal: AbortSignal }) => unknown
  >;
};

function createFakeServer() {
  const listeners: ListenerMap = {};
  const handlers = new Map<string, unknown>();
  const server = {
    on: vi.fn((name: keyof PluginLifecycleEvents, handler: never) => {
      const list = (listeners[name] ??= []);
      list.push(handler);
      return () => {
        const index = list.indexOf(handler);
        if (index !== -1) list.splice(index, 1);
      };
    }),
    handle: vi.fn((contract: { name: string }, handler: unknown) => {
      handlers.set(contract.name, handler);
    }),
  } as unknown as PluginServerContext;
  const emit = <K extends keyof PluginLifecycleEvents>(
    name: K,
    event: PluginLifecycleEvents[K],
    paseo: PaseoApi,
  ) => {
    for (const handler of listeners[name] ?? []) {
      handler(event, { paseo, signal: new AbortController().signal });
    }
  };
  return { server, emit, handlers };
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "paseo-turn-insights-hooks-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("HookTurnInsightsTracker", () => {
  it("appends turn usage for codex, claude, and antigravity while skipping traecli-queue", async () => {
    const { server, emit } = createFakeServer();
    let clock = Date.parse("2026-12-24T13:00:00.000Z");
    const tracker = new HookTurnInsightsTracker(server, {
      env: { CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, ANTIGRAVITY_HOME: root },
      now: () => clock,
      retryMs: 20,
      timeoutMs: 500,
    });

    const codexSession = "codex-hook-session";
    await mkdir(join(root, "sessions"), { recursive: true });
    await writeFile(
      join(root, "sessions", `rollout-${codexSession}.jsonl`),
      row({ type: "session_meta", payload: { id: codexSession } }),
    );

    const claudeSession = "claude-hook-session";
    await mkdir(join(root, "projects", "-repo"), { recursive: true });

    const agySession = "agy-hook-session";
    await mkdir(join(root, "brain", agySession, ".system_generated", "logs"), { recursive: true });

    const appended: Array<{ agentId: string; item: unknown }> = [];
    const agents: Record<string, Record<string, unknown>> = {
      "agent-codex": {
        id: "agent-codex",
        provider: "codex",
        cwd: "/repo",
        status: "idle",
        archivedAt: null,
        persistence: { provider: "codex", sessionId: codexSession },
      },
      "agent-claude": {
        id: "agent-claude",
        provider: "claude",
        cwd: "/repo",
        status: "idle",
        archivedAt: null,
        persistence: { provider: "claude", sessionId: claudeSession },
      },
      "agent-agy": {
        id: "agent-agy",
        provider: "antigravity",
        cwd: "/repo",
        status: "idle",
        archivedAt: null,
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: agySession } })}`,
        },
      },
      "agent-trae": {
        id: "agent-trae",
        provider: "traecli-queue",
        cwd: "/repo",
        status: "idle",
        archivedAt: null,
        persistence: { provider: "traecli-queue", sessionId: "trae-1" },
      },
    };
    const paseo = {
      agents: {
        ref: vi.fn((agentId: string) => ({
          refresh: vi.fn().mockResolvedValue({ agent: agents[agentId] }),
          timeline: {
            append: vi.fn(async (item: unknown) => {
              appended.push({ agentId, item });
              return { seq: appended.length, epoch: "e1" };
            }),
          },
        })),
      },
    } as unknown as PaseoApi;

    emit(
      "agent.turn_started",
      {
        agent: {
          id: "agent-trae",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "traecli-queue",
          cwd: "/repo",
          title: null,
        },
        turnId: "trae-t1",
      },
      paseo,
    );
    emit(
      "agent.turn_ended",
      {
        agent: {
          id: "agent-trae",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "traecli-queue",
          cwd: "/repo",
          title: null,
        },
        turnId: "trae-t1",
        outcome: { kind: "completed" },
        timeline: [],
      },
      paseo,
    );

    emit(
      "agent.turn_started",
      {
        agent: {
          id: "agent-codex",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "codex",
          cwd: "/repo",
          title: null,
        },
        turnId: "codex-t1",
      },
      paseo,
    );
    clock += 1_000;
    emit(
      "agent.turn_ended",
      {
        agent: {
          id: "agent-codex",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "codex",
          cwd: "/repo",
          title: null,
        },
        turnId: "codex-t1",
        outcome: { kind: "completed" },
        timeline: [],
      },
      paseo,
    );
    await vi.waitFor(() => {
      expect(appended.some((entry) => entry.agentId === "agent-codex")).toBe(true);
    });
    expect(appended[0]).toMatchObject({
      agentId: "agent-codex",
      item: {
        id: `${turnUsageKind}:hook:codex-t1`,
        data: { state: "pending", outcome: "completed" },
      },
    });

    await writeFile(
      join(root, "sessions", `rollout-${codexSession}.jsonl`),
      row({ type: "session_meta", payload: { id: codexSession } }) +
        row({
          timestamp: "2026-12-24T13:00:00.500Z",
          type: "event_msg",
          payload: { type: "task_started", turn_id: "codex-t1" },
        }) +
        row({
          timestamp: "2026-12-24T13:00:00.800Z",
          type: "token_usage_record",
          payload: {
            thread_id: codexSession,
            turn_id: "codex-t1",
            response_id: "r1",
            model: "gpt-5.4",
            usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 300 },
          },
        }) +
        row({
          timestamp: "2026-12-24T13:00:00.900Z",
          type: "response_item",
          payload: { type: "function_call", call_id: "c1", name: "shell" },
        }) +
        row({
          timestamp: "2026-12-24T13:00:01.000Z",
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "codex-t1", last_agent_message: "完成" },
        }),
    );
    clock += 40;
    await vi.waitFor(() => {
      expect(appended.length).toBeGreaterThanOrEqual(2);
    });
    expect(appended[1]).toEqual({
      agentId: "agent-codex",
      item: {
        type: "plugin",
        id: `${turnUsageKind}:hook:codex-t1`,
        kind: turnUsageKind,
        version: 1,
        data: {
          state: "ready",
          outcome: "completed",
          cost: null,
          source: { sessionId: codexSession, turnIds: ["codex-t1"], paseoTurnId: "codex-t1" },
          inputTokens: 1200,
          outputTokens: 300,
          cachedInputTokens: 200,
          cacheCreationInputTokens: null,
          reasoningOutputTokens: null,
          modelCallCount: 1,
          toolCallCount: 1,
        },
      },
    });

    await writeFile(
      join(root, "projects", "-repo", `${claudeSession}.jsonl`),
      row({
        type: "user",
        sessionId: claudeSession,
        promptId: "claude-prompt-1",
        timestamp: "2026-12-24T13:00:02.000Z",
        message: { role: "user", content: "hi" },
      }) +
        row({
          type: "assistant",
          sessionId: claudeSession,
          timestamp: "2026-12-24T13:00:02.500Z",
          message: {
            id: "msg-c1",
            model: "claude-sonnet-4-5-20250929",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 400,
              cache_creation_input_tokens: 50,
              output_tokens: 75,
            },
            content: [{ type: "text", text: "你好" }],
          },
        }),
    );
    clock = Date.parse("2026-12-24T13:00:02.000Z");
    emit(
      "agent.turn_started",
      {
        agent: {
          id: "agent-claude",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: null,
        },
        turnId: "paseo-claude-1",
      },
      paseo,
    );
    clock += 800;
    emit(
      "agent.turn_ended",
      {
        agent: {
          id: "agent-claude",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: null,
        },
        turnId: "paseo-claude-1",
        outcome: { kind: "completed" },
        timeline: [],
      },
      paseo,
    );
    await vi.waitFor(() => {
      expect(appended.some((entry) => entry.agentId === "agent-claude")).toBe(true);
    });
    const claudeEntry = appended.find((entry) => entry.agentId === "agent-claude");
    expect(claudeEntry).toMatchObject({
      agentId: "agent-claude",
      item: {
        id: `${turnUsageKind}:hook:paseo-claude-1`,
        kind: turnUsageKind,
        data: {
          state: "ready",
          inputTokens: 550,
          cachedInputTokens: 400,
          cacheCreationInputTokens: 50,
          outputTokens: 75,
          modelCallCount: 1,
          toolCallCount: 0,
          source: {
            sessionId: claudeSession,
            turnIds: ["claude-prompt-1"],
            paseoTurnId: "paseo-claude-1",
          },
        },
      },
    });

    await writeFile(
      join(root, "brain", agySession, ".system_generated", "logs", "transcript.jsonl"),
      row({
        step_index: 1,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-24T13:00:05Z",
        content: "hi",
      }) +
        row({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-24T13:00:06Z",
          model: "gemini-2.5-pro",
          input_tokens: 300,
          cache_read_tokens: 700,
          output_tokens: 90,
          content: "完成",
        }),
    );
    clock = Date.parse("2026-12-24T13:00:05.800Z");
    emit(
      "agent.turn_started",
      {
        agent: {
          id: "agent-agy",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/repo",
          title: null,
        },
        turnId: "paseo-agy-1",
      },
      paseo,
    );
    clock = Date.parse("2026-12-24T13:00:06.500Z");
    emit(
      "agent.turn_ended",
      {
        agent: {
          id: "agent-agy",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "antigravity",
          cwd: "/repo",
          title: null,
        },
        turnId: "paseo-agy-1",
        outcome: { kind: "completed" },
        timeline: [],
      },
      paseo,
    );
    await vi.waitFor(() => {
      expect(appended.some((entry) => entry.agentId === "agent-agy")).toBe(true);
    });
    const agyEntry = appended.find((entry) => entry.agentId === "agent-agy");
    expect(agyEntry).toMatchObject({
      agentId: "agent-agy",
      item: {
        id: `${turnUsageKind}:hook:paseo-agy-1`,
        kind: turnUsageKind,
        data: {
          state: "ready",
          inputTokens: 1000,
          cachedInputTokens: 700,
          cacheCreationInputTokens: 0,
          outputTokens: 90,
          modelCallCount: 1,
          toolCallCount: 0,
          source: { sessionId: agySession, turnIds: ["agy-step-1"], paseoTurnId: "paseo-agy-1" },
        },
      },
    });
    expect(appended.some((entry) => entry.agentId === "agent-trae")).toBe(false);

    tracker.dispose();
  });

  it("registers all turn RPCs and lifecycle hooks through registerTurnInsights", () => {
    const { server, handlers } = createFakeServer();
    const dispose = registerTurnInsights(server, { env: { CODEX_HOME: root } });
    expect(handlers.has(getTurnUsage.name)).toBe(true);
    expect(handlers.has(getTurnCost.name)).toBe(true);
    expect(handlers.has(getTurnResult.name)).toBe(true);
    expect(server.on).toHaveBeenCalledTimes(4);
    dispose();
  });

  it("excludes completed earlier turns via baseline and marks timed-out turns unavailable", async () => {
    const { server, emit } = createFakeServer();
    let clock = Date.parse("2026-12-24T14:00:00.000Z");
    const tracker = new HookTurnInsightsTracker(server, {
      env: { AGY_HOME: root },
      now: () => clock,
      retryMs: 15,
      timeoutMs: 30,
    });

    const agySession = "agy-alias-session";
    const logsDir = join(root, "brain", agySession, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, "transcript.jsonl"),
      row({
        step_index: 1,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-24T13:55:00Z",
        content: "earlier turn",
      }) +
        row({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-24T13:55:02Z",
          model: "gemini-2.5-pro",
          input_tokens: 999,
          cache_read_tokens: 0,
          output_tokens: 111,
          content: "earlier answer",
        }),
    );

    const appended: unknown[] = [];
    const paseo = {
      agents: {
        ref: vi.fn(() => ({
          refresh: vi.fn().mockResolvedValue({
            agent: {
              id: "agent-agy-alias",
              provider: "agy",
              cwd: "/repo",
              status: "idle",
              archivedAt: null,
              persistence: { provider: "agy", sessionId: agySession },
            },
          }),
          timeline: {
            append: vi.fn(async (item: unknown) => {
              appended.push(item);
              return { seq: appended.length, epoch: "e1" };
            }),
          },
        })),
      },
    } as unknown as PaseoApi;

    emit(
      "agent.turn_started",
      {
        agent: {
          id: "agent-agy-alias",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "agy",
          cwd: "/repo",
          title: null,
        },
        turnId: "paseo-agy-timeout",
      },
      paseo,
    );
    clock += 500;
    emit(
      "agent.turn_ended",
      {
        agent: {
          id: "agent-agy-alias",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "agy",
          cwd: "/repo",
          title: null,
        },
        turnId: "paseo-agy-timeout",
        outcome: { kind: "canceled", reason: "user" },
        timeline: [],
      },
      paseo,
    );
    clock += 100;
    await vi.waitFor(() => {
      expect(appended).toHaveLength(1);
    });
    expect(appended[0]).toMatchObject({
      id: `${turnUsageKind}:hook:paseo-agy-timeout`,
      data: {
        state: "unavailable",
        outcome: "canceled",
        inputTokens: null,
        outputTokens: null,
      },
    });
    tracker.dispose();
  });
});
