// SPDX-License-Identifier: GPL-3.0-or-later
// 平台自己留下的 index.lock（6.7、5.8 第 1 步）。
// 原则：只碰平台能证明是自己留下的锁。
// - OpenDots 建的 worktree：确认没有存活的平台 git 进程、锁是平台被结束的 git 留下的（或者重启时所有进程都已结束）才删；
// - 你的项目目录（以及你自己的其他目录）：从不删，只报告，附上差异，由你决定。
// "平台留下的"靠两种记录：运行中平台的 git 被结束（超时、取消）时记下当时的锁文件（按 inode 和修改时间认）；
// 重启时按崩溃那一刻还在执行的动作记下（见 runtime/stale-locks.ts）。
import { existsSync } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { GitRepo } from "./git.ts";
import { DIFF_SAFE } from "./git.ts";

export interface LockScan {
  /** 找到的锁文件（绝对路径）。 */
  found: string[];
  removed: string[];
}

/** 认锁文件用：同一个 inode、同样的修改时间，才算同一个锁。 */
export interface LockStamp {
  dev: number;
  ino: number;
  mtimeMs: number;
}

export function sameStamp(a: LockStamp | null, b: LockStamp | null): boolean {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs;
}

export async function stampOf(file: string): Promise<LockStamp | null> {
  const st = await stat(file).catch(() => null);
  return st?.isFile() ? { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs } : null;
}

/** 这个工作目录对应的 git 目录里的 index.lock。 */
export async function findIndexLock(repo: GitRepo): Promise<string | null> {
  const p = path.join(await repo.gitDir(), "index.lock");
  return existsSync(p) ? p : null;
}

/**
 * 不调 git，按 `.git` 找 git 目录：目录就是它，文件（linked worktree）就按 `gitdir:` 指的位置。
 * 找不到为 null。平台的 git 在某个仓库的根目录里跑（cwd 就是工作区或项目目录），所以按 cwd 找就够了。
 */
export async function gitDirOf(dir: string): Promise<string | null> {
  const dotGit = path.join(dir, ".git");
  const st = await stat(dotGit).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) return dotGit;
  if (!st.isFile()) return null;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8").catch(() => ""));
  return m?.[1] ? path.resolve(dir, m[1]) : null;
}

export async function indexLockPathOf(dir: string): Promise<string | null> {
  const gd = await gitDirOf(dir);
  return gd ? path.join(gd, "index.lock") : null;
}

/** 会写索引（因而会拿 index.lock）的 git 子命令。读的命令在 GIT_OPTIONAL_LOCKS=0 下不拿锁。 */
const INDEX_WRITERS = new Set(["add", "commit", "merge", "rm", "reset", "checkout", "switch", "restore", "read-tree", "update-index", "stash", "mv", "apply", "cherry-pick", "revert"]);

/** 去掉前面的 `-c k=v` 等全局参数，取子命令。 */
export function gitSubcommand(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-c" || a === "-C") {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a;
  }
  return null;
}

export function writesIndex(args: readonly string[]): boolean {
  const sub = gitSubcommand(args);
  return sub !== null && INDEX_WRITERS.has(sub);
}

interface Mark {
  /** 平台的 git 被结束时（或重启时认定）留下的锁；没有留下锁、或者不能证明是平台的时为 null。 */
  lock: string | null;
  stamp: LockStamp | null;
}

const key = (dir: string) => path.resolve(dir);

/**
 * 平台 git 的记账（内存里，每个 Git 对象一份）：
 * - 每个目录里正在跑的平台 git 有几个（有的时候不删锁：可能是它的）；
 * - 哪些目录里平台写索引的 git 被中途结束过（"中断标记"），以及当时留下的锁文件。
 */
export class PlatformLockTracker {
  #running = new Map<string, number>();
  #marks = new Map<string, Mark>();

