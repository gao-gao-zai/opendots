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
import type { Host } from "../host/api.ts";
import { isMachineUnavailableError } from "../remote/errors.ts";
import { machineOfWorkspace, unconfirmedProcesses, workspaceOfProcess as processWorkspace } from "../remote/workspace-machine.ts";
import type { ReadStore } from "../types.ts";
import type { Logger } from "./basics.ts";

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** dir 在 OpenDots 的 worktree 目录（数据目录下的 worktrees）里面：是平台建的，不是你的目录。只用于本机。 */
export function isPlatformWorktreeDir(worktreesDir: string, dir: string): boolean {
  const rel = path.relative(real(worktreesDir), real(dir));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 同上，按那台机器算（m7-spec 6.2、6.5）：worktree 目录是 host.dirs.worktrees（服务器上是 `clients/<实例编号>/worktrees`），
 * realpath 走 host.fs，路径用 host.pathApi。服务器连不上时抛 MachineUnavailableError。
 */
export async function isPlatformWorktreeDirOn(host: Host, dir: string): Promise<boolean> {
  const P = host.pathApi;
  const r = (p: string) =>
    host.fs.realpath(p).catch((e: unknown) => {
      if (isMachineUnavailableError(e)) throw e;
      return P.resolve(p);
    });
  const rel = P.relative(await r(host.dirs.worktrees), await r(dir));
  return rel !== "" && !rel.startsWith("..") && !P.isAbsolute(rel);
}

/**
 * 本机的工作区：项目和工作区上记的机器都是本机。机器对不上的当成不是本机的、不碰；项目记录不在了的照工作区上记的
 * （后面还要核对路径在本机的 worktree 目录里，服务器上的路径过不了）。
 */
function isLocalWorkspace(store: Pick<ReadStore, "get" | "find">, ws: Workspace): boolean {
  if (!store.get("projects", ws.projectId)) return (ws.machineId ?? null) === null;
  try {
    return machineOfWorkspace(store, ws) === null;
  } catch {
    return false;
  }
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
const workspaceOfProcess = (store: ReadStore, p: ManagedProcess): string | null => processWorkspace(store, p);

/**
 * 没能确认结束的进程属于哪些工作区。归不到工作区的返回 null（那就一个都不删）。
 * 服务器上的进程碰不到本机的文件，不挡本机的清理（4.10、6.4 只处理本机的；N1 复核 LIFE-6）。
 */
function blockedWorkspaces(store: ReadStore, procs: readonly ManagedProcess[]): Set<string> | null {
  const out = new Set<string>();
  for (const p of procs) {
    if ((p.machineId ?? null) !== null) continue;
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
        // 服务器上的项目不在本机跑 git（6.4：远端的在那台机器连上、清理确认之后另外处理）
        const where = m && prj && (prj.machineId ?? null) === null ? await checkedOutAt(git.repo(prj.rootPath), m.targetBranch).catch(() => null) : null;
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
    // 只处理本机的（4.10、6.4）：服务器上的路径不在本机看
    if (!isLocalWorkspace(store, ws)) continue;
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
    if (!prj || (prj.machineId ?? null) !== null) continue;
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

// ---------- 服务器上的（m7-spec 6.3、6.4） ----------

export interface RemoteStaleLockDeps {
  machineId: string;
  /** 这台机器的 Host（host.worktree 不为 null）。 */
  host: Host;
  /** 这台机器的 Git（找快进签出在哪用）。 */
  git: Git;
  store: Pick<ReadStore, "get" | "find">;
  /** 还没结束的动作（pending、running）。 */
  openEffects: () => readonly EffectRecord[];
  /** 这次重连清理确认没了的进程记录编号（4.4 的 gone）：它们的工作区里，平台管的进程可能留下了锁。 */
  gone: readonly string[];
  logger: Logger;
}

/**
 * 远端：这条动作上一次连接时在服务器上执行过。断线时抛 MachineUnavailableError 挪后的不算尝试次数（4.8），
 * 所以除了照本机看 attemptCount，也认 lastError（挪后时记下的那句）。
 */
const ranRemote = (rec: EffectRecord): boolean => rec.status === "running" || (rec.status === "pending" && (rec.attemptCount > 0 || rec.lastError !== null));

/**
 * 这台服务器每次连上、4.4 的清理确认之后（6.4）：照 handleStaleLocksOnStart 处理 OpenDots 建的 worktree 里平台留下的 index.lock。
 * 本机这头按读模型核对：这个工作区没有确认不了的进程记录（归不到工作区的有一个就一个都不删）、上次连接时平台确实在这里干过活；
 * 锁本身由助手在服务器上判断（ws.unlockIndex 的 stale 模式：上一个助手的平台 git 确认都已结束、锁早于这次助手起来，时间用服务器的时钟）。
 * 你的目录（项目目录等）照旧不碰。
 */
export async function handleRemoteStaleLocks(deps: RemoteStaleLockDeps): Promise<StaleLockReport> {
  const report: StaleLockReport = { removed: [], kept: [], interrupted: [] };
  const { store, host, machineId } = deps;
  const ops = host.worktree;
  if (ops === null) throw new Error("handleRemoteStaleLocks 只用于服务器");
  const P = host.pathApi;
  const blocked = new Set<string>();
  let blockAll = false;
  for (const p of unconfirmedProcesses(store, machineId)) {
    const ws = processWorkspace(store, p);
    if (ws === null) blockAll = true;
    else blocked.add(ws);
  }
  if (blockAll) {
    deps.logger.info?.("服务器上还有归不到工作区的、没确认结束的进程，这次不清任何锁", { machineId });
    return report;
  }
  const ids = new Set<string>();
  const dirs = new Set<string>();
  for (const id of deps.gone) {
    const p = store.get("processes", id);
    const ws = p ? processWorkspace(store, p) : null;
    if (ws) ids.add(ws);
  }
  for (const rec of deps.openEffects()) {
    if (!ranRemote(rec)) continue;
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
        dirs.add(P.join(host.dirs.worktrees, body.payload.projectId, body.payload.mergeId));
        break;
      case "merge.apply": {
        const m = store.get("merges", body.payload.mergeId);
        const prj = m ? store.get("projects", m.projectId) : null;
        if (!m || prj?.machineId !== machineId) break;
        const where = await checkedOutAt(deps.git.repo(prj.rootPath), m.targetBranch).catch((e: unknown) => {
          if (isMachineUnavailableError(e)) throw e;
          return null;
        });
        if (where) dirs.add(where);
        break;
      }
      default:
        break;
    }
  }
  for (const ws of store.find("workspaces", { kind: [...PLATFORM_KINDS] })) {
    if (ws.status === "removed" || ws.path.startsWith("pending:")) continue;
    let m: string | null;
    try {
      m = machineOfWorkspace(store, ws);
    } catch {
      continue;
    }
    if (m !== machineId) continue;
    const rel = P.relative(host.dirs.worktrees, ws.path);
    if (rel === "" || rel.startsWith("..") || P.isAbsolute(rel)) continue;
    if (blocked.has(ws.id)) continue;
    if (!ids.has(ws.id) && !dirs.has(ws.path)) continue;
    const r = await ops.unlockIndex({ path: ws.path, mode: "stale" });
    report.removed.push(...r.removed);
    if (r.kept !== null) for (const lock of r.found) report.kept.push({ lock, reason: r.kept });
  }
  for (const k of report.kept) deps.logger.warn("服务器上的工作区里有锁文件，不能证明是平台留下的，没有删", { machineId, ...k });
  if (report.removed.length) deps.logger.info?.("删掉了服务器上平台上次连接时留下的锁文件", { machineId, locks: report.removed });
  return report;
}
