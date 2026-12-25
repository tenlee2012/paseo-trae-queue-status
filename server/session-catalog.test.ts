import { createReadStream } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionTitleFilter } from "../shared/session-filter.js";
import { TraeSessionCatalog } from "./session-list.js";
import { TraeSessionPreviews } from "./session-previews.js";
import { createTraeAcpSteeringRegistry } from "./acp-connector.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readdir: vi.fn(fs.readdir), realpath: vi.fn(fs.realpath) };
});

const ID = "01a17663-4bf7-78c3-b7ce-30feff5fac35";
const OTHER_ID = "01a17663-4bf7-78c3-b7ce-30feff5fac36";
const directories: string[] = [];
const input = { type: "sessions", requestId: "test", limit: 200 } as const;
const userMessage = (message: string) =>
  JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }) + "\n";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture(message = "Find the needle") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "trae-catalog-")));
  directories.push(root);
  const day = join(root, "sessions", "2026", "11", "12");
  await mkdir(day, { recursive: true });
  const path = join(day, `rollout-test-${ID}.jsonl`);
  const meta = JSON.stringify({ type: "session_meta", payload: { id: ID } }) + "\n";
  await writeFile(path, meta + (message ? userMessage(message) : ""));
  const env = { TRAECLI_HOME: root };
  const row = { sessionId: ID, cwd: root, title: "Saved conversation" };
  const request = vi.fn(async () => ({ sessions: [row] }));
  return { root, day, path, meta, env, row, request, catalog: new TraeSessionCatalog(env) };
}

