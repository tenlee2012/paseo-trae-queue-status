import { createManagedProcessAcpConnection } from "./acp-connector.js";
import type { ManagedAcpConnection } from "./acp-model-recovery.js";
import { cleanTraePrompt } from "./prompt-text.js";
import { traeSessionPageSchema } from "./session-list.js";

interface SessionTitleOptions {
  command: () => string;
  env: NodeJS.ProcessEnv;
  fallbackModel?: (model: string) => Promise<string | undefined>;
}

// Query saved names through the existing native ACP transport. No sessions are
// opened and no prompt previews or conversation bodies are read for the list.
export class TraeSessionTitles {
  private readonly connections = new Set<ManagedAcpConnection>();
  private disposed = false;

  constructor(private readonly options: SessionTitleOptions) {}

  async read(sessionIds: readonly string[]): Promise<Map<string, string>> {
    const wanted = new Set(sessionIds);
    const titles = new Map<string, string>();
    if (!wanted.size) return titles;
    if (this.disposed) throw new Error("Session title service is closed");
    const connection = createManagedProcessAcpConnection({
      command: this.options.command(),
      args: ["acp", "serve"],
      env: this.options.env,
      fallbackModel: this.options.fallbackModel,
    });
    this.connections.add(connection);
    try {
      await connection.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "paseo", version: "1" },
        clientCapabilities: {},
      });
      const cursors = new Set<string>();
      const deadline = Date.now() + 60_000;
      let cursor: string | undefined;
      do {
        if (Date.now() > deadline) throw new Error("TRAE session title query timed out");
        // Native pagination is ordered; stop once all requested sessions appear.
        const page = traeSessionPageSchema.parse(
          // oxlint-disable-next-line no-await-in-loop
          await connection.request("session/list", { cursor }),
        );
        for (const session of page.sessions) {
          if (!wanted.delete(session.sessionId)) continue;
          const title = session.title ? cleanTraePrompt(session.title) : "";
          if (title) titles.set(session.sessionId, title);
        }
        cursor = page.nextCursor || undefined;
        if (cursor && cursors.has(cursor))
          throw new Error("TRAE returned a repeated session cursor");
        if (cursor) cursors.add(cursor);
      } while (cursor && wanted.size);
      return titles;
    } finally {
      this.connections.delete(connection);
      await connection.stream.readable.cancel();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all(
      [...this.connections].map((connection) => connection.stream.readable.cancel()),
    );
    this.connections.clear();
  }
}
