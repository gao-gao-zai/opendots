// SPDX-License-Identifier: GPL-3.0-or-later
// 切换（m5-spec 10.3 第 7 步）和没做完的搬家（10.1 第 0 步、10.6 的表）。
// 第 7 步四小步：旧目录写 MOVED-TO.json → 写指针 → 删新目录的 RELOCATING.json → 搬家记录改 switched。每一小步都能重做
// （已经做了的再做一次结果一样），中途崩溃由下次启动按搬家记录补完。
import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { acquireInstanceLock, InstanceLockedError } from "../instance-lock.ts";
import { copyPlan, describeRemoval, removeCopiedTarget } from "./cleanup.ts";
import { removeKeyCopy } from "./keys.ts";
import { DataDirStartupError, fsyncDir, pathFor, pointerFile, readMovedTo, readPointer, readRelocating, removeRelocating, samePath, writeMovedTo, writePointer } from "./location.ts";
import { unfinishedRecords, updateRecord, type RelocationRecord } from "./records.ts";

export interface SwitchEnv {
  configDir: string;
  now: () => string;
  platform?: NodeJS.Platform;
  /** 测试注入崩溃：第 n 小步做完之后调（1：MOVED-TO，2：指针，3：RELOCATING）。 */
  afterStep?(step: 1 | 2 | 3): void;
}

/** 第 7 步（能重做）。返回改成 switched 的记录。 */
export function switchOver(rec: RelocationRecord, env: SwitchEnv): RelocationRecord {
  const platform = env.platform ?? process.platform;
  // 7.1 旧目录写 MOVED-TO.json（已经有同一个 moveId 的不重写，保留里面记下的 gitFilesRenamed）
  const moved = existsSync(rec.from) ? readMovedTo(rec.from, platform) : null;
  if (moved && moved.moveId !== rec.moveId) throw new Error(`旧目录 ${rec.from} 里的 MOVED-TO.json 属于另一次搬家（${moved.moveId}）`);
  if (!moved && existsSync(rec.from)) writeMovedTo(rec.from, { version: 1, moveId: rec.moveId, to: rec.to, movedAt: env.now(), gitFilesRenamed: [] }, platform);
  env.afterStep?.(1);
  // 7.2 写指针
  const ptr = readPointer(env.configDir, platform);
  if (!ptr || ptr.moveId !== rec.moveId || !samePath(ptr.dataDir, rec.to, platform)) {
    writePointer(env.configDir, { version: 1, dataDir: rec.to, moveId: rec.moveId, updatedAt: env.now() }, platform);
  }
  env.afterStep?.(2);
  // 7.3 删新目录的 RELOCATING.json
  removeRelocating(rec.to, rec.moveId, platform);
  env.afterStep?.(3);
  // 7.4 记录改 switched
  return updateRecord(env.configDir, rec, { state: "switched" }, env.now(), platform);
}

export interface RecoveryEnv {
  configDir: string;
  now: () => string;
  platform?: NodeJS.Platform;
  log?: (msg: string, extra?: unknown) => void;
  /** 旧目录有没有 OpenDots 在用（测试可以换掉）。默认拿一次它的实例锁再放掉。 */
  inUse?: (dataDir: string) => boolean;
  /** 测试注入：回滚时每删一样东西之前调（抛 SimulatedCrash 就是删到一半又崩溃了）。 */
  hooks?: { beforeRemove?(path: string): void };
}

/**
 * copying 的记录回滚（10.6 的表第一行；审查 E2-R3、E2-R7）：只删复制写进新目录的东西（按旧目录现在的样子认，
 * 旧目录在复制之后没被改过：静默以后才复制，崩溃以后也是先回滚再启动），RELOCATING.json 最后删，目录是我们建的才删。
 * 返回做了什么（写进记录的原因）。
 */
function rollBackCopy(rec: RelocationRecord, platform: NodeJS.Platform, beforeRemove?: (path: string) => void): string {
  if (!existsSync(rec.to)) return "新目录已经删掉（或者还没建）";
  const created = rec.createdTarget === true;
  let marker;
  try {
    marker = readRelocating(rec.to, platform);
  } catch {
    marker = undefined;
  }
  if (marker === null) {
    // 没有 RELOCATING.json：刚建好目录还没写它就崩溃了，或者上次回滚删到了最后（RELOCATING.json 删了、目录还没删）。
    // 这两种目录里都是空的；是我们建的才删。里面有东西的认不出是谁的，不删。
    let names: string[] = [];
    try {
      names = readdirSync(rec.to);
    } catch {
      names = ["?"];
    }
    if (created && names.length === 0) {
      beforeRemove?.(rec.to);
      rmdirSync(rec.to);
      fsyncDir(pathFor(platform).dirname(rec.to));
      return "新目录已经删掉";
    }
  }
  const plan = marker?.moveId === rec.moveId ? copyPlan(rec.from, platform) : new Map();
  const r = removeCopiedTarget({ to: rec.to, moveId: rec.moveId, createdDir: created, ours: (rel, t) => plan.get(rel) === t, platform, ...(beforeRemove ? { beforeRemove } : {}) });
  return describeRemoval(r, rec.to, created);
}

