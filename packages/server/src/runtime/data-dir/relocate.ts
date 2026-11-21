// SPDX-License-Identifier: GPL-3.0-or-later
// 网页搬家的第 2～8 步（m5-spec 10.3）：静默 → 写搬家记录 copying、建目标目录写 RELOCATING.json → 复制、核对 → 主密钥 →
// 记录 verified → 切换（switch.ts）→ 同进程重启到新目录（复制 logs/ 在关掉旧服务之后）。
// 第 4、5 步失败或取消：只删复制写进目标的东西（里面有同一个 RELOCATING.json 时），目录是我们建的才删目录；记录改 failed 写原因、
// 在原地重启（cleanup.ts）。静默以后目标又不是空的了：停下，什么都不动。
// 第 7 步：RELOCATING.json 还没删之前出错就撤回已经做了的（MOVED-TO.json、指针），按失败处理；删了以后只剩改记录，出错也接着切过去
// （记录还是 verified，下次启动按 10.6 补成 switched）。进程在中途崩溃（测试里用 SimulatedCrash 模拟）什么都不收拾，交给下次启动。
import { chmodSync, existsSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { backup as sqliteBackup, type DatabaseSync } from "node:sqlite";
import { describeRemoval, removeCopiedTarget } from "./cleanup.ts";
import { copyDataDir, copyLogs, RelocationCancelled, verifyCopy, type CopyHooks, type CopyProgress, type EntryType } from "./copy.ts";
import { placeKeyCopy } from "./keys.ts";
import { fsyncDir, pathFor, readMovedTo, readPointer, writePointer, writeRelocating, MOVED_TO_FILE, type DataDirPointer } from "./location.ts";
import { updateRecord, writeRecord, type RelocationRecord } from "./records.ts";
import { switchOver } from "./switch.ts";

/** 测试里模拟进程崩溃：搬家流程不收拾，原样抛出去。 */
export class SimulatedCrash extends Error {
  constructor(point: string) {
    super(`模拟崩溃：${point}`);
    this.name = "SimulatedCrash";
  }
}

export type CrashPoint = "after_record_copying" | "after_copy" | "after_verified" | "after_switch_1" | "after_switch_2" | "after_switch_3" | "after_switched";

export type RelocationPhase = "quiescing" | "copying" | "verifying" | "master_key" | "switching" | "restarting" | "failed";

export interface RestartRequestLike {
  dataDir?: string;
  masterKeyFile?: string | null;
  carryUnlockedKey?: boolean;
  reason: string;
  afterStop?: () => Promise<void>;
}

export interface RelocateDeps {
  moveId: string;
  from: string;
  to: string;
  configDir: string;
  platform?: NodeJS.Platform;
  now(): string;
  /** 源库开着的连接。 */
  db: DatabaseSync;
  backup?: (db: DatabaseSync, dest: string) => Promise<unknown>;
  /** 第 2 步。 */
  quiesce(): Promise<void>;
  /** 没删除的 worktree 工作区在旧目录里的路径（核对第 4 条在新位置跑 git status）。静默以后调。 */
  worktrees(): readonly string[];
  gitStatus?(worktreePath: string): Promise<string | null>;
  /** 第 5 步：主密钥从哪放到哪；设了 OPENDOTS_MASTER_KEY_FILE 的为 null（不跟数据目录走）。 */
  masterKey: { from: string; to: string } | null;
  /** 新服务的主密钥文件。 */
  newMasterKeyFile: string;
  requestRestart(req: RestartRequestLike): void;
  /** 要复制的普通文件一共多少字节（不含数据库和跳过的，copy.ts 的 copyTotalBytes），进度用。 */
  totalBytes: number;
  signal: AbortSignal;
  onPhase?(phase: RelocationPhase): void;
  onProgress?(p: CopyProgress): void;
  log: { info(msg: string, extra?: unknown): void; warn(msg: string, extra?: unknown): void; error(msg: string, extra?: unknown): void };
  hooks?: { copy?: CopyHooks; crash?(point: CrashPoint): void };
}

export type RelocateOutcome = { ok: true; record: RelocationRecord } | { ok: false; reason: string; cancelled: boolean };

function crash(deps: RelocateDeps, point: CrashPoint): void {
  deps.hooks?.crash?.(point);
}

/** 目标在检查（10.2）之后变了：静默以后再看一次，不是不存在或空目录就停下，什么都不动。 */
class TargetChanged extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetChanged";
  }
}

/**
 * 静默以后（审查 E2-R3、E2-HTTP-1）：再确认一次目标不存在或者是空目录，原子地建出来（不带 recursive 的 mkdir，
 * 已经有了就是 EEXIST），记下是不是我们建的。检查（10.2）和这里之间隔着静默，可能要等一会儿。
 */
