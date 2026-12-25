import { describe, expect, it } from "vitest";
import type {
  SessionUsageDetail,
  SessionUsageDetailsSnapshot,
  UsageDetailPeriod,
} from "../shared/session-usage-details.js";
import {
  groupSessionUsageDetails,
  selectSessionUsageDetails,
  usageDetailPeriods,
} from "./session-usage-state.js";

function detail(
  sessionId: string,
  parentSessionId: string | null,
  tokens: number,
  overrides: Partial<SessionUsageDetail> = {},
): SessionUsageDetail {
  return {
    sessionId,
    parentSessionId,
    title: "Shared topic",
    model: "Alpha",
    cwd: "/work/shared",
    isSubagent: parentSessionId !== null,
    todayTokens: tokens,
    yesterdayTokens: tokens,
    weekTokens: tokens,
    responses: {
      today: { count: 1, firstAt: 1, lastAt: 1 },
      yesterday: { count: 1, firstAt: 1, lastAt: 1 },
      week: { count: 1, firstAt: 1, lastAt: 1 },
    },
    ...overrides,
  };
}

function responseSummary(lastAt: number | null) {
  return {
    count: lastAt === null ? 0 : 1,
    firstAt: lastAt === null ? null : 0,
    lastAt,
  };
}

function responseTimes(
  today: number | null,
  yesterday: number | null = today,
  week: number | null = today,
): SessionUsageDetail["responses"] {
  return {
    today: responseSummary(today),
    yesterday: responseSummary(yesterday),
    week: responseSummary(week),
  };
}

const sortCases = [
  { sort: "tokens", direction: "asc" },
  { sort: "tokens", direction: "desc" },
  { sort: "time", direction: "asc" },
  { sort: "time", direction: "desc" },
] as const;

function snapshot(sessions: SessionUsageDetail[]): SessionUsageDetailsSnapshot {
  return {
    sessions,
    todayStart: 0,
    yesterdayStart: 0,
    weekStart: 0,
    timeZone: "Asia/Singapore",
    refreshedAt: 0,
  };
}

function shuffledDetails(): SessionUsageDetail[] {
  return [
    detail("grandchild-a", "child-a", 400),
    detail("root-b", null, 350),
    detail("root-a", null, 10),
    detail("sibling-a", "root-a", 150),
    detail("child-b", "root-b", 20),
    detail("child-a", "root-a", 10, { cwd: "/work/other" }),
    detail("root-a", null, 7, { cwd: "/work/other" }),
    detail("child-a", "root-a", 5),
    detail("root-a", null, 20, { model: "Beta" }),
  ];
}

describe("selectSessionUsageDetails", () => {
  it.each(["today", "yesterday", "week"] as const)(
    "filters positive %s Tokens and preserves exact descending counts",
    (period) => {
      const tokenKey = usageDetailPeriods[period].tokens;
      const rows = [
        detail("lower", null, 50, { [tokenKey]: 1001 }),
        detail("zero", null, 50, { [tokenKey]: 0 }),
        detail("higher", null, 50, { [tokenKey]: 1002 }),
      ];
      expect(selectSessionUsageDetails(snapshot(rows), period)).toEqual([rows[2], rows[0]]);
      expect(rows.map((row) => row.sessionId)).toEqual(["lower", "zero", "higher"]);
    },
  );

  it.each([
    ["title", "A long title ".repeat(40) + "TITLE-END", "  title-END  "],
    ["model", "Model-BETA", "  MODEL-beta  "],
    ["sessionId", "session/ID-END", "  id-END  "],
    ["cwd", "/work/" + "directory/".repeat(40) + "CWD-END", "  cwd-END  "],
  ] as const)(
    "searches the full %s with trimmed case-insensitive queries",
    (field, value, query) => {
      const matching = detail("match", null, 10, { [field]: value });
      const rows = [detail("other", null, 20), matching];
      expect(selectSessionUsageDetails(snapshot(rows), "today", query)).toEqual([matching]);
    },
  );

  it("keeps empty snapshot and nullable title/directory behavior", () => {
    expect(selectSessionUsageDetails(null, "today")).toEqual([]);
    expect(selectSessionUsageDetails(undefined, "today")).toEqual([]);
    const row = detail("id", null, 10, { title: null, cwd: null });
    expect(selectSessionUsageDetails(snapshot([row]), "today", "Alpha")).toEqual([row]);
    expect(selectSessionUsageDetails(snapshot([row]), "today", "missing")).toEqual([]);
  });
});

