import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

const CANCEL_GRACE_MS = 2_000;
const CLOSE_TIMEOUT_MS = 1_000;
const RESTORE_TIMEOUT_MS = 10_000;

interface Request {
  method: string;
  params: Record<string, unknown>;
}

interface Session {
  id: string;
  load: Record<string, unknown>;
  configuration: Map<string, Request>;
  timer?: ReturnType<typeof setTimeout>;
  recovery?: Promise<void>;
  replaying: boolean;
  closed: boolean;
}

interface RecoveryOptions {
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  fail(error: Error): void;
}

// A final text chunk does not finish an ACP prompt. Only intervene after an
// explicit cancel whose original prompt response never arrives. Reload the same
// native session behind the SDK stream; never replay a prompt or invent success.
export class TraePromptRecovery {
  private readonly requests = new Map<string, Request>();
  private readonly sessions = new Map<string, Session>();
  private closed = false;

  constructor(private readonly options: RecoveryOptions) {}

  async beforeWrite(message: AcpStreamMessage): Promise<void> {
    if (this.closed) throw new Error("TRAE ACP transport closed");
    if (!("method" in message)) return;
    const id = record(message.params)?.sessionId;
    const session = typeof id === "string" ? this.sessions.get(id) : undefined;
    if (!session) return;
    if (message.method === "session/close") {
      this.stopSession(session);
      return;
    }
    if (message.method !== "session/cancel") await session.recovery;
    if (this.closed || (session.closed && message.method !== "session/load"))
      throw new Error("TRAE ACP session closed");
  }

  outgoing(message: AcpStreamMessage): void {
    if (this.closed || !("method" in message)) return;
    const params = record(message.params);
    if (!params) return;
    if (message.method === "session/cancel") {
      const session = this.sessions.get(String(params.sessionId));
      if (!session || session.closed || session.timer || session.recovery || !this.pending(session))
        return;
      session.timer = setTimeout(() => {
        session.timer = undefined;
        if (this.closed || session.closed || !this.pending(session)) return;
        session.recovery = this.recover(session)
          .catch((error: unknown) => {
            if (!this.closed && !session.closed) {
              this.close();
              this.options.fail(
                new Error("TRAE ACP cancellation recovery failed; reload the session", {
                  cause: error,
                }),
              );
            }
          })
          .finally(() => {
            session.recovery = undefined;
          });
      }, CANCEL_GRACE_MS);
      session.timer.unref?.();
    }
    if (
      "id" in message &&
      message.id !== null &&
      (message.method === "session/new" ||
        message.method === "session/load" ||
        message.method === "session/prompt" ||
        configurationKey(message.method, params))
    )
      this.requests.set(key(message.id), { method: message.method, params });
  }

  // Called before history/subagent projection so internal reload history cannot
  // leak into either the main timeline or child sessions.
  incoming(message: AcpStreamMessage): boolean {
    if ("method" in message) {
      const params = record(message.params);
      return (
        message.method === "session/update" &&
        typeof params?.sessionId === "string" &&
        this.sessions.get(params.sessionId)?.replaying === true
      );
    }
    if (!("id" in message) || message.id === null) return false;
    const request = this.requests.get(key(message.id));
    if (!request) return false;
    this.requests.delete(key(message.id));
    const sessionId = request.params.sessionId;
    const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
    if (session && !this.pending(session)) this.clearTimer(session);
    if (!("result" in message)) return false;
    if (request.method === "session/new" || request.method === "session/load") {
      const id = record(message.result)?.sessionId ?? sessionId;
      if (typeof id === "string")
        this.sessions.set(id, {
          id,
          load: { ...request.params, sessionId: id },
          configuration: new Map(),
          replaying: false,
          closed: false,
        });
    } else if (session) {
      const setting = configurationKey(request.method, request.params);
      if (setting) {
        // Preserve the order of the latest acknowledged native changes, after
        // model/context/permission bridges have translated the SDK requests.
        session.configuration.delete(setting);
        session.configuration.set(setting, request);
      }
    }
    return false;
  }

  close(): void {
    this.closed = true;
    for (const session of this.sessions.values()) this.stopSession(session);
    this.requests.clear();
  }

  private pending(session: Session): boolean {
    return [...this.requests.values()].some(
      (request) => request.method === "session/prompt" && request.params.sessionId === session.id,
    );
  }

  private clearTimer(session: Session): void {
    if (session.timer) clearTimeout(session.timer);
    session.timer = undefined;
  }

  private stopSession(session: Session): void {
    session.closed = true;
    this.clearTimer(session);
  }

  private async recover(session: Session): Promise<void> {
    console.warn("TRAE ACP prompt did not settle after cancel; closing and reloading session", {
      sessionId: session.id,
    });
    let stage = "session/close";
    try {
      await this.options.request(stage, { sessionId: session.id }, CLOSE_TIMEOUT_MS);
      if (this.closed || session.closed) return;
      if (this.pending(session))
        throw new Error("TRAE ACP session/close did not settle the canceled prompt");
      session.replaying = true;
      stage = "session/load";
      const deadline = Date.now() + RESTORE_TIMEOUT_MS;
      await this.options.request(stage, session.load, RESTORE_TIMEOUT_MS);
      for (const change of session.configuration.values()) {
        if (this.closed || session.closed) return;
        stage = change.method;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("TRAE ACP configuration restoration timed out");
        // eslint-disable-next-line no-await-in-loop -- Native configuration changes must retain wire order.
        await this.options.request(stage, change.params, remaining);
      }
      if (!this.closed && !session.closed)
        console.info("TRAE ACP session recovered after cancel", { sessionId: session.id });
    } catch (error) {
      if (!this.closed && !session.closed)
        console.warn("TRAE ACP cancellation recovery failed", { sessionId: session.id, stage });
      throw error;
    } finally {
      session.replaying = false;
    }
  }
}

function configurationKey(method: string, params: Record<string, unknown>): string | undefined {
  if (method === "session/set_mode" || method === "session/set_model") return method;
  if (method === "session/set_config_option" && typeof params.configId === "string")
    return `${method}:${params.configId}`;
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function key(id: string | number): string {
  return `${typeof id}:${id}`;
}
