import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { QueueStatusData } from "../shared/queue-status.js";
import {
  queueStatusStream,
  type QueueStatusStreamEvent,
  type QueueStatusStreamInput,
} from "../shared/queue-status-stream.js";
import { nativeSessionIdFromHandle } from "../shared/session-persistence.js";

type Listener = (status: QueueStatusData | null) => void;

export class TraeLiveQueues {
  private readonly active = new Map<string, { owner: string; status: QueueStatusData }>();
  private readonly listeners = new Map<string, Set<Listener>>();

  update(nativeId: string, owner: string, status: QueueStatusData): void {
    if (status.active) {
      this.active.set(nativeId, { owner, status });
      this.publish(nativeId, status);
    } else if (this.active.get(nativeId)?.owner === owner) {
      this.active.delete(nativeId);
      this.publish(nativeId, null);
    }
  }

  release(owner: string): void {
    for (const [nativeId, entry] of this.active) {
      if (entry.owner !== owner) continue;
      this.active.delete(nativeId);
      this.publish(nativeId, null);
    }
  }

  watch(nativeId: string, listener: Listener): () => void {
    const listeners = this.listeners.get(nativeId) ?? new Set<Listener>();
    this.listeners.set(nativeId, listeners);
    listeners.add(listener);
    listener(this.active.get(nativeId)?.status ?? null);
    return () => {
      if (listeners.delete(listener) && !listeners.size) this.listeners.delete(nativeId);
    };
  }

  private publish(nativeId: string, status: QueueStatusData | null): void {
    for (const listener of this.listeners.get(nativeId) ?? []) listener(status);
  }
}

interface QueueStreamContext {
  paseo: PaseoApi;
  push(event: QueueStatusStreamEvent): Promise<void>;
  signal: AbortSignal;
}

export function registerQueueStatusStream(server: PluginServerContext, queues: TraeLiveQueues) {
  if (!queueStatusStream) return;
  const subscriptions = server as PluginServerContext & {
    handle(
      contract: NonNullable<typeof queueStatusStream>,
      handler: (input: QueueStatusStreamInput, context: QueueStreamContext) => void,
    ): void;
  };
  subscriptions.handle(queueStatusStream, ({ agentId }, { paseo, push, signal }) => {
    if (signal.aborted) return;
    const agent = paseo.agents.ref(agentId);
    let nativeId: string | undefined;
    let unwatch: (() => void) | undefined;
    let sawUpdate = false;
    const publish: Listener = (status) => {
      void push({ status }).catch(() => undefined);
    };
    const bind = (snapshot?: PaseoAgent) => {
      if (signal.aborted) return;
      const next =
        snapshot?.provider === "traecli-queue" && !snapshot.archivedAt
          ? nativeSessionIdFromHandle(
              snapshot.persistence?.sessionId ?? snapshot.runtimeInfo?.sessionId,
            )
          : undefined;
      if (nativeId === next) return;
      nativeId = next;
      unwatch?.();
      if (next) unwatch = queues.watch(next, publish);
      else {
        unwatch = undefined;
        publish(null);
      }
    };
    const unsubscribe = agent.subscribe((update) => {
      sawUpdate = true;
      bind(update.kind === "upsert" ? update.agent : undefined);
    });
    signal.addEventListener(
      "abort",
      () => {
        unsubscribe();
        unwatch?.();
      },
      { once: true },
    );
    void agent.refresh().then(
      (result) => {
        if (!sawUpdate) bind(result?.agent);
        return undefined;
      },
      () => undefined,
    );
  });
}
