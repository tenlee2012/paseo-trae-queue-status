import { describe, expect, it } from "vitest";
import type { ModelStatus } from "../shared/model-status.js";
import type { ModelUsageSnapshot } from "../shared/model-usage.js";
import {
  defaultModelStatusPanelState,
  modelSortDirection,
  modelStatusPanelStateSchema,
  selectModels,
  toggleModelSort,
  toggleSessionUsageSort,
  type ModelStatusPanelState,
} from "./model-status-state.js";
import { compareMetric } from "./table-sort.js";

const models: ModelStatus[] = [
  {
    id: "alpha",
    name: "Alpha",
    loadPercent: 20,
    weeklyQuotaApplies: true,
    weeklyQuotaRemainingPercent: 30,
  },
  {
    id: "birch",
    name: "Birch",
    loadPercent: 100,
    weeklyQuotaApplies: true,
    weeklyQuotaRemainingPercent: 0,
  },
  {
    id: "cedar",
    name: "Cedar",
    loadPercent: 75,
    weeklyQuotaApplies: true,
    weeklyQuotaRemainingPercent: 90,
  },
  {
    id: "unknown",
    name: "Unknown",
    loadPercent: null,
    weeklyQuotaApplies: false,
    weeklyQuotaRemainingPercent: null,
  },
];
const usage: ModelUsageSnapshot = {
  models: [
    { model: "alpha", todayTokens: 11, weekTokens: 901 },
    { model: "birch", todayTokens: 80, weekTokens: 101 },
    { model: "cedar", todayTokens: 31, weekTokens: 401 },
  ],
  todayStart: 0,
  weekStart: 0,
  timeZone: "Asia/Shanghai",
  refreshedAt: 0,
};
const cases: {
  sort: ModelStatusPanelState["sort"];
  asc: string[];
  desc: string[];
  legacy: "asc" | "desc";
}[] = [
  {
    sort: "name",
    asc: ["alpha", "birch", "cedar", "unknown"],
    desc: ["unknown", "cedar", "birch", "alpha"],
    legacy: "asc",
  },
  {
    sort: "load",
    asc: ["alpha", "cedar", "birch", "unknown"],
    desc: ["birch", "cedar", "alpha", "unknown"],
    legacy: "asc",
  },
  {
    sort: "quota",
    asc: ["birch", "alpha", "cedar", "unknown"],
    desc: ["cedar", "alpha", "birch", "unknown"],
    legacy: "desc",
  },
  {
    sort: "today",
    asc: ["unknown", "alpha", "cedar", "birch"],
    desc: ["birch", "cedar", "alpha", "unknown"],
    legacy: "desc",
  },
  {
    sort: "week",
    asc: ["unknown", "birch", "cedar", "alpha"],
    desc: ["alpha", "cedar", "birch", "unknown"],
    legacy: "desc",
  },
];
const ids = (state: ModelStatusPanelState, snapshot: ModelUsageSnapshot | null = usage) =>
  selectModels(models, state, snapshot).map((model) => model.id);

