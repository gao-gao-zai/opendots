// SPDX-License-Identifier: GPL-3.0-or-later
// worktree 的几个操作（m7-spec 3.6 `ws.copyIgnored`、`ws.removeWorktreeDir`、`ws.unlockIndex`，6.2–6.4）：在服务器上做，不经本机。
// - 复制被忽略的文件复用 server 包的 S/workspace/copy.ts，配服务器自己的文件操作、path.posix 和平台容器里的 git（GitRunner.exec）；
//   文件操作另加一层核对：写只许落在 worktree 里，路径上的符号链接不许把写引到 worktree 外面。
// - 删 worktree 目录只许删 `clients/<实例编号>/worktrees/` 下面的、并且确实是这个项目的 worktree。
// - index.lock 按 D-174 在服务器上判断（证据在 GitRunner.locks 里），时间用服务器的时钟。
import { lstat, readdir, readFile, realpath, rm, unlink } from "node:fs/promises";
import { posix } from "node:path";
import { Git } from "@opendots/server/git/git";
import { indexLockPathOf, stampOf } from "@opendots/server/git/locks";
import { parseWorktreeListZ } from "@opendots/server/git/worktree-list";
import type { Host, HostFs } from "@opendots/server/host/api";
import { nodeHostFs } from "@opendots/server/host/local";
import { copyIgnoredFiles } from "@opendots/server/workspace/copy";
import type { InstanceLayout } from "../proc/layout.ts";
import { isInside } from "../proc/layout.ts";
import { type Handler, type HandlerContext, OpError } from "../protocol/rpc.ts";
import {
  FS_ERROR,
  isCanonicalPosixPath,
  type Op,
  RPC_ERROR,
  WS_ERROR,
  wsCopyIgnoredParamsSchema,
  wsRemoveWorktreeDirParamsSchema,
  wsUnlockIndexParamsSchema,
  type WsUnlockIndexResult,
} from "../protocol/schema.ts";
import { type GitRunner, SERVER_LOCK_HOST } from "./git.ts";

export interface WsOpsOptions {
  layout: InstanceLayout;
  git: GitRunner;
  log: (line: string) => void;
  /** 这次助手起来的时刻（服务器的时钟，毫秒）：stale 模式只认早于它的锁。 */
  startedAtMs: number;
  /** 这次助手起来时确认了上一个助手的平台 git 都已结束（清完平台容器；进程组方式确认不了，为 false）。 */
  platformClean: () => Promise<boolean>;
}

const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** p 是 dir 本身或在它下面（都是规范化的绝对路径）。 */
const within = (dir: string, p: string): boolean => p === dir || p.startsWith(`${dir}/`);

export class WsOps {
  private readonly o: WsOpsOptions;

  constructor(o: WsOpsOptions) {
    this.o = o;
  }

  handlers(): Partial<Record<Op, Handler>> {
    return {
      "ws.copyIgnored": async (raw, ctx) => {
        const p = wsCopyIgnoredParamsSchema.parse(raw);
        const wt = await this.worktreeDir(p.worktreePath);
        const git = new Git({ host: this.host(p.env, ctx, wt), binary: p.binary });
        try {
          return await copyIgnoredFiles(git, p.projectRoot, wt, p.patterns);
        } catch (e) {
          throw e instanceof OpError ? e : new OpError(RPC_ERROR.failed, errText(e));
        }
      },
      "ws.removeWorktreeDir": async (raw, ctx) => {
        const p = wsRemoveWorktreeDirParamsSchema.parse(raw);
        return { removed: await this.removeWorktreeDir(p.binary, p.env, p.projectRoot, p.path, ctx) };
      },
      "ws.unlockIndex": async (raw) => {
        const p = wsUnlockIndexParamsSchema.parse(raw);
        return p.mode === "owned" ? this.unlockOwned(p.path) : this.unlockStale(p.path);
      },
    };
  }

  /** worktree 目录：在 `worktrees/` 下面（不含它本身），realpath 后不变（路径上没有符号链接）。 */
  private async worktreeDir(p: string): Promise<string> {
    const root = this.o.layout.worktreesDir;
    if (!isInside(root, p)) throw new OpError(WS_ERROR.outsideWorktrees, `worktree 只许在 ${root} 下面：${p}`);
    const real = await realpath(p).catch((e: unknown) => {
      if (errno(e) === "ENOENT") throw new OpError(FS_ERROR.notFound, `不存在：${p}`);
      throw new OpError(RPC_ERROR.failed, errText(e));
    });
    const realRoot = await realpath(root);
    if (real !== posix.join(realRoot, posix.relative(root, p))) throw new OpError(FS_ERROR.notDirectory, `路径上有符号链接：${p}`);
    return p;
  }

