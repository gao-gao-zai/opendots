// SPDX-License-Identifier: GPL-3.0-or-later
// 单实例保护：同一个数据目录同一时间只能有一个 OpenDots 在跑。
// 第二个实例如果接着往下走，会把第一个实例的子进程当成残留清掉（5.8 第 1 步），所以必须在任何动作之前拦住。
//
// 用操作系统的文件锁，进程一死锁就自动释放，不会留下"过期的锁"：
// 数据目录下单独一个 SQLite 文件 instance.lock，用 node:sqlite 打开，locking_mode=EXCLUSIVE，
// 开一个 BEGIN EXCLUSIVE 的事务一直不提交，直到正常关闭。Linux、macOS 上是 fcntl 锁，Windows 上是 LockFileEx；
// 同一进程里再开一个连接也会被 SQLite 拦下（它自己按 inode 记账），所以测试里两个服务也一样互斥。
// 锁住的文件别人读不了，持有者的进程号另写在 instance.json 里，只用来给第二个实例报错。
// 注意：本进程里不能用 fs 打开再关闭 instance.lock，POSIX 上关闭任何一个文件描述符都会丢掉本进程在这个文件上的所有锁。
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const INSTANCE_LOCK_FILE = "instance.lock";
export const INSTANCE_INFO_FILE = "instance.json";

export interface InstanceHolder {
  pid: number;
  startedAt: string;
}

export class InstanceLockedError extends Error {
  readonly dataDir: string;
  /** 持有锁的实例；instance.json 读不到时为 null。 */
  readonly holder: InstanceHolder | null;
  constructor(dataDir: string, holder: InstanceHolder | null) {
    const who = holder ? `进程 ${holder.pid}（${holder.startedAt} 启动）` : "另一个进程";
    super(`数据目录 ${dataDir} 已经有一个 OpenDots 在用：${who}。同一个数据目录只能运行一个 OpenDots；先关掉它，或者用 OPENDOTS_DATA_DIR 换一个数据目录。`);
    this.name = "InstanceLockedError";
    this.dataDir = dataDir;
    this.holder = holder;
  }
}

export interface InstanceLock {
  readonly holder: InstanceHolder;
  /** 释放锁（可以重复调用）。 */
  release(): void;
}

/** 读 instance.json；读不到或格式不对返回 null。 */
export function readInstanceHolder(dataDir: string): InstanceHolder | null {
  try {
    const v = JSON.parse(readFileSync(join(dataDir, INSTANCE_INFO_FILE), "utf8")) as Partial<InstanceHolder>;
    if (typeof v.pid === "number" && typeof v.startedAt === "string") return { pid: v.pid, startedAt: v.startedAt };
  } catch {
    // 读不到就不说是谁。
  }
  return null;
}

function isBusy(e: unknown): boolean {
  const err = e as { errcode?: number; message?: string };
  // SQLITE_BUSY = 5，SQLITE_LOCKED = 6。
  return err?.errcode === 5 || err?.errcode === 6 || /locked|busy/i.test(err?.message ?? "");
}

/** 拿数据目录的实例锁；已经被别的实例拿着时抛 InstanceLockedError。数据目录必须已经存在。 */
export function acquireInstanceLock(dataDir: string, opts: { pid?: number; now?: () => string } = {}): InstanceLock {
  const raw = new DatabaseSync(join(dataDir, INSTANCE_LOCK_FILE), { timeout: 0 });
  try {
    raw.exec("PRAGMA locking_mode=EXCLUSIVE");
    raw.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    raw.close();
    if (isBusy(e)) throw new InstanceLockedError(dataDir, readInstanceHolder(dataDir));
    throw e;
  }
  const holder: InstanceHolder = { pid: opts.pid ?? process.pid, startedAt: opts.now?.() ?? new Date().toISOString() };
  const infoFile = join(dataDir, INSTANCE_INFO_FILE);
  try {
    writeFileSync(infoFile, `${JSON.stringify(holder)}\n`, { mode: 0o600 });
  } catch {
    // 只影响第二个实例的报错信息，不影响互斥。
  }
  let released = false;
  return {
    holder,
    release() {
      if (released) return;
      released = true;
      // 先删 instance.json（它还是我们的），再放锁，免得删掉下一个实例刚写的。
      const cur = readInstanceHolder(dataDir);
      if (cur?.pid === holder.pid && cur.startedAt === holder.startedAt) rmSync(infoFile, { force: true });
      try {
        raw.exec("ROLLBACK");
      } catch {
        // 关闭连接一样会放锁。
      }
      raw.close();
    },
  };
}
