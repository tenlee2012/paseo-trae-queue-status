import { randomUUID } from "node:crypto";
import { defineRpc } from "@getpaseo/plugin";
import type { PluginSettings } from "@getpaseo/plugin/server";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import type { createHostClient } from "@getpaseo/client/node";
import type { PluginUpdateProposal } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { pluginUpdateSettings, type PluginUpdateStatus } from "../shared/plugin-update.js";
import { createLocalDaemonClient, LocalDaemonNotReadyError } from "./local-daemon-client.js";
import {
  applyLocalGitUpdate,
  previewLocalGitUpdate,
  type LocalGitUpdate,
} from "./local-git-update.js";
import { canFastForwardPluginUpdate, isPluginRepository } from "./plugin-git.js";

export const UPDATE_INTERVAL_MS = 30 * 60 * 1000;
export const UPDATE_RETRY_MS = 5 * 60 * 1000;
export const UPDATE_IDLE_RETRY_MS = 60 * 1000;
export const UPDATE_STARTUP_RETRY_MS = 2_000;
export const MAX_STARTUP_RETRIES = 15;
export const MANUAL_UPDATE_DELAY_MS = 100;

// Identify this worker before updating. Runtime IDs may be customized, and a
// second installation of the same repository must not be updated by this one.
export const identifyUpdateInstance = defineRpc({
  name: "plugin-update.identity",
  input: z.object({}),
  output: z.object({ instanceId: z.string() }),
});

type UpdateClient = Pick<
  ReturnType<typeof createHostClient>,
  | "connect"
  | "close"
  | "listHosts"
  | "listPlugins"
  | "invokePluginRpc"
  | "previewPluginUpdates"
  | "applyPluginUpdates"
  | "reloadPlugin"
>;
type UpdateSettings = PluginSettings<typeof pluginUpdateSettings.schema>;

export async function hasBusyTraeAgents(paseo: Pick<PaseoApi, "agents">): Promise<boolean> {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    // Include all pages and background agents, including permission waits.
    // oxlint-disable-next-line no-await-in-loop
    const page = await paseo.agents.list({
      filter: { includeArchived: false, includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    if (
      page.entries.some(
        ({ agent }) =>
          agent.provider === "traecli-queue" &&
          (agent.status === "initializing" ||
            agent.status === "running" ||
            agent.pendingPermissions.length > 0),
      )
    )
      return true;
    if (!page.pageInfo.hasMore) return false;
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor))
      throw new Error("无法完整检查 TraeX 任务状态，稍后重试更新。");
    cursors.add(cursor);
  } while (cursor);
  return false;
}

export class PluginAutoUpdater {
  readonly instanceId = randomUUID();
  private enabled = false;
  private disposed = false;
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private installTimer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private installing = false;
  private startupRetries = 0;
  private proposal?: PluginUpdateProposal;
  private localProposal?: LocalGitUpdate;
  private readonly clients = new Set<UpdateClient>();
  private readonly unsubscribe: () => void | Promise<void>;
  private status: PluginUpdateStatus = {
    supported: null,
    manualSupported: null,
    localDirectory: false,
    reason: null,
    phase: "disabled",
    updateAvailable: false,
    currentRevision: null,
    latestRevision: null,
    checkedAt: null,
    error: null,
  };

