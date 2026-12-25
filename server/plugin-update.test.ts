import type { PaseoApi } from "@getpaseo/client";
import type { PluginSettings } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { installPluginUpdate, pluginUpdateSettings } from "../shared/plugin-update.js";
import { LocalDaemonNotReadyError } from "./local-daemon-client.js";
import type { canFastForwardPluginUpdate } from "./plugin-git.js";
import {
  hasBusyTraeAgents,
  MAX_STARTUP_RETRIES,
  PluginAutoUpdater,
  UPDATE_IDLE_RETRY_MS,
  UPDATE_INTERVAL_MS,
  UPDATE_RETRY_MS,
  UPDATE_STARTUP_RETRY_MS,
  MANUAL_UPDATE_DELAY_MS,
} from "./plugin-update.js";

type Settings = PluginSettings<typeof pluginUpdateSettings.schema>;
const remote = "git@github.com:tenlee2012/paseo-trae-queue-status.git";
const proposal = {
  id: "trae-custom",
  expected: {
    identity: { kind: "git" as const, remote, pluginPath: "." },
    installationRoot: "/tmp/plugin-fixture",
    revision: "old-commit",
  },
  target: { kind: "git" as const, commit: "new-commit" },
};
const update = () => ({
  id: "trae-custom",
  outcome: "update" as const,
  target: proposal.target,
  links: [],
  proposal,
});
let updater: PluginAutoUpdater;
let listener: Parameters<Settings["subscribe"]>[0];
let settings: Settings;
let client: ReturnType<typeof fixtureClient>;
let busy: ReturnType<typeof vi.fn>;
let localGit: { preview: ReturnType<typeof vi.fn>; apply: ReturnType<typeof vi.fn> };
let canFastForward: ReturnType<typeof vi.fn<typeof canFastForwardPluginUpdate>>;
let enabled = false;
const entry = (provider: string, status: string, pendingPermissions: unknown[] = []) => ({
  agent: { provider, status, pendingPermissions },
});

function fixtureClient() {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    listHosts: vi.fn().mockResolvedValue({ self: { serverId: "fixture-host" } }),
    listPlugins: vi.fn().mockResolvedValue([
      {
        id: "trae-custom",
        name: "TRAE queue status",
        status: "running",
        enabled: true,
        path: "/tmp/plugin-fixture/checkout",
        installation: { identity: proposal.expected.identity, currentRevision: "old-commit" },
      },
    ]),
    invokePluginRpc: vi.fn(
      async (_id: string): Promise<unknown> => ({ instanceId: updater.instanceId }),
    ),
    previewPluginUpdates: vi
      .fn()
      .mockResolvedValue([
        { id: "trae-custom", outcome: "current", links: [], target: proposal.target },
      ]),
    reloadPlugin: vi.fn().mockResolvedValue({ status: "running" }),
    applyPluginUpdates: vi.fn().mockResolvedValue([{ id: "trae-custom", outcome: "updated" }]),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  enabled = false;
  settings = {
    read: vi.fn(async () => ({ status: "ready" as const, revision: "1", values: { enabled } })),
    subscribe: vi.fn((next) => {
      listener = next;
      return vi.fn();
    }),
  };
  client = fixtureClient();
  busy = vi.fn().mockResolvedValue(false);
  localGit = { preview: vi.fn(), apply: vi.fn().mockResolvedValue(undefined) };
  canFastForward = vi.fn(async ({ revision, target }) => revision !== target);
});
afterEach(async () => {
  await updater?.dispose();
  vi.useRealTimers();
});
async function start(initial = false) {
  enabled = initial;
  updater = new PluginAutoUpdater(
    settings,
    async () => ({ client: client as never, serverId: "fixture-host" }),
    busy as never,
    localGit as never,
    canFastForward,
  );
  await vi.advanceTimersByTimeAsync(0);
}
async function toggle(value: boolean) {
  enabled = value;
  await listener({ status: "ready", revision: String(Date.now()), values: { enabled } });
  await vi.advanceTimersByTimeAsync(0);
}