  /** 一条平台 git 开始；返回结束时调用的函数。 */
  enter(dir: string): () => void {
    const k = key(dir);
    this.#running.set(k, (this.#running.get(k) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.#running.get(k) ?? 1) - 1;
      if (n <= 0) this.#running.delete(k);
      else this.#running.set(k, n);
    };
  }

  /** 这个目录里还有平台的 git 在跑。 */
  busy(dir: string): boolean {
    return (this.#running.get(key(dir)) ?? 0) > 0;
  }

  /**
   * 平台写索引的 git 被结束（超时、取消）之后调用。`before` 是它开始前锁文件的样子：
   * 那时就已经在的锁不是它留下的，不认。
   */
  async noteKilled(dir: string, before: LockStamp | null): Promise<void> {
    const lock = await indexLockPathOf(dir);
    const after = lock ? await stampOf(lock) : null;
    const mine = after && !sameStamp(after, before) ? after : null;
    this.#marks.set(key(dir), { lock: mine ? lock : null, stamp: mine });
  }

  /** 重启时认定：崩溃时平台正在这个目录里写索引。`stamp` 是能证明属于平台的那个锁（没有为 null）。 */
  adopt(dir: string, lock: string | null, stamp: LockStamp | null): void {
    this.#marks.set(key(dir), { lock: stamp ? lock : null, stamp });
  }

  /** 平台在这个目录里写索引时被中断过（还没处理）。 */
  interrupted(dir: string): boolean {
    return this.#marks.has(key(dir));
  }

  /** 这个锁文件（现在的样子）就是平台留下的那个。 */
  owns(dir: string, lock: string, stamp: LockStamp | null): boolean {
    const m = this.#marks.get(key(dir));
    return !!m && m.lock === lock && sameStamp(m.stamp, stamp);
  }

  /** 处理完（删掉了锁，或者已经报告给你）。 */
  clear(dir: string): void {
    this.#marks.delete(key(dir));
  }
}

/**
 * 重启时调用（5.8 第 1 步之后，平台的 git 都已结束）。`platformGitAlive` 由调用方给出；
 * 为 true 时只报告、不删除。只该用在 OpenDots 建的 worktree 上：项目目录里的锁不自动处理（6.7）。
 */
export async function clearStaleIndexLock(repo: GitRepo, opts: { platformGitAlive: boolean }): Promise<LockScan> {
  const lock = await findIndexLock(repo);
  if (!lock) return { found: [], removed: [] };
  if (opts.platformGitAlive) return { found: [lock], removed: [] };
  await unlinkIfExists(lock);
  return { found: [lock], removed: [lock] };
}

/**
 * 运行中、在 OpenDots 建的 worktree 里重放 git 类动作（检查点提交、快进）之前调用（6.7）：
 * 锁是平台被结束的 git 留下的那个、这个目录里也没有别的平台 git 在跑，才删掉。
 * 其他的锁（比如 Agent 自己的 git 留下的）不碰，原样报告。
 */
export async function clearPlatformIndexLock(repo: GitRepo): Promise<LockScan> {
  const tracker = repo.git.locks;
  const lock = await indexLockPathOf(repo.cwd);
  const stamp = lock ? await stampOf(lock) : null;
  if (!lock || !stamp) {
    tracker.clear(repo.cwd);
    return { found: [], removed: [] };
  }
  if (tracker.busy(repo.cwd) || !tracker.owns(repo.cwd, lock, stamp)) return { found: [lock], removed: [] };
  await unlinkIfExists(lock);
  tracker.clear(repo.cwd);
  return { found: [lock], removed: [lock] };
}

async function unlinkIfExists(file: string): Promise<void> {
  await unlink(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
}

const clipText = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n……（已截断，共 ${s.length} 个字符）` : s);

/**
 * 给你看的差异（通知里附上，6.7）：`git status --short` 和 `git diff --stat HEAD`，总长不超过 maxChars。
 * 只读：GIT_OPTIONAL_LOCKS=0，不拿锁，锁文件在的时候也能跑。
 */
export async function describeWorkTree(repo: GitRepo, maxChars = 4000): Promise<string> {
  const run = async (args: string[]) => {
    const r = await repo.run(args, { allowCodes: [1, 128] }).catch((e: unknown) => ({ code: -1, stdout: "", stderr: String((e as Error).message) }));
    return r.code === 0 ? r.stdout.trimEnd() : `（${args[0]} 失败：${r.stderr.trim()}）`;
  };
  const status = await run(["status", "--short", "--untracked-files=all", "--no-renames"]);
  const stat = await run(["diff", ...DIFF_SAFE, "--stat=200", "--no-renames", "HEAD", "--"]);
  const half = Math.floor(maxChars / 2);
  return [`git status --short：\n${clipText(status || "（干净）", half)}`, `git diff --stat HEAD：\n${clipText(stat || "（没有差异）", half)}`].join("\n");
}