  constructor(
    settings: UpdateSettings,
    private readonly createClient: () => Promise<{ client: UpdateClient; serverId: string }> = () =>
      // A managed daemon's PID file names its supervisor, not the worker's
      // parent. The per-worker identity RPC below verifies ownership instead.
      createLocalDaemonClient(undefined, "trae-plugin-update"),
    private readonly isBusy = async (client: UpdateClient): Promise<boolean> => {
      const paseo = createPaseoApi(client as ReturnType<typeof createHostClient>);
      try {
        return await hasBusyTraeAgents(paseo);
      } finally {
        await paseo.dispose();
      }
    },
    private readonly localGit = { preview: previewLocalGitUpdate, apply: applyLocalGitUpdate },
    private readonly canFastForward = canFastForwardPluginUpdate,
  ) {
    const apply = (state: Awaited<ReturnType<UpdateSettings["read"]>>) => {
      this.generation++;
      this.enabled = state.status === "ready" && state.values.enabled;
      clearTimeout(this.timer);
      this.status.error = state.status === "invalid" ? state.error : null;
      if (!this.installing) this.schedule(0);
    };
    this.unsubscribe = settings.subscribe(apply);
    const initialGeneration = this.generation;
    void settings.read().then(
      (state) => {
        if (!this.disposed && this.generation === initialGeneration) apply(state);
        return undefined;
      },
      () => {
        if (!this.disposed) {
          this.status.error = "无法读取自动更新设置，请重新加载插件。";
          this.schedule(0);
        }
      },
    );
  }

  private active(generation: number) {
    return !this.disposed && generation === this.generation;
  }

