import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHostClient, parseHostTarget } from "@getpaseo/client/node";
import { z } from "zod";

export function localDaemonEndpoint(listen: string): string {
  const target = parseHostTarget(listen);
  if (target.kind !== "socket" || target.offer || target.password)
    throw new Error("需要本机 Paseo 连接。");
  if (target.socketPath) return listen;
  const url = new URL(target.url);
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (url.hostname === "[::]") url.hostname = "[::1]";
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw new Error("无法确定本机 Paseo 连接，请检查 daemon 的监听地址。");
  return url.toString();
}

const LOCK_RETRY_DELAYS_MS = [50, 150, 300] as const;

const daemonLockSchema = z.object({
  serverId: z.string().trim().min(1).nullish(),
  listen: z.string().trim().min(1).nullish(),
});

export class LocalDaemonNotReadyError extends Error {
  override readonly name = "LocalDaemonNotReadyError";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function readDaemonLock(
  home: string,
  retryDelaysMs: readonly number[] = LOCK_RETRY_DELAYS_MS,
): Promise<{ serverId: string; listen: string }> {
  const pidPath = join(home, "paseo.pid");
  for (let attempt = 0; ; attempt++) {
    let raw: string;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded startup/torn-write retry.
      raw = await readFile(pidPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
        throw new Error("无法读取本机 Paseo 连接信息，请确认 daemon 正在运行。", { cause: error });
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      // Paseo's supervisor updates paseo.pid via truncate + writeFile, so a
      // concurrent read can transiently observe empty or partial JSON.
      if (attempt < retryDelaysMs.length) {
        // oxlint-disable-next-line no-await-in-loop -- Bounded startup/torn-write retry.
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      throw new Error("本机 Paseo 连接信息格式无效，请重启 daemon 后重试。");
    }
    const parsed = daemonLockSchema.safeParse(json);
    if (!parsed.success) throw new Error("本机 Paseo 连接信息格式无效，请重启 daemon 后重试。");
    if (parsed.data.serverId && parsed.data.listen) {
      return { serverId: parsed.data.serverId, listen: parsed.data.listen };
    }
    // Paseo's supervisor clears { listen: null, serverId: null } on worker
    // startup/restart and populates them only after daemon.start() emits ready.
    if (attempt < retryDelaysMs.length) {
      // oxlint-disable-next-line no-await-in-loop -- Bounded startup/torn-write retry.
      await sleep(retryDelaysMs[attempt]);
      continue;
    }
    throw new LocalDaemonNotReadyError("本机 Paseo 正在启动，尚未发布监听地址，稍后将自动重试。");
  }
}

// The public plugin SDK has no plugin-management API. Keep the official Node
// compatibility client on the owning daemon, never on an app-selected remote.
export async function createLocalDaemonClient(
  owner: { serverId: string } | undefined,
  prefix: string,
  home = process.env.PASEO_HOME?.replace(/^~(?=\/)/, homedir()) ?? join(homedir(), ".paseo"),
  retryDelaysMs?: readonly number[],
) {
  const lock = await readDaemonLock(home, retryDelaysMs);
  if (owner && lock.serverId !== owner.serverId)
    throw new Error("服务不在同一 Paseo 主机，请检查 PASEO_HOME。");
  const endpoint = localDaemonEndpoint(lock.listen);
  const credential = await readFile(join(home, "local-credential"), "utf8")
    .then((value) => value.trim())
    .catch(() => undefined);
  if (credential !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(credential))
    throw new Error("无法读取本机 Paseo 凭据，请重新连接宿主后重试。");
  return {
    client: createHostClient(endpoint, {
      clientId: `${prefix}-${randomUUID()}`,
      clientType: "cli",
      localCredential: () => credential,
      reconnect: { enabled: false },
      connectTimeoutMs: 10_000,
    }),
    serverId: lock.serverId,
  };
}
