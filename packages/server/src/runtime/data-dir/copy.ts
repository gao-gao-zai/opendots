// SPDX-License-Identifier: GPL-3.0-or-later
// 复制和核对（m5-spec 10.4）。
// 复制：自己写遍历（不用 fs.cp：它会把相对符号链接改成指向源目录的绝对链接，verbatimSymlinks 又不改指向旧目录的绝对链接）。
// 跳过实例锁、数据库文件、MOVED-TO.json、logs/ 和 npm-cache/：实例锁文件和数据库文件一次都不用 fs 打开（POSIX 上本进程关掉这个文件的
// 任何一个描述符，就会丢掉实例锁和 SQLite 的锁），lstat、readdir 可以。数据库用 node:sqlite 的 backup() 从开着的连接复制。
// npm-cache/ 根本不复制（审查 R5，NOT_COPIED_TOP）。
// 核对全部通过才切换：路径集合、类型、大小和复制时记下的快照一样，源也没变；每个文件的 sha256；目标库 integrity_check 和事件数；
// 每个 worktree 跑一次 git status；目标根目录写一个探测文件。
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readlink, stat, symlink, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { MOVED_TO_FILE, pathFor, RELOCATING_FILE } from "./location.ts";

/**
 * 数据目录顶层不复制的（审查 R5）：npm 的缓存（effects/runtimes.ts 的 npmCacheDir，m6-spec 4.6）能重新下载，可能很大。
 * 复制不碰它，进度的总字节数、空间检查（check.ts）不算它，核对第 1 步按跳过的去掉，复制结果的 skipped 里列出来（值是原因）。
 * 新位置上没有它：下次装包时 npm 自己建（--cache 指的目录不在时 npm 会建，连上级目录）。旧目录里的原样留着，删旧目录（10.7）时一起删。
 * 只认数据目录顶层这一个名字，别处叫 npm-cache 的目录（比如 worktree 里的）照常复制。
 */
export const NOT_COPIED_TOP: ReadonlyMap<string, string> = new Map([["npm-cache", "npm 的缓存，能重新下载，不复制"]]);

/** 顶层跳过的名字：实例锁（连同 SQLite 给它建的 -journal 这类）、数据库、旧目录的标记、日志（第 8 步另外复制）、不复制的（NOT_COPIED_TOP）。 */
export const SKIP_TOP: ReadonlySet<string> = new Set([
  "instance.lock",
  "instance.lock-journal",
  "instance.lock-wal",
  "instance.lock-shm",
  "instance.json",
  "opendots.db",
  "opendots.db-wal",
  "opendots.db-shm",
  "opendots.db-journal",
  MOVED_TO_FILE,
  RELOCATING_FILE,
  "logs",
  ...NOT_COPIED_TOP.keys(),
]);

/** measureDataDir 量出的各部分里不复制的（NOT_COPIED_TOP）一共多少字节：空间检查从总数里减掉。 */
export function notCopiedBytes(parts: readonly { name: string; bytes: number }[]): number {
  return parts.filter((p) => NOT_COPIED_TOP.has(p.name)).reduce((n, p) => n + p.bytes, 0);
}
export const DB_FILE = "opendots.db";

/**
 * 按 measureDataDir 量出的各部分，算要复制的普通文件一共多少字节：去掉顶层跳过的（数据库连同 -wal、-shm，
 * 实例锁，logs/ 这类）。数据库另外按 backup() 出来的大小算（审查 E2-HTTP-3）。
 */
export function copyTotalBytes(parts: readonly { name: string; bytes: number }[]): number {
  return parts.filter((p) => !SKIP_TOP.has(p.name)).reduce((n, p) => n + p.bytes, 0);
}

export type EntryType = "file" | "dir" | "symlink";

export interface CopyEntry {
  /** 相对数据目录的路径（用 / 分隔）。 */
  rel: string;
  type: EntryType;
  size: number;
  mode: number;
  mtimeMs: number;
  /** 普通文件的 sha256（复制时边读边算）。 */
  sha256?: string;
  /** 符号链接：源里的目标、建到新目录里的目标。 */
  link?: string;
  newLink?: string;
}

