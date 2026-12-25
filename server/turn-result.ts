import type { PaseoApi } from "@getpaseo/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { getTurnResult } from "../shared/turn-result.js";
import { nativeSessionIdFromHandle } from "./session-persistence.js";
import { SessionRecordFile } from "./session-record-file.js";

type Result = RpcOutput<typeof getTurnResult>;
interface TurnResult {
  state: "completed" | "canceled" | "failed" | "started";
  order: number;
  text?: string;
}

class ResultUnavailable extends Error {}

// Read on demand without retaining conversation text between clicks. Only the
// daemon-verified session and explicitly attributed turns can supply a result.
export class TraeTurnResult {
  private readonly reads = new Set<AbortController>();
  private disposed = false;

  constructor(private readonly options: { env?: NodeJS.ProcessEnv } = {}) {}

  async getResult(paseo: PaseoApi, input: RpcInput<typeof getTurnResult>): Promise<Result> {
    if (this.disposed) throw new ResultUnavailable("最终回答读取已停止，请稍后重试。");
    if (this.reads.size >= 8) throw new ResultUnavailable("正在读取的最终回答过多，请稍后重试。");
    const abort = new AbortController();
    this.reads.add(abort);
    try {
      const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
      if (abort.signal.aborted) throw new ResultUnavailable("最终回答读取已取消。");
      if (!agent || agent.provider !== "traecli-queue" || agent.archivedAt)
        throw new ResultUnavailable("当前代理的最终回答不可读取，请检查代理状态。");
      const sessionIds = [
        nativeSessionIdFromHandle(agent.persistence?.sessionId),
        nativeSessionIdFromHandle(agent.runtimeInfo?.sessionId),
      ].filter((id): id is string => Boolean(id));
      if (!sessionIds.length || sessionIds.some((id) => id !== input.source.sessionId))
        throw new ResultUnavailable("本轮来源与代理当前会话不一致，无法读取最终回答。");

      const turnIds = new Set(input.source.turnIds);
      const turns = new Map<string, TurnResult>();
      let order = 0;
      const file = new SessionRecordFile(
        sessionIds[0],
        this.options.env ?? process.env,
        abort.signal,
      );
      const identified = await file.read((line) => {
        const header = line.slice(0, 600);
        if (/"type"\s*:\s*"([^"]+)"/.exec(header)?.[1] !== "event_msg") return;
        if (!/"type"\s*:\s*"(?:task_started|task_complete|turn_aborted|task_failed)"/.test(header))
          return;
        const payload = JSON.parse(line)?.payload;
        if (
          typeof payload?.turn_id !== "string" ||
          !turnIds.has(payload.turn_id) ||
          (payload.thread_id !== undefined && payload.thread_id !== sessionIds[0])
        )
          return;
        switch (payload.type) {
          case "task_complete":
            turns.set(payload.turn_id, {
              state: "completed",
              order: order++,
              ...(typeof payload.last_agent_message === "string" &&
              payload.last_agent_message.trim()
                ? { text: payload.last_agent_message }
                : {}),
            });
            break;
          case "task_started":
          case "turn_aborted":
          case "task_failed":
            turns.set(payload.turn_id, {
              state:
                payload.type === "turn_aborted"
                  ? "canceled"
                  : payload.type === "task_failed"
                    ? "failed"
                    : "started",
              order: order++,
            });
            break;
        }
      });
      if (abort.signal.aborted) throw new ResultUnavailable("最终回答读取已取消。");
      if (!identified)
        throw new ResultUnavailable("本轮会话记录尚未落盘，暂无法读取最终回答，请稍后重试。");
      let result: Result | undefined;
      let latest: TurnResult | undefined;
      let completedAt = -1;
      for (const [turnId, turn] of turns) {
        if (!latest || turn.order > latest.order) latest = turn;
        if (turn.state === "completed" && turn.text && turn.order > completedAt) {
          result = { text: turn.text, turnId };
          completedAt = turn.order;
        }
      }
      if (result) return result;
      if (latest?.state === "canceled")
        throw new ResultUnavailable("本轮已取消，未记录完整的最终回答。");
      if (latest?.state === "failed")
        throw new ResultUnavailable("本轮执行异常，未记录完整的最终回答。");
      if (latest?.state === "completed") throw new ResultUnavailable("本轮未记录非空的最终回答。");
      throw new ResultUnavailable("本轮完整最终回答尚未落盘，请稍后重试。");
    } catch (error) {
      if (abort.signal.aborted) throw new ResultUnavailable("最终回答读取已取消。");
      if (error instanceof ResultUnavailable) throw error;
      // Never return local paths, malformed records or raw daemon errors.
      throw new ResultUnavailable("最终回答读取异常，请检查本机会话记录后重试。");
    } finally {
      abort.abort();
      this.reads.delete(abort);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const abort of this.reads) abort.abort();
    this.reads.clear();
  }
}
