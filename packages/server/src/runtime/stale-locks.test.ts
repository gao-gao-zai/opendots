// SPDX-License-Identifier: GPL-3.0-or-later
// 重启时处理平台留下的 index.lock（5.8 第 1 步、6.7）：OpenDots 的 worktree 里能证明的删掉，你的目录里只记下、从不删。
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EffectRecord, ManagedProcess, Merge, Workspace } from "@opendots/contracts";
import { createWorktree, indexLockPathOf, stampOf } from "../git/index.ts";
import { initRepo, makeTestEnv, rawGit, type TestEnv } from "../git/test-helpers.ts";
import type { ReadStore } from "../types.ts";
import { handleStaleLocksOnStart, isPlatformWorktreeDir, type StaleLockDeps } from "./stale-locks.ts";

let env: TestEnv;
let root: string;
let worktreesDir: string;
beforeEach(() => {
  env = makeTestEnv("od-stale-");
  root = initRepo(env, "project");
  worktreesDir = path.join(env.dir, "data", "worktrees");
  mkdirSync(worktreesDir, { recursive: true });
});
afterEach(() => env.cleanup());

type Rows = Record<string, Record<string, unknown>[]>;

/** 只实现 get 和按字段相等（或者在数组里）的 find。 */
function fakeStore(rows: Rows): ReadStore {
  const all = (c: string) => rows[c] ?? [];
  return {
    get: (c: string, id: string) => all(c).find((r) => r.id === id) ?? null,
    find: (c: string, where: Record<string, unknown>) =>
      all(c).filter((r) => Object.entries(where).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))),
  } as unknown as ReadStore;
}

const ws = (id: string, p: string, kind: Workspace["kind"]): Record<string, unknown> => ({ id, projectId: "prj_1", path: p, kind, status: "ready" });

const QUIET = { warn: () => {}, error: () => {}, info: () => {} };

/** 锁文件的修改时间放到过去（崩溃时留下的）。 */
function oldLock(lock: string): void {
  writeFileSync(lock, "");
  const t = new Date(Date.now() - 60_000);
  utimesSync(lock, t, t);
}

async function platformWorktree(id: string): Promise<string> {
  const w = await createWorktree({ git: env.git, projectRoot: root, worktreesDir, projectId: "prj_1", workspaceId: id, workOrderId: `wo_${id}`, shortName: id, baseRef: null, defaultBranch: "main" });
  return w.path;
}

function deps(rows: Rows, o: Partial<StaleLockDeps> = {}): StaleLockDeps {
  return {
    git: env.git,
    store: fakeStore(rows),
    openEffects: () => [],
    worktreesDir,
    unconfirmed: [],
    platformGitDead: true,
    bootWallMs: Date.now(),
    logger: QUIET,
    ...o,
  };
}

describe("isPlatformWorktreeDir", () => {
  it("只有 worktree 目录下面的才算", () => {
    expect(isPlatformWorktreeDir(worktreesDir, path.join(worktreesDir, "prj_1", "x"))).toBe(true);
    expect(isPlatformWorktreeDir(worktreesDir, worktreesDir)).toBe(false);
    expect(isPlatformWorktreeDir(worktreesDir, root)).toBe(false);
    expect(isPlatformWorktreeDir(worktreesDir, path.join(worktreesDir, "..", "elsewhere"))).toBe(false);
  });
});