/**
 * 旧目录有没有别的 OpenDots 在用：拿一次实例锁再放掉（同 10.7 删旧目录）。旧目录不在算没有。
 * 拿锁时出了别的错（不是被占着）判断不了，按没有处理（和以前一样），记一条日志。
 */
export function dataDirInUse(dataDir: string, log?: (msg: string, extra?: unknown) => void): boolean {
  if (!existsSync(dataDir)) return false;
  try {
    acquireInstanceLock(dataDir).release();
    return false;
  } catch (e) {
    if (e instanceof InstanceLockedError) return true;
    log?.("拿不了旧目录的实例锁，判断不了有没有 OpenDots 在用，按没有处理", { dataDir, error: (e as Error).message });
    return false;
  }
}

export interface RecoveryOutcome {
  /** 回滚了的（copying → failed）。 */
  rolledBack: string[];
  /** 补完切换的（verified → switched）。 */
  switched: string[];
}

function describe(rec: RelocationRecord, configDir: string, platform: NodeJS.Platform): string {
  let ptr: string;
  try {
    const p = readPointer(configDir, platform);
    ptr = p ? `${p.dataDir}（搬家 ${p.moveId ?? "无"}）` : "没有";
  } catch (e) {
    ptr = `读不出来（${(e as Error).message}）`;
  }
  return `搬家记录 ${rec.moveId}（状态 ${rec.state}）：旧目录 ${rec.from}（${existsSync(rec.from) ? "在" : "不在"}），新目录 ${rec.to}（${existsSync(rec.to) ? "在" : "不在"}），指针 ${pointerFile(configDir, platform)} 指向 ${ptr}`;
}

/**
 * 10.1 第 0 步：按搬家记录补完或回滚没做完的搬家（10.6 的表）。在定数据目录之前调。
 * 旧目录的实例锁被占着的（另一个 OpenDots 正在搬家）：什么都不动，拒绝启动。
 * - copying：新目录里有同一个 moveId 的 RELOCATING.json 就删掉复制写进去的东西（目录是我们建的才删目录），记录改 failed，在旧目录启动；
 * - verified：新目录在、RELOCATING.json 是这个 moveId 或者已经删了 → 把第 7 步重做一遍，改 switched；
 *   新目录不在了、或者 RELOCATING.json 不是这个 moveId → 拒绝启动，什么都不改；
 * - switched：什么都不做（用指针指的新目录启动，善后做完改 done）。
 */
export function recoverUnfinishedMoves(env: RecoveryEnv): RecoveryOutcome {
  const platform = env.platform ?? process.platform;
  const out: RecoveryOutcome = { rolledBack: [], switched: [] };
  const records = unfinishedRecords(env.configDir, platform);
  // 审查 E2-R2、E2-HTTP-2：copying、verified 的记录也可能是另一个 OpenDots 正在做的搬家（复制要好几分钟，这时又启动了一次，
  // 或者用 OPENDOTS_DATA_DIR 起了一个开发用的，配置目录是同一个）。先看旧目录的实例锁：被占着就一条都不动，拒绝启动。
  const inUse = env.inUse ?? ((dir: string) => dataDirInUse(dir, env.log));
  for (const rec of records) {
    if ((rec.state === "copying" || rec.state === "verified") && inUse(rec.from)) {
      throw new DataDirStartupError(
        `另一个 OpenDots 正在搬数据目录（旧目录 ${rec.from} 正被它占用），这次没有启动，什么都没有改。等那边搬完、或者把它关掉以后再启动。${describe(rec, env.configDir, platform)}。`,
      );
    }
  }
  for (const rec of records) {
    if (rec.state === "copying") {
      let what = rollBackCopy(rec, platform, env.hooks?.beforeRemove);
      // 第 5 步（放主密钥）在记录改 verified 之前：放过去的那份也删掉，和进程里失败时一样（审查 E2-R6）
      if (rec.masterKey) {
        try {
          if (removeKeyCopy(rec.masterKey.from, rec.masterKey.to)) what += `；放到 ${rec.masterKey.to} 的主密钥也删掉了`;
        } catch (e) {
          env.log?.("回滚时删不掉放到新位置的主密钥", { file: rec.masterKey.to, error: (e as Error).message });
        }
      }
      const reason = `复制、核对时中断了（OpenDots 退出或崩溃），${what}，在原来的目录启动`;
      updateRecord(env.configDir, rec, { state: "failed", reason }, env.now(), platform);
      env.log?.(`上次搬家在复制、核对时中断了：${what}，在原来的目录启动`, { moveId: rec.moveId, to: rec.to });
      out.rolledBack.push(rec.moveId);
      continue;
    }
    if (rec.state === "verified") {
      const rel = existsSync(rec.to) ? readRelocating(rec.to, platform) : null;
      if (!existsSync(rec.to) || (rel && rel.moveId !== rec.moveId)) {
        throw new DataDirStartupError(`上次搬家核对完、切换到一半时中断了，可现在的情况对不上，OpenDots 没有启动，什么都没有改。${describe(rec, env.configDir, platform)}。`);
      }
      switchOver(rec, { configDir: env.configDir, now: env.now, platform });
      env.log?.("上次搬家切换到一半时中断了：补完了切换", { moveId: rec.moveId, to: rec.to });
      out.switched.push(rec.moveId);
    }
  }
  return out;
}