describe("groupSessionUsageDetails", () => {
  it.each([false, true])(
    "groups shuffled input by session with all details before descendants (reversed: %s)",
    (reverse) => {
      const rows = shuffledDetails();
      const entries = groupSessionUsageDetails(reverse ? rows.toReversed() : rows, "today");
      expect(
        entries.map(({ row }) => [row.sessionId, row.model, row.cwd, row.todayTokens]),
      ).toEqual([
        ["root-a", "Beta", "/work/shared", 20],
        ["root-a", "Alpha", "/work/shared", 10],
        ["root-a", "Alpha", "/work/other", 7],
        ["child-a", "Alpha", "/work/other", 10],
        ["child-a", "Alpha", "/work/shared", 5],
        ["grandchild-a", "Alpha", "/work/shared", 400],
        ["sibling-a", "Alpha", "/work/shared", 150],
        ["root-b", "Alpha", "/work/shared", 350],
        ["child-b", "Alpha", "/work/shared", 20],
      ]);
      // Root A totals 602 versus B's 370; child A totals 415 versus its sibling's 150.
      expect(
        entries.filter((entry) => entry.isFirstDetail).map(({ row }) => row.sessionId),
      ).toEqual(["root-a", "child-a", "grandchild-a", "sibling-a", "root-b", "child-b"]);
    },
  );

  it.each([
    ["today", ["a", "a", "child-a", "b", "child-b"], ["Alpha", "Beta"]],
    ["yesterday", ["b", "child-b", "a", "a", "child-a"], ["Beta", "Alpha"]],
    ["week", ["a", "a", "child-a", "b", "child-b"], ["Alpha", "Beta"]],
  ] satisfies [UsageDetailPeriod, string[], string[]][])(
    "uses %s Tokens for root subtree and session detail ordering",
    (period, sessionIds, models) => {
      const rows = [
        detail("a", null, 4, { yesterdayTokens: 1, weekTokens: 3 }),
        detail("a", null, 2, { model: "Beta", yesterdayTokens: 5, weekTokens: 1 }),
        detail("child-a", "a", 10, { yesterdayTokens: 1, weekTokens: 20 }),
        detail("b", null, 14, { yesterdayTokens: 18, weekTokens: 8 }),
        detail("child-b", "b", 1),
      ];
      const entries = groupSessionUsageDetails(rows, period);
      expect(entries.map(({ row }) => row.sessionId)).toEqual(sessionIds);
      expect(
        entries.filter(({ row }) => row.sessionId === "a").map(({ row }) => row.model),
      ).toEqual(models);
    },
  );

  it.each([
    ["today", ["root", "a", "grandchild-a", "b"]],
    ["yesterday", ["root", "b", "a", "grandchild-a"]],
    ["week", ["root", "b", "a", "grandchild-a"]],
  ] satisfies [UsageDetailPeriod, string[]][])(
    "sorts sibling subtrees using %s Tokens including descendants",
    (period, expected) => {
      const rows = [
        detail("b", "root", 10, { yesterdayTokens: 50 }),
        detail("grandchild-a", "a", 100, { yesterdayTokens: 1, weekTokens: 1 }),
        detail("root", null, 1),
        detail("a", "root", 1, { yesterdayTokens: 20 }),
      ];
      expect(groupSessionUsageDetails(rows, period).map(({ row }) => row.sessionId)).toEqual(
        expected,
      );
    },
  );

  it("exposes exact branch continuation through multiple detail rows and ancestor levels", () => {
    const rows = [
      detail("last-leaf", "last-child", 1),
      detail("first-leaf", "first-child", 4),
      detail("branch-a", "root", 1),
      detail("last-child", "branch-b", 1),
      detail("branch-b", "root", 1),
      detail("first-child", "branch-a", 3),
      detail("middle-leaf", "middle-child", 1),
      detail("branch-a", "root", 2, { model: "Beta" }),
      detail("middle-child", "branch-a", 2),
      detail("root", null, 10),
    ];
    const entries = groupSessionUsageDetails(rows, "today");
    expect(
      entries.map(({ row, depth, ancestorContinues, isFirstDetail, isLastSibling }) => [
        row.sessionId,
        row.model,
        depth,
        ancestorContinues,
        isFirstDetail,
        isLastSibling,
      ]),
    ).toEqual([
      ["root", "Alpha", 0, [], true, true],
      ["branch-a", "Beta", 1, [], true, false],
      ["branch-a", "Alpha", 1, [], false, false],
      ["first-child", "Alpha", 2, [true], true, false],
      ["first-leaf", "Alpha", 3, [true, true], true, true],
      ["middle-child", "Alpha", 2, [true], true, true],
      ["middle-leaf", "Alpha", 3, [true, false], true, true],
      ["branch-b", "Alpha", 1, [], true, true],
      ["last-child", "Alpha", 2, [false], true, true],
      ["last-leaf", "Alpha", 3, [false, false], true, true],
    ]);
    for (const entry of entries) {
      expect(entry.ancestorContinues).toHaveLength(Math.max(entry.depth - 1, 0));
    }
  });

  it("uses session IDs and real parents rather than shared titles, directories or subagent flags", () => {
    const child = detail("child", "parent", 100, { isSubagent: false });
    const unrelated = detail("unrelated", null, 50, { isSubagent: true });
    const parent = detail("parent", null, 1);
    expect(
      groupSessionUsageDetails([child, unrelated, parent], "today").map(({ row, depth }) => [
        row.sessionId,
        depth,
      ]),
    ).toEqual([
      ["parent", 0],
      ["child", 1],
      ["unrelated", 0],
    ]);
  });

  it("makes a child a visible root when its parent has no Tokens in the selected period", () => {
    const data = snapshot([
      detail("parent", null, 0, { yesterdayTokens: 10 }),
      detail("child", "parent", 20),
      detail("grandchild", "child", 30),
      detail("other", null, 40),
    ]);
    expect(
      groupSessionUsageDetails(selectSessionUsageDetails(data, "today"), "today").map(
        ({ row, depth, ancestorContinues }) => [row.sessionId, depth, ancestorContinues],
      ),
    ).toEqual([
      ["child", 0, []],
      ["grandchild", 1, []],
      ["other", 0, []],
    ]);
    expect(
      groupSessionUsageDetails(selectSessionUsageDetails(data, "yesterday"), "yesterday").map(
        ({ row, depth }) => [row.sessionId, depth],
      ),
    ).toEqual([
      ["parent", 0],
      ["child", 1],
      ["grandchild", 2],
      ["other", 0],
    ]);
  });

  it("keeps isolated search results as roots without reattaching to a visible grandparent", () => {
    const data = snapshot([
      detail("grandparent", null, 100, { title: "Match" }),
      detail("parent", "grandparent", 10, { title: "Hidden" }),
      detail("child", "parent", 20, { title: "Match" }),
      detail("grandchild", "child", 30, { title: "Match" }),
    ]);
    const selected = selectSessionUsageDetails(data, "today", "match");
    const entries = groupSessionUsageDetails(selected, "today");
    expect(
      entries.map(({ row, depth, ancestorContinues }) => [row.sessionId, depth, ancestorContinues]),
    ).toEqual([
      ["grandparent", 0, []],
      ["child", 0, []],
      ["grandchild", 1, []],
    ]);
    expect(
      groupSessionUsageDetails(selectSessionUsageDetails(data, "today", "grandchild"), "today"),
    ).toEqual([
      {
        row: data.sessions[3],
        depth: 0,
        ancestorContinues: [],
        isFirstDetail: true,
        isLastSibling: true,
      },
    ]);
  });

  it("keeps tied subtree and detail counts in input order", () => {
    const rows = [
      detail("b", null, 10),
      detail("a", null, 5, { model: "Beta" }),
      detail("a", null, 5),
    ];
    expect(groupSessionUsageDetails(rows, "today").map(({ row }) => row)).toEqual(rows);
  });

  it.each(["today", "yesterday", "week"] as const)(
    "outputs every original detail once without changing %s Token totals or input",
    (period) => {
      const rows = shuffledDetails();
      const before = structuredClone(rows);
      for (const row of rows) {
        Object.freeze(row.responses.today);
        Object.freeze(row.responses.yesterday);
        Object.freeze(row.responses.week);
        Object.freeze(row.responses);
        Object.freeze(row);
      }
      Object.freeze(rows);
      const entries = groupSessionUsageDetails(rows, period);
      const outputRows = entries.map(({ row }) => row);
      expect(outputRows).toHaveLength(rows.length);
      expect(new Set(outputRows).size).toBe(rows.length);
      for (const row of rows) expect(outputRows.filter((output) => output === row)).toHaveLength(1);
      for (const item of Object.values(usageDetailPeriods)) {
        expect(outputRows.reduce((total, row) => total + row[item.tokens], 0)).toBe(
          rows.reduce((total, row) => total + row[item.tokens], 0),
        );
      }
      expect(rows).toEqual(before);
    },
  );

  it("returns no entries for empty selected rows", () => {
    expect(groupSessionUsageDetails([], "today")).toEqual([]);
  });
});

