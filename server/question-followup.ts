import type { PaseoAgentHandle } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { QuestionFollowup } from "./question-tool.js";

interface Delivery {
  answer: QuestionFollowup;
  resolve(): void;
  reject(error: Error): void;
}

export interface QuestionFollowupDelivery {
  submit(answer: QuestionFollowup): Promise<void>;
  cancel(permissionId: string): void;
}

// Permission hooks provide the owning agent ID. Provider session IDs are opaque
// transport IDs and must never be used as Paseo agent IDs.
export class QuestionFollowups implements QuestionFollowupDelivery {
  private readonly targets = new Map<string, PaseoAgentHandle>();
  private readonly pending = new Map<string, Delivery>();
  private readonly running = new Set<string>();
  private readonly flushing = new Set<string>();
  private readonly scheduled = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cleanup: Array<() => void>;
  private disposed = false;

  constructor(server: PluginServerContext) {
    this.cleanup = [
      server.on("agent.permission_requested", ({ agent, request }, { paseo }) => {
        if (request.id.startsWith("paseo-question:") && agent.provider === "traecli-queue")
          this.targets.set(request.id, paseo.agents.ref(agent.id));
      }),
      server.on("agent.turn_started", ({ agent }) => {
        if (agent.provider === "traecli-queue") this.running.add(agent.id);
      }),
      server.on("agent.turn_ended", ({ agent, outcome }) => {
        this.running.delete(agent.id);
        if (outcome.kind === "canceled") this.cancelAgent(agent.id);
        else this.schedule(agent.id);
      }),
      server.on("agent.closed", ({ agent }) => this.cancelAgent(agent.id)),
      server.on("agent.archived", ({ agent }) => this.cancelAgent(agent.id)),
    ];
  }

  submit(answer: QuestionFollowup): Promise<void> {
    const target = this.targets.get(answer.permissionId);
    if (this.disposed || !target)
      return Promise.reject(new Error("无法定位问题所属会话，请重新提问。"));
    if (this.pending.has(answer.permissionId))
      return Promise.reject(new Error("这个回答正在发送，请勿重复提交。"));
    return new Promise((resolve, reject) => {
      this.pending.set(answer.permissionId, { answer, resolve, reject });
      this.schedule(target.id);
    });
  }

  cancel(permissionId: string): void {
    const delivery = this.pending.get(permissionId);
    this.pending.delete(permissionId);
    this.targets.delete(permissionId);
    delivery?.reject(new Error("问题或会话已取消，回答未继续发送。"));
  }

  dispose(): void {
    this.disposed = true;
    for (const remove of this.cleanup) remove();
    for (const timer of this.scheduled.values()) clearTimeout(timer);
    this.scheduled.clear();
    for (const id of this.targets.keys()) this.cancel(id);
    this.running.clear();
  }

  private cancelAgent(agentId: string): void {
    this.running.delete(agentId);
    const timer = this.scheduled.get(agentId);
    if (timer) clearTimeout(timer);
    this.scheduled.delete(agentId);
    for (const [id, target] of this.targets) if (target.id === agentId) this.cancel(id);
  }

  private schedule(agentId: string, delay = 0): void {
    if (this.disposed || this.running.has(agentId) || this.scheduled.has(agentId)) return;
    // Leave the lifecycle hook and permission-response stack before re-entering
    // the daemon. A turn-ended hook can run before the host finalizes its run.
    const timer = setTimeout(() => {
      this.scheduled.delete(agentId);
      void this.flush(agentId);
    }, delay);
    timer.unref?.();
    this.scheduled.set(agentId, timer);
  }

  private async flush(agentId: string): Promise<void> {
    if (this.disposed || this.running.has(agentId) || this.flushing.has(agentId)) return;
    const entry = [...this.pending].find(([id]) => this.targets.get(id)?.id === agentId);
    if (!entry) return;
    const [id, delivery] = entry;
    const target = this.targets.get(id)!;
    this.flushing.add(agentId);
    try {
      const snapshot = await target.refresh();
      if (this.pending.get(id) !== delivery) return;
      if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.status === "closed")
        throw new Error("会话已关闭，无法发送回答。");
      if (this.running.has(agentId)) return;
      if (snapshot.agent.status === "running") {
        // The turn-ended hook precedes the final idle snapshot on some hosts.
        this.schedule(agentId, 100);
        return;
      }
      await target.send(questionAnswerMessage(delivery.answer), {
        messageId: id,
        // If a user starts another turn after refresh, preserve that work.
        activeTurnBehavior: "steer",
      });
      // Acceptance can precede the turn-started hook. Serialize another answer
      // behind this turn even during that interval.
      this.running.add(agentId);
      if (this.pending.get(id) !== delivery) return;
      this.pending.delete(id);
      delivery.resolve();
    } catch (error) {
      if (this.pending.get(id) !== delivery) return;
      this.pending.delete(id);
      // Keep the target and question card so the same answer can be retried.
      delivery.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.flushing.delete(agentId);
      if ([...this.pending.keys()].some((key) => this.targets.get(key)?.id === agentId))
        this.schedule(agentId);
    }
  }
}

export function questionAnswerMessage(answer: QuestionFollowup): string {
  return [
    "对刚才问题的回答：",
    ...answer.input.questions.flatMap((question) => [
      `问题（${question.header}）：${question.question}`,
      `回答：${answer.answers[question.header]}`,
    ]),
    "请根据这些回答继续处理原任务。",
  ].join("\n");
}
