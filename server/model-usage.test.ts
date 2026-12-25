import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageForModel } from "../client/model-usage.js";
import { modelUsageSnapshotSchema } from "../shared/model-usage.js";
import { createSessionTitleFilter, type SessionTitleFilter } from "../shared/session-filter.js";
import { sessionUsageDetailsSnapshotSchema } from "../shared/session-usage-details.js";
import { TraeModelUsage, usagePeriods } from "./model-usage.js";
import { testPricing } from "./fixtures/model-prices.js";
import { ModelPriceCatalog } from "./model-pricing.js";

let directory: string;
let now: number;
let service: TraeModelUsage;

beforeEach(async () => {
  vi.stubEnv("TZ", "Asia/Shanghai");
  directory = await mkdtemp(join(tmpdir(), "trae-model-usage-"));
  await mkdir(join(directory, "sessions"));
  await mkdir(join(directory, "archived_sessions"));
  now = Date.parse("2026-10-28T12:00:00+08:00");
  service = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now, intervalMs: 0 });
});

afterEach(async () => {
  service.dispose();
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const at = (time: string, type: string, payload: unknown) =>
  JSON.stringify({ timestamp: time, type, payload }) + "\n";
const meta = (id = "session-1", metadata: Record<string, unknown> = {}) =>
  at("2026-10-25T12:00:00+08:00", "session_meta", { id, ...metadata });
const context = (model: string, cwd?: string, turnId?: string) =>
  at("2026-10-25T12:00:00+08:00", "turn_context", { model, cwd, turn_id: turnId });
const tokenValues = (input: number, output: number, cached: number | null = input - 1) => ({
  input_tokens: input,
  output_tokens: output,
  total_tokens: input + output,
  ...(cached === null ? {} : { cached_input_tokens: cached }),
  reasoning_output_tokens: output - 1,
});

function request(
  time: string,
  input: number,
  output: number,
  totalInput: number,
  totalOutput: number,
  options: {
    id?: string;
    model?: string;
    thread?: string;
    turn?: string;
    cached?: number | null;
  } = {},
) {
  const usage = tokenValues(input, output, options.cached);
  const total = tokenValues(totalInput, totalOutput);
  return (
    at(time, "token_usage_record", {
      thread_id: options.thread ?? "session-1",
      turn_id: options.turn ?? "turn-1",
      response_id: options.id ?? "resp_3",
      usage,
      thread_token_usage: total,
    }) +
    at(time, "event_msg", {
      type: "token_count",
      info: { total_token_usage: total, last_token_usage: usage },
      context: { model: options.model ?? "Fixture-Model-B" },
    })
  );
}

async function save(name: string, contents: string) {
  const path = join(directory, name);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, contents);
  await utimes(path, new Date(now), new Date(now));
  return path;
}

describe("local model usage", () => {
  it("prices DeepSeek daily and weekly usage without a separate cache-creation counter", async () => {
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      intervalMs: 0,
      pricing: testPricing,
    });
    await save(
      "sessions/deepseek.jsonl",
      meta() +
        context("deepseek-flash") +
        request("2026-10-27T12:00:00+08:00", 100_000, 10_000, 100_000, 10_000, {
          model: "deepseek-flash",
          cached: 80_000,
        }) +
        request("2026-10-28T10:00:00+08:00", 200_000, 20_000, 300_000, 30_000, {
          model: "deepseek-flash__max",
          cached: 160_000,
        }),
    );
    const result = await service.getStatus();
    expect(result.refreshError).toBeNull();
    expect(result.snapshot!.models).toHaveLength(1);
    const usage = result.snapshot!.models[0];
    expect(usage).toMatchObject({
      model: "deepseek-flash",
      todayTokens: 220_000,
      weekTokens: 330_000,
    });
    expect(usage.todayCost).toBeCloseTo(0.01848, 8);
    expect(usage.weekCost).toBeCloseTo(0.02772, 8);
  });
  it("sums request costs across day/week boundaries before and after price refreshes", async () => {
    service.dispose();
    const pricing = { getCatalog: vi.fn(testPricing.getCatalog) };
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      intervalMs: 0,
      pricing,
    });
    const priced = (time: string, response: string) =>
      at(time, "token_usage_record", {
        thread_id: "session-1",
        response_id: response,
        turn_id: "turn-1",
        usage: { ...tokenValues(200_000, 10_000, 100_000), cache_creation_input_tokens: 0 },
        thread_token_usage: tokenValues(200_000, 10_000),
      });
    const history =
      meta() +
      context("fixture-model-a__max") +
      priced("2026-10-27T12:00:00+08:00", "yesterday") +
      priced("2026-10-28T10:00:00+08:00", "today-1") +
      priced("2026-10-28T11:00:00+08:00", "today-2");
    await save("sessions/priced.jsonl", history);
    await save("archived_sessions/copy.jsonl", history);
    const result = (await service.getStatus()).snapshot!.models[0];
    expect(result.todayTokens).toBe(420_000);
    expect(result.weekTokens).toBe(630_000);
    expect(result.todayCost).toBeCloseTo(0.62);
    expect(result.weekCost).toBeCloseTo(0.93);
    // Reprice existing records even without a file append when the catalog changes.
    const changed = new ModelPriceCatalog();
    vi.spyOn(changed, "cost").mockReturnValue(1);
    pricing.getCatalog.mockResolvedValueOnce(changed);
    expect((await service.getStatus()).snapshot!.models[0]).toMatchObject({
      todayCost: 2,
      weekCost: 3,
    });
    await save(
      "sessions/priced.jsonl",
      history + context("unknown") + priced("2026-10-28T11:30:00+08:00", "unknown"),
    );
    const unknown = (await service.getStatus()).snapshot!.models.find(
      (row) => row.model === "unknown",
    )!;
    expect(unknown.todayTokens).toBe(210_000);
    expect(unknown.todayCost).toBeNull();
  });
  it("does not reassign the previous request when switching models re-emits its cumulative usage", async () => {
    const path = await save(
      "sessions/model-switch.jsonl",
      meta() +
        context("Fixture-Model-B") +
        request("2026-10-28T09:00:00+08:00", 181000, 923, 181000, 923),
    );
    await service.getStatus();
    await appendFile(
      path,
      at("2026-10-28T10:00:00+08:00", "event_msg", {
        type: "token_count",
        info: { total_token_usage: tokenValues(181000, 923) },
        context: { model: "Fixture-Model-A" },
      }) +
        context("Fixture-Model-A") +
        request("2026-10-28T10:01:00+08:00", 200, 20, 181200, 943, { model: "Fixture-Model-A" }),
    );
    await utimes(path, new Date(now), new Date(now));
    expect((await service.getStatus()).snapshot?.models).toEqual([
      {
        model: "fixture-model-b",
        todayTokens: 181923,
        weekTokens: 181923,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 180999,
        weekCachedTokens: 180999,
      },
      {
        model: "fixture-model-a",
        todayTokens: 220,
        weekTokens: 220,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 199,
        weekCachedTokens: 199,
      },
    ]);
    const fresh = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now });
    try {
      expect((await fresh.getStatus()).snapshot?.models).toEqual(
        (await service.getStatus()).snapshot?.models,
      );
    } finally {
      fresh.dispose();
    }
  });

  it("counts input plus output, including caches, across day/week boundaries and model switches", async () => {
    await save(
      "sessions/old-session.jsonl",
      meta() +
        context("fixture-model-b__max") +
        request("2026-10-25T23:59:59+08:00", 1000, 100, 1000, 100) +
        request("2026-10-26T00:00:00+08:00", 200, 20, 1200, 120) +
        request("2026-10-27T23:59:59+08:00", 300, 30, 1500, 150) +
        request("2026-10-28T00:00:00+08:00", 400, 40, 1900, 190) +
        context("Fixture-Model-A") +
        request("2026-10-28T09:00:00+08:00", 500, 50, 2400, 240, { model: "Fixture-Model-A" }),
    );
    const result = await service.getStatus();
    expect(result.refreshError).toBeNull();
    expect(modelUsageSnapshotSchema.parse(result.snapshot).models).toEqual([
      {
        model: "fixture-model-b",
        todayTokens: 440,
        weekTokens: 990,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 399,
        weekCachedTokens: 897,
      },
      {
        model: "fixture-model-a",
        todayTokens: 550,
        weekTokens: 550,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 499,
        weekCachedTokens: 499,
      },
    ]);
    expect(result.snapshot).toMatchObject({
      todayStart: Date.parse("2026-10-28T00:00:00+08:00"),
      weekStart: Date.parse("2026-10-26T00:00:00+08:00"),
      timeZone: "Asia/Shanghai",
    });
  });

  it("deduplicates archive copies, excludes inherited fork usage and counts child requests", async () => {
    const history =
      meta() + context("Fixture-Model-B") + request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10);
    await save("sessions/original.jsonl", history);
    await save("archived_sessions/copy.jsonl", history);
    await save(
      "sessions/child.jsonl",
      meta("child") +
        context("Fixture-Model-B") +
        request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10) +
        request("2026-10-28T11:00:00+08:00", 200, 20, 300, 30, { thread: "child" }),
    );
    expect((await service.getStatus()).snapshot?.models).toEqual([
      {
        model: "fixture-model-b",
        todayTokens: 330,
        weekTokens: 330,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 298,
        weekCachedTokens: 298,
      },
    ]);
  });

  it("reads appended records once, waits for complete lines and detects rewritten logs", async () => {
    const path = await save(
      "sessions/incremental.jsonl",
      meta() + context("Fixture-Model-B") + request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10),
    );
    expect((await service.getStatus()).snapshot?.models[0].todayTokens).toBe(110);
    const next = request("2026-10-28T10:00:00+08:00", 200, 20, 300, 30);
    await appendFile(path, next.slice(0, 100));
    await utimes(path, new Date(now), new Date(now));
    expect((await service.getStatus()).snapshot?.models[0].todayTokens).toBe(110);
    await appendFile(path, next.slice(100));
    await utimes(path, new Date(now + 1), new Date(now + 1));
    expect((await service.getStatus()).snapshot?.models[0].todayTokens).toBe(330);
    expect((await service.getStatus()).snapshot?.models[0].todayTokens).toBe(330);
    expect((await service.getStatus()).snapshot?.models[0].todayCachedTokens).toBe(298);
    await save(
      "sessions/incremental.jsonl",
      meta() +
        context("Fixture-Model-A") +
        request("2026-10-28T10:00:00+08:00", 900, 90, 900, 90, { model: "Fixture-Model-A" }),
    );
    expect((await service.getStatus()).snapshot?.models).toEqual([
      {
        model: "fixture-model-a",
        todayTokens: 990,
        weekTokens: 990,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 899,
        weekCachedTokens: 899,
      },
    ]);
    await rename(path, join(directory, "archived_sessions", "moved.jsonl"));
    expect((await service.getStatus()).snapshot?.models[0].todayTokens).toBe(990);
    await rm(join(directory, "archived_sessions", "moved.jsonl"));
    expect((await service.getStatus()).snapshot?.models).toEqual([]);
  });

  it("uses cumulative deltas for legacy records without double counting status updates", async () => {
    const count = (time: string, input: number, output: number) =>
      at(time, "event_msg", {
        type: "token_count",
        info: { total_token_usage: tokenValues(input, output) },
      });
    await save(
      "sessions/legacy.jsonl",
      meta() +
        context("Fixture-Model-B") +
        count("2026-10-25T23:00:00+08:00", 1000, 100) +
        count("2026-10-27T23:00:00+08:00", 1200, 120) +
        count("2026-10-28T09:00:00+08:00", 1500, 150) +
        count("2026-10-28T09:30:00+08:00", 1500, 150) +
        at("2026-10-28T10:00:00+08:00", "event_msg", { type: "token_count", info: null }),
    );
    expect((await service.getStatus()).snapshot?.models).toEqual([
      {
        model: "fixture-model-b",
        todayTokens: 330,
        weekTokens: 550,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 300,
        weekCachedTokens: 500,
      },
    ]);
  });

  it("keeps missing cache data unknown for only the affected period", async () => {
    await save(
      "sessions/missing-cache.jsonl",
      meta() +
        context("Fixture-Model-B") +
        request("2026-10-27T10:00:00+08:00", 100, 10, 100, 10, { cached: null }) +
        request("2026-10-28T10:00:00+08:00", 200, 20, 300, 30, { cached: 0 }),
    );
    const result = await service.getStatus();
    expect(result.refreshError).toBeNull();
    expect(result.snapshot?.models).toEqual([
      {
        model: "fixture-model-b",
        todayTokens: 220,
        weekTokens: 330,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 0,
        weekCachedTokens: null,
      },
    ]);
  });

  it("does not infer legacy cached deltas from an unknown baseline", async () => {
    const count = (time: string, input: number, output: number, cached: number | null) =>
      at(time, "event_msg", {
        type: "token_count",
        info: { total_token_usage: tokenValues(input, output, cached) },
      });
    await save(
      "sessions/legacy-missing-cache.jsonl",
      meta() +
        context("Fixture-Model-B") +
        count("2026-10-27T10:00:00+08:00", 100, 10, null) +
        count("2026-10-28T10:00:00+08:00", 200, 20, 150),
    );
    expect((await service.getStatus()).snapshot?.models[0]).toEqual({
      model: "fixture-model-b",
      todayTokens: 110,
      weekTokens: 220,
      todayCost: null,
      weekCost: null,
      todayCachedTokens: null,
      weekCachedTokens: null,
    });
  });

  it.each([-1, 101, 1.5])("rejects invalid cached token counts: %s", async (cached) => {
    await save(
      "sessions/invalid-cache.jsonl",
      meta() +
        context("Fixture-Model-B") +
        request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10, { cached }),
    );
    expect(await service.getStatus()).toMatchObject({
      snapshot: null,
      refreshError: expect.any(String),
    });
  });

  it("retains a last good snapshot on invalid usage and clears it after the day changes", async () => {
    const good =
      meta() + context("Fixture-Model-B") + request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10);
    await save("sessions/invalid.jsonl", good);
    const result = await service.getStatus();
    await save(
      "sessions/invalid.jsonl",
      good + at("2026-10-28T11:00:00+08:00", "token_usage_record", { usage: { input_tokens: -1 } }),
    );
    expect(await service.getStatus()).toMatchObject({
      snapshot: result.snapshot,
      refreshError: expect.any(String),
    });
    now = Date.parse("2026-10-29T12:00:00+08:00");
    expect(await service.getStatus()).toMatchObject({
      snapshot: null,
      refreshError: expect.any(String),
    });
    await save("sessions/invalid.jsonl", good);
    expect((await service.getStatus()).snapshot?.models[0]).toEqual({
      model: "fixture-model-b",
      todayTokens: 0,
      weekTokens: 110,
      todayCost: 0,
      weekCost: null,
      todayCachedTokens: 0,
      weekCachedTokens: 99,
    });
  });

  it("expires cached totals at midnight and Monday even inside the refresh interval", async () => {
    service.dispose();
    service = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now });
    now = Date.parse("2026-11-01T23:59:59+08:00");
    await save(
      "sessions/sunday.jsonl",
      meta() + context("Fixture-Model-B") + request("2026-11-01T23:59:00+08:00", 100, 10, 100, 10),
    );
    const first = service.getStatus();
    expect(service.getStatus()).toBe(first);
    expect((await first).snapshot?.models[0].todayTokens).toBe(110);
    now += 2000;
    expect((await service.getStatus()).snapshot).toMatchObject({
      models: [],
      todayStart: Date.parse("2026-11-02T00:00:00+08:00"),
      weekStart: Date.parse("2026-11-02T00:00:00+08:00"),
    });
  });

  it("reports unavailable data instead of zero when records cannot be attributed or the home is missing", async () => {
    await save(
      "sessions/no-model.jsonl",
      meta() +
        at("2026-10-28T10:00:00+08:00", "token_usage_record", {
          usage: tokenValues(100, 10),
          thread_token_usage: tokenValues(100, 10),
        }),
    );
    expect(await service.getStatus()).toMatchObject({
      snapshot: null,
      refreshError: expect.any(String),
    });
    await rm(directory, { recursive: true });
    expect(await service.getStatus()).toMatchObject({
      snapshot: null,
      refreshError: expect.any(String),
    });
  });

  it("respects TRAE_HOME, excludes artifacts and shows zero only for models absent from a successful scan", async () => {
    await save(
      "cli/sessions/session.jsonl",
      meta() +
        context("fixture-model-b__max") +
        request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10),
    );
    await save("cli/sessions/session.artifacts/secret.jsonl", "{invalid json}\n");
    const custom = new TraeModelUsage({ env: { TRAE_HOME: directory }, now: () => now });
    try {
      const snapshot = modelUsageSnapshotSchema.parse((await custom.getStatus()).snapshot);
      expect(
        usageForModel(snapshot, { id: "fixture-model-b__max", name: "Fixture-Model-B" }),
      ).toEqual({
        todayTokens: 110,
        weekTokens: 110,
        todayCost: null,
        weekCost: null,
        todayCachedTokens: 99,
        weekCachedTokens: 99,
      });
      expect(usageForModel(snapshot, { id: "unused", name: "Unused" })).toEqual({
        todayTokens: 0,
        weekTokens: 0,
        todayCost: 0,
        weekCost: 0,
        todayCachedTokens: 0,
        weekCachedTokens: 0,
      });
      expect(
        await readFile(join(directory, "cli/sessions/session.artifacts/secret.jsonl"), "utf8"),
      ).toBe("{invalid json}\n");
    } finally {
      custom.dispose();
    }
  });

  it("uses calendar boundaries across daylight saving time", () => {
    vi.stubEnv("TZ", "America/New_York");
    const periods = usagePeriods(Date.parse("2026-11-01T18:00:00-05:00"));
    expect(periods).toEqual({
      todayStart: Date.parse("2026-11-01T00:00:00-04:00"),
      yesterdayStart: Date.parse("2026-10-31T00:00:00-04:00"),
      weekStart: Date.parse("2026-10-26T00:00:00-04:00"),
      timeZone: "America/New_York",
    });
  });

  it("keeps model usage totals unfiltered even when session details filter excludes sessions", async () => {
    now = Date.parse("2026-11-02T00:30:00+08:00");
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      intervalMs: 0,
      pricing: testPricing,
      readSessionFilter: async () => createSessionTitleFilter({ include: "", exclude: ".*" }),
    });
    const priced = (time: string, id: string, thread: string) =>
      at(time, "token_usage_record", {
        thread_id: thread,
        response_id: id,
        turn_id: "turn-1",
        usage: { ...tokenValues(200_000, 10_000, 100_000), cache_creation_input_tokens: 0 },
        thread_token_usage: tokenValues(200_000, 10_000),
      });
    await save(
      "sessions/filtered.jsonl",
      meta("filtered", { title: "[Auto] 通知助手" }) +
        context("fixture-model-a__max") +
        priced("2026-11-01T12:00:00+08:00", "sunday-event", "filtered") +
        priced("2026-11-02T00:15:00+08:00", "monday-today", "filtered"),
    );
    const status = await service.getStatus();
    expect(status.refreshError).toBeNull();
    expect(status.snapshot!.models[0].todayTokens).toBe(210_000);
    expect(status.snapshot!.models[0].todayCost).toBeCloseTo(0.31, 6);
    // Session details still respects the filter, while getStatus() remains unfiltered.
    expect((await service.getDetails()).snapshot!.sessions).toEqual([]);
  });
});