describe("session usage column sorting", () => {
  it.each([
    ["today", ["b", "child-b", "a", "a", "child-a"], ["Beta", "Alpha"]],
    ["yesterday", ["a", "a", "child-a", "b", "child-b"], ["Alpha", "Beta"]],
    ["week", ["b", "child-b", "a", "a", "child-a"], ["Beta", "Alpha"]],
  ] satisfies [UsageDetailPeriod, string[], string[]][])(
    "sorts %s subtree Tokens and session rows in ascending order",
    (period, sessionIds, models) => {
      const rows = [
        detail("a", null, 4, { yesterdayTokens: 1, weekTokens: 3 }),
        detail("a", null, 2, { model: "Beta", yesterdayTokens: 5, weekTokens: 1 }),
        detail("child-a", "a", 10, { yesterdayTokens: 1, weekTokens: 20 }),
        detail("b", null, 14, { yesterdayTokens: 18, weekTokens: 8 }),
        detail("child-b", "b", 1),
      ];
      const entries = groupSessionUsageDetails(rows, period, "tokens", "asc");
      expect(entries.map(({ row }) => row.sessionId)).toEqual(sessionIds);
      expect(
        entries.filter(({ row }) => row.sessionId === "a").map(({ row }) => row.model),
      ).toEqual(models);
    },
  );

  it.each(["today", "yesterday", "week"] as const)(
    "compares raw %s Token counts before formatting in either direction",
    (period) => {
      const rows = [
        detail("a", null, 1001),
        detail("a", null, 1002, { model: "Beta", cwd: "/work/other" }),
        detail("b", null, 2002),
      ];
      expect(groupSessionUsageDetails(rows, period, "tokens", "asc").map(({ row }) => row)).toEqual(
        [rows[2], rows[0], rows[1]],
      );
      expect(
        groupSessionUsageDetails(rows, period, "tokens", "desc").map(({ row }) => row),
      ).toEqual([rows[1], rows[0], rows[2]]);
    },
  );

  it.each([
    ["today", ["a", "b", "c"]],
    ["yesterday", ["b", "c", "a"]],
    ["week", ["c", "a", "b"]],
  ] satisfies [UsageDetailPeriod, string[]][])(
    "uses %s lastAt for roots and own detail rows, retaining zero before null",
    (period, ascending) => {
      const rows = [
        detail("unknown", null, 5000, { responses: responseTimes(null) }),
        detail("a", null, 1002, { responses: responseTimes(10, 60, 30) }),
        detail("b", null, 1001, { responses: responseTimes(30, 10, 60) }),
        detail("zero", null, 2000, { responses: responseTimes(0) }),
        detail("c", null, 1500, { responses: responseTimes(60, 30, 10) }),
      ];
      for (const direction of ["asc", "desc"] as const) {
        const expected =
          direction === "asc"
            ? ["zero", ...ascending, "unknown"]
            : [...ascending.toReversed(), "zero", "unknown"];
        expect(
          groupSessionUsageDetails(rows, period, "time", direction).map(({ row }) => row.sessionId),
        ).toEqual(expected);
        const ownRows = structuredClone(rows);
        for (const row of ownRows) {
          row.model = row.sessionId;
          row.sessionId = "session";
        }
        const child = detail("child", "session", 1, { responses: responseTimes(100) });
        expect(
          groupSessionUsageDetails([child, ...ownRows], period, "time", direction).map(({ row }) =>
            row.sessionId === "session" ? row.model : row.sessionId,
          ),
        ).toEqual([...expected, "child"]);
      }
    },
  );

  it.each(["asc", "desc"] as const)(
    "orders roots and siblings by the maximum lastAt across their whole subtree (%s)",
    (direction) => {
      const rows = [
        detail("b", null, 1, { responses: responseTimes(40) }),
        detail("leaf-a", "child-a", 1, { responses: responseTimes(100) }),
        detail("child-b", "b", 1, { responses: responseTimes(30) }),
        detail("sibling-a", "a", 1000, { responses: responseTimes(60) }),
        detail("a", null, 1, { responses: responseTimes(null) }),
        detail("child-a", "a", 1000, { responses: responseTimes(null) }),
        detail("unknown", null, 10000, { responses: responseTimes(null) }),
        detail("zero", null, 1, { responses: responseTimes(0) }),
        detail("own-max", null, 1, { responses: responseTimes(80) }),
        detail("own-max-child", "own-max", 1, { responses: responseTimes(50) }),
        detail("null-parent", null, 1, { responses: responseTimes(null) }),
        detail("null-child", "null-parent", 1, { responses: responseTimes(null) }),
      ];
      expect(
        groupSessionUsageDetails(rows, "today", "time", direction).map(({ row }) => row.sessionId),
      ).toEqual(
        direction === "asc"
          ? [
              "zero",
              "b",
              "child-b",
              "own-max",
              "own-max-child",
              "a",
              "sibling-a",
              "child-a",
              "leaf-a",
              "unknown",
              "null-parent",
              "null-child",
            ]
          : [
              "a",
              "child-a",
              "leaf-a",
              "sibling-a",
              "own-max",
              "own-max-child",
              "b",
              "child-b",
              "zero",
              "unknown",
              "null-parent",
              "null-child",
            ],
      );
    },
  );

  it.each(sortCases)(
    "keeps multi-model and directory rows before descendants and updates every branch for $sort $direction",
    ({ sort, direction }) => {
      const rows = [
        detail("late-leaf", "late-child", 1, { responses: responseTimes(90) }),
        detail("early-leaf", "early-child", 4, { responses: responseTimes(20) }),
        detail("branch-a", "root", 50, { responses: responseTimes(5) }),
        detail("late-child", "branch-b", 1, { responses: responseTimes(30) }),
        detail("branch-b", "root", 1, { responses: responseTimes(25) }),
        detail("early-child", "branch-a", 3, { responses: responseTimes(10) }),
        detail("middle-leaf", "middle-child", 1, { responses: responseTimes(60) }),
        detail("branch-a", "root", 40, {
          model: "Beta",
          cwd: "/work/other",
          responses: responseTimes(0),
        }),
        detail("middle-child", "branch-a", 2, { responses: responseTimes(15) }),
        detail("root", null, 10, { responses: responseTimes(1) }),
      ];
      const branchAFirst = sort === "tokens" ? direction === "desc" : direction === "asc";
      const earlyFirst = sort === "tokens" ? direction === "desc" : direction === "asc";
      const branchA = [
        ["branch-a", direction === "asc" ? "Beta" : "Alpha", 1, [], true, !branchAFirst],
        ["branch-a", direction === "asc" ? "Alpha" : "Beta", 1, [], false, !branchAFirst],
        [earlyFirst ? "early-child" : "middle-child", "Alpha", 2, [branchAFirst], true, false],
        [earlyFirst ? "early-leaf" : "middle-leaf", "Alpha", 3, [branchAFirst, true], true, true],
        [earlyFirst ? "middle-child" : "early-child", "Alpha", 2, [branchAFirst], true, true],
        [earlyFirst ? "middle-leaf" : "early-leaf", "Alpha", 3, [branchAFirst, false], true, true],
      ];
      const branchB = [
        ["branch-b", "Alpha", 1, [], true, branchAFirst],
        ["late-child", "Alpha", 2, [!branchAFirst], true, true],
        ["late-leaf", "Alpha", 3, [!branchAFirst, false], true, true],
      ];
      const entries = groupSessionUsageDetails(rows, "today", sort, direction);
      expect(
        entries.map(({ row, depth, ancestorContinues, isFirstDetail, isLastSibling }) => [
          row.sessionId,
          row.model,
          depth,
          ancestorContinues,
          isFirstDetail,
          isLastSibling,
        ]),
      ).toEqual([
        ["root", "Alpha", 0, [], true, true],
        ...(branchAFirst ? [...branchA, ...branchB] : [...branchB, ...branchA]),
      ]);
      expect(
        entries.filter(({ row }) => row.sessionId === "branch-a").map(({ row }) => row.cwd),
      ).toEqual(
        direction === "asc" ? ["/work/other", "/work/shared"] : ["/work/shared", "/work/other"],
      );
    },
  );

  for (const period of ["today", "yesterday", "week"] as const) {
    it.each(sortCases)(
      `keeps isolated ${period} search results as roots and preserves the original Token denominator for $sort $direction`,
      ({ sort, direction }) => {
        const data = snapshot([
          detail("grandparent", null, 100, { title: "Match", responses: responseTimes(10) }),
          detail("parent", "grandparent", 1000, { title: "Hidden", responses: responseTimes(100) }),
          detail("child", "parent", 20, { title: "Match", responses: responseTimes(30) }),
          detail("grandchild", "child", 30, { title: "Match", responses: responseTimes(20) }),
        ]);
        const before = structuredClone(data);
        const tokenKey = usageDetailPeriods[period].tokens;
        const selected = selectSessionUsageDetails(data, period, "match");
        const entries = groupSessionUsageDetails(selected, period, sort, direction);
        const grandparentFirst = sort === "tokens" ? direction === "desc" : direction === "asc";
        expect(
          entries.map(({ row, depth, ancestorContinues }) => [
            row.sessionId,
            depth,
            ancestorContinues,
          ]),
        ).toEqual(
          grandparentFirst
            ? [
                ["grandparent", 0, []],
                ["child", 0, []],
                ["grandchild", 1, []],
              ]
            : [
                ["child", 0, []],
                ["grandchild", 1, []],
                ["grandparent", 0, []],
              ],
        );
        expect(entries.reduce((total, { row }) => total + row[tokenKey], 0)).toBe(150);
        expect(data.sessions.reduce((total, row) => total + row[tokenKey], 0)).toBe(1150);
        expect(data).toEqual(before);
        expect(
          groupSessionUsageDetails(
            selectSessionUsageDetails(data, period, "grandchild"),
            period,
            sort,
            direction,
          ),
        ).toEqual([
          {
            row: data.sessions[3],
            depth: 0,
            ancestorContinues: [],
            isFirstDetail: true,
            isLastSibling: true,
          },
        ]);
      },
    );

    it.each(sortCases)(
      `preserves every original row and all Token totals for ${period} $sort $direction`,
      ({ sort, direction }) => {
        const rows = shuffledDetails();
        rows.forEach((row, index) => {
          row.yesterdayTokens += index;
          row.weekTokens += index * 2;
          row.responses = responseTimes(index === 0 ? null : index, index * 2, index * 3);
        });
        const before = structuredClone(rows);
        for (const row of rows) {
          for (const response of Object.values(row.responses)) Object.freeze(response);
          Object.freeze(row.responses);
          Object.freeze(row);
        }
        Object.freeze(rows);
        const outputRows = groupSessionUsageDetails(rows, period, sort, direction).map(
          ({ row }) => row,
        );
        expect(outputRows).toHaveLength(rows.length);
        expect(new Set(outputRows).size).toBe(rows.length);
        for (const row of rows)
          expect(outputRows.filter((output) => output === row)).toHaveLength(1);
        for (const { tokens } of Object.values(usageDetailPeriods)) {
          expect(outputRows.reduce((total, row) => total + row[tokens], 0)).toBe(
            rows.reduce((total, row) => total + row[tokens], 0),
          );
        }
        expect(rows).toEqual(before);
      },
    );
  }

  it.each(sortCases)(
    "keeps tied subtrees and own rows stable for $sort $direction",
    ({ sort, direction }) => {
      const rows = [
        detail("b", "root", 5, { model: "Beta" }),
        detail("a", "root", 10),
        detail("b", "root", 5),
        detail("root", null, 20),
        detail("other", null, 40),
      ];
      expect(
        groupSessionUsageDetails(rows, "today", sort, direction).map(({ row }) => row),
      ).toEqual([rows[3], rows[0], rows[2], rows[1], rows[4]]);
      const missingRows = structuredClone(rows);
      for (const row of missingRows) row.responses = responseTimes(null);
      expect(
        groupSessionUsageDetails(missingRows, "today", "time", direction).map(({ row }) => row),
      ).toEqual([missingRows[3], missingRows[0], missingRows[2], missingRows[1], missingRows[4]]);
      expect(groupSessionUsageDetails([], "today", sort, direction)).toEqual([]);
    },
  );
});
