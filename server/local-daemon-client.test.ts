import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalDaemonClient, LocalDaemonNotReadyError } from "./local-daemon-client.js";

vi.mock("@getpaseo/client/node", async (original) => ({
  ...(await original<typeof import("@getpaseo/client/node")>()),
  createHostClient: vi.fn().mockReturnValue({}),
}));
let home: string | undefined;
afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
  home = undefined;
  vi.clearAllMocks();
});
async function fixture(pid: number, listen = "0.0.0.0:6767") {
  home = await mkdtemp(join(tmpdir(), "trae-update-connection-"));
  await writeFile(
    join(home, "paseo.pid"),
    JSON.stringify({ pid, serverId: "fixture-host", listen }),
  );
  await writeFile(join(home, "local-credential"), "a".repeat(43), { mode: 0o600 });
  return home;
}

describe("background updater connection", () => {
  it("supports a supervised daemon whose lock PID differs from the plugin worker's parent", async () => {
    await createLocalDaemonClient(undefined, "fixture-update", await fixture(123));
    const [endpoint, config] = vi.mocked(createHostClient).mock.calls[0];
    expect(endpoint).toBe("ws://127.0.0.1:6767/ws");
    expect(config.localCredential?.()).toBe("a".repeat(43));
    expect(config.reconnect).toEqual({ enabled: false });
  });

  it("refuses a home belonging to another daemon before opening a connection", async () => {
    await expect(
      createLocalDaemonClient({ serverId: "different-host" }, "fixture-update", await fixture(123)),
    ).rejects.toThrow("不在同一 Paseo 主机");
    expect(createHostClient).not.toHaveBeenCalled();
  });

  it("never forwards the local credential to a nonlocal endpoint", async () => {
    await expect(
      createLocalDaemonClient(undefined, "fixture-update", await fixture(123, "example.com:6767")),
    ).rejects.toThrow("无法确定本机");
    expect(createHostClient).not.toHaveBeenCalled();
  });

  it("throws LocalDaemonNotReadyError instead of raw Zod JSON when paseo.pid has null serverId/listen", async () => {
    home = await mkdtemp(join(tmpdir(), "trae-update-connection-"));
    await writeFile(
      join(home, "paseo.pid"),
      JSON.stringify({ pid: 123, serverId: null, listen: null }),
    );
    const rejection = createLocalDaemonClient(undefined, "fixture-update", home, []);
    await expect(rejection).rejects.toBeInstanceOf(LocalDaemonNotReadyError);
    await expect(rejection).rejects.toThrow("正在启动");
    expect(createHostClient).not.toHaveBeenCalled();
  });

  it("recovers when paseo.pid becomes ready during a brief startup or torn-write window", async () => {
    home = await mkdtemp(join(tmpdir(), "trae-update-connection-"));
    const pidPath = join(home, "paseo.pid");
    await writeFile(pidPath, "");
    await writeFile(join(home, "local-credential"), "a".repeat(43), { mode: 0o600 });
    setTimeout(() => {
      void writeFile(
        pidPath,
        JSON.stringify({ pid: 123, serverId: "fixture-host", listen: "0.0.0.0:6767" }),
      );
    }, 20);
    const result = await createLocalDaemonClient(undefined, "fixture-update", home, [15, 30, 50]);
    expect(result.serverId).toBe("fixture-host");
    expect(createHostClient).toHaveBeenCalledOnce();
  });

  it("reports a friendly error when paseo.pid is missing or malformed", async () => {
    home = await mkdtemp(join(tmpdir(), "trae-update-connection-"));
    await expect(createLocalDaemonClient(undefined, "fixture-update", home, [])).rejects.toThrow(
      "无法读取本机 Paseo 连接信息",
    );
    await writeFile(join(home, "paseo.pid"), JSON.stringify({ serverId: 123, listen: false }));
    await expect(createLocalDaemonClient(undefined, "fixture-update", home, [])).rejects.toThrow(
      "格式无效",
    );
  });
});
