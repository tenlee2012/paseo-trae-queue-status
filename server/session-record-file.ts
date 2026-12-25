import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface SessionRecordPosition {
  offset: number;
  length: number;
}

// Incremental, read-only access to one explicitly identified native rollout.
// Consumers select records without replaying inherited prompts or tool output.
export class SessionRecordFile {
  private readonly root: string;
  private path: string | null = null;
  private ino: number | null = null;
  private offset = 0;
  private anchor = Buffer.alloc(0);
  private identified = false;

  get artifactDirectory(): string | null {
    return this.identified && this.path ? `${this.path.slice(0, -6)}.artifacts` : null;
  }

  constructor(
    private readonly sessionId: string,
    env: NodeJS.ProcessEnv,
    private readonly signal: AbortSignal,
  ) {
    this.root = resolve(env.TRAECLI_HOME || join(env.TRAE_HOME || join(homedir(), ".trae"), "cli"));
  }

  async read(consume: (line: string, position: SessionRecordPosition) => void): Promise<boolean> {
    if (this.signal.aborted) return false;
    if (this.path) {
      try {
        await stat(this.path);
      } catch (error) {
        if (!isMissing(error)) throw error;
        this.path = null;
      }
    }
    if (!this.path) {
      for (const directory of ["sessions", "archived_sessions"]) {
        // Only index filenames, never read unrelated conversations.
        // oxlint-disable-next-line no-await-in-loop
        this.path = await findSessionFile(join(this.root, directory), this.sessionId);
        if (this.path) break;
      }
    }
    if (!this.path) return false;
    const info = await stat(this.path);
    if ((this.ino !== null && this.ino !== info.ino) || info.size < this.offset)
      throw new Error("Native session file changed");
    if (this.anchor.length) {
      const handle = await open(this.path, "r");
      try {
        const bytes = Buffer.alloc(this.anchor.length);
        await handle.read(bytes, 0, bytes.length, this.offset - bytes.length);
        if (!bytes.equals(this.anchor)) throw new Error("Native session file was rewritten");
      } finally {
        await handle.close();
      }
    }
    this.ino = info.ino;
    if (info.size === this.offset) return this.identified;
    const stream = createReadStream(this.path, {
      start: this.offset,
      end: info.size - 1,
      signal: this.signal,
    });
    let remainder = Buffer.alloc(0);
    for await (const chunk of stream) {
      const buffer = Buffer.concat([remainder, chunk]);
      let start = 0;
      let newline: number;
      while ((newline = buffer.indexOf(10, start)) !== -1) {
        const line = buffer.toString("utf8", start, newline);
        if (/"type"\s*:\s*"([^"]+)"/.exec(line.slice(0, 250))?.[1] === "session_meta") {
          const record = JSON.parse(line);
          if ((record.payload?.id ?? record.payload?.session_id) !== this.sessionId)
            throw new Error("Native session identity mismatch");
          this.identified = true;
        }
        if (this.identified) consume(line, { offset: this.offset, length: newline - start });
        this.offset += newline + 1 - start;
        this.anchor = Buffer.from(buffer.subarray(Math.max(start, newline + 1 - 64), newline + 1));
        start = newline + 1;
      }
      // Leave a partly flushed JSONL record for the next read.
      remainder = buffer.subarray(start);
    }
    return this.identified;
  }

  async readRecord(position: SessionRecordPosition): Promise<string> {
    if (!this.identified || !this.path || this.signal.aborted)
      throw new Error("Native session record unavailable");
    const handle = await open(this.path, "r");
    try {
      const bytes = Buffer.alloc(position.length);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, position.offset);
      if (bytesRead !== bytes.length || this.signal.aborted)
        throw new Error("Native session record unavailable");
      return bytes.toString("utf8");
    } finally {
      await handle.close();
    }
  }
}

export async function findSessionFile(
  directory: string,
  sessionId: string,
): Promise<string | null> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isFile() &&
        (entry.name === `${sessionId}.jsonl` || entry.name.endsWith(`-${sessionId}.jsonl`))
      )
        return join(directory, entry.name);
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.endsWith(".artifacts")) continue;
      // oxlint-disable-next-line no-await-in-loop
      const path = await findSessionFile(join(directory, entry.name), sessionId);
      if (path) return path;
    }
    return null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
