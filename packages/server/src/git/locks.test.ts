// SPDX-License-Identifier: GPL-3.0-or-later
// 平台留下的 index.lock（6.7）：只删平台能证明是自己留下的；你的目录里的从不删，只报告、附上差异。
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkpointCommit } from "./checkpoint.ts";
import { defaultExec, type Exec } from "./exec.ts";
import { Git, GitError, minimalGitEnv } from "./git.ts";
import { clearPlatformIndexLock, gitSubcommand, indexLockPathOf, PlatformLockTracker, stampOf, writesIndex } from "./locks.ts";
import { applyMerge, MERGE_PLATFORM_LOCK, MERGE_TARGET_LOCKED, prepareMerge } from "./merge.ts";
import { gitStatus } from "./status.ts";
import { commitAll, initRepo, makeTestEnv, rawGit, write } from "./test-helpers.ts";
import type { TestEnv } from "./test-helpers.ts";
import { createWorktree } from "./worktree.ts";
import { nodeHostFs } from "../host/local.ts";

let env: TestEnv;
let root: string;
beforeEach(() => {
  env = makeTestEnv("od-locks-");
  root = initRepo(env, "project", { "README.md": "# hi\n", "a.txt": "a\n" });
});
afterEach(() => env.cleanup());

/**
 * 模拟"平台的 git 被结束、留下了锁文件"：match 命中的那一条 git 不真的执行，
 * 而是在它的 git 目录里建 index.lock，然后按超时（SIGKILL 结束，git 来不及清理）返回。
 */
function killingGit(match: (args: readonly string[]) => boolean, how: "timeout" | "abort" = "timeout"): { git: Git; armed: { on: boolean } } {
  const armed = { on: true };
  const exec: Exec = async (file, args, opts) => {
    if (armed.on && match(args)) {
      armed.on = false;
      const lock = await indexLockPathOf(env.git.host, opts.cwd);
      if (lock) writeFileSync(lock, "partial");
      if (how === "abort") {
        const e = new Error("操作已取消");
        e.name = "AbortError";
        throw e;
      }
      return { code: null, stdout: "", stderr: "", timedOut: true };
    }
    return defaultExec(file, args, opts);
  };
  return { git: new Git({ host: env.git.host, hooksDir: env.hooksDir, hostEnv: env.hostEnv, exec }), armed };
}

const sub = (name: string) => (args: readonly string[]) => gitSubcommand(args) === name;

function worktreeInput(git: Git) {
  return {
    git,
    projectRoot: root,
    worktreesDir: path.join(env.dir, "data", "worktrees"),
    projectId: "prj_1",
    workspaceId: "ws_1",
    workOrderId: "wo_1",
    shortName: "w",
    baseRef: null,
    defaultBranch: "main",
  };
}

function ckpt(git: Git, wtPath: string, turnId = "turn_1") {
  return checkpointCommit({ git, path: wtPath, agentId: "agt_1", turnId, turnOrdinal: 1, marker: "stop", artifacts: [], maxNewFileMB: 5, isPlatformWorktree: true });
}

describe("子命令识别", () => {
  it("跳过 -c 等全局参数；只有写索引的命令算", () => {
    expect(gitSubcommand(["-c", "user.name=x", "commit", "-m", "x"])).toBe("commit");
    expect(writesIndex(["-c", "user.name=x", "commit"])).toBe(true);
    expect(writesIndex(["add", "-A"])).toBe(true);
    expect(writesIndex(["merge", "--ff-only", "x"])).toBe(true);
    expect(writesIndex(["status", "--porcelain"])).toBe(false);
    expect(writesIndex(["diff", "--cached"])).toBe(false);
    expect(writesIndex(["update-ref", "refs/heads/main", "x"])).toBe(false);
  });
});

