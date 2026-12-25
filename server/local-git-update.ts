import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fetchWithoutAdvancingRefs, git, isPluginRepository } from "./plugin-git.js";

const execute = promisify(execFile);
const revisionPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface LocalGitUpdate {
  directory: string;
  remote: string;
  revision: string;
  target: string;
  ref: string;
}

async function identity(directory: string) {
  // Only the repository root is supported; never merge a surrounding workspace.
  const root = await git(directory, ["rev-parse", "--show-toplevel"]);
  if ((await realpath(root)) !== (await realpath(directory)))
    throw new Error("请将插件安装到此插件 Git 仓库的根目录后重试。");
  const remote = await git(directory, ["config", "--get", "remote.origin.url"]);
  if (!isPluginRepository(remote))
    throw new Error("本地目录的 origin 不是此插件的 Git 仓库，请检查仓库配置。");
  const revision = await git(directory, ["rev-parse", "HEAD"]);
  if (!revisionPattern.test(revision)) throw new Error("无法确认本地 Git 版本。");
  return { remote, revision };
}

export async function previewLocalGitUpdate(directory: string): Promise<LocalGitUpdate> {
  let current: Awaited<ReturnType<typeof identity>>;
  try {
    current = await identity(directory);
  } catch (error) {
    if (error instanceof Error && !("cmd" in error)) throw error;
    throw new Error("本地目录需要是此插件的 Git 工作区，并配置 origin 仓库。", { cause: error });
  }
  let refs: string;
  try {
    refs = await git(directory, ["ls-remote", "--symref", current.remote, "HEAD"]);
  } catch {
    throw new Error("无法检查 Git 仓库更新，请确认 daemon 可以访问仓库。");
  }
  const target = refs.match(/^([0-9a-f]+)\s+HEAD$/m)?.[1];
  const ref = refs.match(/^ref:\s+(refs\/heads\/\S+)\s+HEAD$/m)?.[1];
  if (!target || !revisionPattern.test(target) || !ref)
    throw new Error("无法确认仓库默认分支的新版本，请稍后重试。");
  return { directory, ...current, target, ref };
}

async function assertUnchanged(update: LocalGitUpdate) {
  const current = await identity(update.directory);
  if (current.remote !== update.remote || current.revision !== update.revision)
    throw new Error("本地 Git 版本或仓库已变化，请重新检查并确认更新。");
  if (await git(update.directory, ["status", "--porcelain", "--untracked-files=all"]))
    throw new Error(
      "本地工作区有未提交修改，请先提交或使用 git stash 收起修改后重试更新。不会覆盖本地修改。",
    );
}

async function dependenciesChanged(update: LocalGitUpdate) {
  return !!(await git(update.directory, [
    "diff",
    "--name-only",
    update.revision,
    update.target,
    "--",
    "package.json",
    "package-lock.json",
  ]));
}

// Fetch the reviewed commit and fast-forward only. Preparation failures leave the
// checkout intact. Git also refuses diverged branches and conflicting untracked files.
export async function applyLocalGitUpdate(update: LocalGitUpdate): Promise<void> {
  const lock = path.resolve(
    update.directory,
    await git(update.directory, ["rev-parse", "--git-path", "paseo-traex-update.lock"]),
  );
  try {
    await mkdir(lock);
    await writeFile(path.join(lock, "pid"), String(process.pid));
  } catch {
    throw new Error(
      "另一个本地更新正在执行；若上次更新被中断，请先移除 Git 目录中的 paseo-traex-update.lock 后重试。",
    );
  }
  let staging: string | undefined;
  let backup: string | undefined;
  let merged = false;
  let dependenciesPlaced = false;
  let completed = false;
  try {
    await assertUnchanged(update);
    try {
      await fetchWithoutAdvancingRefs(update.directory, [], update.remote, update.ref);
      await git(update.directory, ["cat-file", "-e", `${update.target}^{commit}`]);
      await git(update.directory, ["merge-base", "--is-ancestor", update.revision, update.target]);
    } catch {
      throw new Error("无法快进到已确认的仓库版本；本地可能有未合入提交，请手动处理后重试。");
    }
    if (await dependenciesChanged(update)) {
      // Install outside the development checkout so a failed npm preparation
      // cannot remove its existing node_modules or alter its lockfile.
      staging = await mkdtemp(path.join(tmpdir(), "traex-git-update-"));
      const candidate = path.join(staging, "checkout");
      try {
        await git(update.directory, [
          "clone",
          "--local",
          "--no-hardlinks",
          "--no-checkout",
          update.directory,
          candidate,
        ]);
        await git(candidate, ["checkout", "--detach", update.target]);
        const manifest = JSON.parse(
          await readFile(path.join(candidate, "paseo-plugin.json"), "utf8"),
        );
        if (manifest.id !== "trae-queue-status") throw new Error("Invalid plugin manifest");
        await execute(
          process.platform === "win32" ? "npm.cmd" : "npm",
          [
            "ci",
            "--ignore-scripts",
            "--legacy-peer-deps",
            "--cache",
            path.join(staging, "npm-cache"),
          ],
          { cwd: candidate, timeout: 300_000, maxBuffer: 1024 * 1024 },
        );
        await mkdir(path.join(candidate, "node_modules"), { recursive: true });
      } catch {
        throw new Error("新版本依赖准备失败，已保留本地版本和依赖，请稍后重试。");
      }
    }
    await assertUnchanged(update);
    await git(update.directory, [
      "-c",
      "core.hooksPath=/dev/null",
      "merge",
      "--ff-only",
      "--no-edit",
      update.target,
    ]);
    merged = true;
    if (staging) {
      const modules = path.join(update.directory, "node_modules");
      backup = path.join(update.directory, `.traex-node-modules-${path.basename(staging)}`);
      try {
        await rename(modules, backup);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        backup = undefined;
      }
      await rename(path.join(staging, "checkout", "node_modules"), modules);
      dependenciesPlaced = true;
    }
    completed = true;
  } catch (error) {
    if (merged) {
      // --keep refuses to overwrite edits made concurrently with this update.
      await git(update.directory, ["reset", "--keep", update.revision]);
      if (dependenciesPlaced)
        await rm(path.join(update.directory, "node_modules"), { recursive: true, force: true });
      if (backup) await rename(backup, path.join(update.directory, "node_modules"));
      backup = undefined;
    }
    throw error;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    if (backup && completed) await rm(backup, { recursive: true, force: true });
    await rm(lock, { recursive: true, force: true });
  }
}
