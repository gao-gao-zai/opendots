// SPDX-License-Identifier: GPL-3.0-or-later
// 重启时处理平台留下的 index.lock（5.8 第 1 步、6.7）：OpenDots 的 worktree 里能证明的删掉，你的目录里只记下、从不删。
// "能证明"：平台的 git 确认都已结束，崩溃时平台确实在那里干活，锁文件的修改时间对得上。
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EffectRecord, ManagedProcess, Merge, Workspace } from "@opendots/contracts";
import { createWorktree, indexLockPathOf, stampOf } from "../git/index.ts";
import { nodeHostFs } from "../host/local.ts";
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

/** 把文件的修改时间放到 ms 毫秒前。 */
function ago(file: string, ms: number): void {
  const t = new Date(Date.now() - ms);
  utimesSync(file, t, t);
}

/** 锁文件的修改时间放到过去（崩溃时留下的）。 */
function oldLock(lock: string): void {
  writeFileSync(lock, "");
  ago(lock, 60_000);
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
    ended: [],
    platformGitDead: true,
    bootWallMs: Date.now(),
    logger: QUIET,
    ...o,
  };
}

/** 崩溃时还在跑、第 1 步确认结束了的 Agent 进程。 */
const endedAgent = (agentId: string) => ({ id: `proc_${agentId}`, ownerKind: "agent", ownerId: agentId }) as ManagedProcess;

/** 动作记录：只填 stale-locks 用到的字段。默认两分钟前建立、进入执行，还在执行。 */
function rec(body: EffectRecord["body"], o: Partial<EffectRecord> = {}): EffectRecord {
  const t = new Date(Date.now() - 120_000).toISOString();
  return { effectId: "eff_1", status: "running", attemptCount: 1, lastError: null, createdAt: t, updatedAt: t, body, ...o } as EffectRecord;
}
const checkpoint = (workspaceId: string) =>
  ({ type: "checkpoint.commit", payload: { agentId: "agt_x", workspaceId, turnId: "trn_1", turnOrdinal: 1, marker: "stop" } }) as EffectRecord["body"];

describe("isPlatformWorktreeDir", () => {
  it("只有 worktree 目录下面的才算", () => {
    expect(isPlatformWorktreeDir(worktreesDir, path.join(worktreesDir, "prj_1", "x"))).toBe(true);
    expect(isPlatformWorktreeDir(worktreesDir, worktreesDir)).toBe(false);
    expect(isPlatformWorktreeDir(worktreesDir, root)).toBe(false);
    expect(isPlatformWorktreeDir(worktreesDir, path.join(worktreesDir, "..", "elsewhere"))).toBe(false);
  });
});

