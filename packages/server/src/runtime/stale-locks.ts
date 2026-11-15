// SPDX-License-Identifier: GPL-3.0-or-later
// 重启时处理平台自己留下的 index.lock（5.8 第 1 步、6.7）。在清理残留进程和平台 git 容器之后、启动任何 Agent 之前调用。
// - OpenDots 建的 worktree：所有能碰它的进程（Agent、检查、初始化、平台的 git）都已确认结束，
//   锁文件又早于这次启动，就是崩溃留下的，删掉，免得重放的检查点提交、快进卡住；
// - 你的目录（项目目录，或者你自己建的其他 worktree）：从不删。崩溃时平台正在那里快进（merge.apply 还在执行），
//   就记下"平台在那里被中断过"（锁文件早于这次启动的，认作平台留下的）；重放的 merge.apply 据此不合并，
//   给你一条"项目目录里有平台留下的锁文件"的通知，附上差异，由你决定。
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
  /** 平台 git 的容器清理成功了。没成功就不删任何锁（平台的 git 可能还活着）。 */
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

/** 没能确认结束的进程属于哪些工作区。归不到工作区的返回 null（那就一个都不删）。 */
function blockedWorkspaces(store: ReadStore, procs: readonly ManagedProcess[]): Set<string> | null {
  const out = new Set<string>();
  for (const p of procs) {
    let ws: string | null = null;
    if (p.ownerKind === "workspace") ws = p.ownerId;
    else if (p.ownerKind === "agent") ws = store.get("agents", p.ownerId)?.workspaceId ?? null;
    else if (p.ownerKind === "check_run") ws = store.get("checkRuns", p.ownerId)?.workspaceId ?? null;
    if (!ws) return null;
    out.add(ws);
  }
  return out;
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
  for (const ws of store.find("workspaces", { kind: [...PLATFORM_KINDS] })) {
    if (ws.status === "removed" || ws.path.startsWith("pending:")) continue;
    if (!isPlatformWorktreeDir(deps.worktreesDir, ws.path)) continue;
    const lock = await indexLockPathOf(ws.path);
    const stamp = lock ? await stampOf(lock) : null;
    if (!lock || !stamp) continue;
    const reason = !deps.platformGitDead
      ? "平台 git 的容器没能清理干净"
      : blocked === null || blocked.has(ws.id)
        ? "这个工作区还有没能确认结束的进程"
        : Math.floor(stamp.mtimeMs) > deps.bootWallMs
          ? "锁文件是这次启动之后才出现的"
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

async function markInterruptedFastForwards(deps: StaleLockDeps, report: StaleLockReport): Promise<void> {
  const { store, git } = deps;
  for (const rec of deps.openEffects()) {
    if (rec.status !== "running" || rec.body.type !== "merge.apply") continue;
    const m = store.get("merges", rec.body.payload.mergeId);
    if (!m || m.status !== "applying") continue;
    const prj = store.get("projects", m.projectId);
    if (!prj) continue;
    const where = await checkedOutAt(git.repo(prj.rootPath), m.targetBranch).catch(() => null);
    // 没签出（update-ref，不碰索引）或者签出在 OpenDots 的 worktree 里（上面已经处理），都不用记。
    if (!where || isPlatformWorktreeDir(deps.worktreesDir, where)) continue;
    const lock = await indexLockPathOf(where);
    const stamp = lock ? await stampOf(lock) : null;
    const proven = deps.platformGitDead && stamp && Math.floor(stamp.mtimeMs) <= deps.bootWallMs ? stamp : null;
    git.locks.adopt(where, lock, proven);
    report.interrupted.push(where);
  }
}