function prepareTarget(to: string): { created: boolean } {
  try {
    mkdirSync(to, { mode: 0o700 });
    // 新目录在上级目录里的条目也落盘（审查 E2-R4）
    fsyncDir(pathFor(process.platform).dirname(to));
    return { created: true };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  if (!statSync(to).isDirectory()) throw new TargetChanged(`目标 ${to} 在检查之后变成了文件，搬家停下了，没有动它`);
  const names = readdirSync(to);
  if (names.length > 0) {
    throw new TargetChanged(`目标 ${to} 在检查之后有了东西（${names.slice(0, 5).join("、")}${names.length > 5 ? `等 ${names.length} 样` : ""}），搬家停下了，没有动它`);
  }
  return { created: false };
}

export async function relocate(deps: RelocateDeps): Promise<RelocateOutcome> {
  const platform = deps.platform ?? process.platform;
  const m = pathFor(platform);
  const phase = (p: RelocationPhase) => deps.onPhase?.(p);
  let rec: RelocationRecord | null = null;
  let keyPlaced: string | null = null;
  /** 目标准备好了（RELOCATING.json 写了或者正要写）：失败时要收拾。 */
  let targetMade = false;
  let createdTarget = false;
  /** 你事先建好的目标目录原来的权限（失败时改回去）。 */
  let priorMode: number | null = null;
  /** 复制往目标里写了什么：失败时只删这些（审查 E2-R3）。 */
  const written = new Map<string, EntryType>();

  const failInPlace = (failure: string, cancelled: boolean): RelocateOutcome => {
    phase("failed");
    let reason = failure;
    // 删掉复制写进目标的东西（目录是我们建的才删目录）、我们放的主密钥；记录改 failed
    try {
      if (targetMade) {
        const r = removeCopiedTarget({ to: deps.to, moveId: deps.moveId, createdDir: createdTarget, ours: (rel, t) => written.get(rel) === t, platform });
        // RELOCATING.json 没写成：目录是我们刚建的、还空着就删掉
        if (r.marker === "missing" && createdTarget && existsSync(deps.to) && readdirSync(deps.to).length === 0) rmdirSync(deps.to);
        else if (r.foreign.length > 0 || r.failed.length > 0) {
          reason = `${failure}。${describeRemoval(r, deps.to, createdTarget)}`;
          deps.log.warn("搬家失败后收拾新目录：没有全删", { to: deps.to, foreign: r.foreign, failed: r.failed });
        }
        // 你事先建好的目录：权限改回原来的
        if (!createdTarget && priorMode !== null && existsSync(deps.to)) chmodSync(deps.to, priorMode);
      }
    } catch (e) {
      deps.log.warn("搬家失败后删不掉新目录", { to: deps.to, error: e });
    }
    if (keyPlaced) {
      try {
        unlinkSync(keyPlaced);
      } catch (e) {
        deps.log.warn("搬家失败后删不掉放到新位置的主密钥", { file: keyPlaced, error: e });
      }
    }
    if (rec) {
      try {
        rec = updateRecord(deps.configDir, rec, { state: "failed", reason }, deps.now(), platform);
      } catch (e) {
        deps.log.error("搬家失败后改不了搬家记录", { moveId: deps.moveId, error: e });
      }
    }
    deps.log.warn(cancelled ? "搬家取消了，在原地重启" : "搬家失败，在原地重启", { moveId: deps.moveId, reason });
    deps.requestRestart({ reason: cancelled ? `搬家 ${deps.moveId} 取消了，在原地重启` : `搬家 ${deps.moveId} 失败，在原地重启：${reason}`, carryUnlockedKey: true });
    return { ok: false, reason, cancelled };
  };

  try {
    // 2. 静默
    phase("quiescing");
    await deps.quiesce();
    // 3. 搬家记录 copying；建目标目录，先写 RELOCATING.json
    rec = { version: 1, moveId: deps.moveId, from: deps.from, to: deps.to, state: "copying", reason: null, createdAt: deps.now(), updatedAt: deps.now(), masterKey: deps.masterKey };
    writeRecord(deps.configDir, rec, platform);
    // 目标不存在就建；是你事先建好的空目录也行。静默以后再看一次（10.2 查过，可中间隔着静默），记下是不是我们建的
    createdTarget = prepareTarget(deps.to).created;
    rec = updateRecord(deps.configDir, rec, { createdTarget }, deps.now(), platform);
    targetMade = true;
    // 新目录的根按旧目录的权限（10.4"目录按源目录的权限建"，一般是 0700）：你事先建好的目录可能是 0755，
    // 复制过去的库（backup() 按 umask 建，0644）就只靠它挡着（审查 E2-R1）。失败时改回原来的
    if (platform !== "win32") {
      const mode = statSync(deps.to).mode & 0o7777;
      const want = statSync(deps.from).mode & 0o7777;
      if (!createdTarget) priorMode = mode;
      if (mode !== want) chmodSync(deps.to, want);
    }
    writeRelocating(deps.to, { version: 1, moveId: deps.moveId, from: deps.from }, platform);
    crash(deps, "after_record_copying");
    // 4. 复制、核对
    phase("copying");
    const worktrees = deps.worktrees();
    const result = await copyDataDir({
      from: deps.from,
      to: deps.to,
      db: deps.db,
      backup: deps.backup ?? ((db, dest) => sqliteBackup(db, dest)),
      platform,
      signal: deps.signal,
      totalBytes: deps.totalBytes,
      onCreated: (rel, t) => written.set(rel, t),
      ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
      ...(deps.hooks?.copy ? { hooks: deps.hooks.copy } : {}),
    });
    if (result.skipped.length > 0) deps.log.info("复制时跳过了这些（npm 的缓存、套接字、管道这类）", { skipped: result.skipped });
    await deps.hooks?.copy?.afterCopy?.();
    crash(deps, "after_copy");
    phase("verifying");
    const newWorktrees = worktrees.map((w) => m.join(deps.to, m.relative(deps.from, w)));
    await verifyCopy({
      from: deps.from,
      to: deps.to,
      result,
      platform,
      signal: deps.signal,
      worktrees: newWorktrees,
      ...(deps.gitStatus ? { gitStatus: deps.gitStatus } : {}),
      ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
      ...(deps.hooks?.copy ? { hooks: deps.hooks.copy } : {}),
    });
    // 5. 主密钥
    if (deps.masterKey) {
      phase("master_key");
      const r = placeKeyCopy(deps.masterKey.from, deps.masterKey.to);
      if (r === "placed") keyPlaced = deps.masterKey.to;
      if (r === "missing_source") deps.log.warn("主密钥文件不在，没有放到新位置", { file: deps.masterKey.from });
    }
    if (deps.signal.aborted) throw new RelocationCancelled();
    // 6. 记录 verified（从这里起不能取消）
    rec = updateRecord(deps.configDir, rec, { state: "verified" }, deps.now(), platform);
    crash(deps, "after_verified");
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e;
    if (e instanceof RelocationCancelled) return failInPlace("你取消了搬家", true);
    return failInPlace((e as Error).message, false);
  }

  // 7. 切换
  phase("switching");
  const pointerBefore: DataDirPointer | null = (() => {
    try {
      return readPointer(deps.configDir, platform);
    } catch {
      return null;
    }
  })();
  const movedBefore = existsSync(m.join(deps.from, MOVED_TO_FILE));
  let step = 0;
  try {
    rec = switchOver(rec, {
      configDir: deps.configDir,
      now: deps.now,
      platform,
      afterStep: (n) => {
        step = n;
        crash(deps, n === 1 ? "after_switch_1" : n === 2 ? "after_switch_2" : "after_switch_3");
      },
    });
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e;
    if (step < 3) {
      // RELOCATING.json 还在：撤回指针和 MOVED-TO.json，按失败处理
      try {
        if (step >= 2) {
          if (pointerBefore) writePointer(deps.configDir, pointerBefore, platform);
          else unlinkSync(m.join(deps.configDir, "data-dir.json"));
        }
        if (step >= 1 && !movedBefore && readMovedTo(deps.from, platform)?.moveId === deps.moveId) unlinkSync(m.join(deps.from, MOVED_TO_FILE));
      } catch (undoErr) {
        deps.log.error("切换失败后撤不回去，交给下次启动按搬家记录处理", { moveId: deps.moveId, error: undoErr });
        throw e;
      }
      return failInPlace(`切换时出错：${(e as Error).message}`, false);
    }
    deps.log.warn("切换的最后一步（改搬家记录）出错，照样切到新目录；下次启动会补上", { moveId: deps.moveId, error: e });
  }
  crash(deps, "after_switched");

  // 8. 重启到新目录（关掉旧服务的日志、数据库、实例锁之后复制 logs/）
  phase("restarting");
  const fromLogs = m.join(deps.from, "logs");
  const toLogs = m.join(deps.to, "logs");
  deps.log.info("数据目录搬好了，在新目录重启", { moveId: deps.moveId, to: deps.to });
  deps.requestRestart({
    dataDir: deps.to,
    masterKeyFile: deps.newMasterKeyFile,
    carryUnlockedKey: true,
    reason: `数据目录搬到 ${deps.to}（搬家 ${deps.moveId}）`,
    afterStop: async () => {
      const failed = await copyLogs(fromLogs, toLogs, platform);
      if (failed.length > 0) deps.log.warn("有些日志没复制到新目录", { failed });
    },
  });
  return { ok: true, record: rec };
}