describe("plugin automatic updates", () => {
  it("checks immediately for a fresh installation with default enabled settings", async () => {
    const defaults = pluginUpdateSettings.schema.parse({});
    expect(defaults).toEqual({ enabled: true });
    await start(defaults.enabled);
    expect(client.previewPluginUpdates).toHaveBeenCalledOnce();
    expect((await updater.getStatus()).phase).toBe("current");
  });

  it("keeps discovering updates with automatic installation disabled", async () => {
    client.previewPluginUpdates.mockResolvedValue([update()]);
    const saved = pluginUpdateSettings.schema.parse({ enabled: false });
    expect(saved).toEqual({ enabled: false });
    await start(saved.enabled);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS * 2);
    expect(client.previewPluginUpdates).toHaveBeenCalledTimes(3);
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect((await updater.getStatus()).updateAvailable).toBe(true);
    expect((await updater.getStatus()).phase).toBe("available");
  });

  it("only previews on manual checks while preserving scheduled automatic installation", async () => {
    await start(true);
    client.previewPluginUpdates.mockResolvedValue([update()]);
    expect(await updater.refresh()).toMatchObject({
      phase: "available",
      updateAvailable: true,
      latestRevision: "new-commit",
    });
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect(busy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect(client.applyPluginUpdates).toHaveBeenCalledExactlyOnceWith([proposal]);
  });

  it("does not offer or install a non-fast-forward managed Git update", async () => {
    await start(true);
    client.previewPluginUpdates.mockResolvedValue([update()]);
    canFastForward.mockResolvedValue(false);

    expect(await updater.refresh()).toMatchObject({
      phase: "current",
      updateAvailable: false,
      currentRevision: "old-commit",
      latestRevision: "old-commit",
    });
    expect(canFastForward).toHaveBeenCalledExactlyOnceWith({
      directory: "/tmp/plugin-fixture/checkout",
      remote,
      revision: "old-commit",
      target: "new-commit",
    });
    expect(() => updater.install({ revision: "new-commit", confirmed: true })).toThrow(
      "没有可安装",
    );
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect(busy).not.toHaveBeenCalled();
  });

  it("resumes saved settings without opening a page and only stops installation when disabled", async () => {
    await start(true);
    expect(client.previewPluginUpdates).toHaveBeenCalledOnce();
    expect((await updater.getStatus()).phase).toBe("current");
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect(client.previewPluginUpdates).toHaveBeenCalledTimes(2);
    client.previewPluginUpdates.mockResolvedValue([update()]);
    await toggle(false);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS * 2);
    expect(client.previewPluginUpdates).toHaveBeenCalledTimes(5);
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect((await updater.getStatus()).phase).toBe("available");
  });

  it("updates only its verified runtime ID using the daemon's exact proposal", async () => {
    client.listPlugins.mockResolvedValue([
      { id: "other", name: "Other plugin", status: "running" },
      { id: "trae-queue-status", name: "TRAE queue status", status: "running" },
      ...(await client.listPlugins()),
    ]);
    client.invokePluginRpc.mockImplementation(async (id) => ({
      instanceId: id === "trae-custom" ? updater.instanceId : "other-worker",
    }));
    client.previewPluginUpdates.mockResolvedValue([update()]);
    await start(true);
    expect(client.previewPluginUpdates).toHaveBeenCalledWith({ pluginId: "trae-custom" });
    expect(client.applyPluginUpdates).toHaveBeenCalledExactlyOnceWith([proposal]);
    expect((await updater.getStatus()).currentRevision).toBe("new-commit");
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("waits for idle before installing an available update", async () => {
    client.previewPluginUpdates.mockResolvedValue([update()]);
    busy.mockResolvedValue(true);
    await start(true);
    expect((await updater.getStatus()).phase).toBe("waiting");
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    busy.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(UPDATE_IDLE_RETRY_MS);
    expect(client.applyPluginUpdates).toHaveBeenCalledOnce();
  });

  it("refuses an update proposal targeting a different installation", async () => {
    client.previewPluginUpdates.mockResolvedValue([
      { ...update(), proposal: { ...proposal, id: "another-plugin" } },
    ]);
    await start(true);
    expect((await updater.getStatus()).phase).toBe("error");
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
  });

  it("refuses to update when another worker owns the matching runtime ID", async () => {
    client.invokePluginRpc.mockResolvedValue({ instanceId: "another-worker" });
    await start(true);
    expect((await updater.getStatus()).phase).toBe("error");
    expect(client.previewPluginUpdates).not.toHaveBeenCalled();
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
  });

  it("disabling during an in-flight preview prevents installation while retaining discovery", async () => {
    let resolve!: (value: unknown) => void;
    client.previewPluginUpdates
      .mockResolvedValue([update()])
      .mockImplementationOnce(() => new Promise((done) => (resolve = done)));
    await start(true);
    await toggle(false);
    resolve([update()]);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS * 2);
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect(client.previewPluginUpdates.mock.calls.length).toBeGreaterThan(1);
    expect((await updater.getStatus()).phase).toBe("available");
  });

  it("does not overlap slow checks and recovers when rapidly toggled off and on", async () => {
    let resolve!: (value: unknown) => void;
    client.previewPluginUpdates.mockImplementationOnce(
      () => new Promise((done) => (resolve = done)),
    );
    await start(true);
    await toggle(false);
    await toggle(true);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect(client.previewPluginUpdates).toHaveBeenCalledOnce();
    resolve([update()]);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.previewPluginUpdates).toHaveBeenCalledTimes(2);
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
  });

  it.each(["npm", "other-repository"])("never updates a %s installation", async (kind) => {
    const plugins = await client.listPlugins();
    plugins[0].installation.identity = (
      kind === "other-repository"
        ? { kind: "git", remote: "https://example.com/unrelated.git" }
        : { kind }
    ) as never;
    client.listPlugins.mockResolvedValue(plugins);
    await start(true);
    expect((await updater.getStatus()).supported).toBe(false);
    expect((await updater.getStatus()).phase).toBe("unsupported");
    expect(client.previewPluginUpdates).not.toHaveBeenCalled();
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS * 2);
    expect(client.connect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries check or preparation failures without disabling the saved preference", async () => {
    client.previewPluginUpdates.mockRejectedValueOnce(new Error("fixture network failure"));
    await start(true);
    expect((await updater.getStatus()).phase).toBe("error");
    expect(enabled).toBe(true);
    client.previewPluginUpdates.mockResolvedValue([update()]);
    client.applyPluginUpdates.mockResolvedValueOnce([{ id: "trae-custom", outcome: "error" }]);
    await vi.advanceTimersByTimeAsync(UPDATE_RETRY_MS);
    expect((await updater.getStatus()).phase).toBe("error");
    await vi.advanceTimersByTimeAsync(UPDATE_RETRY_MS);
    expect((await updater.getStatus()).phase).toBe("current");
  });

  it("refuses a different daemon before inspecting or updating plugins", async () => {
    client.listHosts.mockResolvedValue({ self: { serverId: "different-host" } });
    await start(true);
    expect((await updater.getStatus()).phase).toBe("error");
    expect(client.listPlugins).not.toHaveBeenCalled();
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("cleans up during its own reload without waiting for the update response", async () => {
    client.previewPluginUpdates.mockResolvedValue([update()]);
    client.applyPluginUpdates.mockImplementation(() => new Promise(() => {}));
    await start(true);
    expect((await updater.getStatus()).phase).toBe("updating");
    await updater.dispose();
    expect(client.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("silently retries quickly while the local daemon lock is still initializing", async () => {
    let attempts = 0;
    enabled = true;
    updater = new PluginAutoUpdater(
      settings,
      async () => {
        attempts += 1;
        if (attempts <= 2)
          throw new LocalDaemonNotReadyError(
            "本机 Paseo 正在启动，尚未发布监听地址，稍后将自动重试。",
          );
        return { client: client as never, serverId: "fixture-host" };
      },
      busy as never,
      localGit as never,
      canFastForward,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(await updater.getStatus()).toMatchObject({ phase: "checking", error: null });
    await vi.advanceTimersByTimeAsync(UPDATE_STARTUP_RETRY_MS);
    expect(await updater.getStatus()).toMatchObject({ phase: "checking", error: null });
    await vi.advanceTimersByTimeAsync(UPDATE_STARTUP_RETRY_MS);
    expect(await updater.getStatus()).toMatchObject({
      phase: "current",
      error: null,
      supported: true,
    });
    expect(attempts).toBe(3);
  });

  it("surfaces a clean message and retries after startup retries are exhausted or on ZodError", async () => {
    const createClient = vi
      .fn()
      .mockRejectedValue(
        new LocalDaemonNotReadyError("本机 Paseo 正在启动，尚未发布监听地址，稍后将自动重试。"),
      );
    enabled = true;
    updater = new PluginAutoUpdater(
      settings,
      createClient,
      busy as never,
      localGit as never,
      canFastForward,
    );
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < MAX_STARTUP_RETRIES; i++) {
      // oxlint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(UPDATE_STARTUP_RETRY_MS);
    }
    expect(await updater.getStatus()).toMatchObject({
      phase: "error",
      error: "本机 Paseo 正在启动，尚未发布监听地址，稍后将自动重试。",
    });
    createClient.mockRejectedValueOnce(z.object({ serverId: z.string() }).safeParse({}).error);
    await vi.advanceTimersByTimeAsync(UPDATE_IDLE_RETRY_MS);
    expect(await updater.getStatus()).toMatchObject({
      phase: "error",
      error: "无法解析本机 Paseo 状态，稍后将自动重试。",
    });
  });
});

describe("confirmed manual plugin updates", () => {
  beforeEach(() => {
    client.previewPluginUpdates.mockResolvedValue([update()]);
  });

  it("requires explicit confirmation without starting installation", async () => {
    await start(false);
    expect(
      installPluginUpdate.input.safeParse({ revision: "new-commit", confirmed: false }).success,
    ).toBe(false);
    expect(() => updater.install({ revision: "new-commit", confirmed: false as never })).toThrow(
      "确认",
    );
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
  });

  it("returns a receipt before installing the confirmed revision, even while tasks are busy", async () => {
    busy.mockResolvedValue(true);
    await start(false);
    expect(updater.install({ revision: "new-commit", confirmed: true })).toEqual({
      accepted: true,
    });
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect((await updater.getStatus()).phase).toBe("updating");
    expect(() => updater.install({ revision: "new-commit", confirmed: true })).toThrow("正在");
    // Turning automatic updates off cannot undo an explicitly confirmed install.
    await toggle(false);
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    expect(client.applyPluginUpdates).toHaveBeenCalledExactlyOnceWith([proposal]);
    expect(busy).not.toHaveBeenCalled();
    expect((await updater.getStatus()).updateAvailable).toBe(false);
    expect((await updater.getStatus()).currentRevision).toBe("new-commit");
  });

  it("rejects a stale confirmation instead of silently choosing another revision", async () => {
    await start(false);
    expect(() => updater.install({ revision: "different-commit", confirmed: true })).toThrow(
      "版本已变化",
    );
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect((await updater.getStatus()).phase).toBe("available");
  });

  it("rejects a changed installation before applying a cached proposal", async () => {
    await start(false);
    const plugins = await client.listPlugins();
    plugins[0].installation.currentRevision = "external-change";
    client.listPlugins.mockResolvedValue(plugins);
    updater.install({ revision: "new-commit", confirmed: true });
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect((await updater.getStatus()).phase).toBe("error");
  });

  it("retains the update notice after a failed manual install without retrying installation automatically", async () => {
    client.applyPluginUpdates.mockResolvedValueOnce([{ id: "trae-custom", outcome: "error" }]);
    await start(false);
    updater.install({ revision: "new-commit", confirmed: true });
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    expect((await updater.getStatus()).phase).toBe("error");
    expect((await updater.getStatus()).updateAvailable).toBe(true);
    await vi.advanceTimersByTimeAsync(UPDATE_RETRY_MS);
    expect(client.applyPluginUpdates).toHaveBeenCalledOnce();
    expect((await updater.getStatus()).phase).toBe("available");
  });

  it("clears the pending version when a later check reports the installation is current", async () => {
    await start(false);
    expect((await updater.getStatus()).updateAvailable).toBe(true);
    client.previewPluginUpdates.mockResolvedValue([
      { id: "trae-custom", outcome: "current", links: [] },
    ]);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect((await updater.getStatus()).updateAvailable).toBe(false);
    expect(() => updater.install({ revision: "new-commit", confirmed: true })).toThrow(
      "没有可安装",
    );
  });

  it("disposal cancels an accepted install that has not started yet", async () => {
    await start(false);
    updater.install({ revision: "new-commit", confirmed: true });
    await updater.dispose();
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never overlaps a manual install with automatic checks", async () => {
    client.applyPluginUpdates.mockImplementation(() => new Promise(() => {}));
    await start(false);
    updater.install({ revision: "new-commit", confirmed: true });
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    await toggle(true);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS * 2);
    expect(client.previewPluginUpdates).toHaveBeenCalledOnce();
    expect(client.applyPluginUpdates).toHaveBeenCalledOnce();
    await updater.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("update idle checks", () => {
  function api(pages: unknown[]) {
    const list = vi.fn();
    pages.forEach((page) => list.mockResolvedValueOnce(page));
    return { agents: { list } } as unknown as Pick<PaseoApi, "agents">;
  }
  it.each(["initializing", "running", "permission"])(
    "finds a %s TraeX task on a later page",
    async (state) => {
      const paseo = api([
        { entries: [entry("codex", "running")], pageInfo: { hasMore: true, nextCursor: "next" } },
        {
          entries: [
            entry(
              "traecli-queue",
              state === "permission" ? "idle" : state,
              state === "permission" ? [{}] : [],
            ),
          ],
          pageInfo: { hasMore: false },
        },
      ]);
      expect(await hasBusyTraeAgents(paseo)).toBe(true);
      expect(paseo.agents.list).toHaveBeenLastCalledWith({
        filter: { includeArchived: false, includeBackground: true },
        page: { limit: 200, cursor: "next" },
      });
    },
  );

  it("allows idle TraeX sessions and unrelated running providers", async () => {
    expect(
      await hasBusyTraeAgents(
        api([
          {
            entries: [entry("traecli-queue", "idle"), entry("codex", "running")],
            pageInfo: { hasMore: false },
          },
        ]),
      ),
    ).toBe(false);
  });

  it("refuses to install when agent pagination is incomplete", async () => {
    await expect(
      hasBusyTraeAgents(api([{ entries: [], pageInfo: { hasMore: true } }])),
    ).rejects.toThrow("无法完整检查");
  });
});

describe("local directory manual updates", () => {
  const local = {
    directory: "/tmp/plugin-fixture",
    remote,
    revision: "old-commit",
    target: "new-commit",
    ref: "refs/heads/master",
  };
  async function startLocal() {
    const plugins = await client.listPlugins();
    plugins[0].installation.identity = { kind: "directory", path: local.directory } as never;
    client.listPlugins.mockResolvedValue(plugins);
    localGit.preview.mockResolvedValue(local);
    await start(true);
  }
  it("discovers local Git updates while leaving automatic installation disabled", async () => {
    await startLocal();
    expect(await updater.getStatus()).toMatchObject({
      supported: false,
      manualSupported: true,
      localDirectory: true,
      phase: "available",
      updateAvailable: true,
      latestRevision: local.target,
    });
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect(localGit.preview).toHaveBeenCalledTimes(2);
    expect(localGit.apply).not.toHaveBeenCalled();
    expect(client.previewPluginUpdates).not.toHaveBeenCalled();
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
  });
  it("manually applies the confirmed Git version then reloads the same plugin", async () => {
    await startLocal();
    expect(updater.install({ revision: local.target, confirmed: true })).toEqual({
      accepted: true,
    });
    expect(localGit.apply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    expect(localGit.apply).toHaveBeenCalledExactlyOnceWith(local);
    expect(client.reloadPlugin).toHaveBeenCalledExactlyOnceWith("trae-custom");
    expect(client.applyPluginUpdates).not.toHaveBeenCalled();
    expect(busy).not.toHaveBeenCalled();
    expect((await updater.getStatus()).phase).toBe("current");
  });
  it("preserves update notices and does not reload after dirty workspace rejection", async () => {
    await startLocal();
    localGit.apply.mockRejectedValue(new Error("本地工作区有未提交修改"));
    updater.install({ revision: local.target, confirmed: true });
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    expect(await updater.getStatus()).toMatchObject({
      phase: "error",
      updateAvailable: true,
      error: "本地工作区有未提交修改",
    });
    expect(client.reloadPlugin).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(UPDATE_RETRY_MS);
    expect(localGit.apply).toHaveBeenCalledOnce();
  });
  it("supports a user-requested repository check", async () => {
    await startLocal();
    localGit.preview.mockResolvedValue({ ...local, target: local.revision });
    expect(await updater.refresh()).toMatchObject({ phase: "current", updateAvailable: false });
    expect(localGit.preview).toHaveBeenCalledTimes(2);
  });
  it("clears a local update when the checkout no longer fast-forwards to the default branch", async () => {
    await startLocal();
    expect(await updater.getStatus()).toMatchObject({ phase: "available", updateAvailable: true });
    localGit.preview.mockResolvedValue({ ...local, revision: "feature-commit" });
    canFastForward.mockResolvedValue(false);

    expect(await updater.refresh()).toMatchObject({
      phase: "current",
      updateAvailable: false,
      currentRevision: "feature-commit",
    });
    expect(() => updater.install({ revision: local.target, confirmed: true })).toThrow(
      "没有可安装",
    );
    expect(localGit.apply).not.toHaveBeenCalled();
  });
  it("refuses to update if the local installation path changes after confirmation", async () => {
    await startLocal();
    updater.install({ revision: local.target, confirmed: true });
    const plugins = await client.listPlugins();
    plugins[0].installation.identity = { kind: "directory", path: "/tmp/other" } as never;
    await vi.advanceTimersByTimeAsync(MANUAL_UPDATE_DELAY_MS);
    expect(localGit.apply).not.toHaveBeenCalled();
    expect(client.reloadPlugin).not.toHaveBeenCalled();
    expect((await updater.getStatus()).error).toContain("目录已变化");
  });
});
