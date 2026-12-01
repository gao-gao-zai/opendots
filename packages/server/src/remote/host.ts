// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器的 Host（m7-spec 3.3、3.4、3.6）：文件操作经助手（fs.*），git 经助手（git.run），路径一律 path.posix。
// 只在本机做得到的（读小文件、删文件、复制）抛 HostUnsupportedError：服务器上对应的事由助手的 ws.* 在服务器上做（第 6 节），
// 经 Host.worktree（复制被忽略的文件、删 worktree 目录、清 index.lock）。
// 连不上、连接中途断了：抛 MachineUnavailableError（4.8）。
// 这里不碰本机的 fs、child_process、path，路径只用 node:path/posix（12.4 第 5 条）。
import posix from "node:path/posix";
import {
  ConnectionClosedError,
  FS_ERROR,
  FS_STAT_BATCH_MAX,
  type Op,
  ProtocolError,
  RemoteOpError,
} from "@opendots/remote-helper/protocol";
import type { Exec } from "../git/exec.ts";
import { type CopyIgnoredResult, type Host, type HostDirent, type HostFs, type HostStat, HostUnsupportedError, type HostWorktreeOps, type UnlockIndexResult } from "../host/api.ts";
import { MachineUnavailableError } from "./errors.ts";
import { createRemoteExec, type RemoteSessionSource } from "./exec.ts";

/** 服务器上 OpenDots 的根目录（3.4）。 */
export const REMOTE_ROOT_NAME = ".opendots-remote";

export interface RemoteInstanceDirs {
  root: string;
  instanceDir: string;
  tmp: string;
  worktrees: string;
  emptyHooks: string;
}

/** 服务器上这个实例的几个目录（3.4）。home 是探测到的事实（已经 realpath、校验过）。 */
export function remoteInstanceDirs(home: string, instanceId: string): RemoteInstanceDirs {
  if (!home.startsWith("/")) throw new Error(`服务器的 home 不是绝对路径：${home}`);
  if (!/^[0-9a-f]{16,64}$/.test(instanceId)) throw new Error("实例编号不合格");
  const root = posix.join(home, REMOTE_ROOT_NAME);
  const instanceDir = posix.join(root, "clients", instanceId);
  return {
    root,
    instanceDir,
    tmp: posix.join(instanceDir, "tmp"),
    worktrees: posix.join(instanceDir, "worktrees"),
    emptyHooks: posix.join(instanceDir, "empty-hooks"),
  };
}

/** 文件操作的错误：带 code（`ENOENT` 等），调用方照本机 fs 的错误认。 */
export class RemoteFsError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RemoteFsError";
    this.code = code;
  }
}

