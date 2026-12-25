import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderStatus } from "@getpaseo/plugin/server/provider";
import { stripVTControlCharacters } from "node:util";
import { defaultTraeAcpArgs } from "./acp-connector.js";

export function createTraeProviderDiagnostics(command: () => string, env?: NodeJS.ProcessEnv) {
  async function inspect(signal?: AbortSignal) {
    let executable: string;
    try {
      executable = command();
    } catch {
      return { status: "not_installed" } as const;
    }
    try {
      const { stdout, stderr } = await execCommand(executable, ["--version"], {
        env,
        signal,
        timeout: 5_000,
        maxBuffer: 8_192,
      });
      const version = stripVTControlCharacters(`${stdout}\n${stderr}`).match(
        /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?![0-9A-Za-z])/,
      )?.[1];
      return { status: "installed", executable, version } as const;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error && typeof error === "object" && "code" in error) {
        if (["ENOENT", "EACCES", "EPERM"].includes(String(error.code))) {
          return { status: "not_installed", executable } as const;
        }
      }
      return { status: "installed", executable, version: undefined } as const;
    }
  }

  return {
    docsUrl: "https://github.com/tenlee2012/paseo-trae-queue-status#readme",
    async status(): Promise<ProviderStatus> {
      const result = await inspect();
      if (result.status === "not_installed")
        return {
          available: false,
          diagnostic: result.executable
            ? `无法执行 TRAE CLI（${result.executable}）。请检查路径及执行权限。`
            : "找不到 TRAE CLI。请检查 daemon 的 PATH，或设置 TRAECLI_BIN。",
        };
      return {
        available: true,
        diagnostic: [
          `TRAE CLI：${result.executable}`,
          `版本：${result.version ?? "未读取到"}`,
          `ACP 启动参数：${defaultTraeAcpArgs.join(" ")}`,
        ].join("\n"),
      };
    },
    installation: {
      async inspect({ signal }: { signal: AbortSignal }) {
        const result = await inspect(signal);
        return result.status === "installed"
          ? { status: "installed" as const, version: result.version }
          : { status: "not_installed" as const };
      },
    },
  };
}
