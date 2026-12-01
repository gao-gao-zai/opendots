// SPDX-License-Identifier: GPL-3.0-or-later
// 文件操作（m7-spec 3.6 `fs.*`、3.3 的 Host 端口）：本机的服务器 Host 每个文件操作对应这里的一个。
// - 只读的（statBatch、realpath、realpathBatch、list）不限位置：平台本来就要看项目目录、worktree（git.run 也能读这些）。
// - 写的（mkdirp、removeManaged、writeManaged）只许在 `clients/<实例编号>/` 下面，先 realpath 再核对（路径上不许有符号链接）；
//   实例目录里助手自己用的几样（运行记录、锁、instance.json、node 链接）不许碰。
import { randomBytes } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { posix } from "node:path";
import type { InstanceLayout } from "../proc/layout.ts";
import { isInside } from "../proc/layout.ts";
import { type Handler, OpError } from "../protocol/rpc.ts";
import {
  FS_ERROR,
  FS_LIST_MAX,
  type FsStat,
  fsListParamsSchema,
  fsRealpathBatchParamsSchema,
  fsStatBatchParamsSchema,
  fsWriteManagedParamsSchema,
  isCanonicalPosixPath,
  type Op,
  RPC_ERROR,
} from "../protocol/schema.ts";

/** 实例目录下面助手自己用的（第一层名字）：fs.* 的写操作不许碰。 */
export const RESERVED_TOP = new Set(["runs", "helper.lock", "helper.pid", "instance.json", "node"]);

function typeOf(s: Stats | Dirent): FsStat["type"] {
  if (s.isFile()) return "file";
  if (s.isDirectory()) return "dir";
  if (s.isSymbolicLink()) return "symlink";
  return "other";
}

function statOf(st: Stats): FsStat {
  return { type: typeOf(st), size: st.size, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, nlink: st.nlink };
}

const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 不合格的名字（schema 不收）：带换行等的文件名不报给本机。 */
const okName = (n: string): boolean => n !== "." && n !== ".." && !/[/\0\r\n]/.test(n) && n.length <= 1020;

export class FsOps {
  private readonly layout: InstanceLayout;
  private readonly log: (line: string) => void;

  constructor(layout: InstanceLayout, log: (line: string) => void) {
    this.layout = layout;
    this.log = log;
  }

  handlers(): Partial<Record<Op, Handler>> {
    const path = (raw: unknown): string => (raw as { path: string }).path;
    return {
      "fs.realpath": async (raw) => ({ path: await this.realpath(path(raw)) }),
      "fs.realpathBatch": async (raw) => {
        const p = fsRealpathBatchParamsSchema.parse(raw);
        return { paths: await Promise.all(p.paths.map((x) => realpath(x).then((r) => (isCanonicalPosixPath(r) ? r : null), () => null))) };
      },
      "fs.statBatch": async (raw) => {
        const p = fsStatBatchParamsSchema.parse(raw);
        return { stats: await Promise.all(p.paths.map((x) => (p.follow ? stat(x) : lstat(x)).then(statOf, () => null))) };
      },
      "fs.list": async (raw) => {
        const p = fsListParamsSchema.parse(raw);
        return this.list(p.path, p.prefix);
      },
      "fs.mkdirp": async (raw) => {
        await this.mkdirp(path(raw));
        return {};
      },
      "fs.removeManaged": async (raw) => {
        await this.removeManaged(path(raw));
        return {};
      },
      "fs.writeManaged": async (raw) => {
        const p = fsWriteManagedParamsSchema.parse(raw);
        await this.writeManaged(p.path, p.data);
        return {};
      },
    };
  }

  async realpath(p: string): Promise<string> {
    try {
      const r = await realpath(p);
      if (!isCanonicalPosixPath(r)) throw new OpError(RPC_ERROR.failed, "realpath 的结果不是规范化的路径");
      return r;
    } catch (e) {
      if (e instanceof OpError) throw e;
      if (errno(e) === "ENOENT") throw new OpError(FS_ERROR.notFound, `不存在：${p}`);
      if (errno(e) === "ENOTDIR") throw new OpError(FS_ERROR.notDirectory, `路径上有不是目录的：${p}`);
      throw new OpError(RPC_ERROR.failed, errText(e));
    }
  }

