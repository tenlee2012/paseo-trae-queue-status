import type {
  SessionUsageDetail,
  SessionUsageDetailsSnapshot,
  UsageDetailPeriod,
} from "../shared/session-usage-details.js";
import { compareMetric, type SortDirection } from "./table-sort.js";

export type SessionUsageSortKey = "tokens" | "time";

export const usageDetailPeriods = {
  today: { label: "今日", tokens: "todayTokens", start: "todayStart" },
  yesterday: { label: "昨日", tokens: "yesterdayTokens", start: "yesterdayStart" },
  week: { label: "本周", tokens: "weekTokens", start: "weekStart" },
} as const;

export function selectSessionUsageDetails(
  snapshot: SessionUsageDetailsSnapshot | null | undefined,
  period: UsageDetailPeriod,
  query = "",
): SessionUsageDetail[] {
  const tokenKey = usageDetailPeriods[period].tokens;
  const search = query.trim().toLowerCase();
  return (
    (snapshot?.sessions ?? [])
      .filter(
        (session) =>
          session[tokenKey] > 0 &&
          [session.title, session.model, session.sessionId, session.cwd].some((value) =>
            value?.toLowerCase().includes(search),
          ),
      )
      // Filter creates a copy; exact counts preserve ordering before formatting.
      // oxlint-disable-next-line unicorn/no-array-sort
      .sort((left, right) => right[tokenKey] - left[tokenKey])
  );
}

export type SessionUsageDetailEntry = {
  /** Original detail row; grouping never changes or adds Token counts. */
  row: SessionUsageDetail;
  /** Visible roots have depth 0, including sessions whose parent was filtered out. */
  depth: number;
  /** Ancestor depths 1 through depth - 1, outermost first; excludes roots and this session. */
  ancestorContinues: boolean[];
  /** Only the first detail of a session draws its incoming branch. */
  isFirstDetail: boolean;
  /** Shared by all details of a session; false keeps its branch going to later siblings. */
  isLastSibling: boolean;
};

type SessionUsageGroup = {
  rows: SessionUsageDetail[];
  children: SessionUsageGroup[];
  subtreeTokens: number;
  subtreeLastAt: number | null;
};

/** Orders selected details for the UI without introducing aggregate rows or hidden parents. */
export function groupSessionUsageDetails(
  selectedRows: readonly SessionUsageDetail[],
  period: UsageDetailPeriod,
  sort: SessionUsageSortKey = "tokens",
  direction: SortDirection = "desc",
): SessionUsageDetailEntry[] {
  const tokenKey = usageDetailPeriods[period].tokens;
  const groupsBySessionId = new Map<string, SessionUsageGroup>();
  for (const row of selectedRows) {
    let group = groupsBySessionId.get(row.sessionId);
    if (!group) {
      group = { rows: [], children: [], subtreeTokens: 0, subtreeLastAt: null };
      groupsBySessionId.set(row.sessionId, group);
    }
    group.rows.push(row);
  }

  const roots: SessionUsageGroup[] = [];
  for (const group of groupsBySessionId.values()) {
    const parentId = group.rows[0].parentSessionId;
    const parent = parentId === null ? undefined : groupsBySessionId.get(parentId);
    if (parent) parent.children.push(group);
    else roots.push(group);
  }

  const sortGroups = (siblings: SessionUsageGroup[]) => {
    for (const group of siblings) {
      sortGroups(group.children);
      for (const row of group.rows) {
        group.subtreeTokens += row[tokenKey];
        const lastAt = row.responses[period].lastAt;
        if (lastAt !== null) {
          group.subtreeLastAt = Math.max(group.subtreeLastAt ?? lastAt, lastAt);
        }
      }
      for (const child of group.children) {
        group.subtreeTokens += child.subtreeTokens;
        if (child.subtreeLastAt !== null) {
          group.subtreeLastAt = Math.max(
            group.subtreeLastAt ?? child.subtreeLastAt,
            child.subtreeLastAt,
          );
        }
      }
      // Each group owns its detail array; the original selected rows remain untouched.
      // oxlint-disable-next-line unicorn/no-array-sort
      group.rows.sort((left, right) =>
        compareMetric(
          sort === "tokens" ? left[tokenKey] : left.responses[period].lastAt,
          sort === "tokens" ? right[tokenKey] : right.responses[period].lastAt,
          direction,
        ),
      );
    }
    // oxlint-disable-next-line unicorn/no-array-sort
    siblings.sort((left, right) =>
      compareMetric(
        sort === "tokens" ? left.subtreeTokens : left.subtreeLastAt,
        sort === "tokens" ? right.subtreeTokens : right.subtreeLastAt,
        direction,
      ),
    );
  };
  sortGroups(roots);

  const entries: SessionUsageDetailEntry[] = [];
  const appendGroups = (
    siblings: SessionUsageGroup[],
    depth: number,
    ancestorContinues: boolean[],
  ) => {
    siblings.forEach((group, siblingIndex) => {
      const isLastSibling = siblingIndex === siblings.length - 1;
      group.rows.forEach((row, detailIndex) => {
        entries.push({
          row,
          depth,
          ancestorContinues,
          isFirstDetail: detailIndex === 0,
          isLastSibling,
        });
      });
      appendGroups(
        group.children,
        depth + 1,
        depth === 0 ? [] : [...ancestorContinues, !isLastSibling],
      );
    });
  };
  appendGroups(roots, 0, []);
  return entries;
}
