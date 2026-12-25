import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { getTurnCost, getTurnUsage, type TurnUsageData } from "../../shared/turn-usage.js";

export interface TurnCostTarget {
  agentId: string;
  hostId: string;
  timestamp: number;
}

// Query in the timeline's host context, not the tooltip's separate React root.
// Old totals and null costs can recover without rewriting conversation history.
export function useTurnUsageDetails(data: TurnUsageData, target: TurnCostTarget, visible: boolean) {
  const readCost = useRpc(getTurnCost);
  const readUsage = useRpc(getTurnUsage);
  const source = data.state === "unavailable" ? data.source : undefined;
  const recovery = useQuery({
    queryKey: ["trae-turn-usage-recovery", target.hostId, target.agentId, source],
    queryFn: () => (source ? readUsage({ agentId: target.agentId, source }) : null),
    enabled: visible && source !== undefined,
    staleTime: 0,
    retry: false,
  });
  const query = useQuery({
    queryKey: ["trae-turn-cost", target.hostId, target.agentId, target.timestamp, data],
    queryFn: () => readCost({ agentId: target.agentId, timestamp: target.timestamp, usage: data }),
    enabled: visible && data.state === "ready" && data.cost == null,
    refetchInterval: (state) => (state.state.data?.cost == null ? 5_000 : false),
    staleTime: 0,
    retry: false,
  });
  const cost = data.cost ?? query.data?.cost;
  const recovering = visible && source !== undefined && recovery.isFetching;
  return useMemo((): TurnUsageData => {
    if (recovery.data) return { ...data, ...recovery.data, state: "ready" };
    if (recovering) return { ...data, state: "pending" };
    return cost == null || cost === data.cost ? data : { ...data, cost };
  }, [data, cost, recovery.data, recovering]);
}