describe("OpenDots 的 worktree", () => {
  it("进程都已结束、崩溃时 Agent 在里面跑、锁早于这次启动：删掉；项目目录里的锁不碰", async () => {
    const a = await platformWorktree("ws_a");
    const lockA = (await indexLockPathOf(env.git.host, a))!;
    oldLock(lockA);
    const rootLock = path.join(root, ".git", "index.lock");
    oldLock(rootLock);
    const rows: Rows = { workspaces: [ws("ws_a", a, "worktree"), ws("ws_root", root, "project_root")], agents: [{ id: "agt_1", workspaceId: "ws_a" }] };
    const r = await handleStaleLocksOnStart(deps(rows, { ended: [endedAgent("agt_1")] }));
    expect(r.removed).toEqual([lockA]);
    expect(existsSync(lockA)).toBe(false);
    expect(existsSync(rootLock)).toBe(true);
  });

  it("崩溃时平台没在这个工作区里干活（没有执行过的 git 类动作、没有当时在跑的进程）：锁早于启动也不删", async () => {
    const a = await platformWorktree("ws_a");
    const b = await platformWorktree("ws_b");
    const lockA = (await indexLockPathOf(env.git.host, a))!;
    oldLock(lockA);
    const rows: Rows = { workspaces: [ws("ws_a", a, "worktree"), ws("ws_b", b, "worktree")], agents: [{ id: "agt_b", workspaceId: "ws_b" }] };
    const quiet = await handleStaleLocksOnStart(deps(rows));
    expect(quiet.removed).toEqual([]);
    expect(quiet.kept).toEqual([{ lock: lockA, reason: "崩溃时平台没有在这个工作区里写索引，可能是别的 git 留下的" }]);
    // 别的工作区的动作和进程、还没执行过的（pending、一次都没跑）动作，都不算这个工作区的依据。
    const others = await handleStaleLocksOnStart(
      deps(rows, {
        ended: [endedAgent("agt_b")],
        openEffects: () => [rec(checkpoint("ws_b")), rec(checkpoint("ws_a"), { status: "pending", attemptCount: 0 })],
      }),
    );
    expect(others.removed).toEqual([]);
    expect(existsSync(lockA)).toBe(true);
  });

  it("执行过的 git 类动作也算依据：正在执行的、执行过在等重试的检查点提交，合并检查的临时目录", async () => {
    const a = await platformWorktree("ws_a");
    const lockA = (await indexLockPathOf(env.git.host, a))!;
    const rows: Rows = { workspaces: [ws("ws_a", a, "worktree")] };
    oldLock(lockA);
    expect((await handleStaleLocksOnStart(deps(rows, { openEffects: () => [rec(checkpoint("ws_a"))] }))).removed).toEqual([lockA]);
    oldLock(lockA);
    const retry = rec(checkpoint("ws_a"), { status: "pending", attemptCount: 1, lastError: "git commit 超时" });
    expect((await handleStaleLocksOnStart(deps(rows, { openEffects: () => [retry] }))).removed).toEqual([lockA]);
    // 合并检查的临时目录（数据目录下 worktrees/<项目>/<合并>）。
    const temp = path.join(worktreesDir, "prj_1", "mrg_1");
    rawGit(env, root, ["worktree", "add", "-q", "--detach", temp]);
    const lockT = (await indexLockPathOf(env.git.host, temp))!;
    oldLock(lockT);
    const tempRows: Rows = { workspaces: [ws("ws_t", temp, "merge_temp")] };
    const check = { type: "merge.check", payload: { mergeId: "mrg_1", projectId: "prj_1", targetBranch: "main" } } as EffectRecord["body"];
    expect((await handleStaleLocksOnStart(deps(tempRows, { openEffects: () => [rec(check)] }))).removed).toEqual([lockT]);
  });

  it("平台的 git 没能确认结束、工作区还有没确认结束的进程、锁晚于启动：都不删", async () => {
    const a = await platformWorktree("ws_a");
    const b = await platformWorktree("ws_b");
    const lockA = (await indexLockPathOf(env.git.host, a))!;
    const lockB = (await indexLockPathOf(env.git.host, b))!;
    oldLock(lockA);
    writeFileSync(lockB, "");
    const rows: Rows = {
      workspaces: [ws("ws_a", a, "worktree"), ws("ws_b", b, "worktree")],
      agents: [
        { id: "agt_1", workspaceId: "ws_a" },
        { id: "agt_2", workspaceId: "ws_b" },
      ],
    };
    const active = { ended: [endedAgent("agt_1"), endedAgent("agt_2")] };
    const stuck = { id: "proc_1", ownerKind: "agent", ownerId: "agt_1" } as ManagedProcess;
    const r1 = await handleStaleLocksOnStart(deps(rows, { ...active, unconfirmed: [stuck], bootWallMs: Date.now() - 30_000 }));
    expect(r1.removed).toEqual([]);
    expect(r1.kept.map((k) => k.reason).sort()).toEqual(["这个工作区还有没能确认结束的进程", "锁文件是这次启动之后才出现的"].sort());
    // 后端确认不了平台的 git 都已结束（进程组方式），或者清理失败：一个都不删。
    const r2 = await handleStaleLocksOnStart(deps(rows, { ...active, platformGitDead: false }));
    expect(r2.removed).toEqual([]);
    expect(r2.kept).toHaveLength(2);
    expect(r2.kept.every((k) => k.reason === "没能确认平台的 git 都已结束")).toBe(true);
    // 归不到工作区的进程：一个都不删
    const orphan = { id: "proc_2", ownerKind: "agent", ownerId: "gone" } as ManagedProcess;
    expect((await handleStaleLocksOnStart(deps(rows, { ...active, unconfirmed: [orphan] }))).removed).toEqual([]);
    expect(existsSync(lockA)).toBe(true);
    // 服务器上的进程（电脑任务 Agent、条目探测，归不到工作区）碰不到本机文件，不挡本机的清理（N1 复核 LIFE-6）
    const remote = [
      { id: "proc_3", ownerKind: "agent", ownerId: "gone", machineId: "mch_1" },
      { id: "proc_4", ownerKind: "runtime", ownerId: "rt:codex@mch_1", machineId: "mch_1" },
    ] as ManagedProcess[];
    expect((await handleStaleLocksOnStart(deps(rows, { ...active, unconfirmed: remote }))).removed.sort()).toEqual([lockA, lockB].sort());
  });

  it("已删除的工作区、不在 worktree 目录下的 worktree 记录：跳过", async () => {
    const a = await platformWorktree("ws_a");
    const lockA = (await indexLockPathOf(env.git.host, a))!;
    oldLock(lockA);
    const outside = path.join(env.dir, "user-wt");
    rawGit(env, root, ["worktree", "add", "-q", "-b", "u", outside]);
    const lockU = (await indexLockPathOf(env.git.host, outside))!;
    oldLock(lockU);
    const r = await handleStaleLocksOnStart(
      deps(
        { workspaces: [{ ...ws("ws_a", a, "worktree"), status: "removed" }, ws("ws_u", outside, "worktree")] },
        { openEffects: () => [rec(checkpoint("ws_a")), rec(checkpoint("ws_u"))] },
      ),
    );
    expect(r.removed).toEqual([]);
    expect(existsSync(lockA) && existsSync(lockU)).toBe(true);
  });
});