describe("OpenDots 的 worktree", () => {
  it("进程都已结束、锁早于这次启动：删掉；项目目录里的锁不碰", async () => {
    const a = await platformWorktree("ws_a");
    const lockA = (await indexLockPathOf(a))!;
    oldLock(lockA);
    const rootLock = path.join(root, ".git", "index.lock");
    oldLock(rootLock);
    const r = await handleStaleLocksOnStart(deps({ workspaces: [ws("ws_a", a, "worktree"), ws("ws_root", root, "project_root")] }));
    expect(r.removed).toEqual([lockA]);
    expect(existsSync(lockA)).toBe(false);
    expect(existsSync(rootLock)).toBe(true);
  });

  it("平台容器没清理干净、工作区还有没确认结束的进程、锁晚于启动：都不删", async () => {
    const a = await platformWorktree("ws_a");
    const b = await platformWorktree("ws_b");
    const lockA = (await indexLockPathOf(a))!;
    const lockB = (await indexLockPathOf(b))!;
    oldLock(lockA);
    writeFileSync(lockB, "");
    const rows: Rows = {
      workspaces: [ws("ws_a", a, "worktree"), ws("ws_b", b, "worktree")],
      agents: [{ id: "agt_1", workspaceId: "ws_a" }],
    };
    const stuck = { id: "proc_1", ownerKind: "agent", ownerId: "agt_1" } as ManagedProcess;
    const r1 = await handleStaleLocksOnStart(deps(rows, { unconfirmed: [stuck], bootWallMs: Date.now() - 30_000 }));
    expect(r1.removed).toEqual([]);
    expect(r1.kept.map((k) => k.reason).sort()).toEqual(["这个工作区还有没能确认结束的进程", "锁文件是这次启动之后才出现的"].sort());
    const r2 = await handleStaleLocksOnStart(deps(rows, { platformGitDead: false }));
    expect(r2.removed).toEqual([]);
    expect(r2.kept.every((k) => k.reason === "平台 git 的容器没能清理干净")).toBe(true);
    // 归不到工作区的进程：一个都不删
    const orphan = { id: "proc_2", ownerKind: "agent", ownerId: "gone" } as ManagedProcess;
    expect((await handleStaleLocksOnStart(deps(rows, { unconfirmed: [orphan] }))).removed).toEqual([]);
    expect(existsSync(lockA)).toBe(true);
    // 都满足了才删
    expect((await handleStaleLocksOnStart(deps(rows))).removed.sort()).toEqual([lockA, lockB].sort());
  });

  it("已删除的工作区、不在 worktree 目录下的 worktree 记录：跳过", async () => {
    const a = await platformWorktree("ws_a");
    const lockA = (await indexLockPathOf(a))!;
    oldLock(lockA);
    const outside = path.join(env.dir, "user-wt");
    rawGit(env, root, ["worktree", "add", "-q", "-b", "u", outside]);
    const lockU = (await indexLockPathOf(outside))!;
    oldLock(lockU);
    const r = await handleStaleLocksOnStart(deps({ workspaces: [{ ...ws("ws_a", a, "worktree"), status: "removed" }, ws("ws_u", outside, "worktree")] }));
    expect(r.removed).toEqual([]);
    expect(existsSync(lockA) && existsSync(lockU)).toBe(true);
  });
});

describe("你的目录：崩溃时平台正在快进", () => {
  function applying(): Rows {
    const m = { id: "mrg_1", projectId: "prj_1", targetBranch: "main", status: "applying", oldTarget: rawGit(env, root, ["rev-parse", "HEAD"]).trim() } as Partial<Merge>;
    return { projects: [{ id: "prj_1", rootPath: root }], merges: [m as Record<string, unknown>] };
  }
  const effect = (status: EffectRecord["status"]) => ({ effectId: "eff_1", status, body: { type: "merge.apply", payload: { mergeId: "mrg_1" } } }) as unknown as EffectRecord;

  it("有早于启动的锁：认作平台留下的，记下，不删", async () => {
    const lock = path.join(root, ".git", "index.lock");
    oldLock(lock);
    const d = deps(applying(), { openEffects: () => [effect("running")] });
    const r = await handleStaleLocksOnStart(d);
    expect(r.interrupted).toEqual([root]);
    expect(existsSync(lock)).toBe(true);
    expect(env.git.locks.interrupted(root)).toBe(true);
    expect(env.git.locks.owns(root, lock, await stampOf(lock))).toBe(true);
  });

  it("锁晚于启动：只记中断，不认这个锁", async () => {
    const lock = path.join(root, ".git", "index.lock");
    writeFileSync(lock, "");
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [effect("running")], bootWallMs: Date.now() - 30_000 }));
    expect(env.git.locks.interrupted(root)).toBe(true);
    expect(env.git.locks.owns(root, lock, await stampOf(lock))).toBe(false);
  });

  it("没开始执行的（pending）、合并不在 applying、目标没签出的：不记", async () => {
    oldLock(path.join(root, ".git", "index.lock"));
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [effect("pending")] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    const rows = applying();
    rows.merges![0]!.status = "merged";
    await handleStaleLocksOnStart(deps(rows, { openEffects: () => [effect("running")] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    const other = applying();
    other.merges![0]!.targetBranch = "release";
    rawGit(env, root, ["branch", "release"]);
    await handleStaleLocksOnStart(deps(other, { openEffects: () => [effect("running")] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
  });
});
