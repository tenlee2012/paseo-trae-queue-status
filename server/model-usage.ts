import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { RpcOutput } from "@getpaseo/plugin";
import type { getModelUsage, ModelUsageSnapshot } from "../shared/model-usage.js";
import type { ReadSessionTitleFilter } from "../shared/session-filter.js";
import type {
  getSessionUsageDetails,
  ResponseSummary,
  SessionUsageDetailsSnapshot,
} from "../shared/session-usage-details.js";
import { UsageRollout, usageModel } from "./usage-rollout.js";
import { addCosts, emptyPriceCatalog, type ModelPricingSource } from "./model-pricing.js";

const SMALL_FILE_FAST_READ_BYTES = 512 * 1024;

interface CachedFile {
  ino: number;
  size: number;
  mtimeMs: number;
  offset: number;
  anchor: Buffer;
  retainedSince: number;
  hasUsageMarkers: boolean;
  rollout: UsageRollout;
}

interface UsageOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  intervalMs?: number;
  pricing?: ModelPricingSource;
  titles?: { read(sessionIds: readonly string[]): Promise<Map<string, string>> };
  readSessionFilter?: ReadSessionTitleFilter;
}

export function usagePeriods(now: number) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const week = new Date(today);
  week.setDate(week.getDate() - ((week.getDay() + 6) % 7));
  return {
    todayStart: today.getTime(),
    yesterdayStart: yesterday.getTime(),
    weekStart: week.getTime(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export class TraeModelUsage {
  private readonly root: string;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly pricing?: ModelPricingSource;
  private readonly titles?: UsageOptions["titles"];
  private readonly readSessionFilter?: ReadSessionTitleFilter;
  private files = new Map<string, CachedFile>();
  private snapshot: ModelUsageSnapshot | null = null;
  private rawDetails: SessionUsageDetailsSnapshot | null = null;
  private detailsSnapshot: SessionUsageDetailsSnapshot | null = null;
  private detailsRefreshError: string | null = null;
  private sessionTitles = new Map<string, string>();
  private pending: Promise<RpcOutput<typeof getModelUsage>> | null = null;
  private detailsPending: Promise<RpcOutput<typeof getSessionUsageDetails>> | null = null;
  private abort = new AbortController();

  constructor(options: UsageOptions = {}) {
    const env = options.env ?? process.env;
    this.root = resolve(
      env.TRAECLI_HOME || join(env.TRAE_HOME || join(options.home ?? homedir(), ".trae"), "cli"),
    );
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? 30_000;
    this.pricing = options.pricing;
    this.titles = options.titles;
    this.readSessionFilter = options.readSessionFilter;
  }

  getStatus(): Promise<RpcOutput<typeof getModelUsage>> {
    if (this.pending) return this.pending;
    const now = this.now();
    const periods = usagePeriods(now);
    if (
      this.snapshot &&
      this.snapshot.todayStart === periods.todayStart &&
      this.snapshot.weekStart === periods.weekStart &&
      now - this.snapshot.refreshedAt < this.intervalMs
    ) {
      return Promise.resolve({ snapshot: this.snapshot, refreshError: null });
    }
    this.pending = this.read(now).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  getDetails(): Promise<RpcOutput<typeof getSessionUsageDetails>> {
    const snapshot = this.getDetailsSnapshot();
    const readSessionFilter = this.readSessionFilter;
    if (!readSessionFilter) return snapshot;
    return snapshot.then(async (result) => {
      if (!result.snapshot) return result;
      // Read settings after title enrichment, including cached and fallback snapshots.
      const filter = await readSessionFilter();
      if (this.abort.signal.aborted)
        return { snapshot: null, refreshError: "本机用量服务已关闭。" };
      return {
        ...result,
        snapshot: {
          ...result.snapshot,
          sessions: result.snapshot.sessions.filter((session) => filter(session.title)),
        },
      };
    });
  }

  private getDetailsSnapshot(): Promise<RpcOutput<typeof getSessionUsageDetails>> {
    if (this.abort.signal.aborted)
      return Promise.resolve({ snapshot: null, refreshError: "本机用量服务已关闭。" });
    if (this.detailsPending) return this.detailsPending;
    const now = this.now();
    const periods = usagePeriods(now);
    if (
      this.detailsSnapshot &&
      this.detailsSnapshot.todayStart === periods.todayStart &&
      this.detailsSnapshot.yesterdayStart === periods.yesterdayStart &&
      this.detailsSnapshot.weekStart === periods.weekStart &&
      now - this.detailsSnapshot.refreshedAt < this.intervalMs
    ) {
      return Promise.resolve({
        snapshot: this.detailsSnapshot,
        refreshError: this.detailsRefreshError,
      });
    }
    this.detailsPending = this.readDetails(periods).finally(() => {
      this.detailsPending = null;
    });
    return this.detailsPending;
  }

  dispose(): void {
    this.abort.abort();
    this.files.clear();
    this.rawDetails = null;
    this.detailsSnapshot = null;
    this.sessionTitles.clear();
  }

  private async read(now: number): Promise<RpcOutput<typeof getModelUsage>> {
    const periods = usagePeriods(now);
    const retainSince = Math.min(periods.yesterdayStart, periods.weekStart);
    try {
      this.assertOpen();
      // A missing CLI home is not evidence of zero usage.
      await stat(this.root);
      const paths: string[] = [];
      await rolloutPaths(join(this.root, "sessions"), paths);
      await rolloutPaths(join(this.root, "archived_sessions"), paths);
      const present = new Set(paths);
      for (const path of this.files.keys()) if (!present.has(path)) this.files.delete(path);
      let index = 0;
      // Limit filesystem concurrency on hosts with many saved sessions.
      const reads = await Promise.allSettled(
        Array.from({ length: 8 }, async () => {
          while (index < paths.length) {
            this.assertOpen();
            const path = paths[index++];
            try {
              // Each of the eight workers reads one file at a time.
              // oxlint-disable-next-line no-await-in-loop
              await this.readFile(path, retainSince);
            } catch (error) {
              if (isMissing(error))
                this.files.delete(path); // Archived/deleted during scan.
              else throw error;
            }
          }
        }),
      );
      const failure = reads.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      const prices = (await this.pricing?.getCatalog()) ?? emptyPriceCatalog;
      this.assertOpen();
      const models = new Map<string, ModelUsageSnapshot["models"][number]>();
      const sessions = new Map<string, SessionUsageDetailsSnapshot["sessions"][number]>();
      const seen = new Set<string>();
      for (const file of this.files.values()) {
        if (!file.hasUsageMarkers) continue;
        file.rollout.prune(retainSince);
        file.retainedSince = Math.max(file.retainedSince, retainSince);
        for (const event of file.rollout.events.values()) {
          if (event.timestamp < retainSince || event.timestamp > now || seen.has(event.key))
            continue;
          seen.add(event.key);
          const model = usageModel(event);
          const sessionId = file.rollout.sessionId;
          const inDetailWindow =
            event.timestamp >= periods.yesterdayStart || event.timestamp >= periods.weekStart;
          if (sessionId !== null && inDetailWindow) {
            const cwd = event.cwd ?? null;
            const key = JSON.stringify([sessionId, model, cwd]);
            const session = sessions.get(key) ?? {
              sessionId,
              parentSessionId: file.rollout.parentSessionId,
              title: file.rollout.title,
              model,
              cwd,
              isSubagent: file.rollout.isSubagent,
              todayTokens: 0,
              yesterdayTokens: 0,
              weekTokens: 0,
              responses: {
                today: { count: 0, firstAt: null, lastAt: null },
                yesterday: { count: 0, firstAt: null, lastAt: null },
                week: { count: 0, firstAt: null, lastAt: null },
              },
            };
            if (event.timestamp >= periods.todayStart) {
              session.todayTokens += event.tokens;
              recordResponse(session.responses.today, event.timestamp);
            } else if (event.timestamp >= periods.yesterdayStart) {
              session.yesterdayTokens += event.tokens;
              recordResponse(session.responses.yesterday, event.timestamp);
            }
            if (event.timestamp >= periods.weekStart) {
              session.weekTokens += event.tokens;
              recordResponse(session.responses.week, event.timestamp);
            }
            sessions.set(key, session);
          }
          if (event.timestamp < periods.weekStart) continue;
          const cost = prices.cost(event);
          const usage = models.get(model) ?? {
            model,
            todayTokens: 0,
            weekTokens: 0,
            todayCost: 0,
            weekCost: 0,
            todayCachedTokens: 0,
            weekCachedTokens: 0,
          };
          usage.weekTokens += event.tokens;
          usage.weekCost = addCosts(usage.weekCost, cost);
          usage.weekCachedTokens =
            usage.weekCachedTokens != null && event.cachedTokens !== null
              ? usage.weekCachedTokens + event.cachedTokens
              : null;
          if (event.timestamp >= periods.todayStart) {
            usage.todayTokens += event.tokens;
            usage.todayCost = addCosts(usage.todayCost, cost);
            usage.todayCachedTokens =
              usage.todayCachedTokens != null && event.cachedTokens !== null
                ? usage.todayCachedTokens + event.cachedTokens
                : null;
          }
          models.set(model, usage);
        }
      }
      this.snapshot = {
        models: [...models.values()],
        todayStart: periods.todayStart,
        weekStart: periods.weekStart,
        timeZone: periods.timeZone,
        refreshedAt: now,
      };
      this.rawDetails = { sessions: [...sessions.values()], ...periods, refreshedAt: now };
      return { snapshot: this.snapshot, refreshError: null };
    } catch {
      // Do not expose host paths or conversation contents through an error.
      const snapshot =
        this.snapshot?.todayStart === periods.todayStart &&
        this.snapshot?.weekStart === periods.weekStart
          ? this.snapshot
          : null;
      return {
        snapshot,
        refreshError: "本机用量读取失败，请检查 TRAE CLI 会话记录是否可读且包含完整用量数据。",
      };
    }
  }

  private async readDetails(
    periods: ReturnType<typeof usagePeriods>,
  ): Promise<RpcOutput<typeof getSessionUsageDetails>> {
    const result = await this.getStatus();
    if (result.refreshError || !this.rawDetails) {
      const snapshot =
        this.detailsSnapshot?.todayStart === periods.todayStart &&
        this.detailsSnapshot?.yesterdayStart === periods.yesterdayStart &&
        this.detailsSnapshot?.weekStart === periods.weekStart
          ? this.detailsSnapshot
          : null;
      return { snapshot, refreshError: result.refreshError };
    }
    const source = this.rawDetails;
    let refreshError: string | null = null;
    let titles = this.sessionTitles;
    try {
      this.assertOpen();
      if (this.titles && source.sessions.length > 0) {
        const ids = [...new Set(source.sessions.map((session) => session.sessionId))];
        titles = await this.titles.read(ids);
      }
      this.assertOpen();
    } catch {
      refreshError = "会话主题读取失败，已保留本次用量明细及已缓存的主题。";
    }
    if (this.abort.signal.aborted) return { snapshot: null, refreshError: "本机用量服务已关闭。" };
    this.sessionTitles = titles;
    this.detailsSnapshot = {
      ...source,
      sessions: source.sessions.map((session) => ({
        sessionId: session.sessionId,
        parentSessionId: session.parentSessionId,
        title: this.sessionTitles.get(session.sessionId) ?? session.title,
        model: session.model,
        cwd: session.cwd,
        isSubagent: session.isSubagent,
        todayTokens: session.todayTokens,
        yesterdayTokens: session.yesterdayTokens,
        weekTokens: session.weekTokens,
        responses: session.responses,
      })),
    };
    this.detailsRefreshError = refreshError;
    return { snapshot: this.detailsSnapshot, refreshError };
  }

  private assertOpen(): void {
    if (this.abort.signal.aborted) throw new Error("Usage service is closed");
  }

  private async readFile(path: string, since: number): Promise<void> {
    const info = await stat(path);
    if (info.mtimeMs < since) {
      this.files.delete(path);
      return;
    }
    const previous = this.files.get(path);
    if (
      previous &&
      previous.size === info.size &&
      previous.mtimeMs === info.mtimeMs &&
      previous.ino === info.ino &&
      (!previous.hasUsageMarkers || previous.retainedSince <= since)
    )
      return;
    if (info.size === 0) {
      this.files.set(path, {
        ino: info.ino,
        size: 0,
        mtimeMs: info.mtimeMs,
        offset: 0,
        anchor: Buffer.alloc(0),
        retainedSince: 0,
        hasUsageMarkers: false,
        rollout: new UsageRollout(path),
      });
      return;
    }
    let append = Boolean(
      previous &&
      previous.hasUsageMarkers &&
      previous.ino === info.ino &&
      info.size > previous.size &&
      previous.retainedSince <= since,
    );
    if (append && previous) {
      const handle = await open(path, "r");
      try {
        const bytes = Buffer.alloc(previous.anchor.length);
        await handle.read(bytes, 0, bytes.length, previous.offset - bytes.length);
        append = bytes.equals(previous.anchor);
      } finally {
        await handle.close();
      }
    }
    if (!append && info.size <= SMALL_FILE_FAST_READ_BYTES) {
      const handle = await open(path, "r");
      const buffer = Buffer.allocUnsafe(info.size);
      let bytesRead = 0;
      try {
        while (bytesRead < info.size) {
          this.assertOpen();
          // oxlint-disable-next-line no-await-in-loop
          const result = await handle.read(buffer, bytesRead, info.size - bytesRead, bytesRead);
          if (result.bytesRead === 0) break;
          bytesRead += result.bytesRead;
        }
      } finally {
        await handle.close();
      }
      const slice = bytesRead === info.size ? buffer : buffer.subarray(0, bytesRead);
      if (!slice.includes("token_usage_record") && !slice.includes("token_count")) {
        this.files.set(path, {
          ino: info.ino,
          size: bytesRead,
          mtimeMs: info.mtimeMs,
          offset: 0,
          anchor: Buffer.alloc(0),
          retainedSince: 0,
          hasUsageMarkers: false,
          rollout: new UsageRollout(path),
        });
        return;
      }
      const file: CachedFile = {
        ino: info.ino,
        size: bytesRead,
        mtimeMs: info.mtimeMs,
        offset: 0,
        anchor: Buffer.alloc(0),
        retainedSince: since,
        hasUsageMarkers: true,
        rollout: new UsageRollout(path),
      };
      consumeBufferLines(slice, file, since);
      this.files.set(path, file);
      return;
    }
    const file: CachedFile =
      append && previous
        ? { ...previous, rollout: previous.rollout.clone() }
        : {
            ino: info.ino,
            size: 0,
            mtimeMs: 0,
            offset: 0,
            anchor: Buffer.alloc(0),
            retainedSince: since,
            hasUsageMarkers: true,
            rollout: new UsageRollout(path),
          };
    if (info.size > file.offset) {
      const stream = createReadStream(path, {
        start: file.offset,
        end: info.size - 1,
        signal: this.abort.signal,
      });
      let remainder = Buffer.alloc(0);
      for await (const chunk of stream) {
        const buffer = Buffer.concat([remainder, chunk]);
        const consumed = consumeBufferLines(buffer, file, since);
        // The last line may still be being written. Re-read it on the next scan.
        remainder = buffer.subarray(consumed);
      }
    }
    this.files.set(path, { ...file, size: info.size, mtimeMs: info.mtimeMs });
  }
}

function consumeBufferLines(buffer: Buffer, file: CachedFile, since: number): number {
  let start = 0;
  let newline: number;
  while ((newline = buffer.indexOf(10, start)) !== -1) {
    file.rollout.consume(buffer.toString("utf8", start, newline), since);
    file.offset += newline + 1 - start;
    file.anchor = Buffer.from(buffer.subarray(Math.max(start, newline + 1 - 64), newline + 1));
    start = newline + 1;
  }
  return start;
}

async function rolloutPaths(directory: string, out: string[] = []): Promise<string[]> {
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !entry.name.endsWith(".artifacts")) {
        // Keep directory traversal bounded and avoid spreading huge arrays onto the call stack.
        // oxlint-disable-next-line no-await-in-loop
        await rolloutPaths(path, out);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
    }
    return out;
  } catch (error) {
    if (isMissing(error)) return out;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function recordResponse(summary: ResponseSummary, timestamp: number): void {
  summary.count += 1;
  summary.firstAt = summary.firstAt === null ? timestamp : Math.min(summary.firstAt, timestamp);
  summary.lastAt = summary.lastAt === null ? timestamp : Math.max(summary.lastAt, timestamp);
}
