// SPDX-License-Identifier: GPL-3.0-or-later
// 网页搬家的第 2～8 步（m5-spec 10.3）：静默 → 写搬家记录 copying、建目标目录写 RELOCATING.json → 复制、核对 → 主密钥 →
// 记录 verified → 切换（switch.ts）→ 同进程重启到新目录（复制 logs/ 在关掉旧服务之后）。
// 第 4、5 步失败或取消：删掉我们建的目标目录（只删里面有同一个 RELOCATING.json 的）、记录改 failed 写原因、在原地重启。
// 第 7 步：RELOCATING.json 还没删之前出错就撤回已经做了的（MOVED-TO.json、指针），按失败处理；删了以后只剩改记录，出错也接着切过去
// （记录还是 verified，下次启动按 10.6 补成 switched）。进程在中途崩溃（测试里用 SimulatedCrash 模拟）什么都不收拾，交给下次启动。
import { existsSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { backup as sqliteBackup, type DatabaseSync } from "node:sqlite";
import { copyDataDir, copyLogs, RelocationCancelled, verifyCopy, type CopyHooks, type CopyProgress } from "./copy.ts";
import { placeKeyCopy } from "./keys.ts";
import { pathFor, readMovedTo, readPointer, readRelocating, writePointer, writeRelocating, MOVED_TO_FILE, type DataDirPointer } from "./location.ts";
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

/** 删掉我们建的目标目录：只删里面有同一个 RELOCATING.json 的。 */
export function removeOurTarget(to: string, moveId: string, platform: NodeJS.Platform): boolean {
  if (!existsSync(to)) return false;
  let rel;
  try {
    rel = readRelocating(to, platform);
  } catch {
    return false;
  }
  if (!rel || rel.moveId !== moveId) return false;
  rmSync(to, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

export async function relocate(deps: RelocateDeps): Promise<RelocateOutcome> {
  const platform = deps.platform ?? process.platform;
  const m = pathFor(platform);
  const phase = (p: RelocationPhase) => deps.onPhase?.(p);
  let rec: RelocationRecord | null = null;
  let keyPlaced: string | null = null;
  let targetMade = false;

  const failInPlace = (reason: string, cancelled: boolean): RelocateOutcome => {
    phase("failed");
    // 删掉我们建的目标目录、我们放的主密钥；记录改 failed
    try {
      if (targetMade) removeOurTarget(deps.to, deps.moveId, platform);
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
    // 目标不存在就建；是你事先建好的空目录也行（10.2 已经查过是空的）
    if (!existsSync(deps.to)) mkdirSync(deps.to, { recursive: false, mode: 0o700 });
    targetMade = true;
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
      ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
      ...(deps.hooks?.copy ? { hooks: deps.hooks.copy } : {}),
    });
    if (result.skipped.length > 0) deps.log.info("复制时跳过了套接字、管道这类文件", { skipped: result.skipped });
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
