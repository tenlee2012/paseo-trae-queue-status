import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

export function isPluginRepository(remote: string): boolean {
  try {
    const url = new URL(remote.replace(/^git@([^:]+):/, "ssh://git@$1/"));
    return (
      ["https:", "ssh:"].includes(url.protocol) &&
      url.hostname === "github.com" &&
      url.pathname.replace(/\/?$/, "").replace(/\.git$/, "") ===
        "/tenlee2012/paseo-trae-queue-status"
    );
  } catch {
    return false;
  }
}

export async function git(directory: string, args: string[]) {
  const { stdout } = await execute("git", ["-C", directory, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
  });
  return stdout.trim();
}

const UNSUPPORTED_NO_WRITE_FETCH_HEAD = /no-write-fetch-head/i;

function isUnsupportedNoWriteFetchHead(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
  return (
    UNSUPPORTED_NO_WRITE_FETCH_HEAD.test(stderr) ||
    UNSUPPORTED_NO_WRITE_FETCH_HEAD.test(error.message)
  );
}

export async function fetchWithoutAdvancingRefs(
  directory: string,
  extraArgs: string[],
  remote: string,
  refOrCommit: string,
  runGit: typeof git = git,
): Promise<void> {
  try {
    await runGit(directory, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      ...extraArgs,
      "--",
      remote,
      refOrCommit,
    ]);
  } catch (error) {
    // Git < 2.29 (e.g. Ubuntu 20.04's Git 2.25) rejects --no-write-fetch-head.
    if (!isUnsupportedNoWriteFetchHead(error)) throw error;
    await runGit(directory, ["fetch", "--no-tags", ...extraArgs, "--", remote, refOrCommit]);
  }
}

export async function canFastForwardPluginUpdate({
  directory,
  remote,
  revision,
  target,
}: {
  directory: string;
  remote: string;
  revision: string;
  target: string;
}): Promise<boolean> {
  if (revision === target) return false;
  try {
    await git(directory, ["cat-file", "-e", `${target}^{commit}`]);
  } catch {
    // Fetch only missing objects for the reviewed commit, without advancing any refs.
    await fetchWithoutAdvancingRefs(directory, ["--no-recurse-submodules"], remote, target).catch(
      (cause: unknown) => {
        throw new Error("无法获取仓库的 Git 版本，请稍后重试。", { cause });
      },
    );
  }
  try {
    await git(directory, ["merge-base", "--is-ancestor", revision, target]);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return false;
    throw new Error("无法比较当前插件与仓库的 Git 版本，请稍后重试。", { cause: error });
  }
}
