import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { cleanTraePrompt } from "./prompt-text.js";

const recordSchema = z.object({ type: z.string(), payload: z.record(z.string(), z.unknown()) });
const messageSchema = z.object({
  type: z.literal("message"),
  role: z.literal("user"),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const MAX_PREVIEW_BYTES = 1024 * 1024;
const INDEX_TTL_MS = 15_000;
const INDEX_RETRY_MS = 1000;
const MAX_CACHED_PREVIEWS = 5000;

// ACP's list response has no prompt preview. Read only a bounded prefix of the
// corresponding local rollout, including both legacy and paginated histories.
// These files are metadata enrichment, never the authority for import handles.
export class TraeSessionPreviews {
  private readonly root: string;
  private paths: Promise<Map<string, string>> | undefined;
  private indexExpiresAt = 0;
  private generation = 0;
  private readonly cache = new Map<string, { signature: string; text: string | undefined }>();
  private readonly pending = new Map<string, Promise<string | undefined>>();

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.root = resolve(
      env.TRAECLI_HOME || join(env.TRAE_HOME || join(homedir(), ".trae"), "cli"),
      "sessions",
    );
  }

  invalidateIndex() {
    this.paths = undefined;
    this.pending.clear();
    this.generation++;
  }

  read(sessionId: string): Promise<string | undefined> {
    const existing = this.pending.get(sessionId);
    if (existing) return existing;
    const pending = this.readCurrent(sessionId, this.generation).finally(() => {
      if (this.pending.get(sessionId) === pending) this.pending.delete(sessionId);
    });
    this.pending.set(sessionId, pending);
    return pending;
  }

  private async readCurrent(sessionId: string, generation: number): Promise<string | undefined> {
    try {
      if (!this.paths || Date.now() >= this.indexExpiresAt) {
        this.indexExpiresAt = Date.now() + INDEX_TTL_MS;
        const paths = this.index().catch((error: unknown) => {
          // Avoid rescanning a missing/unreadable directory for every row.
          if (this.paths === paths) this.indexExpiresAt = Date.now() + INDEX_RETRY_MS;
          throw error;
        });
        this.paths = paths;
      }
      const path = (await this.paths).get(sessionId);
      if (!path) {
        if (generation === this.generation) this.cache.delete(sessionId);
        return undefined;
      }
      const info = await stat(path);
      const signature = JSON.stringify([
        path,
        info.dev,
        info.ino,
        info.size,
        info.mtimeMs,
        info.ctimeMs,
      ]);
      const cached = this.cache.get(sessionId);
      if (cached?.signature === signature) {
        this.cache.delete(sessionId);
        this.cache.set(sessionId, cached);
        return cached.text;
      }
      const text = (await this.readFile(path, sessionId))?.slice(0, 1000);
      if (generation !== this.generation) return text;
      this.cache.delete(sessionId);
      this.cache.set(sessionId, { signature, text });
      while (this.cache.size > MAX_CACHED_PREVIEWS)
        this.cache.delete(this.cache.keys().next().value!);
      return text;
    } catch {
      // Retry file failures; an index failure only has a short backoff.
      if (generation === this.generation) this.cache.delete(sessionId);
      return undefined;
    }
  }

  private async readFile(path: string, sessionId: string): Promise<string | undefined> {
    let remainder = "";
    let identified = false;
    const stream = createReadStream(path, {
      encoding: "utf8",
      highWaterMark: 16 * 1024,
      end: MAX_PREVIEW_BYTES - 1,
    });
    for await (const chunk of stream) {
      remainder += chunk;
      let newline: number;
      while ((newline = remainder.indexOf("\n")) !== -1) {
        const line = remainder.slice(0, newline);
        remainder = remainder.slice(newline + 1);
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          continue;
        }
        const record = recordSchema.safeParse(value);
        if (!record.success) continue;
        const { type, payload } = record.data;
        if (type === "session_meta") {
          if ((payload.id ?? payload.session_id) !== sessionId) return undefined;
          identified = true;
        }
        if (!identified) continue;
        if (type === "event_msg" && payload.type === "user_message") {
          if (typeof payload.message === "string") {
            const text = previewText(payload.message);
            if (text) return text;
          }
        }
        const items =
          type === "history_mutation" && Array.isArray(payload.items)
            ? payload.items
            : type === "response_item"
              ? [payload]
              : [];
        for (const item of items) {
          const message = messageSchema.safeParse(item);
          if (!message.success) continue;
          const text = previewText(
            message.data.content
              .filter((part) => part.type === "input_text" || part.type === "text")
              .map((part) => previewText(part.text ?? ""))
              .join("\n"),
          );
          if (text) return text;
          if (!text && message.data.content.some((part) => /image/.test(part.type)))
            return "[图片]";
        }
      }
    }
    return undefined;
  }

  private async index(): Promise<Map<string, string>> {
    const paths = new Map<string, string>();
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory() && !entry.name.endsWith(".artifacts")) {
          // oxlint-disable-next-line no-await-in-loop
          await walk(path);
        } else if (entry.isFile()) {
          const id = /-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i.exec(entry.name)?.[1];
          if (id) paths.set(id, path);
        }
      }
    };
    await walk(this.root);
    return paths;
  }
}

function previewText(text: string): string {
  const cleaned = cleanTraePrompt(text).replace(
    /^(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*|<environment_context>[\s\S]*?<\/environment_context>\s*)+/,
    "",
  );
  return /^(?:<environment_context>|<system-reminder>|# AGENTS\.md instructions|<permissions instructions>)/.test(
    cleaned,
  )
    ? ""
    : cleaned;
}
