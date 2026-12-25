import { basename } from "node:path";
import type { ProviderInput, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { ReadSessionTitleFilter, SessionTitleFilter } from "../shared/session-filter.js";
import { cleanTraePrompt, isInternalTraeSession } from "./prompt-text.js";
import { TraeSessionPreviews } from "./session-previews.js";
import { canonicalSessionCwd, workspaceSessionPersistence } from "./session-persistence.js";

export const traeSessionPageSchema = z.object({
  sessions: z.array(
    z.object({
      sessionId: z.string().min(1),
      cwd: z.string(),
      title: z.string().nullish(),
      updatedAt: z.string().nullish(),
    }),
  ),
  nextCursor: z.string().nullish(),
});
type NativeRequest = (method: string, params: unknown) => Promise<unknown>;
type SessionInput = Extract<ProviderInput, { type: "sessions" }>;
type NativePage = z.output<typeof traeSessionPageSchema>;
type CatalogSnapshot = {
  createdAt: number;
  pages: Map<string | undefined, Promise<NativePage>>;
  sessionCount: number;
};
const CATALOG_TTL_MS = 15_000;
const MAX_CACHED_PAGES = 100;
const MAX_CACHED_SESSIONS = 10_000;
const PREVIEW_CONCURRENCY = 8;

// Owned by the provider registration, not an individual connection or query.
// Cache native pages lazily so opening the panel does not scan all history.
export class TraeSessionCatalog {
  private snapshot: CatalogSnapshot | undefined;
  private readonly previews: TraeSessionPreviews;

  constructor(
    env?: NodeJS.ProcessEnv,
    private readonly readSessionFilter?: ReadSessionTitleFilter,
  ) {
    this.previews = new TraeSessionPreviews(env);
  }

  invalidate() {
    this.snapshot = undefined;
    this.previews.invalidateIndex();
  }

  async list(request: NativeRequest, input: SessionInput): Promise<ProviderSessionSummary[]> {
    if (!this.snapshot || Date.now() - this.snapshot.createdAt >= CATALOG_TTL_MS) {
      this.snapshot = { createdAt: Date.now(), pages: new Map(), sessionCount: 0 };
      this.previews.invalidateIndex();
    }
    const snapshot = this.snapshot;
    const filter = this.readSessionFilter ? await this.readSessionFilter() : undefined;
    return readSessions(
      (cursor) => this.page(snapshot, request, cursor),
      input,
      this.previews,
      filter,
    ).catch((error: unknown) => {
      // A failed cursor or malformed page must be retryable immediately.
      if (this.snapshot === snapshot) this.invalidate();
      throw error;
    });
  }

  private page(snapshot: CatalogSnapshot, request: NativeRequest, cursor?: string) {
    const cached = snapshot.pages.get(cursor);
    if (cached) return cached;
    const pending = request("session/list", { cursor })
      .then((value) => {
        const page = traeSessionPageSchema.parse(value);
        if (snapshot.pages.get(cursor) === pending) {
          if (snapshot.sessionCount + page.sessions.length <= MAX_CACHED_SESSIONS)
            snapshot.sessionCount += page.sessions.length;
          else snapshot.pages.delete(cursor);
        }
        return page;
      })
      .catch((error: unknown) => {
        if (snapshot.pages.get(cursor) === pending) snapshot.pages.delete(cursor);
        throw error;
      });
    if (snapshot.pages.size < MAX_CACHED_PAGES && snapshot.sessionCount < MAX_CACHED_SESSIONS)
      snapshot.pages.set(cursor, pending);
    return pending;
  }
}

export function listTraeSessions(
  request: NativeRequest,
  input: SessionInput,
  env?: NodeJS.ProcessEnv,
): Promise<ProviderSessionSummary[]> {
  return new TraeSessionCatalog(env).list(request, input);
}

async function readSessions(
  pageAt: (cursor?: string) => Promise<NativePage>,
  input: SessionInput,
  previews: TraeSessionPreviews,
  filter?: SessionTitleFilter,
): Promise<ProviderSessionSummary[]> {
  const directories = new Map<string, Promise<string>>();
  const canonicalCwd = (path: string) => {
    let directory = directories.get(path);
    if (!directory) {
      directory = canonicalSessionCwd(path);
      directories.set(path, directory);
    }
    return directory;
  };
  const cwd = input.cwd ? await canonicalCwd(input.cwd) : undefined;
  const query = input.query?.trim().toLowerCase();
  const sessions: ProviderSessionSummary[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  const deadline = Date.now() + 60_000;
  let cursor: string | undefined;
  do {
    if (Date.now() > deadline) throw new Error("TRAE session listing timed out; narrow the search");
    // Paseo's built-in "This workspace" tab uses cwd as a source filter.
    // Match canonical directories before previews, search and the result limit;
    // keep reading pages when a page only contains other directories.
    // oxlint-disable-next-line no-await-in-loop
    const page = await pageAt(cursor);
    for (let start = 0; start < page.sessions.length; ) {
      if (Date.now() > deadline)
        throw new Error("TRAE session listing timed out; narrow the search");
      const size = Math.min(
        PREVIEW_CONCURRENCY,
        input.limit ? input.limit - sessions.length : Infinity,
      );
      const batch = page.sessions.slice(start, start + size).filter((session) => {
        if (ids.has(session.sessionId)) return false;
        ids.add(session.sessionId);
        return true;
      });
      start += size;
      // Keep source ordering and filtering before the limit while bounding I/O.
      // oxlint-disable-next-line no-await-in-loop
      const summaries = await Promise.all(
        batch.map(async (session): Promise<ProviderSessionSummary | undefined> => {
          const title = session.title ? cleanTraePrompt(session.title) : undefined;
          if (title && isInternalTraeSession(title)) return undefined;
          if (filter && !filter(title)) return undefined;
          const sourceCwd = await canonicalCwd(session.cwd);
          if (cwd !== undefined && sourceCwd !== cwd) return undefined;
          const preview = await previews.read(session.sessionId);
          if (preview && isInternalTraeSession(preview)) return undefined;
          if (
            query &&
            ![title, preview, basename(session.cwd.replaceAll("\\", "/"))].some((value) =>
              value?.toLowerCase().includes(query),
            )
          )
            return undefined;
          return {
            persistence: workspaceSessionPersistence(
              { version: 1, data: { sessionId: session.sessionId } },
              cwd ?? sourceCwd,
            ),
            cwd: input.cwd ?? session.cwd,
            title: title || undefined,
            description: preview,
            updatedAt: session.updatedAt ?? undefined,
          };
        }),
      );
      for (const summary of summaries) {
        if (summary) sessions.push(summary);
        if (input.limit && sessions.length >= input.limit) return sessions;
      }
    }
    cursor = page.nextCursor || undefined;
    if (cursor && cursors.has(cursor))
      throw new Error("TRAE CLI returned a repeated session cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return sessions;
}