describe("PlatformLockTracker", () => {
  it("正在跑的计数、中断标记和锁文件的认定", async () => {
    const t = new PlatformLockTracker(env.git.host);
    const leave1 = t.enter(root);
    const leave2 = t.enter(`${root}/`);
    expect(t.busy(root)).toBe(true);
    leave1();
    leave1();
    expect(t.busy(root)).toBe(true);
    leave2();
    expect(t.busy(root)).toBe(false);

    const lock = path.join(root, ".git", "index.lock");
    writeFileSync(lock, "user");
    const before = await stampOf(nodeHostFs, lock);
    // 开始前就在的锁，被结束之后还是它：不是平台留下的，只记中断。
    await t.noteKilled(root, before);
    expect(t.interrupted(root)).toBe(true);
    expect(t.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(false);
    t.clear(root);
    expect(t.interrupted(root)).toBe(false);
    // 开始前没有、结束后有：是它留下的。
    await t.noteKilled(root, null);
    expect(t.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(true);
    // 锁文件变了（比如你删了又跑了自己的 git）：不再认。
    utimesSync(lock, new Date(2001, 1, 1), new Date(2001, 1, 1));
    expect(t.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(false);
    // 别的目录不受影响
    expect(t.interrupted(path.join(root, "sub"))).toBe(false);
  });
});

describe("OpenDots 的 worktree：检查点提交重放（6.7）", () => {
  it("平台的 git commit 被结束、留下 index.lock：重试时删掉锁，照常提交", async () => {
    const k = killingGit(sub("commit"));
    const w = await createWorktree(worktreeInput(k.git));
    write(w.path, "wip.txt", "改到一半\n");
    await expect(ckpt(k.git, w.path)).rejects.toMatchObject({ kind: "timeout" });
    const lock = (await indexLockPathOf(env.git.host, w.path))!;
    expect(existsSync(lock)).toBe(true);
    expect(k.git.locks.interrupted(w.path)).toBe(true);
    const r = await ckpt(k.git, w.path);
    expect(r.commit).toBeTruthy();
    expect(existsSync(lock)).toBe(false);
    expect(k.git.locks.interrupted(w.path)).toBe(false);
    expect(rawGit(env, w.path, ["log", "-1", "--format=%B"])).toContain("OpenDots-Stop: turn_1");
  });

  it("取消（abort）结束的 git 也一样认", async () => {
    const k = killingGit(sub("add"), "abort");
    const w = await createWorktree(worktreeInput(k.git));
    write(w.path, "wip.txt", "x\n");
    await expect(ckpt(k.git, w.path)).rejects.toMatchObject({ name: "AbortError" });
    expect((await ckpt(k.git, w.path)).commit).toBeTruthy();
  });

  it("不是平台留下的锁（比如 Agent 自己的 git）：不删，提交照常报错", async () => {
    const w = await createWorktree(worktreeInput(env.git));
    write(w.path, "wip.txt", "x\n");
    const lock = (await indexLockPathOf(env.git.host, w.path))!;
    writeFileSync(lock, "agent");
    expect(await clearPlatformIndexLock(env.git.repo(w.path))).toEqual({ found: [lock], removed: [] });
    await expect(ckpt(env.git, w.path)).rejects.toBeInstanceOf(GitError);
    expect(existsSync(lock)).toBe(true);
  });

  it("这个目录里还有平台的 git 在跑：不删", async () => {
    const k = killingGit(sub("commit"));
    const w = await createWorktree(worktreeInput(k.git));
    write(w.path, "wip.txt", "x\n");
    await expect(ckpt(k.git, w.path)).rejects.toMatchObject({ kind: "timeout" });
    const lock = (await indexLockPathOf(env.git.host, w.path))!;
    const leave = k.git.locks.enter(w.path);
    expect((await clearPlatformIndexLock(k.git.repo(w.path))).removed).toEqual([]);
    expect(existsSync(lock)).toBe(true);
    leave();
    expect((await clearPlatformIndexLock(k.git.repo(w.path))).removed).toEqual([lock]);
  });
});

describe("合并的快进（6.6 第 3 步、6.7）", () => {
  function feature(): void {
    rawGit(env, root, ["checkout", "-q", "-b", "feat"]);
    write(root, "f.txt", "f\n");
    write(root, "a.txt", "A\n");
    commitAll(env, root, "feat");
    rawGit(env, root, ["checkout", "-q", "main"]);
  }

  async function prepared(git: Git, target = "main") {
    const p = await prepareMerge({ git, projectRoot: root, source: "feat", target, passedTrees: [] });
    return { git, projectRoot: root, target, mergeCommit: p.mergeCommit!, oldTarget: p.oldTarget!, isWriteLockFree: true };
  }

  it("你的项目目录：平台的快进被结束、留下锁：不删、不合并，报告一次并附上差异；之后按普通的锁处理", async () => {
    feature();
    const k = killingGit(sub("merge"));
    const base = await prepared(k.git);
    await expect(applyMerge(base)).rejects.toMatchObject({ kind: "timeout" });
    const lock = path.join(root, ".git", "index.lock");
    expect(existsSync(lock)).toBe(true);
    write(root, "a.txt", "half\n"); // 快进到一半：工作目录改了一部分
    const r = await applyMerge(base);
    expect(r.outcome).toBe("dirty");
    expect(r.message!.startsWith(`${MERGE_PLATFORM_LOCK}:`)).toBe(true);
    expect(r.message).toContain(lock);
    expect(r.message).toContain("M a.txt");
    expect(r.message).toContain("git diff --stat HEAD");
    expect(existsSync(lock)).toBe(true);
    expect(rawGit(env, root, ["rev-parse", "HEAD"]).trim()).toBe(base.oldTarget);
    // 报告过一次：再来就是普通的残留锁（target_locked），仍然不删。
    const again = await applyMerge(base);
    expect(again.message!.startsWith(`${MERGE_TARGET_LOCKED}:`)).toBe(true);
    expect(existsSync(lock)).toBe(true);
  });

  it("你的项目目录：不是平台的锁（你自己的 git）不删，按 target_locked 报", async () => {
    feature();
    const base = await prepared(env.git);
    const lock = path.join(root, ".git", "index.lock");
    writeFileSync(lock, "");
    const r = await applyMerge({ ...base, isPlatformDir: () => false });
    expect(r.message!.startsWith(`${MERGE_TARGET_LOCKED}:`)).toBe(true);
    expect(existsSync(lock)).toBe(true);
  });

  it("你的项目目录：平台中断过、没留下锁、HEAD 没变、工作目录不干净：按平台留下的报告；没中断过的按普通未提交的改动", async () => {
    feature();
    const base = await prepared(env.git);
    write(root, "a.txt", "dirty\n");
    const plain = await applyMerge(base);
    expect(plain.outcome).toBe("dirty");
    expect(plain.message!.startsWith("合并前请先处理工作目录")).toBe(true);
    env.git.locks.adopt(root, null, null);
    const r = await applyMerge(base);
    expect(r.message!.startsWith(`${MERGE_PLATFORM_LOCK}:`)).toBe(true);
    expect(r.message).toContain("HEAD 没变");
    expect(r.message).toContain("M a.txt");
    expect(env.git.locks.interrupted(root)).toBe(false);
  });

  it("你的项目目录：平台中断过、但工作目录干净：照常快进，不再记着", async () => {
    feature();
    const base = await prepared(env.git);
    env.git.locks.adopt(root, null, null);
    const r = await applyMerge(base);
    expect(r.outcome).toBe("merged");
    expect(env.git.locks.interrupted(root)).toBe(false);
    expect(rawGit(env, root, ["rev-parse", "HEAD"]).trim()).toBe(base.mergeCommit);
  });

  it("OpenDots 的 worktree：平台的快进被结束、留下锁：重试时删掉锁，在那里快进", async () => {
    const k = killingGit(sub("merge"));
    const w = await createWorktree({ ...worktreeInput(k.git), shortName: "integ" });
    const target = w.branch!;
    rawGit(env, root, ["checkout", "-q", "-b", "feat", target]);
    write(root, "f.txt", "f\n");
    commitAll(env, root, "feat");
    rawGit(env, root, ["checkout", "-q", "main"]);
    const base = { ...(await prepared(k.git, target)), isPlatformDir: (d: string) => d === w.path };
    await expect(applyMerge(base)).rejects.toMatchObject({ kind: "timeout" });
    const lock = (await indexLockPathOf(env.git.host, w.path))!;
    expect(existsSync(lock)).toBe(true);
    const r = await applyMerge(base);
    expect(r.outcome).toBe("merged");
    expect(existsSync(lock)).toBe(false);
    expect(rawGit(env, w.path, ["rev-parse", "HEAD"]).trim()).toBe(base.mergeCommit);
  });

  it("OpenDots 的 worktree：不是平台的锁不删，按 target_locked 报", async () => {
    const w = await createWorktree({ ...worktreeInput(env.git), shortName: "integ" });
    const target = w.branch!;
    rawGit(env, root, ["checkout", "-q", "-b", "feat", target]);
    write(root, "f.txt", "f\n");
    commitAll(env, root, "feat");
    rawGit(env, root, ["checkout", "-q", "main"]);
    const lock = (await indexLockPathOf(env.git.host, w.path))!;
    writeFileSync(lock, "");
    const r = await applyMerge({ ...(await prepared(env.git, target)), isPlatformDir: () => true });
    expect(r.message!.startsWith(`${MERGE_TARGET_LOCKED}:`)).toBe(true);
    expect(existsSync(lock)).toBe(true);
  });
});

describe("读的命令不拿锁（GIT_OPTIONAL_LOCKS=0）", () => {
  it("平台给 git 的环境里 GIT_OPTIONAL_LOCKS 是 0", () => {
    expect(minimalGitEnv(env.hostEnv, root, path, process.platform).GIT_OPTIONAL_LOCKS).toBe("0");
  });

  it("索引里的文件信息过期了，平台的 git status 也不顺手刷新、写回索引", async () => {
    const index = path.join(root, ".git", "index");
    // a.txt 内容不变、修改时间变了：索引里记的文件信息过期。拿得到锁的普通 git status 会刷新它、写回索引。
    const past = (file: string, ms: number) => {
      const t = new Date(Date.now() - ms);
      utimesSync(file, t, t);
    };
    past(path.join(root, "a.txt"), 3_600_000);
    past(index, 60_000);
    const before = { bytes: readFileSync(index), mtimeMs: statSync(index).mtimeMs };
    expect(await env.git.repo(root).out(["status", "--porcelain"])).toBe("");
    expect(await gitStatus(env.git.repo(root))).toEqual([]);
    expect(statSync(index).mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(index).equals(before.bytes)).toBe(true);
    // 对照：不带这个变量的 git status 确实会写回索引（说明上面测到了）。
    rawGit(env, root, ["status", "--porcelain"]);
    expect(readFileSync(index).equals(before.bytes)).toBe(false);
  });

  it("平台的 git status 在有锁的目录里照常能跑", async () => {
    writeFileSync(path.join(root, ".git", "index.lock"), "");
    write(root, "a.txt", "changed\n");
    const out = await env.git.repo(root).out(["status", "--porcelain"]);
    expect(out).toContain("a.txt");
  });
});