describe("model table sorting", () => {
  it("accepts legacy tabs and persists the details view and period alongside model settings", () => {
    const legacy = { query: "cedar", filter: "quota", sort: "week", sortDirection: "desc" };
    expect(modelStatusPanelStateSchema.parse(legacy)).toEqual(legacy);
    expect(defaultModelStatusPanelState.view).toBe("models");
    expect(defaultModelStatusPanelState.usagePeriod).toBe("today");
    expect(defaultModelStatusPanelState.sort).toBe("quota");
    expect(defaultModelStatusPanelState.sortDirection).toBe("desc");
    const restored = modelStatusPanelStateSchema.parse({
      ...legacy,
      view: "usage-details",
      usagePeriod: "yesterday",
      detailQuery: "会话主题",
    });
    expect(toggleModelSort(restored, "name")).toEqual({
      ...restored,
      sort: "name",
      sortDirection: "asc",
    });
    expect(restored.detailQuery).toBe("会话主题");
    expect(
      modelStatusPanelStateSchema.safeParse({ ...legacy, detailQuery: "x".repeat(201) }).success,
    ).toBe(false);
    expect(modelStatusPanelStateSchema.safeParse({ ...legacy, usagePeriod: "month" }).success).toBe(
      false,
    );
    expect(modelStatusPanelStateSchema.safeParse({ ...legacy, view: "unknown" }).success).toBe(
      false,
    );
  });
  for (const item of cases) {
    it.each(["asc", "desc"] as const)(
      `sorts ${item.sort} %s with unknown metrics last`,
      (sortDirection) => {
        expect(ids({ ...defaultModelStatusPanelState, sort: item.sort, sortDirection })).toEqual(
          item[sortDirection],
        );
        expect(models.map((model) => model.id)).toEqual(["alpha", "birch", "cedar", "unknown"]);
      },
    );

    it(`restores legacy ${item.sort} settings without resetting search or filter`, () => {
      const saved = modelStatusPanelStateSchema.parse({
        query: "",
        filter: "all",
        sort: item.sort,
      });
      expect(modelSortDirection(saved)).toBe(item.legacy);
      expect(ids(saved)).toEqual(item[item.legacy]);
    });
  }

  it("toggles the selected column and preserves other tab settings when changing columns", () => {
    const before = { ...defaultModelStatusPanelState, query: "cedar", filter: "quota" as const };
    const ascending = toggleModelSort(before, "quota");
    expect(ascending.sortDirection).toBe("asc");
    expect(toggleModelSort(ascending, "quota").sortDirection).toBe("desc");
    expect(toggleModelSort(ascending, "today")).toEqual({
      ...before,
      sort: "today",
      sortDirection: "desc",
    });
    expect(toggleModelSort(ascending, "name")).toEqual({
      ...before,
      sort: "name",
      sortDirection: "asc",
    });
    expect(before.sortDirection).toBe("desc");
    expect(ids(ascending)).toEqual(["cedar"]);
  });

  it("compares exact usage counts and combines Standard and Max records", () => {
    const snapshot = {
      ...usage,
      models: [
        { model: "alpha", todayTokens: 600, weekTokens: 600 },
        { model: "alpha__max", todayTokens: 402, weekTokens: 402 },
        { model: "birch", todayTokens: 1001, weekTokens: 1001 },
      ],
    };
    expect(
      ids({ ...defaultModelStatusPanelState, sort: "today", sortDirection: "desc" }, snapshot),
    ).toEqual(["alpha", "birch", "cedar", "unknown"]);
  });

  it("keeps metric ties in a stable name and ID order in both directions", () => {
    const tied = [
      { ...models[0]!, id: "b", name: "Same" },
      { ...models[0]!, id: "a", name: "Same" },
      { ...models[3]!, id: "missing", name: "First alphabetically" },
    ];
    for (const sortDirection of ["asc", "desc"] as const) {
      expect(
        selectModels(tied, { ...defaultModelStatusPanelState, sortDirection }).map(
          (model) => model.id,
        ),
      ).toEqual(["a", "b", "missing"]);
    }
  });

  it("retains filtering and handles unavailable usage in either direction", () => {
    for (const sortDirection of ["asc", "desc"] as const) {
      expect(ids({ ...defaultModelStatusPanelState, sort: "today", sortDirection }, null)).toEqual([
        "alpha",
        "birch",
        "cedar",
        "unknown",
      ]);
      expect(ids({ ...defaultModelStatusPanelState, filter: "busy", sortDirection })).toEqual([
        "birch",
      ]);
      expect(
        ids({ ...defaultModelStatusPanelState, filter: "quota", sortDirection }),
      ).not.toContain("unknown");
    }
  });
});

describe("shared metric sorting", () => {
  it.each(["asc", "desc"] as const)("keeps null and undefined last in %s order", (direction) => {
    for (const missing of [null, undefined]) {
      expect(compareMetric(missing, 0, direction)).toBe(1);
      expect(compareMetric(0, missing, direction)).toBe(-1);
      expect(compareMetric(missing, null, direction)).toBe(0);
      expect(compareMetric(missing, undefined, direction)).toBe(0);
    }
    expect(compareMetric(1002, 1001, direction)).toBe(direction === "asc" ? 1 : -1);
    expect(compareMetric(1001, 1002, direction)).toBe(direction === "asc" ? -1 : 1);
    expect(compareMetric(0, 1, direction)).toBe(direction === "asc" ? -1 : 1);
    expect(compareMetric(10, 10, direction) === 0).toBe(true);
  });
});

