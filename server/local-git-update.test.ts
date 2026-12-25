import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLocalGitUpdate, previewLocalGitUpdate } from "./local-git-update.js";
import { canFastForwardPluginUpdate, fetchWithoutAdvancingRefs } from "./plugin-git.js";

const execute = promisify(execFile);
const remote = "https://github.com/tenlee2012/paseo-trae-queue-status.git";
let root: string;
let source: string;
let checkout: string;
let bare: string;
async function git(directory: string, ...args: string[]) {
  return (await execute("git", ["-C", directory, ...args])).stdout.trim();
}
async function commit(message: string) {
  await git(source, "add", ".");
  await git(source, "commit", "-m", message);
  await git(source, "push", bare, "main");
  return git(source, "rev-parse", "HEAD");
}
beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), "traex-git-test-"));
  source = path.join(root, "source");
  checkout = path.join(root, "checkout");
  bare = path.join(root, "remote.git");
  await mkdir(source);
  await git(source, "init");
  await git(source, "symbolic-ref", "HEAD", "refs/heads/main");
  await git(source, "config", "user.name", "Fixture");
  await git(source, "config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(source, "version.txt"), "old");
  await writeFile(path.join(source, ".gitignore"), "node_modules/\n");
  await writeFile(
    path.join(source, "paseo-plugin.json"),
    JSON.stringify({ id: "trae-queue-status" }),
  );
  await git(source, "add", ".");
  await git(source, "commit", "-m", "initial");
  await git(root, "clone", "--bare", source, bare);
  await git(root, "clone", bare, checkout);
  await git(checkout, "remote", "set-url", "origin", remote);
  // Git, not the updater, rewrites the allowed URL to an isolated fixture.
  await git(checkout, "config", `url.${bare}.insteadOf`, remote);
  await writeFile(path.join(source, "version.txt"), "new");
  await commit("new version");
});
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("local directory Git updates", () => {
  it("discovers the remote default branch without touching the checkout", async () => {
    const before = await git(checkout, "rev-parse", "HEAD");
    const preview = await previewLocalGitUpdate(checkout);
    expect(preview).toMatchObject({
      directory: checkout,
      revision: before,
      ref: "refs/heads/main",
    });
    expect(preview.target).toBe(await git(source, "rev-parse", "HEAD"));
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(path.join(checkout, "version.txt"), "utf8")).toBe("old");
  });

  it("fetches a missing descendant for comparison without advancing the checkout or refs", async () => {
    const preview = await previewLocalGitUpdate(checkout);
    await expect(git(checkout, "cat-file", "-e", preview.target)).rejects.toThrow();
    const refs = await git(checkout, "show-ref");
    await expect(canFastForwardPluginUpdate(preview)).resolves.toBe(true);
    expect(await git(checkout, "show-ref")).toBe(refs);
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(preview.revision);
    const version = (await git(checkout, "--version")).match(/(\d+)\.(\d+)/);
    if (
      version &&
      (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 29))
    ) {
      await expect(git(checkout, "rev-parse", "--verify", "FETCH_HEAD")).rejects.toThrow();
    }
  });

  it.each(["ahead", "diverged"])(
    "does not offer an update when the checkout is %s",
    async (relation) => {
      if (relation === "ahead") await git(checkout, "pull", "--ff-only");
      await git(checkout, "switch", "-c", "feature");
      await git(checkout, "config", "user.name", "Fixture");
      await git(checkout, "config", "user.email", "fixture@example.invalid");
      await git(checkout, "commit", "--allow-empty", "-m", "branch change");
      const preview = await previewLocalGitUpdate(checkout);
      expect(preview.revision).not.toBe(preview.target);
      await expect(canFastForwardPluginUpdate(preview)).resolves.toBe(false);
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(preview.revision);
    },
  );

  it("fast-forwards to the confirmed commit, even if the branch advances later", async () => {
    const preview = await previewLocalGitUpdate(checkout);
    await writeFile(path.join(source, "version.txt"), "newer");
    await commit("later version");
    await applyLocalGitUpdate(preview);
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(preview.target);
    expect(await readFile(path.join(checkout, "version.txt"), "utf8")).toBe("new");
    expect(await git(checkout, "status", "--porcelain")).toBe("");
  });

  it.each(["tracked", "staged", "untracked"])(
    "preserves %s edits and allows retry after cleaning",
    async (kind) => {
      const preview = await previewLocalGitUpdate(checkout);
      const file = path.join(checkout, kind === "untracked" ? "draft.txt" : "version.txt");
      await writeFile(file, "local edits");
      if (kind === "staged") await git(checkout, "add", "version.txt");
      await expect(applyLocalGitUpdate(preview)).rejects.toThrow("未提交修改");
      expect(await readFile(file, "utf8")).toBe("local edits");
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(preview.revision);
      if (kind === "untracked") await rm(file);
      else await git(checkout, "restore", "--source=HEAD", "--staged", "--worktree", "version.txt");
      await applyLocalGitUpdate(preview);
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(preview.target);
    },
  );

  it("rejects stale confirmations and changed origins", async () => {
    const preview = await previewLocalGitUpdate(checkout);
    await git(checkout, "remote", "set-url", "origin", "https://example.invalid/other.git");
    await expect(applyLocalGitUpdate(preview)).rejects.toThrow("不是此插件");
    await git(checkout, "remote", "set-url", "origin", remote);
    await git(checkout, "config", "user.name", "Fixture");
    await git(checkout, "config", "user.email", "fixture@example.invalid");
    await writeFile(path.join(checkout, "local.txt"), "local");
    await git(checkout, "add", ".");
    await git(checkout, "commit", "-m", "local commit");
    await expect(applyLocalGitUpdate(preview)).rejects.toThrow("版本或仓库已变化");
    const diverged = await previewLocalGitUpdate(checkout);
    await expect(applyLocalGitUpdate(diverged)).rejects.toThrow("无法快进");
    expect(await readFile(path.join(checkout, "local.txt"), "utf8")).toBe("local");
  });

  it("rejects directories outside the repository root", async () => {
    const nested = path.join(checkout, "subdirectory");
    await mkdir(nested);
    await expect(previewLocalGitUpdate(nested)).rejects.toThrow("根目录");
  });

  it("prepares changed dependencies before modifying the development checkout", async () => {
    await writeFile(
      path.join(source, "package.json"),
      JSON.stringify({ name: "fixture", version: "1.0.0" }),
    );
    await writeFile(
      path.join(source, "package-lock.json"),
      JSON.stringify({
        name: "fixture",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: { "": { name: "fixture", version: "1.0.0" } },
      }),
    );
    await commit("dependency manifest");
    await mkdir(path.join(checkout, "node_modules"));
    await writeFile(path.join(checkout, "node_modules", "previous.txt"), "old modules");
    const preview = await previewLocalGitUpdate(checkout);
    await applyLocalGitUpdate(preview);
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(preview.target);
    await expect(readFile(path.join(checkout, "node_modules", "previous.txt"))).rejects.toThrow();
    expect(await git(checkout, "status", "--porcelain")).toBe("");
  });

  it("keeps the old version and dependencies if preparation fails", async () => {
    await writeFile(
      path.join(source, "package.json"),
      '{"name":"fixture","dependencies":{"missing":"99.0.0"}}',
    );
    await writeFile(path.join(source, "package-lock.json"), "not JSON");
    await commit("invalid dependencies");
    await mkdir(path.join(checkout, "node_modules"));
    await writeFile(path.join(checkout, "node_modules", "previous.txt"), "old modules");
    const preview = await previewLocalGitUpdate(checkout);
    await expect(applyLocalGitUpdate(preview)).rejects.toThrow("依赖准备失败");
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(preview.revision);
    expect(await readFile(path.join(checkout, "node_modules", "previous.txt"), "utf8")).toBe(
      "old modules",
    );
  });

  it("retries git fetch without --no-write-fetch-head on older Git versions", async () => {
    const unsupported = Object.assign(new Error("Command failed"), {
      stderr: "error: unknown option `no-write-fetch-head'\n",
    });
    const runGit = vi
      .fn<(directory: string, args: string[]) => Promise<string>>()
      .mockRejectedValueOnce(unsupported)
      .mockResolvedValueOnce("");
    await fetchWithoutAdvancingRefs(
      "/repo",
      ["--no-recurse-submodules"],
      remote,
      "0345740dec20815a504ea064b45a737b31c0d62e",
      runGit,
    );
    expect(runGit).toHaveBeenNthCalledWith(1, "/repo", [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--",
      remote,
      "0345740dec20815a504ea064b45a737b31c0d62e",
    ]);
    expect(runGit).toHaveBeenNthCalledWith(2, "/repo", [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      remote,
      "0345740dec20815a504ea064b45a737b31c0d62e",
    ]);

    const networkError = new Error("fatal: unable to access remote");
    const failingGit = vi
      .fn<(directory: string, args: string[]) => Promise<string>>()
      .mockRejectedValueOnce(networkError);
    await expect(
      fetchWithoutAdvancingRefs("/repo", [], remote, "refs/heads/master", failingGit),
    ).rejects.toThrow("unable to access remote");
    expect(failingGit).toHaveBeenCalledTimes(1);
  });
});