export interface CopyResult {
  entries: CopyEntry[];
  /** 跳过的：套接字、管道这类，还有顶层不复制的（NOT_COPIED_TOP，比如 npm-cache）。 */
  skipped: { rel: string; reason: string }[];
  db: { maxSequence: number; count: number };
  /** backup() 出来的数据库文件的字节数。 */
  dbBytes: number;
  /** 复制了多少字节：数据库加上所有普通文件（进度、核对的总数用它）。 */
  copiedBytes: number;
}

export interface CopyProgress {
  phase: "copying" | "verifying";
  copiedBytes: number;
  totalBytes: number;
}

export interface CopyHooks {
  /** 每打开一个文件之前（测试用的间谍：实例锁和数据库文件从没被 fs 打开）。 */
  onOpen?(path: string): void;
  /** 复制完、核对前（测试注入：改一个字节、删一个文件、往源里写东西）。 */
  afterCopy?(): void | Promise<void>;
  /** 每 fsync 完一个复制过去的文件、目录之后调（测试用的间谍：切换之前每一样都落了盘，审查 E2-R4）。 */
  onFsync?(path: string): void;
}

export interface CopyInput {
  from: string;
  to: string;
  /** 源库开着的连接（backup() 从它复制）。 */
  db: DatabaseSync;
  /** 用 node:sqlite 的 backup() 复制数据库（测试可以换掉）。 */
  backup(db: DatabaseSync, dest: string): Promise<unknown>;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  /**
   * 要复制的普通文件一共多少字节（不含数据库、logs/ 和别的跳过的，见 copyTotalBytes）。
   * 进度的总数是它加上 backup() 出来的数据库的实际大小（审查 E2-HTTP-3）。
   */
  totalBytes?: number;
  onProgress?(p: CopyProgress): void;
  /** 每往目标里建好一样东西（目录、文件、符号链接、数据库）就调一次：失败时只删这些（审查 E2-R3）。 */
  onCreated?(rel: string, type: EntryType): void;
  hooks?: CopyHooks;
}

export class RelocationCancelled extends Error {
  constructor() {
    super("搬家取消了");
    this.name = "RelocationCancelled";
  }
}

export class VerifyFailed extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`核对没有通过：${problems.slice(0, 10).join("；")}${problems.length > 10 ? `……一共 ${problems.length} 处` : ""}`);
    this.name = "VerifyFailed";
    this.problems = problems;
  }
}

const WIN_RETRY = new Set(["EBUSY", "EPERM"]);

/** Windows 上读写遇到 EBUSY、EPERM 重试 3 次（m5-spec 10.4）。 */
async function retrying<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (platform !== "win32" || i >= 3 || !WIN_RETRY.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      await new Promise((r) => setTimeout(r, 100 * (i + 1)));
    }
  }
}

function typeOf(st: Stats): EntryType | null {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return null;
}

/** 源目录、目标目录里的同一个相对路径。 */
function joinRel(m: typeof import("node:path").posix, base: string, rel: string): string {
  return rel === "" ? base : m.join(base, ...rel.split("/"));
}