/** 规范化成助手认的样子（3.5 的路径规则）：posix 绝对路径、不带尾斜杠。不是绝对路径直接抛错，不按本机的当前目录解析。 */
export function canonRemotePath(p: string): string {
  if (!p.startsWith("/")) throw new Error(`服务器上的路径必须是绝对路径：${p}`);
  if (/[\0\r\n]/.test(p)) throw new Error("服务器上的路径不能含 NUL、换行");
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

export interface RemoteHostOptions extends RemoteSessionSource {
  /** 探测到的 home（MachineFacts.home）。 */
  home: string;
  instanceId: string;
  /** 探测到的环境（MachineFacts.env 里有值的那几个）。 */
  env: Readonly<Record<string, string | undefined>>;
  /** 换掉 git 的 exec（测试用）；默认 RemoteExec。 */
  exec?: Exec;
}

export function createRemoteHost(o: RemoteHostOptions): Host {
  const dirs = remoteInstanceDirs(o.home, o.instanceId);
  const unavailable = (why: string) => new MachineUnavailableError(o.machineId, `服务器 ${o.machineId} ${why}`);

  const call = async (op: Op, params: unknown): Promise<unknown> => {
    const s = o.session();
    if (s === null || s.isClosed) throw unavailable("现在连不上，等它连上再做");
    try {
      return await s.request(op, params);
    } catch (e) {
      if (e instanceof ConnectionClosedError || e instanceof ProtocolError || s.isClosed) throw unavailable("的连接断了");
      if (e instanceof RemoteOpError) {
        const code = e.code === FS_ERROR.notFound ? "ENOENT" : e.code === FS_ERROR.notDirectory ? "ENOTDIR" : e.code;
        throw new RemoteFsError(code, `服务器上的 ${op} 失败（${e.code}）：${e.message}`);
      }
      throw e;
    }
  };

  const fs: HostFs = {
    realpath: async (p) => ((await call("fs.realpath", { path: canonRemotePath(p) })) as { path: string }).path,
    realpathBatch: async (paths) => {
      const out: (string | null)[] = [];
      for (let i = 0; i < paths.length; i += FS_STAT_BATCH_MAX) {
        const part = paths.slice(i, i + FS_STAT_BATCH_MAX).map(canonRemotePath);
        const r = (await call("fs.realpathBatch", { paths: part })) as { paths: (string | null)[] };
        // 助手不可信：条数对不上就当协议错
        if (r.paths.length !== part.length) throw new RemoteFsError("EPROTO", `fs.realpathBatch 回的条数不对：要 ${part.length} 条，回了 ${r.paths.length} 条`);
        out.push(...r.paths);
      }
      return out;
    },
    statBatch: async (paths, opts = {}) => {
      const out: (HostStat | null)[] = [];
      for (let i = 0; i < paths.length; i += FS_STAT_BATCH_MAX) {
        const part = paths.slice(i, i + FS_STAT_BATCH_MAX).map(canonRemotePath);
        const r = (await call("fs.statBatch", { paths: part, follow: opts.follow === true })) as { stats: (HostStat | null)[] };
        // 助手不可信：条数对不上就当协议错
        if (r.stats.length !== part.length) throw new RemoteFsError("EPROTO", `fs.statBatch 回的条数不对：要 ${part.length} 条，回了 ${r.stats.length} 条`);
        out.push(...r.stats);
      }
      return out;
    },
    list: async (dir) => {
      try {
        return ((await call("fs.list", { path: canonRemotePath(dir) })) as { entries: HostDirent[] }).entries;
      } catch (e) {
        if (e instanceof RemoteFsError) return [];
        throw e;
      }
    },
    listChecked: async (dir, opts = {}) => {
      try {
        const r = (await call("fs.list", { path: canonRemotePath(dir), ...(opts.prefix !== undefined ? { prefix: opts.prefix } : {}) })) as { entries: HostDirent[]; truncated: boolean };
        return { entries: r.entries, truncated: r.truncated };
      } catch (e) {
        if (e instanceof RemoteFsError && (e.code === "ENOENT" || e.code === "ENOTDIR")) return null;
        throw e;
      }
    },
    mkdirp: async (dir) => {
      await call("fs.mkdirp", { path: canonRemotePath(dir) });
    },
    removeManaged: async (p) => {
      await call("fs.removeManaged", { path: canonRemotePath(p) });
    },
    writeManaged: async (p, data) => {
      await call("fs.writeManaged", { path: canonRemotePath(p), data });
    },
    readSmallFile: () => Promise.reject(new HostUnsupportedError("readSmallFile", "服务器上的锁文件由助手判断（ws.unlockIndex），文档由 ws.read 读")),
    unlink: () => Promise.reject(new HostUnsupportedError("unlink", "服务器上的 index.lock 由助手的 ws.unlockIndex 清")),
    copy: () => Promise.reject(new HostUnsupportedError("copy", "服务器上复制被忽略的文件走助手的 ws.copyIgnored")),
  };

  // worktree 的几个操作整个交给助手（6.2–6.4）。git 的环境是服务器的事实（和 Host.env 一样），不是本机的 process.env。
  const gitEnv = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.env)) if (v !== undefined) out[k] = v;
    return out;
  };
  const worktree: HostWorktreeOps = {
    copyIgnored: async (x) =>
      (await call("ws.copyIgnored", {
        binary: x.binary,
        env: gitEnv(),
        projectRoot: canonRemotePath(x.projectRoot),
        worktreePath: canonRemotePath(x.worktreePath),
        patterns: [...x.patterns],
      })) as CopyIgnoredResult,
    removeWorktreeDir: async (x) =>
      ((await call("ws.removeWorktreeDir", { binary: x.binary, env: gitEnv(), projectRoot: canonRemotePath(x.projectRoot), path: canonRemotePath(x.path) })) as { removed: boolean }).removed,
    unlockIndex: async (x) => (await call("ws.unlockIndex", { path: canonRemotePath(x.path), mode: x.mode })) as UnlockIndexResult,
  };

  return {
    kind: "remote",
    machineId: o.machineId,
    platform: "linux",
    pathApi: posix,
    exec: o.exec ?? createRemoteExec(o),
    fs,
    env: o.env,
    dirs: { tmp: dirs.tmp, worktrees: dirs.worktrees, emptyHooks: dirs.emptyHooks, neutralCwd: () => o.home },
    worktree,
  };
}