  /**
   * 复用 server 包代码用的 Host：服务器自己的文件操作和 path.posix，git 在平台容器里跑。
   * 写（mkdirp、copy）只许落在 writeRoot 里，目标的上一级 realpath 后也得在里面，目标本身不许是符号链接。
   */
  private host(env: Record<string, string>, ctx: HandlerContext, writeRoot: string): Host {
    const L = this.o.layout;
    const guard = async (p: string, allowRoot: boolean): Promise<void> => {
      if (allowRoot && p === writeRoot) return;
      if (!isInside(writeRoot, p)) throw new OpError(WS_ERROR.escapes, `只许写在 ${writeRoot} 里面：${p}`);
      const realRoot = await realpath(writeRoot);
      // 最近的已有的上一级：realpath 后还在 worktree 里
      let cur = posix.dirname(p);
      for (;;) {
        const r = await realpath(cur).catch((e: unknown) => (errno(e) === "ENOENT" ? null : Promise.reject(e)));
        if (r !== null) {
          if (!within(realRoot, r)) throw new OpError(WS_ERROR.escapes, `${p} 经过符号链接跳出了 ${writeRoot}`);
          break;
        }
        if (cur === writeRoot || cur === "/") break;
        cur = posix.dirname(cur);
      }
      const st = await lstat(p).catch(() => null);
      if (st?.isSymbolicLink()) throw new OpError(WS_ERROR.escapes, `${p} 是符号链接，不往里写`);
    };
    const fs: HostFs = {
      ...nodeHostFs,
      mkdirp: async (dir) => {
        await guard(dir, true);
        await nodeHostFs.mkdirp(dir);
        await guard(dir, true);
      },
      copy: async (src, dst) => {
        await guard(dst, false);
        await nodeHostFs.copy(src, dst);
      },
      removeManaged: () => Promise.reject(new OpError(RPC_ERROR.failed, "ws.copyIgnored 不删东西")),
      writeManaged: () => Promise.reject(new OpError(RPC_ERROR.failed, "ws.copyIgnored 不写别的文件")),
      unlink: () => Promise.reject(new OpError(RPC_ERROR.failed, "ws.copyIgnored 不删东西")),
    };
    return {
      kind: "local",
      machineId: null,
      platform: "linux",
      pathApi: posix,
      exec: this.o.git.exec(ctx.signal),
      fs,
      env,
      dirs: { tmp: posix.join(L.instanceDir, "tmp"), worktrees: L.worktreesDir, emptyHooks: L.emptyHooksDir, neutralCwd: () => L.instanceDir },
      worktree: null,
    };
  }

  /** 6.2：只许删 `worktrees/` 下面的、确实是这个项目的 worktree（或者空目录）。不在了返回 false。 */
  private async removeWorktreeDir(binary: string, env: Record<string, string>, projectRoot: string, p: string, ctx: HandlerContext): Promise<boolean> {
    const root = this.o.layout.worktreesDir;
    if (!isInside(root, p)) throw new OpError(WS_ERROR.outsideWorktrees, `只许删 ${root} 下面的：${p}`);
    // 上一级没有符号链接（rm 不跟随 p 本身的链接）
    const parent = posix.dirname(p);
    const realParent = await realpath(parent).catch((e: unknown) => (errno(e) === "ENOENT" ? null : Promise.reject(e)));
    if (realParent === null) return false;
    if (realParent !== posix.join(await realpath(root), posix.relative(root, parent))) throw new OpError(FS_ERROR.notDirectory, `路径上有符号链接：${p}`);
    const st = await lstat(p).catch(() => null);
    if (st === null) return false;
    if (st.isSymbolicLink()) {
      await unlink(p);
      return true;
    }
    if (!st.isDirectory()) throw new OpError(FS_ERROR.notDirectory, `${p} 不是目录`);
    if (!(await this.belongsTo(binary, env, projectRoot, p, ctx))) {
      throw new OpError(WS_ERROR.notProjectWorktree, `${p} 证明不了是 ${projectRoot} 的 worktree，不删`);
    }
    try {
      await rm(p, { recursive: true, force: true });
    } catch (e) {
      throw new OpError(RPC_ERROR.failed, errText(e));
    }
    return true;
  }

