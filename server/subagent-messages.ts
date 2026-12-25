import type { PaseoApi } from "@getpaseo/client";
import type { RpcOutput } from "@getpaseo/plugin";
import type {
  getSubagentMessageSources,
  SubagentMessageSource,
} from "../shared/subagent-messages.js";
import { nativeSessionIdFromHandle } from "./session-persistence.js";
import { SessionRecordFile } from "./session-record-file.js";

type Snapshot = RpcOutput<typeof getSubagentMessageSources>;
interface SentMessage extends SubagentMessageSource {
  recipientAgentId: string;
}
interface CachedRoot {
  abort: AbortController;
  logs: Map<string, MessageLog>;
  readAt: number;
  snapshot?: Snapshot;
  pending?: Promise<Snapshot>;
}

// MCP authenticates native children as their root Paseo agent. The successful
// send receipt's messageId is the exact link to the daemon's agent_message row.
// Read only the selected root and explicitly spawned, parent-verified children;
// never infer a sender from prose or alter message delivery/provenance in core.
export class TraeSubagentMessages {
  private readonly roots = new Map<string, CachedRoot>();
  private disposed = false;

  constructor(
    private readonly options: {
      env?: NodeJS.ProcessEnv;
      now?: () => number;
      intervalMs?: number;
      maxSessions?: number;
    } = {},
  ) {}

  async getSources(paseo: PaseoApi, input: { agentId: string }): Promise<Snapshot> {
    try {
      if (this.disposed) throw new Error("Disposed");
      const agent = (await paseo.agents.ref(input.agentId).refresh())?.agent;
      if (!agent || agent.provider !== "traecli-queue") return { sources: [], refreshError: null };
      const nativeId =
        nativeSessionIdFromHandle(agent.persistence?.sessionId) ??
        nativeSessionIdFromHandle(agent.runtimeInfo?.sessionId);
      if (!nativeId) return { sources: [], refreshError: null };
      const key = JSON.stringify([input.agentId, nativeId]);
      let root = this.roots.get(key);
      if (!root) {
        while (this.roots.size >= Math.max(1, this.options.maxSessions ?? 64)) {
          const oldest = this.roots.keys().next().value!;
          this.roots.get(oldest)!.abort.abort();
          this.roots.delete(oldest);
        }
        root = { abort: new AbortController(), logs: new Map(), readAt: -Infinity };
      }
      this.roots.delete(key);
      this.roots.set(key, root);
      if (root.pending) return await root.pending;
      const now = (this.options.now ?? Date.now)();
      if (root.snapshot && now - root.readAt < (this.options.intervalMs ?? 2_000))
        return root.snapshot;
      const cached = root;
      cached.pending = this.read(cached, nativeId, input.agentId)
        .then((snapshot) => {
          if (cached.abort.signal.aborted) throw new Error("Disposed");
          cached.snapshot = snapshot;
          cached.readAt = now;
          return snapshot;
        })
        .finally(() => {
          cached.pending = undefined;
        });
      return await cached.pending;
    } catch {
      return { sources: [], refreshError: "子代理消息来源暂不可用，请稍后重试。" };
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const root of this.roots.values()) root.abort.abort();
    this.roots.clear();
  }

