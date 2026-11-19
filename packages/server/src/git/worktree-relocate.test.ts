// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录搬家后的 worktree repair 和旧副本 `.git` 改名（m5-spec 10.5 第 4 点、12.2"真 git"）。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, renameSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initRepo, makeTestEnv, rawGit, write } from "./test-helpers.ts";
import type { TestEnv } from "./test-helpers.ts";
import { createWorktree, disableOldWorktreeCopy, listWorktrees, movedGitFileName, repairWorktrees, restoreOldWorktreeCopy, verifyWorktree } from "./worktree.ts";

let env: TestEnv;
let root: string;
beforeEach(() => {
  env = makeTestEnv("od-wt-move-");
  root = initRepo(env);
});
afterEach(() => env.cleanup());

async function makeWorktree(dataDir: string, workspaceId: string): Promise<string> {
  const r = await createWorktree({
    git: env.git,
    projectRoot: root,
    worktreesDir: path.join(dataDir, "worktrees"),
    projectId: "prj_1",
    workspaceId,
    workOrderId: null,
    shortName: workspaceId,
    baseRef: null,
    defaultBranch: "main",
  });
  return r.path;
}

/** 在目录里跑 git（不往上找仓库），返回退出码和输出。 */
function gitIn(cwd: string, args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync("git", args, {
      cwd,
      env: { PATH: env.hostEnv.PATH, HOME: env.home, GIT_CONFIG_NOSYSTEM: "1", LANG: "C", LC_ALL: "C", GIT_CEILING_DIRECTORIES: env.dir },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stderr?: string };
    return { code: err.status ?? 1, out: err.stderr ?? "" };
  }
}

describe("搬家后修 worktree（真 git）", () => {
  it("worktree add → 复制数据目录 → repair → worktree list 是新路径；改动跟着到了新位置", async () => {
    const oldData = path.join(env.dir, "old-data");
    const newData = path.join(env.dir, "new-data");
    const a = await makeWorktree(oldData, "ws_a");
    const b = await makeWorktree(oldData, "ws_b");
    write(a, "work.txt", "未提交的改动\n");
    cpSync(oldData, newData, { recursive: true, verbatimSymlinks: true });
    const newA = path.join(newData, "worktrees", "prj_1", "ws_a");
    const newB = path.join(newData, "worktrees", "prj_1", "ws_b");

    const res = await repairWorktrees(env.git, root, [newA, newB]);
    expect(res).toEqual([
      { path: newA, ok: true, message: null },
      { path: newB, ok: true, message: null },
    ]);
    const listed = (await listWorktrees(env.git.repo(root))).map((w) => w.path);
    expect(listed).toContain(newA);
    expect(listed).toContain(newB);
    expect(listed).not.toContain(a);
    expect(listed).not.toContain(b);
    expect(gitIn(newA, ["status", "--porcelain"]).out).toContain("work.txt");
    // 再修一次结果一样
    expect((await repairWorktrees(env.git, root, [newA])).every((r) => r.ok)).toBe(true);
  });

  it("旧副本的 .git 改名成 .git.moved-<moveId> 后在里面跑 git 报错；改回来又能用；可以重做", async () => {
    const oldData = path.join(env.dir, "old-data");
    const newData = path.join(env.dir, "new-data");
    const a = await makeWorktree(oldData, "ws_a");
    cpSync(oldData, newData, { recursive: true, verbatimSymlinks: true });
    const newA = path.join(newData, "worktrees", "prj_1", "ws_a");
    expect((await repairWorktrees(env.git, root, [newA]))[0]?.ok).toBe(true);

    const moved = await disableOldWorktreeCopy(a, "mov_1");
    expect(moved).toBe(path.join(a, movedGitFileName("mov_1")));
    expect(existsSync(path.join(a, ".git"))).toBe(false);
    const r = gitIn(a, ["status", "--porcelain"]);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/not a git repository/i);
    // 新位置不受影响
    expect((await verifyWorktree(env.git, root, newA)).complete).toBe(true);
    // 再做一次：返回同一个文件
    expect(await disableOldWorktreeCopy(a, "mov_1")).toBe(moved);

    expect(await restoreOldWorktreeCopy(moved!)).toBe(true);
    expect(existsSync(path.join(a, ".git"))).toBe(true);
    expect(await restoreOldWorktreeCopy(moved!)).toBe(false);
  });

  it("项目目录不在了：都算没修好；新位置不存在的单独算没修好", async () => {
    const oldData = path.join(env.dir, "old-data");
    const newData = path.join(env.dir, "new-data");
    await makeWorktree(oldData, "ws_a");
    cpSync(oldData, newData, { recursive: true, verbatimSymlinks: true });
    const newA = path.join(newData, "worktrees", "prj_1", "ws_a");
    const missing = path.join(newData, "worktrees", "prj_1", "ws_gone");
    const r1 = await repairWorktrees(env.git, root, [newA, missing]);
    expect(r1[0]?.ok).toBe(true);
    expect(r1[1]).toMatchObject({ ok: false });
    renameSync(root, `${root}-gone`);
    const r2 = await repairWorktrees(env.git, root, [newA]);
    expect(r2[0]?.ok).toBe(false);
    expect(r2[0]?.message).toContain("项目目录");
  });

  it("不是 linked worktree（.git 是目录）的不改名", async () => {
    expect(await disableOldWorktreeCopy(root, "mov_1")).toBeNull();
    expect(existsSync(path.join(root, ".git"))).toBe(true);
    rawGit(env, root, ["status"]);
  });
});
