import { SessionRecordFile } from "./session-record-file.js";
import { UsageRollout } from "./usage-rollout.js";

export { findSessionFile } from "./session-record-file.js";

// One incremental reader per native session. No global daily-usage cache and no
// conversation writes: only the selected session's usage records are parsed.
export class SessionUsageFile {
  readonly rollout: UsageRollout;
  private readonly file: SessionRecordFile;

  constructor(sessionId: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    this.file = new SessionRecordFile(sessionId, env, signal);
    this.rollout = new UsageRollout(sessionId);
  }

  async read(since: number): Promise<boolean> {
    return this.file.read((line) => this.rollout.consume(line, since));
  }
}