  /** prefix：只列名字以它开头的，在截到 FS_LIST_MAX 之前筛。 */
  async list(dir: string, prefix?: string): Promise<{ entries: { name: string; type: FsStat["type"] }[]; truncated: boolean }> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (errno(e) === "ENOENT") throw new OpError(FS_ERROR.notFound, `不存在：${dir}`);
      if (errno(e) === "ENOTDIR") throw new OpError(FS_ERROR.notDirectory, `不是目录：${dir}`);
      throw new OpError(RPC_ERROR.failed, errText(e));
    }
    const named = prefix === undefined ? entries : entries.filter((e) => e.name.startsWith(prefix));
    const good = named.filter((e) => okName(e.name));
    if (good.length < named.length) this.log(`${dir} 里有 ${named.length - good.length} 个名字带换行等字符，没报给本机`);
    good.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { entries: good.slice(0, FS_LIST_MAX).map((e) => ({ name: e.name, type: typeOf(e) })), truncated: good.length > FS_LIST_MAX };
  }

  /** 写操作的位置核对：在实例目录下面（不含实例目录本身），不碰助手自己用的。 */
  private checkManaged(p: string): void {
    const dir = this.layout.instanceDir;
    if (!isInside(dir, p)) throw new OpError(FS_ERROR.outsideInstance, `只许在 ${dir} 下面：${p}`);
    const first = posix.relative(dir, p).split("/")[0] ?? "";
    if (RESERVED_TOP.has(first)) throw new OpError(FS_ERROR.reserved, `${posix.join(dir, first)} 是助手自己用的`);
  }

  /** 上一级 realpath 以后还在实例目录（realpath 后）下面同样的位置：路径上没有符号链接。上一级不存在为 false。 */
  private async parentIsReal(p: string): Promise<boolean> {
    const dir = this.layout.instanceDir;
    const realInstance = await realpath(dir);
    const parent = posix.dirname(p);
    let realParent: string;
    try {
      realParent = await realpath(parent);
    } catch (e) {
      if (errno(e) === "ENOENT") return false;
      throw e;
    }
    const expected = parent === dir ? realInstance : posix.join(realInstance, posix.relative(dir, parent));
    if (realParent !== expected) throw new OpError(FS_ERROR.notDirectory, `路径上有符号链接：${p}`);
    return true;
  }

  /** 一段一段建，已有的每一段都得是真目录（不跟符号链接）。实例目录本身算已有。 */
  async mkdirp(p: string): Promise<void> {
    const dir = this.layout.instanceDir;
    if (p === dir) return;
    this.checkManaged(p);
    const segs = posix.relative(dir, p).split("/");
    let cur = dir;
    for (const seg of segs) {
      cur = posix.join(cur, seg);
      let st = await lstat(cur).catch((e: unknown) => {
        if (errno(e) === "ENOENT") return null;
        throw e;
      });
      if (st === null) {
        await mkdir(cur, { mode: 0o700 }).catch((e: unknown) => {
          if (errno(e) !== "EEXIST") throw new OpError(RPC_ERROR.failed, errText(e));
        });
        st = await lstat(cur);
      }
      if (!st.isDirectory()) throw new OpError(FS_ERROR.notDirectory, `${cur} 不是目录`);
    }
  }

  async removeManaged(p: string): Promise<void> {
    this.checkManaged(p);
    if (!(await this.parentIsReal(p))) return; // 上一级都不在了
    try {
      // rm 不跟随 p 本身的符号链接：是链接就只删链接
      await rm(p, { recursive: true, force: true });
    } catch (e) {
      throw new OpError(RPC_ERROR.failed, errText(e));
    }
  }

  async writeManaged(p: string, data: string): Promise<void> {
    this.checkManaged(p);
    if (!(await this.parentIsReal(p))) throw new OpError(FS_ERROR.notFound, `上一级目录不存在：${p}`);
    const st = await lstat(p).catch(() => null);
    if (st !== null && !st.isFile()) throw new OpError(FS_ERROR.notDirectory, `${p} 已经有了，不是普通文件`);
    const tmp = `${p}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const fh = await open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, p);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw new OpError(RPC_ERROR.failed, errText(e));
    }
  }
}