  /** `git worktree list` 里有它，或者 `.git` 文件指回这个项目的 `worktrees/`，或者它是空目录。 */
  private async belongsTo(binary: string, env: Record<string, string>, projectRoot: string, p: string, ctx: HandlerContext): Promise<boolean> {
    if ((await readdir(p).catch(() => null))?.length === 0) return true;
    const repo = new Git({ host: this.host(env, ctx, p), binary }).repo(projectRoot);
    const real = (x: string) => realpath(x).catch(() => posix.resolve(x));
    const me = await real(p);
    const listed = await repo
      .out(["worktree", "list", "--porcelain", "-z"])
      .then((out) => parseWorktreeListZ(out))
      .catch(() => []);
    for (const e of listed) if ((await real(e.path)) === me) return true;
    const common = await repo
      .out(["rev-parse", "--git-common-dir"])
      .then((c) => real(posix.resolve(projectRoot, c)))
      .catch(() => null);
    if (common === null) return false;
    const dotGit = await readFile(posix.join(p, ".git"), "utf8").catch(() => null);
    const m = dotGit === null ? null : /^gitdir:\s*(.+?)\s*$/m.exec(dotGit);
    if (!m?.[1]) return false;
    const gd = await real(posix.resolve(p, m[1]));
    return posix.dirname(gd) === posix.join(common, "worktrees");
  }

  /** 运行中（6.3）：锁是这个助手跑的写索引的 git 被杀后留下的那个、这个目录里没有别的平台 git 在跑，才删。 */
  private async unlockOwned(dir: string): Promise<WsUnlockIndexResult> {
    const tracker = this.o.git.locks;
    const lock = await indexLockPathOf(SERVER_LOCK_HOST, dir).catch(() => null);
    const stamp = lock ? await stampOf(SERVER_LOCK_HOST.fs, lock) : null;
    if (!lock || !stamp) {
      tracker.clear(dir);
      return { found: [], removed: [], kept: null };
    }
    if (tracker.busy(dir)) return { found: [lock], removed: [], kept: "这个目录里还有平台的 git 在跑" };
    if (!tracker.owns(dir, lock, stamp)) return { found: [lock], removed: [], kept: "不能证明是平台被结束的 git 留下的" };
    await this.unlinkLock(lock);
    tracker.clear(dir);
    return { found: [lock], removed: [lock], kept: null };
  }

  /** 重连、清理确认之后（6.4）：只碰 worktrees 下面的；上一个助手的平台 git 确认都已结束、锁早于这次助手起来，才删。 */
  private async unlockStale(dir: string): Promise<WsUnlockIndexResult> {
    const root = this.o.layout.worktreesDir;
    if (!isInside(root, dir)) throw new OpError(WS_ERROR.outsideWorktrees, `只处理 ${root} 下面的：${dir}`);
    const lock = await indexLockPathOf(SERVER_LOCK_HOST, dir).catch(() => null);
    const stamp = lock ? await stampOf(SERVER_LOCK_HOST.fs, lock) : null;
    if (!lock || !stamp) return { found: [], removed: [], kept: null };
    const kept = (why: string): WsUnlockIndexResult => ({ found: [lock], removed: [], kept: why });
    if (!(await this.o.platformClean())) return kept("没能确认上一次连接时平台的 git 都已结束");
    if (this.o.git.locks.busy(dir)) return kept("这个目录里还有平台的 git 在跑");
    if (Math.floor(stamp.mtimeMs) >= this.o.startedAtMs) return kept("锁文件是这次连上之后才出现的");
    await this.unlinkLock(lock);
    this.o.git.locks.clear(dir);
    return { found: [lock], removed: [lock], kept: null };
  }

  private async unlinkLock(lock: string): Promise<void> {
    if (!isCanonicalPosixPath(lock) || posix.basename(lock) !== "index.lock") throw new OpError(RPC_ERROR.failed, `不是 index.lock：${lock}`);
    await unlink(lock).catch((e: unknown) => {
      if (errno(e) !== "ENOENT") throw new OpError(RPC_ERROR.failed, errText(e));
    });
  }
}
