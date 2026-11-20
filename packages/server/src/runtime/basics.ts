// SPDX-License-Identifier: GPL-3.0-or-later
// 时钟、编号、数据目录、输出增量的发布（server 的几样基础设施）。
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ID_PREFIX, type IdKind } from "@opendots/contracts";
import type { Clock, IdGen, OutputChunk, OutputFeed, Paths } from "../types.ts";
import { defaultDataDir, defaultMasterKeyFile } from "./master-key.ts";

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
  nowMs: () => Date.now(),
};

/** UUIDv7：前 48 位是毫秒时间戳，按时间有序（2.1）。同一毫秒内用递增的计数（rand_a 的 12 位）保证有序。 */
export function uuidv7(nowMs: number = Date.now(), seq: number | null = null): string {
  const b = randomBytes(16);
  const ms = BigInt(nowMs);
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  if (seq === null) b[6] = (b[6]! & 0x0f) | 0x70;
  else {
    b[6] = 0x70 | ((seq >> 8) & 0x0f);
    b[7] = seq & 0xff;
  }
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function createIdGen(clock: Clock = systemClock): IdGen {
  let lastMs = 0;
  let seq = 0;
  return {
    newId(kind: IdKind): string {
      // 时钟回拨时沿用上一个时间戳，保证编号单调；同一毫秒内计数递增，用完了借下一毫秒。
      let ms = Math.max(clock.nowMs(), lastMs);
      if (ms === lastMs) {
        seq += 1;
        if (seq > 0xfff) {
          ms += 1;
          seq = 0;
        }
      } else seq = 0;
      lastMs = ms;
      return `${ID_PREFIX[kind]}_${uuidv7(ms, seq)}`;
    },
  };
}

/**
 * 数据目录（D-129）：默认 ~/.opendots，可以用 OPENDOTS_DATA_DIR 改。
 * 主密钥文件和数据目录分开放（D-78 第 2 点），默认位置按数据目录区分，见 defaultMasterKeyFile；测试一律显式传临时路径。
 */
export function resolvePaths(dataDir = process.env.OPENDOTS_DATA_DIR || defaultDataDir(), masterKeyFile = defaultMasterKeyFile(dataDir)): Paths {
  return {
    dataDir,
    dbFile: join(dataDir, "opendots.db"),
    worktreesDir: join(dataDir, "worktrees"),
    outputsDir: join(dataDir, "outputs"),
    reportsDir: join(dataDir, "reports"),
    emptyHooksDir: join(dataDir, "empty-hooks"),
    masterKeyFile,
    logsDir: join(dataDir, "logs"),
    tmpDir: join(dataDir, "tmp"),
    memoryDir: join(dataDir, "memory"),
  };
}

export function ensurePaths(p: Paths, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(p.dataDir, { recursive: true, mode: 0o700 });
  // 已经有的数据目录（比如搬到你事先建好的目录里，审查 E2-R1）也改成只给自己读写：mkdir 不改已经存在的目录。
  // 改不了的（不是自己的目录）照常往下走，拿实例锁、开库时会报出来。
  if (platform !== "win32") {
    try {
      if ((statSync(p.dataDir).mode & 0o777) !== 0o700) chmodSync(p.dataDir, 0o700);
    } catch {
      // 见上
    }
  }
  for (const d of [p.worktreesDir, p.outputsDir, p.reportsDir, p.emptyHooksDir, p.logsDir]) mkdirSync(d, { recursive: true });
  // 记忆仓库只给 Dot 看（m3-spec 3.2），和数据目录一样只给自己读写。
  mkdirSync(p.memoryDir, { recursive: true, mode: 0o700 });
  // 平台私有的临时目录（D-170）：`codex debug models --bundled`、探测之类拿它当工作目录，
  // 全新的数据目录里没有它时起进程报 spawn ENOENT（Codex 大脑的 dotToolCheck 跑不成，建不了 Codex Dot）。
  mkdirSync(p.tmpDir, { recursive: true, mode: 0o700 });
}

/** 输出增量只在内存里转发（D-145）。 */
export class MemoryOutputFeed implements OutputFeed {
  private readonly listeners = new Set<(c: OutputChunk) => void>();

  publishOutput(chunk: OutputChunk): void {
    for (const l of this.listeners) {
      try {
        l(chunk);
      } catch {
        // 一个订阅方出错不影响别的。
      }
    }
  }

  subscribeOutput(listener: (chunk: OutputChunk) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export interface Logger {
  info(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
  error(msg: string, extra?: unknown): void;
}

export const consoleLogger: Logger = {
  info: (m, x) => console.log(`[opendots] ${m}`, ...(x === undefined ? [] : [x])),
  warn: (m, x) => console.warn(`[opendots] ${m}`, ...(x === undefined ? [] : [x])),
  error: (m, x) => console.error(`[opendots] ${m}`, ...(x === undefined ? [] : [x])),
};
