// SPDX-License-Identifier: GPL-3.0-or-later
// 重启时处理平台自己留下的 index.lock（5.8 第 1 步、6.7）。在清理残留进程和平台 git 容器之后、启动任何 Agent 之前调用。
// - OpenDots 建的 worktree：后端确认了平台的 git 都已结束（进程组方式确认不了，一个都不删），
//   这个工作区里能碰它的受管进程都已确认结束，崩溃时平台确实在这里干活（有执行过的 git 类动作，
//   或者有当时还在跑、现在确认结束的受管进程），锁文件又早于这次启动，才认作崩溃留下的，删掉，
//   免得重放的检查点提交、快进卡住。没有这些依据的（比如你停机时自己在里面跑的 git）不删，照常报告；
// - 你的目录（项目目录，或者你自己建的其他 worktree）：从不删。崩溃时平台正在那里快进（merge.apply 在执行，
//   或者上一次执行时 git merge 超时、在等重试），并且有时间上的依据（锁文件、或者没有锁时的索引文件，
//   修改时间落在这次执行开始之后、这次启动之前），才记下"平台在那里被中断过"；重放的 merge.apply 据此不合并，
//   给你一条"项目目录里有平台留下的锁文件"的通知，附上差异，由你决定。没有依据的按普通的锁文件、未提交的改动处理。
import { realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import type { EffectRecord, ManagedProcess, Workspace } from "@opendots/contracts";
import { checkedOutAt, indexLockPathOf, stampOf, type Git } from "../git/index.ts";
import type { ReadStore } from "../types.ts";
import type { Logger } from "./basics.ts";

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** dir 在 OpenDots 的 worktree 目录（数据目录下的 worktrees）里面：是平台建的，不是你的目录。 */
export function isPlatformWorktreeDir(worktreesDir: string, dir: string): boolean {
  const rel = path.relative(real(worktreesDir), real(dir));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export interface StaleLockDeps {
  git: Git;
  store: ReadStore;
  /** 崩溃时还没结束的动作（执行器的表，status 为 pending 或 running）。 */
  openEffects: () => readonly EffectRecord[];
  worktreesDir: string;
  /** 第 1 步没能确认结束的进程记录：它们的工作区里的锁不删（可能还是它们的）。 */
  unconfirmed: readonly ManagedProcess[];
  /** 第 1 步确认已经结束的进程记录（崩溃时还在跑）：它们的工作区里，平台管的进程可能留下了锁。 */
  ended: readonly ManagedProcess[];
  /**
   * 后端确认了平台的 git 都已结束（cleanupPlatformContainer 返回 true）。不是就不删任何锁、也不认任何锁
   * （平台的 git 可能还活着：进程组方式没有平台容器，或者清理失败）。
   */
  platformGitDead: boolean;
  /** 这次启动的时刻（真实时间，毫秒）：锁文件晚于它的，不是崩溃留下的。 */
  bootWallMs: number;
  logger: Logger;
}

export interface StaleLockReport {
  /** 删掉的锁（OpenDots 的 worktree 里）。 */
  removed: string[];
  /** 找到了、但不能证明是平台留下的，没有删。 */
  kept: { lock: string; reason: string }[];
  /** 你的目录里，崩溃时平台正在快进的（记下了，重放的合并会报告给你）。 */
  interrupted: string[];
}

/** 进程记录归属的工作区；归不到的为 null。 */
function workspaceOfProcess(store: ReadStore, p: ManagedProcess): string | null {
  if (p.ownerKind === "workspace") return p.ownerId;
  if (p.ownerKind === "agent") return store.get("agents", p.ownerId)?.workspaceId ?? null;
  if (p.ownerKind === "check_run") return store.get("checkRuns", p.ownerId)?.workspaceId ?? null;
  return null;
}

/** 没能确认结束的进程属于哪些工作区。归不到工作区的返回 null（那就一个都不删）。 */
function blockedWorkspaces(store: ReadStore, procs: readonly ManagedProcess[]): Set<string> | null {
  const out = new Set<string>();
  for (const p of procs) {
    const ws = workspaceOfProcess(store, p);
    if (!ws) return null;
    out.add(ws);
  }
  return out;
}

/** 这条动作崩溃前执行过：正在执行，或者执行过、在等重试（那一次平台的 git 可能被结束了）。 */
const hasRun = (rec: EffectRecord): boolean => rec.status === "running" || (rec.status === "pending" && rec.attemptCount > 0);

/**
 * 崩溃时平台确实在哪些工作区里干活：执行过的 git 类动作（检查点提交、建 worktree、初始化、检查、合并检查、
 * 在 OpenDots 的 worktree 里快进……），以及当时还在跑、现在确认结束的受管进程（Agent、检查、初始化）。
 * 按工作区编号和目录（合并检查的临时目录、快进的签出位置没有对应的编号）两种记。
 */
async function platformActivity(deps: StaleLockDeps): Promise<{ ids: Set<string>; dirs: Set<string> }> {
  const { store, git } = deps;
  const ids = new Set<string>();
  const dirs = new Set<string>();
  for (const p of deps.ended) {
    const ws = workspaceOfProcess(store, p);
    if (ws) ids.add(ws);
  }
  for (const rec of deps.openEffects()) {
    if (!hasRun(rec)) continue;
    const body = rec.body;
    switch (body.type) {
      case "checkpoint.commit":
      case "workspace.create_worktree":
      case "workspace.init":
      case "workspace.remove":
      case "check_run.execute":
      case "scope_check.execute":
        ids.add(body.payload.workspaceId);
        break;
      case "merge.check":
        dirs.add(real(path.join(deps.worktreesDir, body.payload.projectId, body.payload.mergeId)));
        break;
      case "merge.apply": {
        const m = store.get("merges", body.payload.mergeId);
        const prj = m ? store.get("projects", m.projectId) : null;
        const where = m && prj ? await checkedOutAt(git.repo(prj.rootPath), m.targetBranch).catch(() => null) : null;
        if (where) dirs.add(real(where));
        break;
      }
      default:
        break;
    }
  }
  return { ids, dirs };
}

const PLATFORM_KINDS: readonly Workspace["kind"][] = ["worktree", "merge_temp"];

export async function handleStaleLocksOnStart(deps: StaleLockDeps): Promise<StaleLockReport> {
  const report: StaleLockReport = { removed: [], kept: [], interrupted: [] };
  await clearOwnedWorktrees(deps, report);
  await markInterruptedFastForwards(deps, report);
  for (const k of report.kept) deps.logger.warn("工作区里有锁文件，不能证明是平台留下的，没有删", k);
  if (report.removed.length) deps.logger.info?.("删掉了平台崩溃时留下的锁文件", { locks: report.removed });
  if (report.interrupted.length) deps.logger.warn("崩溃时平台正在你的目录里快进，重放合并时会报告给你", { dirs: report.interrupted });
  return report;
}

async function clearOwnedWorktrees(deps: StaleLockDeps, report: StaleLockReport): Promise<void> {
  const { store } = deps;
  const blocked = blockedWorkspaces(store, deps.unconfirmed);
  const active = await platformActivity(deps);
  for (const ws of store.find("workspaces", { kind: [...PLATFORM_KINDS] })) {
    if (ws.status === "removed" || ws.path.startsWith("pending:")) continue;
    if (!isPlatformWorktreeDir(deps.worktreesDir, ws.path)) continue;
    const lock = await indexLockPathOf(deps.git.host, ws.path);
    const stamp = lock ? await stampOf(deps.git.host.fs, lock) : null;
    if (!lock || !stamp) continue;
    const reason = !deps.platformGitDead
      ? "没能确认平台的 git 都已结束"
      : blocked === null || blocked.has(ws.id)
        ? "这个工作区还有没能确认结束的进程"
        : Math.floor(stamp.mtimeMs) > deps.bootWallMs
          ? "锁文件是这次启动之后才出现的"
          : !active.ids.has(ws.id) && !active.dirs.has(real(ws.path))
            ? "崩溃时平台没有在这个工作区里写索引，可能是别的 git 留下的"
            : null;
    if (reason) {
      report.kept.push({ lock, reason });
      continue;
    }
    try {
      await unlink(lock);
      report.removed.push(lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") report.kept.push({ lock, reason: `删除失败：${String(e)}` });
    }
  }
}

/**
 * 上一次执行是因为快进的 git merge --ff-only 超时才在等重试的（平台的 git 被结束了，6.7）。消息格式见 git.ts 的 rawRun。
 * 只认快进本身：merge-base、merge-tree 名字也以 git merge 开头，但不写索引，它们超时说明那一次还没走到快进。
 */
const ffTimedOut = (rec: EffectRecord): boolean => rec.lastError !== null && /^git merge --ff-only .*超时$/.test(rec.lastError);

/**
 * 平台的快进可能在什么时间段里留下锁文件、改写索引（真实时间，毫秒）。没执行过的、等重试但不是快进超时的为 null。
 * - 正在执行：从这次进入执行（updatedAt）到这次启动；
 * - 快进超时、在等重试：开始执行的时刻没有记，只能从动作建立（createdAt）算起，到放回等待（updatedAt）为止。
 */
function ffWindow(rec: EffectRecord, bootWallMs: number): { from: number; to: number } | null {
  const created = Date.parse(rec.createdAt);
  const updated = Date.parse(rec.updatedAt);
  if (rec.status === "running") return Number.isFinite(updated) ? { from: updated, to: bootWallMs } : null;
  if (rec.status === "pending" && rec.attemptCount > 0 && ffTimedOut(rec)) {
    return Number.isFinite(created) && Number.isFinite(updated) ? { from: created, to: Math.min(updated, bootWallMs) } : null;
  }
  return null;
}

const within = (ms: number, w: { from: number; to: number }): boolean => {
  const t = Math.floor(ms);
  return t >= w.from && t <= w.to;
};

async function markInterruptedFastForwards(deps: StaleLockDeps, report: StaleLockReport): Promise<void> {
  const { store, git } = deps;
  for (const rec of deps.openEffects()) {
    if (rec.body.type !== "merge.apply") continue;
    const window = ffWindow(rec, deps.bootWallMs);
    if (!window) continue;
    const m = store.get("merges", rec.body.payload.mergeId);
    if (!m || m.status !== "applying") continue;
    const prj = store.get("projects", m.projectId);
    if (!prj) continue;
    const where = await checkedOutAt(git.repo(prj.rootPath), m.targetBranch).catch(() => null);
    // 没签出（update-ref，不碰索引）或者签出在 OpenDots 的 worktree 里（上面已经处理），都不用记。
    if (!where || isPlatformWorktreeDir(deps.worktreesDir, where)) continue;
    const lock = await indexLockPathOf(git.host, where);
    if (!lock) continue;
    const stamp = await stampOf(git.host.fs, lock);
    if (stamp) {
      // 有锁：平台的 git 确认都已结束、锁又是这次执行期间出现的，才认作平台留下的。
      // 否则（比如执行前就有的、你自己的 git 拿着的）按普通的锁文件处理，不记中断。
      if (!deps.platformGitDead || !within(stamp.mtimeMs, window)) continue;
      git.locks.adopt(where, lock, stamp);
    } else {
      // 没有锁：索引在这次执行期间被改写过，才可能是快进到一半（git 写完索引、还没移动 HEAD）。
      const index = await stampOf(git.host.fs, lock.slice(0, -".lock".length));
      if (!index || !within(index.mtimeMs, window)) continue;
      git.locks.adopt(where, null, null);
    }
    report.interrupted.push(where);
  }
}