describe("你的目录：崩溃时平台正在快进", () => {
  function applying(): Rows {
    const m = { id: "mrg_1", projectId: "prj_1", targetBranch: "main", status: "applying", oldTarget: rawGit(env, root, ["rev-parse", "HEAD"]).trim() } as Partial<Merge>;
    return { projects: [{ id: "prj_1", rootPath: root }], merges: [m as Record<string, unknown>] };
  }
  const applyBody = { type: "merge.apply", payload: { mergeId: "mrg_1", projectId: "prj_1", targetBranch: "main" } } as EffectRecord["body"];
  /** 默认：两分钟前进入执行，还在执行。 */
  const effect = (status: EffectRecord["status"], o: Partial<EffectRecord> = {}) => rec(applyBody, { status, ...o });
  const lockPath = () => path.join(root, ".git", "index.lock");

  it("锁在这次执行开始之后、这次启动之前出现：认作平台留下的，记下，不删", async () => {
    const lock = lockPath();
    oldLock(lock);
    const d = deps(applying(), { openEffects: () => [effect("running")] });
    const r = await handleStaleLocksOnStart(d);
    expect(r.interrupted.map((p) => p.replaceAll("\\", "/"))).toEqual([root.replaceAll("\\", "/")]);
    expect(existsSync(lock)).toBe(true);
    expect(env.git.locks.interrupted(root)).toBe(true);
    expect(env.git.locks.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(true);
  });

  it("锁早于这次执行开始（比如你自己的 git 拿着的）、锁晚于启动、平台的 git 没能确认结束：按普通的锁文件处理，不记中断", async () => {
    const lock = lockPath();
    oldLock(lock);
    // 进入执行在锁出现之后：锁是执行前就有的，平台的快进那时还没开始。
    const late = effect("running", { updatedAt: new Date(Date.now() - 30_000).toISOString() });
    const r1 = await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [late] }));
    expect(r1.interrupted).toEqual([]);
    expect(env.git.locks.interrupted(root)).toBe(false);
    expect(env.git.locks.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(false);
    // 锁晚于这次启动。
    writeFileSync(lock, "");
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [effect("running")], bootWallMs: Date.now() - 30_000 }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    // 时间对得上，但平台的 git 可能还活着（进程组方式确认不了）。
    oldLock(lock);
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [effect("running")], platformGitDead: false }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    expect(env.git.locks.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(false);
  });

  it("没有锁：索引在这次执行期间被改写过才记中断（快进到一半），否则不记", async () => {
    const index = path.join(root, ".git", "index");
    ago(index, 60_000);
    const r1 = await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [effect("running")] }));
    expect(r1.interrupted.map((p) => p.replaceAll("\\", "/"))).toEqual([root.replaceAll("\\", "/")]);
    expect(env.git.locks.interrupted(root)).toBe(true);
    env.git.locks.clear(root);
    // 索引最后一次改写在这次执行开始之前：平台的快进还没碰过它。
    ago(index, 600_000);
    const r2 = await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [effect("running")] }));
    expect(r2.interrupted).toEqual([]);
    expect(env.git.locks.interrupted(root)).toBe(false);
  });

  it("上一次执行 git merge 超时、在等重试：锁在动作建立之后、放回等待之前出现的，也认作平台留下的", async () => {
    const lock = lockPath();
    oldLock(lock);
    const timedOut = (o: Partial<EffectRecord> = {}) =>
      effect("pending", {
        attemptCount: 1,
        lastError: "git merge --ff-only --no-stat --no-verify --no-edit --quiet abc 超时",
        createdAt: new Date(Date.now() - 300_000).toISOString(),
        updatedAt: new Date(Date.now() - 30_000).toISOString(),
        ...o,
      });
    const r = await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [timedOut()] }));
    expect(r.interrupted.map((p) => p.replaceAll("\\", "/"))).toEqual([root.replaceAll("\\", "/")]);
    expect(env.git.locks.owns(root, lock, await stampOf(nodeHostFs, lock))).toBe(true);
    env.git.locks.clear(root);
    // 锁是放回等待之后才出现的：不是那次被结束的 git 留下的。
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [timedOut({ updatedAt: new Date(Date.now() - 90_000).toISOString() })] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    // 上次失败不是 git merge 超时（比如读状态超时）、一次都没执行过、平台的 git 没能确认结束：不记。
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [timedOut({ lastError: "git status --porcelain 超时" })] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    // merge-base、merge-tree 只读不写索引，名字也以 git merge 开头：它们超时说明那一次还没走到快进。
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [timedOut({ lastError: "git merge-base --is-ancestor abc def 超时" })] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [timedOut({ lastError: "git merge-tree --write-tree main feat 超时" })] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [timedOut({ attemptCount: 0, lastError: null })] }));
    expect(env.git.locks.interrupted(root)).toBe(false);
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [timedOut()], platformGitDead: false }));
    expect(env.git.locks.interrupted(root)).toBe(false);
  });

  it("没开始执行的（pending）、合并不在 applying、目标没签出的：不记", async () => {
    oldLock(lockPath());
    await handleStaleLocksOnStart(deps(applying(), { openEffects: () => [effect("pending", { attemptCount: 0 })] }));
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