describe("session usage details", () => {
  it("filters enriched titles on every cached request while retaining all sessions and model usage", async () => {
    const titles = {
      read: vi.fn().mockResolvedValue(
        new Map([
          ["hidden", "Secret"],
          ["visible", "Public"],
        ]),
      ),
    };
    let values = { include: "Public", exclude: "" };
    const readSessionFilter = vi.fn(async () => createSessionTitleFilter(values));
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      titles,
      readSessionFilter,
    });
    for (const [id, title, input] of [
      ["hidden", "Public", 100],
      ["visible", "Secret", 200],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop
      await save(
        `sessions/${id}.jsonl`,
        meta(id, { title, cwd: "/Public" }) +
          context("Fixture-Model-B") +
          request("2026-10-28T10:00:00+08:00", input, input / 10, input, input / 10, {
            thread: id,
          }),
      );
    }
    const status = await service.getStatus();
    expect(status.snapshot!.models[0].todayTokens).toBe(330);
    expect(titles.read).not.toHaveBeenCalled();
    expect(readSessionFilter).not.toHaveBeenCalled();
    const first = await service.getDetails();
    expect(first.snapshot!.sessions).toMatchObject([{ sessionId: "visible", title: "Public" }]);
    values = { include: "Public", exclude: "Public" };
    expect((await service.getDetails()).snapshot!.sessions).toEqual([]);
    values = { include: "", exclude: "" };
    const restored = await service.getDetails();
    expect(restored.snapshot!.sessions.map((row) => row.sessionId).toSorted()).toEqual([
      "hidden",
      "visible",
    ]);
    expect(restored.snapshot!.refreshedAt).toBe(first.snapshot!.refreshedAt);
    expect(first.snapshot!.sessions).toHaveLength(1);
    expect(titles.read).toHaveBeenCalledOnce();
    expect(readSessionFilter).toHaveBeenCalledTimes(3);
    expect((await service.getStatus()).snapshot).toBe(status.snapshot);
  });

  it("reads the latest rules after a shared in-flight native title query completes", async () => {
    let release!: (titles: Map<string, string>) => void;
    const titles = {
      read: vi.fn(
        () =>
          new Promise<Map<string, string>>((resolve) => {
            release = resolve;
          }),
      ),
    };
    let include = "^Before$";
    const readSessionFilter = vi.fn(async () => createSessionTitleFilter({ include, exclude: "" }));
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      titles,
      readSessionFilter,
    });
    await save(
      "sessions/in-flight-filter.jsonl",
      meta("session-1", { title: "Before" }) +
        context("Fixture-Model-B") +
        request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10),
    );
    const first = service.getDetails();
    const second = service.getDetails();
    await vi.waitFor(() => expect(titles.read).toHaveBeenCalledOnce());
    expect(readSessionFilter).not.toHaveBeenCalled();
    include = "^After$";
    release(new Map([["session-1", "After"]]));
    for (const result of await Promise.all([first, second])) {
      expect(result).toMatchObject({
        snapshot: { sessions: [{ title: "After", todayTokens: 110 }] },
        refreshError: null,
      });
    }
    expect(titles.read).toHaveBeenCalledOnce();
    expect(readSessionFilter).toHaveBeenCalledTimes(2);
  });

  it("filters cached fallback titles without losing the title refresh error or hidden rows", async () => {
    const titles = { read: vi.fn().mockRejectedValue(new Error("private title failure")) };
    let exclude = "";
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      titles,
      readSessionFilter: async () => createSessionTitleFilter({ include: "^Fallback$", exclude }),
    });
    await save(
      "sessions/filtered-title-failure.jsonl",
      meta("session-1", { agent_nickname: "Fallback" }) +
        context("Fixture-Model-B") +
        request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10),
    );
    const first = await service.getDetails();
    expect(first).toMatchObject({
      snapshot: { sessions: [{ title: "Fallback", todayTokens: 110 }] },
      refreshError: expect.stringMatching(/主题读取失败/),
    });
    exclude = "Fallback";
    expect(await service.getDetails()).toMatchObject({
      snapshot: { sessions: [] },
      refreshError: first.refreshError,
    });
    exclude = "";
    expect(await service.getDetails()).toEqual(first);
    expect(titles.read).toHaveBeenCalledOnce();
    expect((await service.getStatus()).refreshError).toBeNull();
  });

  it("applies current rules to a complete old snapshot on scan failure", async () => {
    let values = { include: "", exclude: "Good title" };
    const titles = { read: vi.fn().mockResolvedValue(new Map([["session-1", "Good title"]])) };
    const readSessionFilter = vi.fn(async () => createSessionTitleFilter(values));
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      intervalMs: 0,
      titles,
      readSessionFilter,
    });
    const good =
      meta() + context("Fixture-Model-B") + request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10);
    await save("sessions/filtered-scan-failure.jsonl", good);
    expect((await service.getDetails()).snapshot!.sessions).toEqual([]);
    await save(
      "sessions/filtered-scan-failure.jsonl",
      good + at("2026-10-28T11:00:00+08:00", "token_usage_record", { usage: { input_tokens: -1 } }),
    );
    values = { include: "", exclude: "" };
    const fallback = await service.getDetails();
    expect(fallback).toMatchObject({
      snapshot: { sessions: [{ title: "Good title", todayTokens: 110 }] },
      refreshError: expect.stringMatching(/用量读取失败/),
    });
    values = { include: "No match", exclude: "" };
    expect(await service.getDetails()).toMatchObject({
      snapshot: { sessions: [] },
      refreshError: fallback.refreshError,
    });
    expect(titles.read).toHaveBeenCalledOnce();
    expect(readSessionFilter).toHaveBeenCalledTimes(3);
    now += 24 * 60 * 60 * 1000;
    expect(await service.getDetails()).toMatchObject({
      snapshot: null,
      refreshError: fallback.refreshError,
    });
  });

  it("matches parent and child titles independently without changing their relationships or totals", async () => {
    let values = { include: "^(Parent|Child)$", exclude: "Parent" };
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      readSessionFilter: async () => createSessionTitleFilter(values),
    });
    await save(
      "sessions/filter-parent.jsonl",
      meta("parent", { title: "Parent" }) +
        context("Fixture-Model-B") +
        request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10, { thread: "parent" }),
    );
    await save(
      "sessions/filter-child.jsonl",
      meta("child", {
        title: "Child",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
      }) +
        context("Fixture-Model-B") +
        request("2026-10-28T11:00:00+08:00", 200, 20, 200, 20, { thread: "child" }),
    );
    expect((await service.getDetails()).snapshot!.sessions).toMatchObject([
      {
        sessionId: "child",
        title: "Child",
        parentSessionId: "parent",
        isSubagent: true,
        todayTokens: 220,
      },
    ]);
    values = { include: "^Parent$", exclude: "" };
    expect((await service.getDetails()).snapshot!.sessions).toMatchObject([
      {
        sessionId: "parent",
        title: "Parent",
        parentSessionId: null,
        isSubagent: false,
        todayTokens: 110,
      },
    ]);
    expect((await service.getStatus()).snapshot!.models[0].todayTokens).toBe(330);
  });

  it("returns the closed-service error when disposed during an in-flight settings read", async () => {
    let release!: (filter: SessionTitleFilter) => void;
    const readSessionFilter = vi.fn(
      () =>
        new Promise<SessionTitleFilter>((resolve) => {
          release = resolve;
        }),
    );
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      readSessionFilter,
    });
    await save(
      "sessions/disposed-filter.jsonl",
      meta() + context("Fixture-Model-B") + request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10),
    );
    const pending = service.getDetails();
    await vi.waitFor(() => expect(readSessionFilter).toHaveBeenCalledOnce());
    service.dispose();
    release(createSessionTitleFilter({ include: "", exclude: "" }));
    expect(await pending).toMatchObject({
      snapshot: null,
      refreshError: expect.stringMatching(/已关闭/),
    });
    expect(await service.getDetails()).toMatchObject({
      snapshot: null,
      refreshError: expect.stringMatching(/已关闭/),
    });
    expect(readSessionFilter).toHaveBeenCalledOnce();
  });

  it("keeps per-model response counts and chronological ranges separate across periods and archive copies", async () => {
    now = Date.parse("2026-11-02T12:00:00+08:00");
    const history =
      meta("session-1", { cwd: "/repo/a" }) +
      context("Fixture-Model-B", "/repo/a", "turn-1") +
      request("2026-11-01T23:59:59+08:00", 100, 10, 100, 10, { id: "yesterday" }) +
      request("2026-11-02T11:00:00+08:00", 100, 10, 200, 20, { id: "later" }) +
      request("2026-11-02T09:00:00+08:00", 100, 10, 300, 30, { id: "delayed" }) +
      context("Fixture-Model-A", "/repo/a", "turn-2") +
      request("2026-11-02T10:00:00+08:00", 200, 20, 500, 50, {
        id: "model-a",
        turn: "turn-2",
        model: "Fixture-Model-A",
      }) +
      context("Fixture-Model-B", "/repo/b", "turn-3") +
      request("2026-11-02T11:30:00+08:00", 100, 10, 600, 60, { id: "moved", turn: "turn-3" });
    await save("sessions/response-ranges.jsonl", history);
    await save("archived_sessions/response-ranges-copy.jsonl", history);
    const result = await service.getDetails();
    expect(result.refreshError).toBeNull();
    const sessions = result.snapshot!.sessions;
    expect(sessions).toHaveLength(3);
    const modelB = sessions.find(
      (row) => row.model === "fixture-model-b" && row.cwd === "/repo/a",
    )!;
    expect(modelB.responses).toEqual({
      today: {
        count: 2,
        firstAt: Date.parse("2026-11-02T09:00:00+08:00"),
        lastAt: Date.parse("2026-11-02T11:00:00+08:00"),
      },
      yesterday: {
        count: 1,
        firstAt: Date.parse("2026-11-01T23:59:59+08:00"),
        lastAt: Date.parse("2026-11-01T23:59:59+08:00"),
      },
      week: {
        count: 2,
        firstAt: Date.parse("2026-11-02T09:00:00+08:00"),
        lastAt: Date.parse("2026-11-02T11:00:00+08:00"),
      },
    });
    for (const row of sessions.filter((session) => session !== modelB)) {
      expect(row.responses.today.count).toBe(1);
      expect(row.responses.today.firstAt).toBe(row.responses.today.lastAt);
      expect(row.responses.yesterday).toEqual({ count: 0, firstAt: null, lastAt: null });
    }
    expect(sessions.reduce((sum, row) => sum + row.responses.week.count, 0)).toBe(4);
  });

  it.each([
    { source: "cli", parentSessionId: null },
    {
      source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
      parentSessionId: "parent",
    },
    {
      source: { subagent: { review: { parent_thread_id: "parent" } } },
      parentSessionId: null,
    },
  ])(
    "groups by native session, normalized model and request directory, merging a return to the same directory: %j",
    async ({ source, parentSessionId }) => {
      await save(
        "sessions/multiple-models.jsonl",
        meta("session-1", { cwd: "/repo/a", title: "实现用量明细", source }) +
          context("Fixture-Model-B__max", "/repo/a", "turn-1") +
          request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10) +
          context("Fixture-Model-A", "/repo/a", "turn-2") +
          request("2026-10-28T09:01:00+08:00", 200, 20, 300, 30, {
            turn: "turn-2",
            model: "Fixture-Model-A",
          }) +
          context("Fixture-Model-B", "/repo/b", "turn-3") +
          request("2026-10-28T09:02:00+08:00", 300, 30, 600, 60, { turn: "turn-3" }) +
          context("Fixture-Model-B__max", "/repo/a", "turn-4") +
          request("2026-10-28T09:03:00+08:00", 400, 40, 1000, 100, { turn: "turn-4" }),
      );
      await save(
        "sessions/another-session.jsonl",
        meta("session-2", { cwd: "/repo/a" }) +
          context("Fixture-Model-B__max") +
          request("2026-10-28T10:00:00+08:00", 500, 50, 500, 50, { thread: "session-2" }),
      );
      const result = await service.getDetails();
      expect(result.refreshError).toBeNull();
      const snapshot = sessionUsageDetailsSnapshotSchema.parse(result.snapshot);
      expect(snapshot.sessions).toHaveLength(4);
      expect(snapshot.sessions).toEqual(
        expect.arrayContaining([
          {
            sessionId: "session-1",
            parentSessionId,
            title: "实现用量明细",
            model: "fixture-model-b",
            cwd: "/repo/a",
            isSubagent: parentSessionId !== null,
            todayTokens: 550,
            yesterdayTokens: 0,
            weekTokens: 550,
            responses: {
              today: {
                count: 2,
                firstAt: Date.parse("2026-10-28T09:00:00+08:00"),
                lastAt: Date.parse("2026-10-28T09:03:00+08:00"),
              },
              yesterday: { count: 0, firstAt: null, lastAt: null },
              week: {
                count: 2,
                firstAt: Date.parse("2026-10-28T09:00:00+08:00"),
                lastAt: Date.parse("2026-10-28T09:03:00+08:00"),
              },
            },
          },
          expect.objectContaining({
            sessionId: "session-1",
            parentSessionId,
            model: "fixture-model-a",
            cwd: "/repo/a",
            todayTokens: 220,
          }),
          expect.objectContaining({
            sessionId: "session-1",
            parentSessionId,
            model: "fixture-model-b",
            cwd: "/repo/b",
            todayTokens: 330,
          }),
          expect.objectContaining({
            sessionId: "session-2",
            parentSessionId: null,
            title: null,
            model: "fixture-model-b",
            cwd: "/repo/a",
            todayTokens: 550,
          }),
        ]),
      );
      const { parentSessionId: firstParentId, ...withoutParentId } = snapshot.sessions.find(
        (session) => session.sessionId === "session-1",
      )!;
      expect(firstParentId).toBe(parentSessionId);
      expect(
        sessionUsageDetailsSnapshotSchema.safeParse({ ...snapshot, sessions: [withoutParentId] })
          .success,
      ).toBe(false);
      const status = (await service.getStatus()).snapshot!;
      expect(status).not.toHaveProperty("yesterdayStart");
      for (const model of status.models) {
        const rows = snapshot.sessions.filter((row) => row.model === model.model);
        expect(rows.reduce((sum, row) => sum + row.todayTokens, 0)).toBe(model.todayTokens);
        expect(rows.reduce((sum, row) => sum + row.weekTokens, 0)).toBe(model.weekTokens);
      }
    },
  );

  it("identifies spawned subagents, excludes inherited usage and deduplicates live and archive copies", async () => {
    const parent =
      meta("parent", { cwd: "/repo", agent_nickname: "主会话" }) +
      context("Fixture-Model-B") +
      request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10, { thread: "parent" });
    const child =
      meta("child", {
        cwd: "/repo/child",
        agent_nickname: "Reviewer",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
      }) +
      context("Fixture-Model-B") +
      request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10, { thread: "parent" }) +
      request("2026-10-28T10:00:00+08:00", 200, 20, 300, 30, { thread: "child" });
    await save("sessions/parent.jsonl", parent);
    await save("archived_sessions/parent-copy.jsonl", parent);
    const childPath = await save("sessions/child.jsonl", child);
    await save("archived_sessions/child-copy.jsonl", child);
    const snapshot = (await service.getDetails()).snapshot!;
    expect(snapshot.sessions).toHaveLength(2);
    expect(snapshot.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: "parent",
          parentSessionId: null,
          title: "主会话",
          isSubagent: false,
          cwd: "/repo",
          todayTokens: 110,
        }),
        expect.objectContaining({
          sessionId: "child",
          parentSessionId: "parent",
          title: "Reviewer",
          isSubagent: true,
          cwd: "/repo/child",
          todayTokens: 220,
        }),
      ]),
    );
    expect((await service.getStatus()).snapshot!.models[0].todayTokens).toBe(330);
    await rename(childPath, join(directory, "archived_sessions", "child-moved.jsonl"));
    const moved = (await service.getDetails()).snapshot!.sessions;
    expect(moved).toHaveLength(snapshot.sessions.length);
    expect(moved).toEqual(expect.arrayContaining(snapshot.sessions));
  });

  it("keeps delayed usage in its original turn directory while preserving pending model correction", async () => {
    const path = await save(
      "sessions/delayed.jsonl",
      meta("session-1", {
        cwd: "/repo/baseline",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
      }) + context("Fixture-Model-B", "/repo/original", "turn-1"),
    );
    expect((await service.getDetails()).snapshot!.sessions).toEqual([]);
    await appendFile(
      path,
      context("Fixture-Model-A", "/repo/current", "turn-2") +
        request("2026-10-28T10:00:00+08:00", 200, 20, 200, 20, {
          turn: "turn-2",
          model: "Fixture-Model-A",
        }) +
        request("2026-10-28T09:00:00+08:00", 100, 10, 300, 30),
    );
    await utimes(path, new Date(now), new Date(now));
    const snapshot = (await service.getDetails()).snapshot!;
    expect(snapshot.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          parentSessionId: "parent",
          isSubagent: true,
          model: "fixture-model-b",
          cwd: "/repo/original",
          todayTokens: 110,
        }),
        expect.objectContaining({
          parentSessionId: "parent",
          isSubagent: true,
          model: "fixture-model-a",
          cwd: "/repo/current",
          todayTokens: 220,
        }),
      ]),
    );
    expect(snapshot.sessions).toHaveLength(2);
    const fresh = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now });
    try {
      expect((await fresh.getDetails()).snapshot!.sessions).toEqual(snapshot.sessions);
    } finally {
      fresh.dispose();
    }
  });

  it("queries titles only for details and sends each native ID once across multiple rows", async () => {
    const titles = { read: vi.fn().mockResolvedValue(new Map([["session-1", "原生会话主题"]])) };
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      titles,
    });
    await save(
      "sessions/titled.jsonl",
      meta("session-1", {
        agent_nickname: "Fallback",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
      }) +
        context("Fixture-Model-B", "/repo/a", "turn-1") +
        request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10) +
        context("Fixture-Model-A", "/repo/b", "turn-2") +
        request("2026-10-28T10:00:00+08:00", 200, 20, 300, 30, {
          turn: "turn-2",
          model: "Fixture-Model-A",
        }),
    );
    await service.getStatus();
    expect(titles.read).not.toHaveBeenCalled();
    const result = await service.getDetails();
    expect(result.snapshot!.sessions.map((row) => row.title)).toEqual([
      "原生会话主题",
      "原生会话主题",
    ]);
    expect(result.snapshot!.sessions.map((row) => row.parentSessionId)).toEqual([
      "parent",
      "parent",
    ]);
    expect(titles.read).toHaveBeenCalledExactlyOnceWith(["session-1"]);
    expect((await service.getDetails()).snapshot).toBe(result.snapshot);
    await service.getStatus();
    expect(titles.read).toHaveBeenCalledTimes(1);
  });

  it("falls back from a missing native title to rollout title, nickname or null", async () => {
    const titles = { read: vi.fn().mockResolvedValue(new Map()) };
    service.dispose();
    service = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now, titles });
    const cases = [
      ["with-title", { title: "Rollout title", agent_nickname: "Nickname" }, "Rollout title"],
      ["with-nickname", { agent_nickname: "Nickname" }, "Nickname"],
      ["without-title", {}, null],
    ] as const;
    await Promise.all(
      cases.map(([id, metadata]) =>
        save(
          `sessions/${id}.jsonl`,
          meta(id, metadata) +
            context("Fixture-Model-B") +
            request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10, { thread: id }),
        ),
      ),
    );
    expect((await service.getDetails()).snapshot!.sessions).toEqual(
      expect.arrayContaining(
        cases.map(([id, , title]) => expect.objectContaining({ sessionId: id, title, cwd: null })),
      ),
    );
  });

  it("returns fresh token details and cached titles when the title query fails, without affecting status", async () => {
    const titles = {
      read: vi.fn().mockResolvedValue(new Map([["session-1", "Cached native title"]])),
    };
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      intervalMs: 0,
      titles,
    });
    const path = await save(
      "sessions/title-error.jsonl",
      meta("session-1", {
        agent_nickname: "Nickname",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
      }) +
        context("Fixture-Model-B") +
        request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10),
    );
    await service.getDetails();
    await appendFile(path, request("2026-10-28T10:00:00+08:00", 200, 20, 300, 30));
    await utimes(path, new Date(now), new Date(now));
    await save(
      "sessions/new-session.jsonl",
      meta("new-session", { agent_nickname: "New nickname" }) +
        context("Fixture-Model-B") +
        request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10, { thread: "new-session" }),
    );
    titles.read.mockRejectedValueOnce(new Error("private metadata path"));
    const result = await service.getDetails();
    expect(result.refreshError).toMatch(/主题读取失败/);
    expect(result.refreshError).not.toContain("private metadata path");
    expect(result.snapshot!.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: "session-1",
          parentSessionId: "parent",
          title: "Cached native title",
          todayTokens: 330,
        }),
        expect.objectContaining({
          sessionId: "new-session",
          parentSessionId: null,
          title: "New nickname",
          todayTokens: 110,
        }),
      ]),
    );
    const status = await service.getStatus();
    expect(status.refreshError).toBeNull();
    expect(status.snapshot!.models[0].todayTokens).toBe(440);
    expect(titles.read).toHaveBeenCalledTimes(2);
  });

  it("caches fresh details and a title failure for the refresh interval before retrying", async () => {
    const titles = {
      read: vi
        .fn()
        .mockRejectedValueOnce(new Error("title service unavailable"))
        .mockResolvedValue(new Map([["session-1", "Recovered title"]])),
    };
    service.dispose();
    service = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now, titles });
    await save(
      "sessions/cold-title-error.jsonl",
      meta("session-1", { agent_nickname: "Nickname" }) +
        context("Fixture-Model-B") +
        request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10),
    );
    const first = await service.getDetails();
    expect(first).toMatchObject({
      snapshot: { sessions: [expect.objectContaining({ title: "Nickname", todayTokens: 110 })] },
      refreshError: expect.stringMatching(/主题读取失败/),
    });
    now += 29_999;
    const cached = await service.getDetails();
    expect(cached.snapshot).toBe(first.snapshot);
    expect(cached.refreshError).toBe(first.refreshError);
    expect(titles.read).toHaveBeenCalledTimes(1);
    now += 1;
    expect(await service.getDetails()).toMatchObject({
      snapshot: {
        sessions: [expect.objectContaining({ title: "Recovered title", todayTokens: 110 })],
      },
      refreshError: null,
    });
    expect(titles.read).toHaveBeenCalledTimes(2);
  });

  it("does not retain a snapshot when a pending title query returns after disposal", async () => {
    let release!: (titles: Map<string, string>) => void;
    const titles = {
      read: vi.fn(
        () =>
          new Promise<Map<string, string>>((resolve) => {
            release = resolve;
          }),
      ),
    };
    service.dispose();
    service = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now, titles });
    await save(
      "sessions/disposed-details.jsonl",
      meta() + context("Fixture-Model-B") + request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10),
    );
    const pending = service.getDetails();
    await vi.waitFor(() => expect(titles.read).toHaveBeenCalledTimes(1));
    service.dispose();
    release(new Map([["session-1", "Late title"]]));
    expect(await pending).toMatchObject({
      snapshot: null,
      refreshError: expect.stringMatching(/已关闭/),
    });
    expect(await service.getDetails()).toMatchObject({
      snapshot: null,
      refreshError: expect.stringMatching(/已关闭/),
    });
    expect(titles.read).toHaveBeenCalledTimes(1);
  });

  it("shares an in-flight scan between status and concurrent detail requests", async () => {
    let release!: (catalog: ModelPriceCatalog) => void;
    const pricing = {
      getCatalog: vi.fn(
        () =>
          new Promise<ModelPriceCatalog>((resolve) => {
            release = resolve;
          }),
      ),
    };
    const titles = { read: vi.fn().mockResolvedValue(new Map()) };
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      pricing,
      titles,
    });
    await save(
      "sessions/shared-scan.jsonl",
      meta() + context("Fixture-Model-B") + request("2026-10-28T09:00:00+08:00", 100, 10, 100, 10),
    );
    const status = service.getStatus();
    const details = service.getDetails();
    expect(service.getDetails()).toBe(details);
    await vi.waitFor(() => expect(pricing.getCatalog).toHaveBeenCalledTimes(1));
    release(new ModelPriceCatalog());
    const [statusResult, detailsResult] = await Promise.all([status, details]);
    expect(statusResult.snapshot!.models[0].todayTokens).toBe(110);
    expect(detailsResult.snapshot!.sessions[0].todayTokens).toBe(110);
    expect(pricing.getCatalog).toHaveBeenCalledTimes(1);
    expect(titles.read).toHaveBeenCalledTimes(1);
  });

  it("retains Sunday for yesterday on Monday even when the rollout modification time is before this week", async () => {
    now = Date.parse("2026-11-02T12:00:00+08:00");
    const path = await save(
      "sessions/yesterday-only.jsonl",
      meta() + context("Fixture-Model-B") + request("2026-11-01T23:59:59+08:00", 100, 10, 100, 10),
    );
    const sunday = new Date("2026-11-01T23:59:59+08:00");
    await utimes(path, sunday, sunday);
    expect(await service.getDetails()).toMatchObject({
      snapshot: {
        sessions: [
          expect.objectContaining({ todayTokens: 0, yesterdayTokens: 110, weekTokens: 0 }),
        ],
        todayStart: Date.parse("2026-11-02T00:00:00+08:00"),
        yesterdayStart: Date.parse("2026-11-01T00:00:00+08:00"),
        weekStart: Date.parse("2026-11-02T00:00:00+08:00"),
        timeZone: "Asia/Shanghai",
        refreshedAt: now,
      },
      refreshError: null,
    });
    expect((await service.getStatus()).snapshot!.models).toEqual([]);
  });

  it.each([
    ["2026-10-28", "2026-10-29T00:00:00+08:00", "2026-10-26T00:00:00+08:00", 110],
    ["2026-11-01", "2026-11-02T00:00:00+08:00", "2026-11-02T00:00:00+08:00", 0],
  ])(
    "expires the details cache across midnight from %s, including a Monday rollover",
    async (day, today, week, weekTokens) => {
      service.dispose();
      service = new TraeModelUsage({ env: { TRAECLI_HOME: directory }, now: () => now });
      now = Date.parse(`${day}T23:59:59+08:00`);
      await save(
        "sessions/rollover.jsonl",
        meta() + context("Fixture-Model-B") + request(`${day}T23:59:00+08:00`, 100, 10, 100, 10),
      );
      const first = (await service.getDetails()).snapshot!;
      expect(first.sessions[0].todayTokens).toBe(110);
      expect((await service.getDetails()).snapshot).toBe(first);
      now += 2_000;
      const next = (await service.getDetails()).snapshot!;
      expect(next).toMatchObject({
        todayStart: Date.parse(today),
        yesterdayStart: usagePeriods(now - 2_000).todayStart,
        weekStart: Date.parse(week),
        sessions: [expect.objectContaining({ todayTokens: 0, yesterdayTokens: 110, weekTokens })],
      });
      const status = (await service.getStatus()).snapshot!;
      expect(status.models.reduce((sum, row) => sum + row.weekTokens, 0)).toBe(weekTokens);
    },
  );

  it("keeps legacy cumulative baselines before the retention window without counting them in yesterday or this week", async () => {
    now = Date.parse("2026-11-02T12:00:00+08:00");
    const count = (time: string, input: number, output: number) =>
      at(time, "event_msg", {
        type: "token_count",
        info: { total_token_usage: tokenValues(input, output) },
      });
    await save(
      "sessions/legacy-details.jsonl",
      meta("session-1", { cwd: "/repo" }) +
        context("Fixture-Model-B") +
        count("2026-10-31T23:00:00+08:00", 1000, 100) +
        count("2026-11-01T23:00:00+08:00", 1200, 120) +
        count("2026-11-02T09:00:00+08:00", 1500, 150) +
        count("2026-11-02T09:30:00+08:00", 1500, 150),
    );
    expect((await service.getDetails()).snapshot!.sessions).toEqual([
      {
        sessionId: "session-1",
        parentSessionId: null,
        title: null,
        model: "fixture-model-b",
        cwd: "/repo",
        isSubagent: false,
        todayTokens: 330,
        yesterdayTokens: 220,
        weekTokens: 330,
        responses: {
          today: {
            count: 1,
            firstAt: Date.parse("2026-11-02T09:00:00+08:00"),
            lastAt: Date.parse("2026-11-02T09:00:00+08:00"),
          },
          yesterday: {
            count: 1,
            firstAt: Date.parse("2026-11-01T23:00:00+08:00"),
            lastAt: Date.parse("2026-11-01T23:00:00+08:00"),
          },
          week: {
            count: 1,
            firstAt: Date.parse("2026-11-02T09:00:00+08:00"),
            lastAt: Date.parse("2026-11-02T09:00:00+08:00"),
          },
        },
      },
    ]);
    expect((await service.getStatus()).snapshot!.models[0]).toMatchObject({
      todayTokens: 330,
      weekTokens: 330,
    });
  });

  it("keeps the valid old details snapshot on scan failure, expires it next day and recovers", async () => {
    const titles = { read: vi.fn().mockResolvedValue(new Map([["session-1", "Good title"]])) };
    service.dispose();
    service = new TraeModelUsage({
      env: { TRAECLI_HOME: directory },
      now: () => now,
      intervalMs: 0,
      titles,
    });
    const good =
      meta() + context("Fixture-Model-B") + request("2026-10-28T10:00:00+08:00", 100, 10, 100, 10);
    await save("sessions/invalid-details.jsonl", good);
    const first = await service.getDetails();
    await save(
      "sessions/invalid-details.jsonl",
      good + at("2026-10-28T11:00:00+08:00", "token_usage_record", { usage: { input_tokens: -1 } }),
    );
    expect(await service.getDetails()).toMatchObject({
      snapshot: first.snapshot,
      refreshError: expect.any(String),
    });
    expect(titles.read).toHaveBeenCalledTimes(1);
    now = Date.parse("2026-10-29T12:00:00+08:00");
    expect(await service.getDetails()).toMatchObject({
      snapshot: null,
      refreshError: expect.any(String),
    });
    await save("sessions/invalid-details.jsonl", good);
    expect(await service.getDetails()).toMatchObject({
      snapshot: {
        sessions: [
          expect.objectContaining({
            title: "Good title",
            todayTokens: 0,
            yesterdayTokens: 110,
            weekTokens: 110,
          }),
        ],
      },
      refreshError: null,
    });
  });

  it.each([
    ["2026-03-09T12:00:00-04:00", "2026-03-08T00:00:00-05:00", 23],
    ["2026-11-02T12:00:00-05:00", "2026-11-01T00:00:00-04:00", 25],
  ])(
    "computes yesterday as a calendar day across daylight saving time at %s",
    (time, yesterday, hours) => {
      vi.stubEnv("TZ", "America/New_York");
      const periods = usagePeriods(Date.parse(time));
      expect(periods.yesterdayStart).toBe(Date.parse(yesterday));
      expect((periods.todayStart - periods.yesterdayStart) / 3_600_000).toBe(hours);
    },
  );
});
