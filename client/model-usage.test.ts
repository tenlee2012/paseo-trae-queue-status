import { describe, expect, it, vi } from "vitest";
import type { ModelUsageSnapshot } from "../shared/model-usage.js";
import {
  formatCost,
  formatTokenCost,
  formatTokens,
  formatUsageBreakdown,
  usageForModel,
} from "./model-usage.js";

const compactCases: [number, string][] = [
  [0, "0"],
  [0.005, "0.01"],
  [1.005, "1.01"],
  [10.075, "10.08"],
  [999, "999"],
  [999.995, "1K"],
  [1_000, "1K"],
  [12_345, "12.35K"],
  [999_994, "999.99K"],
  [999_995, "1M"],
  [27_120_000, "27.12M"],
  [1_234_567_890, "1.23B"],
  [1_234_567_890_123, "1.23T"],
  [-12_345, "-12.35K"],
];

describe("compact number compatibility", () => {
  it.each(compactCases)("formats %s as %s", (value, expected) => {
    expect(formatTokens(value)).toBe(expected);
  });

  it.each(["ignored", "rejected", "ties-to-even"] as const)(
    "keeps compact units and rounding when Intl compact notation is %s",
    async (behavior) => {
      const NumberFormat = Intl.NumberFormat;
      class NativeNumberFormat extends NumberFormat {
        constructor(...[locales, options]: ConstructorParameters<typeof NumberFormat>) {
          if (options?.notation === "compact") {
            if (behavior === "rejected") throw new RangeError("Compact notation is unavailable");
            options = { ...options, notation: "standard" };
          }
          super(locales, options);
          if (behavior === "ties-to-even" && options?.maximumFractionDigits === 2) {
            const format = this.format;
            Object.defineProperty(this, "format", {
              value: (value: number) => {
                const scaled = Math.abs(value) * 100;
                const integer = Math.floor(scaled);
                if (scaled - integer !== 0.5) return format(value);
                const rounded = (integer % 2 === 0 ? integer : integer + 1) / 100;
                return format(value < 0 ? -rounded : rounded);
              },
            });
          }
        }
      }
      vi.stubGlobal(
        "Intl",
        Object.assign(Object.create(Intl), { NumberFormat: NativeNumberFormat }),
      );
      vi.resetModules();
      try {
        const usage = await import("./model-usage.js");
        for (const [value, expected] of compactCases)
          expect(usage.formatTokens(value)).toBe(expected);
        expect(usage.formatTokenCost(728_410, 50.2)).toBe("728.41K | $50.2");
        expect(usage.formatUsageBreakdown(48_200_000, 45_600_000)).toBe(
          "缓存 45.6M，新增 2.6M，缓存 94.6%",
        );
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    },
  );
});

describe("model usage breakdown", () => {
  it.each([
    [48_200_000, 45_600_000, "缓存 45.6M，新增 2.6M，缓存 94.6%"],
    [0, 0, "缓存 0，新增 0，缓存 0%"],
    [100, 0, "缓存 0，新增 100，缓存 0%"],
    [100, 100, "缓存 100，新增 0，缓存 100%"],
    [100, null, "缓存明细未提供"],
  ])("formats %s total and %s cached tokens", (total, cached, expected) => {
    expect(formatUsageBreakdown(total, cached)).toBe(expected);
  });

  it("combines cache counts for model aliases before calculating the percentage", () => {
    const snapshot: ModelUsageSnapshot = {
      models: [
        {
          model: "alpha",
          todayTokens: 200,
          weekTokens: 400,
          todayCachedTokens: 100,
          weekCachedTokens: 200,
        },
        {
          model: "alpha__max",
          todayTokens: 800,
          weekTokens: 1600,
          todayCachedTokens: 700,
          weekCachedTokens: 1400,
        },
      ],
      todayStart: 0,
      weekStart: 0,
      timeZone: "UTC",
      refreshedAt: 0,
    };
    const model = { id: "alpha__max", name: "Alpha" };
    const usage = usageForModel(snapshot, model);
    expect(usage).toEqual({
      todayTokens: 1000,
      weekTokens: 2000,
      todayCost: null,
      weekCost: null,
      todayCachedTokens: 800,
      weekCachedTokens: 1600,
    });
    expect(formatUsageBreakdown(usage.todayTokens, usage.todayCachedTokens)).toBe(
      "缓存 800，新增 200，缓存 80%",
    );
    delete snapshot.models[1].weekCachedTokens;
    expect(usageForModel(snapshot, model).weekCachedTokens).toBeNull();
    snapshot.models[0].todayCost = 12.2;
    snapshot.models[1].todayCost = 38;
    expect(usageForModel(snapshot, model).todayCost).toBe(50.2);
    delete snapshot.models[1].todayCost;
    expect(usageForModel(snapshot, model).todayCost).toBeNull();
  });

  it.each([
    [728_410, 50.2, "728.41K | $50.2"],
    [1_234_567, 1_234.567, "1.23M | $1.23K"],
    [0, 0, "0 | $0"],
    [100, null, "100 | $—"],
    [100, undefined, "100 | $—"],
    [100, 0.005, "100 | $0.01"],
  ])("uses the token formatter for cost: %s, %s", (tokens, cost, expected) => {
    expect(formatTokenCost(tokens, cost)).toBe(expected);
    expect(formatCost(cost)).toBe(expected.split(" | ")[1]);
  });
});