/** 符号链接的目标：绝对的、指向旧数据目录里面的，换成新目录里对应的位置；相对的、指向外面的原样。 */
export function relinkTarget(link: string, from: string, to: string, platform: NodeJS.Platform): string {
  const m = pathFor(platform);
  if (!m.isAbsolute(link)) return link;
  const norm = (s: string) => (platform === "win32" ? s.replace(/\//g, "\\").toLowerCase() : s);
  const f = m.resolve(from);
  const l = m.resolve(link);
  if (norm(l) === norm(f)) return m.resolve(to);
  if (norm(l).startsWith(norm(f) + m.sep)) return m.join(m.resolve(to), l.slice(f.length + 1));
  return link;
}

async function hashFile(file: string, onOpen?: (p: string) => void): Promise<string> {
  onOpen?.(file);
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** 源库的事件条数和最大序号（复制前先记下，核对时和目标库比）。 */
export function dbEventStats(db: DatabaseSync): { maxSequence: number; count: number } {
  const r = db.prepare("SELECT coalesce(max(sequence), 0) AS m, count(*) AS n FROM events").get() as { m: number; n: number };
  return { maxSequence: Number(r.m), count: Number(r.n) };
}

/** 目录 fsync（让里面新建的条目落盘）。Windows 上做不了（D-171、10.9）：尽力而为，返回做没做成。 */
async function syncDir(dir: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform === "win32") return false;
  const fh = await open(dir, "r");
  try {
    await fh.sync();
    return true;
  } finally {
    await fh.close();
  }
}

/**
 * 第 4 步：复制。目标目录要已经建好（里面只有 RELOCATING.json）。
 * 每个普通文件写完 fsync 再关，每个目录里的东西写完 fsync 这个目录，最后 fsync 目标根目录（审查 E2-R4）：
 * 切换（指针、MOVED-TO.json 都是落了盘的）之前，复制过去的数据也要落盘，不然断电以后会在半份拷贝上启动。
 */
export async function copyDataDir(input: CopyInput): Promise<CopyResult> {
  const platform = input.platform ?? process.platform;
  const m = pathFor(platform);
  const entries: CopyEntry[] = [];
  const skipped: { rel: string; reason: string }[] = [];
  let copied = 0;
  let total = input.totalBytes ?? 0;
  const progress = () => input.onProgress?.({ phase: "copying", copiedBytes: copied, totalBytes: Math.max(total, copied) });
  const checkCancel = () => {
    if (input.signal?.aborted) throw new RelocationCancelled();
  };

  // 数据库：先记下事件条数，再从开着的连接 backup() 出一份一致的快照
  const db = dbEventStats(input.db);
  checkCancel();
  input.onCreated?.(DB_FILE, "file");
  await input.backup(input.db, m.join(input.to, DB_FILE));
  // 数据库一般占数据目录的大头：按 backup() 出来的实际大小算进进度（审查 E2-HTTP-3）
  const dbBytes = (await stat(m.join(input.to, DB_FILE))).size;
  copied += dbBytes;
  total += dbBytes;
  progress();

  const walk = async (rel: string): Promise<void> => {
    const src = joinRel(m, input.from, rel);
    const dst = joinRel(m, input.to, rel);
    let names = await readdir(src);
    names = names.sort();
    for (const name of names) {
      checkCancel();
      if (rel === "") {
        const notCopied = NOT_COPIED_TOP.get(name);
        if (notCopied !== undefined) skipped.push({ rel: name, reason: notCopied });
        if (SKIP_TOP.has(name)) continue;
      }
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const s = m.join(src, name);
      const d = m.join(dst, name);
      const st = await lstat(s);
      const type = typeOf(st);
      if (!type) {
        skipped.push({ rel: childRel, reason: st.isSocket() ? "套接字" : st.isFIFO() ? "管道" : "特殊文件" });
        continue;
      }
      const base = { rel: childRel, type, size: type === "dir" ? 0 : st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs };
      if (type === "dir") {
        // 先按 0700 建（自己能写），里面的东西复制完再改成源目录的权限：源目录是只读的（0555，比如 Go 的模块缓存）时，
        // 按最终权限建就写不进去（不是 root 的用户，审查 E2-R5）。建的时候也受 umask 影响，所以总要再设一次
        await mkdir(d, { mode: 0o700 });
        input.onCreated?.(childRel, "dir");
        entries.push(base);
        await walk(childRel);
        if (platform !== "win32") await chmod(d, st.mode & 0o7777);
        if (await syncDir(d, platform)) input.hooks?.onFsync?.(d);
        continue;
      }
      if (type === "symlink") {
        const link = await readlink(s);
        const newLink = relinkTarget(link, input.from, input.to, platform);
        let kind: "dir" | "file" | "junction" | undefined;
        if (platform === "win32") {
          const target = await stat(s).catch(() => null);
          // junction 把相对目标按进程的 cwd 转成绝对路径，搬家后会指错位置。
          // 相对目录链接必须保留为目录 symlink；绝对目标仍可用不要求开发者模式的 junction。
          kind = target?.isDirectory() ? (m.isAbsolute(newLink) ? "junction" : "dir") : "file";
        }
        try {
          await symlink(newLink, d, kind);
          input.onCreated?.(childRel, "symlink");
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === "EPERM" || code === "EACCES") throw new Error(`没有权限建符号链接 ${d}（${code}）：搬家停下了。Windows 上要打开开发者模式，或者用管理员身份运行。`);
          throw e;
        }
        entries.push({ ...base, link, newLink });
        continue;
      }
      // 普通文件：流式复制，同时算 sha256；保留权限位和修改时间。目标独占建（wx），建好就记下（失败时只删我们建的）
      const sha = await retrying(platform, async () => {
        const fh = await open(d, "wx", st.mode & 0o7777);
        input.onCreated?.(childRel, "file");
        try {
          input.hooks?.onOpen?.(s);
          const h = createHash("sha256");
          for await (const chunk of createReadStream(s)) {
            const buf = chunk as Buffer;
            h.update(buf);
            for (let off = 0; off < buf.length; ) off += (await fh.write(buf, off, buf.length - off)).bytesWritten;
          }
          if (platform !== "win32") await fh.chmod(st.mode & 0o7777);
          await fh.utimes(st.atime, st.mtime);
          await fh.sync();
          input.hooks?.onFsync?.(d);
          return h.digest("hex");
        } catch (e) {
          // 这一次建的删掉：重试时重新建，失败时也不留半个文件
          await fh.close().catch(() => {});
          await unlink(d).catch(() => {});
          throw e;
        } finally {
          await fh.close().catch(() => {});
        }
      });
      copied += st.size;
      entries.push({ ...base, sha256: sha });
      progress();
    }
  };
  await walk("");
  // 根目录：数据库、顶层的目录和文件
  if (await syncDir(input.to, platform)) input.hooks?.onFsync?.(input.to);
  return { entries, skipped, db, dbBytes, copiedBytes: copied };
}

export interface VerifyInput {
  from: string;
  to: string;
  result: CopyResult;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  onProgress?(p: CopyProgress): void;
  hooks?: CopyHooks;
  /** 新位置的 worktree：每个跑一次 `git --no-optional-locks status --porcelain`，返回错误信息（通过为 null）。 */
  gitStatus?(worktreePath: string): Promise<string | null>;
  worktrees?: readonly string[];
}

/** 一个目录下（去掉跳过的）所有条目的 lstat。 */
async function listTree(root: string, platform: NodeJS.Platform, extraSkipTop: ReadonlySet<string> = new Set()): Promise<Map<string, Stats>> {
  const m = pathFor(platform);
  const out = new Map<string, Stats>();
  const walk = async (rel: string) => {
    const dir = joinRel(m, root, rel);
    for (const name of await readdir(dir)) {
      if (rel === "" && (SKIP_TOP.has(name) || extraSkipTop.has(name))) continue;
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const st = await lstat(m.join(dir, name));
      if (!typeOf(st)) continue;
      out.set(childRel, st);
      if (st.isDirectory()) await walk(childRel);
    }
  };
  await walk("");
  return out;
}

/** 第 4 步的核对（10.4 的 1～5）。不通过抛 VerifyFailed，列出所有不对的地方。 */
export async function verifyCopy(input: VerifyInput): Promise<void> {
  const platform = input.platform ?? process.platform;
  const m = pathFor(platform);
  const problems: string[] = [];
  const snap = new Map(input.result.entries.map((e) => [e.rel, e]));
  const skippedRel = new Set(input.result.skipped.map((s) => s.rel));
  const checkCancel = () => {
    if (input.signal?.aborted) throw new RelocationCancelled();
  };
  const total = input.result.copiedBytes;
  let done = 0;

  // 1. 目标的路径集合、类型、大小和快照一样；源再 lstat 一遍，和快照也一样
  const target = await listTree(input.to, platform);
  for (const [rel, st] of target) {
    const e = snap.get(rel);
    if (!e) problems.push(`新目录里多了 ${rel}`);
    else if (typeOf(st) !== e.type) problems.push(`${rel} 的类型不一样`);
    else if (e.type === "file" && st.size !== e.size) problems.push(`${rel} 的大小不一样（${st.size}，应为 ${e.size}）`);
  }
  for (const rel of snap.keys()) if (!target.has(rel)) problems.push(`新目录里少了 ${rel}`);
  const source = await listTree(input.from, platform);
  for (const [rel, st] of source) {
    if (skippedRel.has(rel)) continue;
    const e = snap.get(rel);
    if (!e) {
      problems.push(`复制之后源里又多了 ${rel}`);
      continue;
    }
    if (typeOf(st) !== e.type || (e.type !== "dir" && (st.size !== e.size || st.mtimeMs !== e.mtimeMs))) problems.push(`复制之后源里的 ${rel} 又变了`);
  }
  for (const rel of snap.keys()) if (!source.has(rel)) problems.push(`复制之后源里的 ${rel} 不见了`);

  // 2. 每个普通文件重新读一遍，sha256 和复制时算的一样
  for (const e of input.result.entries) {
    checkCancel();
    if (e.type === "symlink") {
      const link = await readlink(joinRel(m, input.to, e.rel)).catch(() => null);
      if (link !== e.newLink) problems.push(`符号链接 ${e.rel} 的目标不对`);
      continue;
    }
    if (e.type !== "file" || !target.has(e.rel)) continue;
    const got = await hashFile(joinRel(m, input.to, e.rel), input.hooks?.onOpen).catch(() => null);
    if (got !== e.sha256) problems.push(`${e.rel} 的内容和源不一样（sha256）`);
    done += e.size;
    input.onProgress?.({ phase: "verifying", copiedBytes: done, totalBytes: total });
  }

  // 3. 目标库只读打开：integrity_check 是 ok；事件的最大序号和条数和复制前一样
  const dbFile = m.join(input.to, DB_FILE);
  try {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const ic = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
      const okIc = ic.length === 1 && ic[0]?.integrity_check === "ok";
      if (!okIc) problems.push(`新目录的数据库 integrity_check 不是 ok：${ic.map((r) => r.integrity_check).join("；")}`);
      const st = dbEventStats(db);
      if (st.maxSequence !== input.result.db.maxSequence || st.count !== input.result.db.count) {
        problems.push(`新目录的数据库事件对不上（最大序号 ${st.maxSequence}、${st.count} 条，应为 ${input.result.db.maxSequence}、${input.result.db.count} 条）`);
      }
    } finally {
      db.close();
    }
  } catch (e) {
    problems.push(`新目录的数据库打不开：${(e as Error).message}`);
  }
  // 数据库查完也算进核对的进度（总数是复制的字节数，含数据库）
  done += input.result.dbBytes;
  input.onProgress?.({ phase: "verifying", copiedBytes: done, totalBytes: total });

  // 4. 每个没删除的 worktree 在新位置跑一次 git status（能发现 git 不认目录所有者这类问题）
  for (const wt of input.worktrees ?? []) {
    checkCancel();
    if (!input.gitStatus) break;
    const err = await input.gitStatus(wt);
    if (err) problems.push(`worktree ${wt} 在新位置 git status 失败：${err}`);
  }

  // 5. 在目标根目录写一个探测文件、fsync、删掉
  const probe = m.join(input.to, `.opendots-probe-${process.pid}`);
  try {
    const fh = await open(probe, "wx", 0o600);
    try {
      await fh.writeFile("probe");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await unlink(probe);
  } catch (e) {
    problems.push(`在新目录里写探测文件失败：${(e as Error).message}`);
  }

  if (problems.length > 0) throw new VerifyFailed(problems);
}

/** 第 8 步：logs/ 复制到新目录（尽力，不核对）。返回没复制成的。 */
export async function copyLogs(fromLogs: string, toLogs: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const m = pathFor(platform);
  const failed: string[] = [];
  const walk = async (src: string, dst: string) => {
    let names: string[];
    try {
      names = await readdir(src);
    } catch {
      return;
    }
    await mkdir(dst, { recursive: true, mode: 0o700 });
    for (const name of names) {
      const s = m.join(src, name);
      const d = m.join(dst, name);
      try {
        const st = await lstat(s);
        if (st.isDirectory()) await walk(s, d);
        else if (st.isFile()) await pipeline(createReadStream(s), createWriteStream(d, { flags: "wx", mode: st.mode & 0o7777 }));
      } catch {
        failed.push(s);
      }
    }
  };
  await walk(fromLogs, toLogs);
  return failed;
}
