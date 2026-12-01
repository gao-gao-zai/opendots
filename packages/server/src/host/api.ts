// SPDX-License-Identifier: GPL-3.0-or-later
// Host 端口（m7-spec 3.3）：平台在"某台机器"上操作工作区时用的一切——平台、路径规则、执行 git、几个文件操作、几个目录。
// 本机的实现在 S/host/local.ts（包现有的 node:fs），服务器的在 S/remote/host.ts（经助手）。
// 处理工作区的代码（S/git/ 的 git.ts、locks.ts、checkpoint.ts，S/workspace/copy.ts）收 Host，路径一律用 host.pathApi：
// 服务器上是 path.posix，不会被本机（比如 Windows）的 path 改写。没有默认的 Host（12.4 第 1 条）。
import type nodePath from "node:path";
import type { Exec } from "../git/exec.ts";

/** 路径规则（path、path.posix、path.win32 都是这个样子）。 */
export type PathApi = typeof nodePath;

/** 一个路径的样子（lstat 或 stat）。 */
export interface HostStat {
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  dev: number;
  ino: number;
  /** 修改时间（毫秒）：按那台机器的时钟（6.3：不拿本机时间和服务器文件的 mtime 比）。 */
  mtimeMs: number;
  nlink: number;
}

export interface HostDirent {
  name: string;
  type: HostStat["type"];
}

/**
 * 平台要用的几个文件操作。服务器上每个对应助手的一个操作（3.6 的表）；只在本机做得到的（`readSmallFile`、`unlink`、`copy`），
 * 服务器上抛 HostUnsupportedError：服务器上对应的事由助手的专门操作在服务器上做（`ws.unlockIndex`、`ws.copyIgnored`，第 6 节）。
 */
export interface HostFs {
  /** 规范化的真实路径；不存在时 reject。 */
  realpath(p: string): Promise<string>;
  /**
   * 一批路径的真实路径，一批一次往返（服务器上有，拒绝读取清单用，m7-spec 8.4）：不存在、解析不了的为 null。
   * 本机没有（本机的清单直接 realpathSync）。
   */
  realpathBatch?(paths: readonly string[]): Promise<(string | null)[]>;
  /** 一批路径的样子，一批一次往返（6.1）。默认不跟随符号链接（lstat）；不存在、读不了的为 null。 */
  statBatch(paths: readonly string[], opts?: { follow?: boolean }): Promise<(HostStat | null)[]>;
  /** 只列一层（不跟随符号链接）；目录不存在、读不了时为空。服务器上最多 1000 个。 */
  list(dir: string): Promise<HostDirent[]>;
  /**
   * 只列一层，不吞错（服务器上有，拒绝读取清单用，8.4）：目录不在、不是目录为 null，别的错照样抛；
   * `truncated` 为 true 时只给了前 1000 个。本机没有（本机的清单直接读 fs）。
   * prefix：只要名字以它开头的，助手在截到 1000 个之前筛（/tmp 里找 `ssh-*`）。
   */
  listChecked?(dir: string, opts?: { prefix?: string }): Promise<{ entries: HostDirent[]; truncated: boolean } | null>;
  /** 建目录（连上级）。服务器上 0700，只许在 `clients/<实例编号>/` 下面。 */
  mkdirp(dir: string): Promise<void>;
  /** 删掉（目录连里面的）；不存在不算错。服务器上只许在 `clients/<实例编号>/` 下面。 */
  removeManaged(p: string): Promise<void>;
  /** 整个写一个文件（先写临时文件再改名），0600。服务器上只许在 `clients/<实例编号>/` 下面。 */
  writeManaged(p: string, data: string): Promise<void>;
  /** 读一个小文本文件；不存在、不是普通文件、超过 maxBytes 时为 null。只在本机。 */
  readSmallFile(p: string, maxBytes: number): Promise<string | null>;
  /** 删一个文件；不存在不算错。只在本机。 */
  unlink(p: string): Promise<void>;
  /** 复制（目录连里面的，符号链接原样复制，覆盖已有的）。只在本机。 */
  copy(src: string, dst: string): Promise<void>;
}

export interface HostDirs {
  /** 私有临时目录（D-170）：本机 `<数据目录>/tmp`，服务器 `clients/<实例编号>/tmp`。 */
  tmp: string;
  /** OpenDots 建的 worktree 放在这下面（6.2）。 */
  worktrees: string;
  /** 平台 git 的 `core.hooksPath`（空目录，6.1、6.7）。 */
  emptyHooks: string;
  /** 跑和目录无关的命令（`git version`）时的工作目录。 */
  neutralCwd: () => string;
}

/** 复制被忽略的文件的结果（S/workspace/copy.ts 的 CopyResult）。 */
export interface CopyIgnoredResult {
  /** 复制过去的（相对路径）。 */
  copied: string[];
  /** 声明了但项目里没有的。 */
  missing: string[];
  /** 没复制的：路径不安全、跳出项目目录、或者在工作区里是被跟踪的文件。 */
  skipped: string[];
}

/** index.lock 的处理结果（6.3、6.4）。 */
export interface UnlockIndexResult {
  found: string[];
  removed: string[];
  /** 找到了、没删的原因。 */
  kept: string | null;
}

/**
 * worktree 的几个操作在服务器上整个交给助手做（m7-spec 3.6 的 `ws.*`、6.2–6.4）：本机经助手一个个文件地做不到，
 * 也拿不到服务器上 index.lock 的证据。只有服务器的 Host 有（本机为 null，照现有代码做）。
 * binary：探测到的 git（助手照 git.run 的规则核对）。
 */
export interface HostWorktreeOps {
  copyIgnored(o: { binary: string; projectRoot: string; worktreePath: string; patterns: readonly string[] }): Promise<CopyIgnoredResult>;
  /** 删 worktree 目录（只许 `clients/<实例编号>/worktrees/` 下面的、确实是这个项目的）；不在了返回 false。 */
  removeWorktreeDir(o: { binary: string; projectRoot: string; path: string }): Promise<boolean>;
  /** owned：运行中，只删平台被结束的 git 留下的；stale：重连、清理确认之后（6.4）。 */
  unlockIndex(o: { path: string; mode: "owned" | "stale" }): Promise<UnlockIndexResult>;
}

export interface Host {
  /** local：本机；remote：SSH 服务器（machineId 不为 null）。 */
  kind: "local" | "remote";
  machineId: string | null;
  /** 那台机器的平台：服务器固定 linux。 */
  platform: NodeJS.Platform;
  /** 那台机器的路径规则：服务器是 path.posix。 */
  pathApi: PathApi;
  /** 在那台机器上跑平台的 git（本机：平台容器里；服务器：助手的 `git.run`）。 */
  exec: Exec;
  fs: HostFs;
  /**
   * 那台机器上平台自己的环境，平台 git 只从里面挑白名单变量（minimalGitEnv）。
   * 本机是本机的环境；服务器是探测到的事实（3.5：只有 PATH、HOME 等几个的值），不是本机的 process.env。
   */
  env: Readonly<Record<string, string | undefined>>;
  dirs: HostDirs;
  /** 服务器上 worktree 的几个操作（只有服务器有，本机为 null）。 */
  worktree: HostWorktreeOps | null;
}

/** 服务器上没有这个操作（只在本机做得到）。 */
export class HostUnsupportedError extends Error {
  readonly op: string;
  constructor(op: string, hint: string) {
    super(`服务器上不能直接做 ${op}：${hint}`);
    this.name = "HostUnsupportedError";
    this.op = op;
  }
}