describe("session usage sort state", () => {
  it("defaults details to descending Tokens without changing legacy saved state", () => {
    expect(defaultModelStatusPanelState.detailSort).toBe("tokens");
    expect(defaultModelStatusPanelState.detailSortDirection).toBe("desc");
    const legacy = { query: "cedar", filter: "quota", sort: "week" };
    const restored = modelStatusPanelStateSchema.parse(legacy);
    expect(restored).toEqual(legacy);
    expect(toggleSessionUsageSort(restored, "tokens")).toEqual({
      ...legacy,
      detailSort: "tokens",
      detailSortDirection: "asc",
    });
    expect(toggleSessionUsageSort(restored, "time")).toEqual({
      ...legacy,
      detailSort: "time",
      detailSortDirection: "desc",
    });
    expect(modelSortDirection(restored)).toBe("desc");
  });

  it.each(["tokens", "time"] as const)(
    "restores %s in either direction and toggles details independently of model settings",
    (detailSort) => {
      for (const detailSortDirection of ["asc", "desc"] as const) {
        const saved: ModelStatusPanelState = {
          ...defaultModelStatusPanelState,
          query: "cedar",
          filter: "quota",
          sort: "load",
          sortDirection: "desc",
          view: "usage-details",
          usagePeriod: "yesterday",
          detailQuery: "会话主题",
          detailSort,
          detailSortDirection,
        };
        const restored = modelStatusPanelStateSchema.parse(JSON.parse(JSON.stringify(saved)));
        expect(restored).toEqual(saved);
        const toggled = toggleSessionUsageSort(restored, detailSort);
        expect(toggled).toEqual({
          ...saved,
          detailSortDirection: detailSortDirection === "asc" ? "desc" : "asc",
        });
        expect(toggleSessionUsageSort(toggled, detailSort)).toEqual(saved);
        expect(
          toggleSessionUsageSort(toggled, detailSort === "tokens" ? "time" : "tokens"),
        ).toEqual({
          ...saved,
          detailSort: detailSort === "tokens" ? "time" : "tokens",
          detailSortDirection: "desc",
        });
        expect(toggleModelSort(toggled, "load")).toEqual({
          ...toggled,
          sortDirection: "asc",
        });
        expect(toggleModelSort(toggled, "name")).toEqual({
          ...toggled,
          sort: "name",
          sortDirection: "asc",
        });
        expect(restored).toEqual(saved);
      }
    },
  );

  it.each(["tokens", "time"] as const)(
    "uses descending %s when a restored state only saved the detail column",
    (detailSort) => {
      const saved = modelStatusPanelStateSchema.parse({
        query: "",
        filter: "all",
        sort: "name",
        detailSort,
      });
      expect(toggleSessionUsageSort(saved, detailSort)).toEqual({
        ...saved,
        detailSortDirection: "asc",
      });
      expect(toggleModelSort(saved, "name")).toEqual({ ...saved, sortDirection: "desc" });
    },
  );

  it("defaults a missing detail column to Tokens while retaining an explicit direction", () => {
    const saved = modelStatusPanelStateSchema.parse({
      query: "",
      filter: "all",
      sort: "quota",
      detailSortDirection: "asc",
    });
    expect(toggleSessionUsageSort(saved, "tokens")).toEqual({
      ...saved,
      detailSort: "tokens",
      detailSortDirection: "desc",
    });
  });

  it.each([
    { detailSort: "today" },
    { detailSort: "duration" },
    { detailSort: null },
    { detailSortDirection: "up" },
    { detailSortDirection: null },
  ])("rejects invalid saved detail sorting %j", (settings) => {
    expect(
      modelStatusPanelStateSchema.safeParse({ ...defaultModelStatusPanelState, ...settings })
        .success,
    ).toBe(false);
  });
});
