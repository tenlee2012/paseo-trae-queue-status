import { z } from "zod";
import type { ModelStatus } from "../shared/model-status.js";
import type { ModelUsageSnapshot } from "../shared/model-usage.js";
import { usageDetailPeriodSchema } from "../shared/session-usage-details.js";
import { usageForModel } from "./model-usage.js";
import type { SessionUsageSortKey } from "./session-usage-state.js";
import { compareMetric, type SortDirection } from "./table-sort.js";

export const modelStatusPanelStateSchema = z.object({
  query: z.string().max(200),
  filter: z.enum(["all", "busy", "quota"]),
  sort: z.enum(["name", "load", "quota", "today", "week"]),
  // Older tabs only stored the column. Keep their original sort direction.
  sortDirection: z.enum(["asc", "desc"]).optional(),
  view: z.enum(["models", "usage-details"]).optional(),
  usagePeriod: usageDetailPeriodSchema.optional(),
  detailQuery: z.string().max(200).optional(),
  detailSort: z.enum(["tokens", "time"]).optional(),
  detailSortDirection: z.enum(["asc", "desc"]).optional(),
});

export type ModelStatusPanelState = z.output<typeof modelStatusPanelStateSchema>;

export const defaultModelStatusPanelState: ModelStatusPanelState = {
  query: "",
  filter: "all",
  sort: "quota",
  sortDirection: "desc",
  view: "models",
  usagePeriod: "today",
  detailQuery: "",
  detailSort: "tokens",
  detailSortDirection: "desc",
};

export function modelSortDirection(state: ModelStatusPanelState): SortDirection {
  return state.sortDirection ?? (state.sort === "name" || state.sort === "load" ? "asc" : "desc");
}

export function toggleModelSort(
  state: ModelStatusPanelState,
  sort: ModelStatusPanelState["sort"],
): ModelStatusPanelState {
  return {
    ...state,
    sort,
    sortDirection:
      state.sort === sort
        ? modelSortDirection(state) === "asc"
          ? "desc"
          : "asc"
        : modelSortDirection({ ...state, sort, sortDirection: undefined }),
  };
}

export function toggleSessionUsageSort(
  state: ModelStatusPanelState,
  key: SessionUsageSortKey,
): ModelStatusPanelState {
  const sort = state.detailSort ?? "tokens";
  const direction = state.detailSortDirection ?? "desc";
  return {
    ...state,
    detailSort: key,
    detailSortDirection: sort === key ? (direction === "asc" ? "desc" : "asc") : "desc",
  };
}

export function selectModels(
  models: readonly ModelStatus[],
  state: ModelStatusPanelState,
  usageSnapshot?: ModelUsageSnapshot | null,
): ModelStatus[] {
  const query = state.query.trim().toLowerCase();
  const direction = modelSortDirection(state);
  const usage = new Map(
    usageSnapshot
      ? models.map((model) => [model.id, usageForModel(usageSnapshot, model)] as const)
      : [],
  );
  return (
    models
      .filter((model) => {
        if (!`${model.name}\n${model.id}`.toLowerCase().includes(query)) return false;
        if (state.filter === "busy") return model.loadPercent !== null && model.loadPercent >= 100;
        if (state.filter === "quota") return model.weeklyQuotaApplies;
        return true;
      })
      // filter creates a new array; sort keeps the input intact and supports mobile Hermes.
      // oxlint-disable-next-line unicorn/no-array-sort
      .sort((left, right) => {
        const name = left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
        if (state.sort === "name") return name * (direction === "asc" ? 1 : -1);
        if (state.sort === "load")
          return compareMetric(left.loadPercent, right.loadPercent, direction) || name;
        if (state.sort === "quota")
          return (
            compareMetric(
              left.weeklyQuotaRemainingPercent,
              right.weeklyQuotaRemainingPercent,
              direction,
            ) || name
          );
        if (state.sort === "today" || state.sort === "week") {
          const key = state.sort === "today" ? "todayTokens" : "weekTokens";
          return (
            compareMetric(usage.get(left.id)?.[key], usage.get(right.id)?.[key], direction) || name
          );
        }
        return name;
      })
  );
}