  private async read(root: CachedRoot, nativeId: string, agentId: string): Promise<Snapshot> {
    let level: Array<{ id: string; parent?: string }> = [{ id: nativeId }];
    const visited = new Set<string>();
    const messages = new Map<string, SubagentMessageSource>();
    const ambiguous = new Set<string>();
    for (let depth = 0; level.length; depth++) {
      if (depth > 16 || root.logs.size > 512) throw new Error("Subagent history limit exceeded");
      const next: typeof level = [];
      for (let offset = 0; offset < level.length; offset += 8) {
        // Bound file concurrency, including when a task spawned many workers.
        // oxlint-disable-next-line no-await-in-loop
        const logs = await Promise.all(
          level.slice(offset, offset + 8).map(async ({ id, parent }) => {
            const key = JSON.stringify([id, parent]);
            let log = root.logs.get(key);
            if (!log) {
              if (root.logs.size >= 512) throw new Error("Subagent history limit exceeded");
              log = new MessageLog(id, parent, this.options.env ?? process.env, root.abort.signal);
              root.logs.set(key, log);
            }
            return (await log.read()) ? log : null;
          }),
        );
        for (const log of logs) {
          if (!log || visited.has(log.id)) continue;
          visited.add(log.id);
          for (const id of log.children) if (!visited.has(id)) next.push({ id, parent: log.id });
          for (const message of log.messages.values()) {
            if (message.recipientAgentId !== agentId) continue;
            const previous = messages.get(message.messageId);
            if (previous && previous.threadId !== message.threadId)
              ambiguous.add(message.messageId);
            const { recipientAgentId: _recipient, ...source } = message;
            messages.set(message.messageId, source);
          }
        }
      }
      level = next;
    }
    return {
      sources: [...messages.values()]
        .filter((source) => !ambiguous.has(source.messageId))
        .toSorted((a, b) => a.messageId.localeCompare(b.messageId)),
      refreshError: null,
    };
  }
}

class MessageLog {
  readonly children = new Set<string>();
  readonly messages = new Map<string, SentMessage>();
  private readonly file: SessionRecordFile;
  private accepted = false;
  private name: string;
  private role: string | null = null;

  constructor(
    readonly id: string,
    private readonly parent: string | undefined,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ) {
    this.name = `子代理 ${id.slice(0, 8)}`;
    this.file = new SessionRecordFile(id, env, signal);
  }

  async read(): Promise<boolean> {
    return (await this.file.read((line) => this.consume(line))) && this.accepted;
  }

  private consume(line: string): void {
    const header = line.slice(0, 600);
    const type = /"type"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    if (type !== "session_meta" && type !== "event_msg") return;
    if (
      type === "event_msg" &&
      !/"type"\s*:\s*"(?:CollabAgentToolCall|McpToolCall|collab_agent_spawn_end)"/.test(header)
    )
      return;
    const payload = object(object(JSON.parse(line)).payload);
    if (type === "session_meta") {
      const spawn = object(object(object(payload.source).subagent).thread_spawn);
      this.accepted =
        (payload.id ?? payload.session_id) === this.id &&
        (this.parent === undefined || spawn.parent_thread_id === this.parent);
      this.name = string(payload.agent_nickname) ?? string(spawn.agent_nickname) ?? this.name;
      this.role = string(payload.agent_role) ?? string(spawn.agent_role) ?? null;
      return;
    }
    if (!this.accepted) return;
    if (payload.type === "collab_agent_spawn_end" && payload.sender_thread_id === this.id) {
      const id = string(payload.new_thread_id);
      if (id && id !== this.id) this.children.add(id);
      return;
    }
    if (payload.type !== "item_completed") return;
    const item = object(payload.item);
    if (
      item.type === "CollabAgentToolCall" &&
      item.sender_thread_id === this.id &&
      (item.tool === "spawn_agent" || item.tool === "resume_agent") &&
      Array.isArray(item.receiver_thread_ids)
    ) {
      for (const id of item.receiver_thread_ids)
        if (typeof id === "string" && id && id !== this.id) this.children.add(id);
      return;
    }
    if (
      this.parent === undefined ||
      item.type !== "McpToolCall" ||
      item.server !== "paseo" ||
      item.tool !== "send_agent_prompt" ||
      item.status !== "completed"
    )
      return;
    const recipientAgentId = string(object(item.arguments).agentId);
    const messageId = sentMessageId(item.result);
    if (recipientAgentId && messageId)
      this.messages.set(messageId, {
        messageId,
        recipientAgentId,
        threadId: this.id,
        name: this.name,
        role: this.role,
      });
  }
}

function sentMessageId(value: unknown): string | undefined {
  const result = object(value);
  if (result.isError === true) return;
  const structured = object(result.structuredContent);
  if (structured.success === true) return string(structured.messageId);
  if (!Array.isArray(result.content)) return;
  for (const part of result.content) {
    const text = object(part).text;
    if (typeof text !== "string") continue;
    try {
      const receipt = object(JSON.parse(text));
      if (receipt.success === true) return string(receipt.messageId);
    } catch {
      // Ordinary tool text is not a successful send receipt.
    }
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