  private schedule(delay: number) {
    if (
      this.disposed ||
      this.installing ||
      (this.status.supported === false && !this.status.manualSupported)
    )
      return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.check();
    }, delay);
    this.timer.unref?.();
  }

  private async withClient<T>(action: (client: UpdateClient) => Promise<T>): Promise<T> {
    const { client, serverId } = await this.createClient();
    this.clients.add(client);
    try {
      if (this.disposed) throw new Error("自动更新服务已关闭。");
      await client.connect();
      if ((await client.listHosts()).self.serverId !== serverId)
        throw new Error("自动更新连接的 Paseo 主机已变化，请重新加载插件。");
      return await action(client);
    } finally {
      this.clients.delete(client);
      await client.close();
    }
  }

  private async installation(client: UpdateClient) {
    const plugins = await client.listPlugins();
    for (const plugin of plugins) {
      if (
        plugin.status !== "running" ||
        (plugin.id !== "trae-queue-status" && plugin.name !== "TRAE queue status")
      )
        continue;
      // An older installation may not expose this method. It is never ours.
      // oxlint-disable-next-line no-await-in-loop
      const identity = await client
        .invokePluginRpc(plugin.id, identifyUpdateInstance.name, {})
        .catch(() => null);
      if (identifyUpdateInstance.output.safeParse(identity).data?.instanceId !== this.instanceId)
        continue;
      const source = plugin.installation?.identity;
      if (source?.kind !== "directory")
        this.status.currentRevision = plugin.installation?.currentRevision ?? plugin.commit ?? null;
      this.status.supported = source?.kind === "git" && isPluginRepository(source.remote);
      this.status.localDirectory = source?.kind === "directory";
      this.status.manualSupported = this.status.supported || this.status.localDirectory;
      this.status.reason = this.status.supported
        ? null
        : source?.kind === "directory"
          ? "本地目录仅支持从 Git 仓库手动更新；自动更新保持关闭，不覆盖未提交修改。"
          : "自动更新仅支持从此插件的 GitHub 仓库安装的版本。";
      if (!this.status.manualSupported) {
        this.localProposal = undefined;
        this.proposal = undefined;
        this.status.updateAvailable = false;
        this.status.latestRevision = null;
      }
      return plugin;
    }
    throw new Error("无法确认当前插件的安装身份，请重新加载插件后重试。");
  }

  async getStatus(): Promise<PluginUpdateStatus> {
    return { ...this.status };
  }

  async refresh(): Promise<PluginUpdateStatus> {
    if (this.installing) throw new Error("正在安装更新，请稍后重试。");
    await this.check(false);
    return this.getStatus();
  }

  install(input: { revision: string; confirmed: true }): { accepted: true } {
    if (input.confirmed !== true) throw new Error("请先确认更新会停止当前 TraeX 会话。");
    if (this.disposed) throw new Error("更新服务已关闭，请重新打开页面。");
    if (this.installing || this.pending) throw new Error("正在检查或安装更新，请稍后重试。");
    const proposal = this.proposal;
    const local = this.localProposal;
    const revision =
      local?.target ?? (proposal?.target.kind === "git" ? proposal.target.commit : null);
    if (this.status.manualSupported !== true || !this.status.updateAvailable || !revision)
      throw new Error("当前没有可安装的新版本。");
    if (input.revision !== revision) throw new Error("可更新版本已变化，请重新确认更新。");

    clearTimeout(this.timer);
    this.installing = true;
    this.status.phase = "updating";
    this.status.error = null;
    // Return the receipt before self-update stops this worker and its RPCs.
    this.installTimer = setTimeout(() => {
      this.installTimer = undefined;
      let nextCheck = UPDATE_INTERVAL_MS;
      void this.withClient(async (client) => {
        const plugin = await this.installation(client);
        if (this.disposed) return;
        if (local) {
          if (
            plugin.installation?.identity.kind !== "directory" ||
            plugin.installation.identity.path !== local.directory
          )
            throw new Error("插件安装目录已变化，请重新确认更新。");
          await this.localGit.apply(local);
          if (this.disposed) return;
          // Like managed self-update, reload stops this worker. Never await it in cleanup.
          const reloaded = await client.reloadPlugin(plugin.id);
          if (!this.disposed && reloaded.status !== "running")
            throw new Error("插件重新加载失败，请检查插件日志。");
          if (!this.disposed) {
            this.status.currentRevision = local.target;
            this.status.updateAvailable = false;
            this.status.phase = "current";
            this.localProposal = undefined;
          }
          return;
        }
        if (
          !proposal ||
          !this.status.supported ||
          plugin.id !== proposal.id ||
          this.status.currentRevision !== proposal.expected.revision
        )
          throw new Error("插件安装已变化，请重新检查版本后确认更新。");
        await this.applyProposal(client, proposal);
      })
        .catch((error: unknown) => {
          if (this.disposed) return;
          this.status.phase = "error";
          this.status.error =
            local && error instanceof Error && !("cmd" in error)
              ? error.message
              : "安装更新失败，请稍后重试。可在 Paseo 插件日志中查看原因。";
          nextCheck = UPDATE_RETRY_MS;
        })
        .finally(() => {
          this.installing = false;
          this.schedule(nextCheck);
        });
    }, MANUAL_UPDATE_DELAY_MS);
    this.installTimer.unref?.();
    return { accepted: true };
  }

  private async applyProposal(client: UpdateClient, proposal: PluginUpdateProposal) {
    // Paseo stages, prepares and validates the candidate, then stops this worker.
    // Cleanup must not await this request, including for manual updates.
    const results = await client.applyPluginUpdates([proposal]);
    if (this.disposed) return;
    const result = results.find((item) => item.id === proposal.id);
    if (!result || result.outcome !== "updated")
      throw new Error("安装更新失败，稍后将自动重试。可在 Paseo 插件日志中查看原因。");
    this.status.currentRevision = proposal.target.kind === "git" ? proposal.target.commit : null;
    this.status.latestRevision = this.status.currentRevision;
    this.status.updateAvailable = false;
    this.proposal = undefined;
    this.status.phase = "current";
  }

  private markCurrent() {
    this.proposal = undefined;
    this.localProposal = undefined;
    this.status.updateAvailable = false;
    this.status.latestRevision = this.status.currentRevision;
    this.status.phase = "current";
  }

  private check(allowAutomaticInstall = true): Promise<void> {
    if (this.pending) return this.pending;
    if (this.disposed || this.installing) return Promise.resolve();
    const generation = this.generation;
    let nextCheck = UPDATE_INTERVAL_MS;
    let startedInstall = false;
    this.pending = (async () => {
      if (!this.active(generation)) return;
      this.status.phase = "checking";
      this.status.error = null;
      await this.withClient(async (client) => {
        this.startupRetries = 0;
        const plugin = await this.installation(client);
        if (!this.active(generation)) return;
        if (plugin.installation?.identity.kind === "directory") {
          this.proposal = undefined;
          const preview = await this.localGit.preview(plugin.installation.identity.path);
          if (!this.active(generation)) return;
          const updateAvailable = await this.canFastForward(preview);
          if (!this.active(generation)) return;
          this.status.currentRevision = preview.revision;
          this.status.checkedAt = Date.now();
          if (updateAvailable) {
            this.localProposal = preview;
            this.status.latestRevision = preview.target;
            this.status.updateAvailable = true;
            this.status.phase = "available";
          } else this.markCurrent();
          return; // A local development checkout is never updated automatically.
        }
        if (!this.status.supported) {
          this.status.phase = "unsupported";
          return;
        }
        this.localProposal = undefined;
        const previews = await client.previewPluginUpdates({ pluginId: plugin.id });
        if (!this.active(generation)) return;
        const preview = previews.find((item) => item.id === plugin.id);
        if (!preview || preview.outcome === "error")
          throw new Error("检查仓库更新失败，请确认 daemon 可以访问插件仓库，稍后将自动重试。");
        this.status.checkedAt = Date.now();
        if (preview.outcome === "current" || preview.outcome === "installed-newer") {
          this.markCurrent();
          return;
        }
        if (
          preview.outcome !== "update" ||
          !preview.proposal ||
          preview.proposal.id !== plugin.id ||
          preview.proposal.target.kind !== "git" ||
          preview.proposal.expected.identity.kind !== "git" ||
          !isPluginRepository(preview.proposal.expected.identity.remote)
        )
          throw new Error("仓库更新信息无效，保留当前插件版本。");
        const updateAvailable = await this.canFastForward({
          directory: plugin.path,
          remote: preview.proposal.expected.identity.remote,
          revision: preview.proposal.expected.revision,
          target: preview.proposal.target.commit,
        });
        if (!this.active(generation)) return;
        if (!updateAvailable) {
          this.markCurrent();
          return;
        }
        this.proposal = preview.proposal;
        this.status.latestRevision = preview.proposal.target.commit;
        this.status.updateAvailable = true;
        if (!this.enabled || !allowAutomaticInstall) {
          this.status.phase = "available";
          return;
        }
        const busy = await this.isBusy(client);
        if (!this.active(generation)) return;
        if (busy) {
          this.status.phase = "waiting";
          nextCheck = UPDATE_IDLE_RETRY_MS;
          return;
        }
        this.status.phase = "updating";
        this.installing = true;
        startedInstall = true;
        await this.applyProposal(client, preview.proposal);
      });
    })()
      .catch((error: unknown) => {
        if (this.disposed || (!this.active(generation) && !startedInstall)) return;
        if (
          error instanceof LocalDaemonNotReadyError &&
          allowAutomaticInstall &&
          this.startupRetries < MAX_STARTUP_RETRIES
        ) {
          this.startupRetries += 1;
          this.status.phase = "checking";
          this.status.error = null;
          nextCheck = UPDATE_STARTUP_RETRY_MS;
          return;
        }
        this.status.phase = "error";
        this.status.error =
          error instanceof z.ZodError
            ? "无法解析本机 Paseo 状态，稍后将自动重试。"
            : error instanceof Error
              ? error.message
              : "自动更新失败，稍后将自动重试。";
        nextCheck =
          error instanceof LocalDaemonNotReadyError ? UPDATE_IDLE_RETRY_MS : UPDATE_RETRY_MS;
      })
      .finally(() => {
        this.pending = undefined;
        if (startedInstall) this.installing = false;
        if (this.active(generation)) {
          this.schedule(nextCheck);
        } else if (!this.disposed) this.schedule(0);
      });
    return this.pending;
  }

  async dispose() {
    this.disposed = true;
    this.generation++;
    clearTimeout(this.timer);
    clearTimeout(this.installTimer);
    await this.unsubscribe();
    await Promise.allSettled([...this.clients].map((client) => client.close()));
  }
}