describe("shared import search catalog", () => {
  it("filters titles before the limit across pages and skips excluded preview reads", async () => {
    const f = await fixture();
    const catalog = new TraeSessionCatalog(f.env, async () =>
      createSessionTitleFilter({ include: "^Allowed", exclude: "skip" }),
    );
    const previews = vi.spyOn(TraeSessionPreviews.prototype, "read").mockResolvedValue("Preview");
    const request = vi.fn(async (_method: string, params: unknown) =>
      (params as { cursor?: string }).cursor
        ? {
            sessions: [
              f.row,
              { ...f.row, sessionId: "excluded", title: "Allowed skip" },
              { ...f.row, sessionId: OTHER_ID, title: "Allowed later" },
              { ...f.row, sessionId: "after-limit", title: "Allowed last" },
            ],
          }
        : { sessions: [f.row], nextCursor: "next" },
    );
    expect(await catalog.list(request, { ...input, limit: 1 })).toMatchObject([
      { title: "Allowed later" },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(previews).toHaveBeenCalledExactlyOnceWith(OTHER_ID);
  });

  it("applies changed rules to cached native pages and restores sessions when rules are cleared", async () => {
    const f = await fixture();
    let values = { include: "", exclude: "" };
    const readSessionFilter = vi.fn(async () => createSessionTitleFilter(values));
    const catalog = new TraeSessionCatalog(f.env, readSessionFilter);
    const first = await catalog.list(f.request, input);
    values = { include: "needle", exclude: "" };
    expect(await catalog.list(f.request, { ...input, query: "needle" })).toEqual([]);
    values = { include: "^Saved conversation$", exclude: "Saved" };
    expect(await catalog.list(f.request, input)).toEqual([]);
    values = { include: "", exclude: "" };
    expect(await catalog.list(f.request, input)).toEqual(first);
    expect(readSessionFilter).toHaveBeenCalledTimes(4);
    expect(f.request).toHaveBeenCalledOnce();
    expect(createReadStream).toHaveBeenCalledOnce();
  });

  it("shares native pages, directory indexing and unchanged previews across different searches", async () => {
    const f = await fixture();
    const first = await f.catalog.list(f.request, { ...input, query: "needle" });
    expect(first).toMatchObject([{ description: "Find the needle" }]);
    vi.clearAllMocks();
    expect(await f.catalog.list(f.request, { ...input, query: "missing" })).toEqual([]);
    expect(await f.catalog.list(f.request, { ...input, query: "saved", cwd: f.root })).toEqual(
      first,
    );
    expect(f.request).not.toHaveBeenCalled();
    expect(readdir).not.toHaveBeenCalled();
    expect(createReadStream).not.toHaveBeenCalled();
    expect(realpath).toHaveBeenCalledTimes(2);
  });

  it("shares in-flight page and preview reads between concurrent searches", async () => {
    const f = await fixture();
    await Promise.all([
      f.catalog.list(f.request, { ...input, query: "needle" }),
      f.catalog.list(f.request, { ...input, query: "saved" }),
      f.catalog.list(f.request, { ...input, query: "missing" }),
    ]);
    expect(f.request).toHaveBeenCalledOnce();
    expect(createReadStream).toHaveBeenCalledOnce();
    expect(readdir).toHaveBeenCalledTimes(4);
  });

  it("extends cached pagination lazily without losing late matches or changing result order", async () => {
    const f = await fixture();
    const request = vi.fn(async (_method: string, params: unknown) =>
      (params as { cursor?: string }).cursor
        ? { sessions: [f.row, { ...f.row, sessionId: OTHER_ID, title: "Late match" }] }
        : { sessions: [f.row], nextCursor: "next" },
    );
    expect(await f.catalog.list(request, { ...input, limit: 1 })).toHaveLength(1);
    expect(request).toHaveBeenCalledOnce();
    const result = await f.catalog.list(request, { ...input, query: "late", limit: 1 });
    expect(result).toMatchObject([{ title: "Late match" }]);
    expect(request.mock.calls).toEqual([
      ["session/list", { cursor: undefined }],
      ["session/list", { cursor: "next" }],
    ]);
    expect(await f.catalog.list(request, input)).toHaveLength(2);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("refreshes metadata on expiry or explicit refresh, retaining unchanged preview contents", async () => {
    const f = await fixture();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    await f.catalog.list(f.request, input);
    f.request.mockResolvedValue({ sessions: [{ ...f.row, title: "Renamed" }] });
    now.mockReturnValue(15_999);
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ title: "Saved conversation" }]);
    now.mockReturnValue(16_000);
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ title: "Renamed" }]);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(createReadStream).toHaveBeenCalledOnce();
    f.request.mockResolvedValue({ sessions: [] });
    f.catalog.invalidate();
    expect(await f.catalog.list(f.request, input)).toEqual([]);
    expect(f.request).toHaveBeenCalledTimes(3);
  });

  it("does not let an invalidated in-flight snapshot replace a fresh one", async () => {
    const f = await fixture();
    let finish!: (page: { sessions: (typeof f.row)[] }) => void;
    const oldRequest = vi.fn(
      () =>
        new Promise<{ sessions: (typeof f.row)[] }>((resolve) => {
          finish = resolve;
        }),
    );
    const old = f.catalog.list(oldRequest, input);
    f.catalog.invalidate();
    const freshRequest = vi.fn(async () => ({ sessions: [] }));
    expect(await f.catalog.list(freshRequest, input)).toEqual([]);
    finish({ sessions: [f.row] });
    await old;
    expect(await f.catalog.list(freshRequest, input)).toEqual([]);
    expect(freshRequest).toHaveBeenCalledOnce();
  });

  it("retries failed native pages and failed indexes instead of caching errors", async () => {
    const f = await fixture();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    f.request.mockRejectedValueOnce(new Error("temporary native failure"));
    await expect(f.catalog.list(f.request, input)).rejects.toThrow("temporary native failure");
    vi.mocked(readdir).mockRejectedValueOnce(new Error("temporary index failure"));
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ description: undefined }]);
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ description: undefined }]);
    expect(readdir).toHaveBeenCalledOnce();
    now.mockReturnValue(2000);
    expect(await f.catalog.list(f.request, input)).toMatchObject([
      { description: "Find the needle" },
    ]);
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it("does not retain invalid native pagination on retry", async () => {
    const f = await fixture();
    const broken = vi.fn(async () => ({ sessions: [], nextCursor: "repeat" }));
    await expect(f.catalog.list(broken, input)).rejects.toThrow("repeated session cursor");
    expect(await f.catalog.list(f.request, input)).toHaveLength(1);
    expect(f.request).toHaveBeenCalledOnce();
  });

  it("revalidates appended, replaced, moved and deleted preview files", async () => {
    const f = await fixture("");
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ description: undefined }]);
    await appendFile(f.path, userMessage("Now available"));
    expect(await f.catalog.list(f.request, { ...input, query: "available" })).toHaveLength(1);
    const replacement = join(f.day, "replacement.jsonl");
    await writeFile(replacement, f.meta + userMessage("New contents"));
    await rename(replacement, f.path);
    expect(await f.catalog.list(f.request, { ...input, query: "new contents" })).toHaveLength(1);
    const moved = join(f.day, `rollout-moved-${ID}.jsonl`);
    await rename(f.path, moved);
    f.catalog.invalidate();
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ description: "New contents" }]);
    await rm(moved);
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ description: undefined }]);
    expect(await f.catalog.list(f.request, { ...input, query: "new contents" })).toEqual([]);
  });

  it("discovers new preview files after refresh and validates their embedded native ID", async () => {
    const f = await fixture();
    const row = { ...f.row, sessionId: OTHER_ID };
    f.request.mockResolvedValue({ sessions: [row] });
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ description: undefined }]);
    const path = join(f.day, `rollout-new-${OTHER_ID}.jsonl`);
    await writeFile(path, f.meta + userMessage("Wrong identity"));
    f.catalog.invalidate();
    expect(await f.catalog.list(f.request, input)).toMatchObject([{ description: undefined }]);
    await writeFile(path, f.meta.replace(ID, OTHER_ID) + userMessage("New session"));
    expect(await f.catalog.list(f.request, { ...input, query: "new session" })).toHaveLength(1);
  });

  it.each(["success", "failure"])(
    "keeps refreshed previews when an older read ends with %s",
    async (outcome) => {
      const f = await fixture();
      const previews = new TraeSessionPreviews(f.env);
      let release!: () => void;
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const continueOld = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(createReadStream).mockImplementationOnce(() => {
        started();
        return Readable.from(
          (async function* () {
            await continueOld;
            if (outcome === "failure") throw new Error("old read failed");
            yield f.meta + userMessage("Find the needle");
          })(),
        ) as ReturnType<typeof createReadStream>;
      });
      const old = previews.read(ID);
      await reading;
      try {
        await writeFile(f.path, f.meta + userMessage("Updated preview"));
        previews.invalidateIndex();
        expect(await previews.read(ID)).toBe("Updated preview");
      } finally {
        release();
      }
      expect(await old).toBe(outcome === "failure" ? undefined : "Find the needle");
      expect(await previews.read(ID)).toBe("Updated preview");
      expect(createReadStream).toHaveBeenCalledTimes(2);
    },
  );

  it("continues beyond the cache page budget without dropping later results", async () => {
    const f = await fixture();
    const request = vi.fn(async (_method: string, params: unknown) => {
      const page = Number((params as { cursor?: string }).cursor ?? 0);
      return page < 100 ? { sessions: [], nextCursor: String(page + 1) } : { sessions: [f.row] };
    });
    expect(await f.catalog.list(request, input)).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(101);
    expect(await f.catalog.list(request, input)).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(102);
  });

  it("isolates different TRAE homes even when native IDs are identical", async () => {
    const a = await fixture("From home A");
    const b = await fixture("From home B");
    expect(await a.catalog.list(a.request, input)).toMatchObject([{ description: "From home A" }]);
    expect(await b.catalog.list(b.request, input)).toMatchObject([{ description: "From home B" }]);
  });

  it("bounds preview concurrency, resolves each directory once and preserves native ordering", async () => {
    const f = await fixture();
    let active = 0;
    let maximum = 0;
    const read = vi.spyOn(TraeSessionPreviews.prototype, "read").mockImplementation(async (id) => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 20 - Number(id)));
      active--;
      return "Preview";
    });
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...f.row, sessionId: String(i) }));
    vi.mocked(realpath).mockClear();
    const result = await f.catalog.list(async () => ({ sessions: rows }), { ...input, limit: 12 });
    expect(result.map((row) => row.persistence.data)).toEqual(
      rows.slice(0, 12).map((row) => ({ sessionId: row.sessionId, workspaceCwd: f.root })),
    );
    expect(maximum).toBe(8);
    expect(read).toHaveBeenCalledTimes(12);
    expect(realpath).toHaveBeenCalledOnce();
  });

  it("skips CLI startup on cached queries across connections and starts again after refresh", async () => {
    const f = await fixture();
    const command = vi.fn(() => process.execPath);
    const launch = {
      env: { ...process.env, ...f.env },
      args: [
        "-e",
        `
        require('node:readline').createInterface({input:process.stdin}).on('line', line => {
          const message = JSON.parse(line);
          const result = message.method === 'initialize' ? {} : ${JSON.stringify({ sessions: [f.row] })};
          process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result})+'\\n');
        });`,
      ],
    };
    const registry = () =>
      createTraeAcpSteeringRegistry(launch, command, undefined, undefined, f.catalog);
    const first = registry();
    try {
      expect(await first.listSessions({ ...input, query: "needle" })).toHaveLength(1);
      expect(await first.listSessions({ ...input, query: "saved" })).toHaveLength(1);
      expect(command).toHaveBeenCalledOnce();
    } finally {
      await first.dispose();
    }
    const next = registry();
    try {
      expect(await next.listSessions(input)).toHaveLength(1);
      expect(command).toHaveBeenCalledOnce();
      f.catalog.invalidate();
      expect(await next.listSessions(input)).toHaveLength(1);
      expect(command).toHaveBeenCalledTimes(2);
    } finally {
      await next.dispose();
    }
  });
});
