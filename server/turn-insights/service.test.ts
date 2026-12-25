import type { PaseoApi } from "@getpaseo/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelPriceCatalog } from "../model-pricing.js";
import { TurnInsightsService } from "./service.js";

const row = (value: unknown) => JSON.stringify(value) + "\n";

let root: string;
let service: TurnInsightsService;

const pricing = {
  getCatalog: async () =>
    new ModelPriceCatalog([
      {
        provider: "openai",
        id: "gpt-5.4",
        name: "GPT-5.4",
        canonical: "openai/gpt-5.4",
        cost: { input: 2, output: 8, cache_read: 0.5, cache_write: 2 },
      },
      {
        provider: "anthropic",
        id: "claude-sonnet-4-5-20250929",
        name: "Claude Sonnet 4.5",
        canonical: "anthropic/claude-sonnet-4-5-20250929",
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
      },
      {
        provider: "google",
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        canonical: "google/gemini-2.5-pro",
        cost: { input: 1.25, output: 10, cache_read: 0.3125 },
      },
    ]),
};

function mockPaseo(
  agent: Record<string, unknown>,
  timelineEntries: Array<{ turnId?: string; item?: { type: string; text?: string } }> = [],
) {
  const refresh = vi.fn().mockResolvedValue({ agent });
  const refetch = vi.fn().mockResolvedValue({ entries: timelineEntries });
  const ref = vi.fn().mockReturnValue({ refresh, timeline: { refetch } });
  return { paseo: { agents: { ref } } as unknown as PaseoApi, refresh, refetch };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "paseo-turn-insights-service-"));
  service = new TurnInsightsService({
    pricing,
    env: { CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, ANTIGRAVITY_HOME: root, TRAECLI_HOME: root },
  });
});

afterEach(async () => {
  service.dispose();
  await rm(root, { recursive: true, force: true });
});

describe("TurnInsightsService across providers", () => {
  it("serves usage, cost, and result for codex sessions", async () => {
    const sessionId = "codex-session-1";
    await mkdir(join(root, "sessions"), { recursive: true });
    await writeFile(
      join(root, "sessions", `rollout-${sessionId}.jsonl`),
      row({ type: "session_meta", payload: { id: sessionId } }) +
        row({
          timestamp: "2026-12-24T10:00:01.000Z",
          type: "token_usage_record",
          payload: {
            thread_id: sessionId,
            turn_id: "codex-turn-1",
            response_id: "resp-1",
            model: "gpt-5.4",
            usage: {
              input_tokens: 1_000_000,
              cached_input_tokens: 500_000,
              cache_write_input_tokens: 0,
              output_tokens: 100_000,
            },
          },
        }) +
        row({
          timestamp: "2026-12-24T10:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "task_complete",
            turn_id: "codex-turn-1",
            last_agent_message: "Codex 结果",
          },
        }),
    );
    const { paseo } = mockPaseo({
      provider: "codex",
      archivedAt: null,
      persistence: { provider: "codex", sessionId },
    });

    const usage = await service.getTurnUsage(paseo, {
      agentId: "agent-codex",
      source: { sessionId, turnIds: ["codex-turn-1"] },
    });
    expect(usage).toMatchObject({
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cachedInputTokens: 500_000,
    });
    expect(usage!.cost).toBeCloseTo(2.05, 6);

    const cost = await service.getTurnCost(paseo, {
      agentId: "agent-codex",
      timestamp: Date.parse("2026-12-24T10:00:02.000Z"),
      usage: {
        state: "ready",
        outcome: "completed",
        source: { sessionId, turnIds: ["codex-turn-1"] },
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cachedInputTokens: 500_000,
        cacheCreationInputTokens: 0,
      },
    });
    expect(cost.cost).toBeCloseTo(2.05, 6);

    await expect(
      service.getTurnResult(paseo, {
        agentId: "agent-codex",
        source: { sessionId, turnIds: ["codex-turn-1"] },
      }),
    ).resolves.toEqual({ text: "Codex 结果", turnId: "codex-turn-1" });
  });

  it("serves usage, cost, and result for claude sessions", async () => {
    const sessionId = "claude-session-1";
    await mkdir(join(root, "projects", "-repo"), { recursive: true });
    await writeFile(
      join(root, "projects", "-repo", `${sessionId}.jsonl`),
      row({
        type: "user",
        sessionId,
        promptId: "claude-turn-1",
        timestamp: "2026-12-24T11:00:00.000Z",
        message: { role: "user", content: "hello" },
      }) +
        row({
          type: "assistant",
          sessionId,
          timestamp: "2026-12-24T11:00:01.000Z",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-5-20250929",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 100_000,
              cache_creation_input_tokens: 200_000,
              cache_read_input_tokens: 700_000,
              output_tokens: 100_000,
            },
            content: [{ type: "text", text: "Claude 最终回答" }],
          },
        }),
    );
    const { paseo } = mockPaseo({
      provider: "claude",
      cwd: "/repo",
      archivedAt: null,
      persistence: { provider: "claude", sessionId },
    });

    const usage = await service.getTurnUsage(paseo, {
      agentId: "agent-claude",
      source: { sessionId, turnIds: ["claude-turn-1"] },
    });
    expect(usage!.cost).toBeCloseTo(2.76, 6);
    await expect(
      service.getTurnResult(paseo, {
        agentId: "agent-claude",
        source: { sessionId, turnIds: ["claude-turn-1"] },
      }),
    ).resolves.toEqual({ text: "Claude 最终回答", turnId: "claude-turn-1" });
  });

  it("uses Paseo timeline fallback when antigravity transcript content is truncated", async () => {
    const sessionId = "agy-session-1";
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
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-24T12:00:02Z",
          model: "gemini-2.5-pro",
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
          content: "截断版本...",
          truncated_fields: ["content"],
        }),
    );
    const { paseo } = mockPaseo(
      {
        provider: "antigravity",
        archivedAt: null,
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId } })}`,
        },
      },
      [
        {
          turnId: "paseo-turn-99",
          item: { type: "assistant_message", text: "来自 Paseo 时间线的完整未截断回答" },
        },
      ],
    );

    await expect(
      service.getTurnResult(paseo, {
        agentId: "agent-agy",
        source: { sessionId, turnIds: ["agy-step-1"], paseoTurnId: "paseo-turn-99" },
      }),
    ).resolves.toEqual({
      text: "来自 Paseo 时间线的完整未截断回答",
      turnId: "agy-step-1",
    });
  });

  it("rejects mismatched session IDs and unsupported providers", async () => {
    const { paseo } = mockPaseo({
      provider: "opencode",
      archivedAt: null,
      persistence: { provider: "opencode", sessionId: "other-session" },
    });
    await expect(
      service.getTurnResult(paseo, {
        agentId: "agent-other",
        source: { sessionId: "other-session", turnIds: ["t1"] },
      }),
    ).rejects.toThrow("当前代理的最终回答不可读取");
  });
});
