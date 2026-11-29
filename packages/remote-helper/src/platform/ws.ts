// SPDX-License-Identifier: GPL-3.0-or-later
// worktree 的几个操作（m7-spec 3.6 `ws.copyIgnored`、`ws.removeWorktreeDir`、`ws.unlockIndex`，6.2–6.4）：在服务器上做，不经本机。
// - 复制被忽略的文件复用 server 包的 S/workspace/copy.ts，配服务器自己的文件操作、path.posix 和平台容器里的 git（GitRunner.exec）；
//   文件操作另加一层核对：写只许落在 worktree 里，路径上的符号链接不许把写引到 worktree 外面。
// - 删 worktree 目录只许删 `clients/<实例编号>/worktrees/` 下面的、并且确实是这个项目的 worktree。
// - index.lock 按 D-174 在服务器上判断（证据在 GitRunner.locks 里），时间用服务器的时钟。
// Dot 读服务器上的文件（m7-spec 第 7 节，D1）：`ws.read`、`ws.docDiff`、`ws.probeProject`。
// 读文件直接复用 server 包的 S/workspace/read.ts（3.5"读文件复用 S/workspace/read.ts"），和本机一样：
// - 路径在工作区里面（realpath 后核对），`.git` 下面的拒绝；
// - 读文档 O_NOFOLLOW，读前读后核对 dev、ino，`nlink > 1` 的拒绝，有大小上限（7.2）。
// git 用 server 包的 Git，exec 换成助手自己在平台容器里跑探测到的 git（GitRunner.capture），输出收进内存。
// 一次回复 ≤ 1 MiB：超了截断，标"截断了"（doc_diff 的下一页偏移跟着改，偏移按码点数）。
// 本机回来还会按本机的规则复查一遍（7.3），这里的检查不是唯一的一道。
import { Buffer } from "node:buffer";
import { lstat, readdir, readFile, realpath, rm, stat, unlink } from "node:fs/promises";
import { posix } from "node:path";
import { Git, GitError } from "@opendots/server/git/git";
import { indexLockPathOf, stampOf } from "@opendots/server/git/locks";
import { parseWorktreeListZ } from "@opendots/server/git/worktree-list";
import type { Host, HostFs } from "@opendots/server/host/api";
import { createLocalHost, nodeHostFs } from "@opendots/server/host/local";
import { copyIgnoredFiles } from "@opendots/server/workspace/copy";
import { docDiff, type ReadResult, workspaceRead } from "@opendots/server/workspace/read";
import type { InstanceLayout } from "../proc/layout.ts";
import { isInside } from "../proc/layout.ts";
import { type Handler, type HandlerContext, OpError } from "../protocol/rpc.ts";
import {
  FS_ERROR,
  isCanonicalPosixPath,
  type Op,
  RPC_ERROR,
  WS_ERROR,
  WS_READ_MAX_TEXT_JSON_BYTES,
  wsCopyIgnoredParamsSchema,
  type WsDocDiffParams,
  type WsProbeProjectResult,
  type WsReadParams,
  type WsReadResult,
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
  /** 服务器上平台自己的环境（ws.read 等的平台 git 只从里面挑白名单变量，minimalGitEnv）。默认助手自己的 process.env。 */
  env?: Readonly<Record<string, string | undefined>>;
}

const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** p 是 dir 本身或在它下面（都是规范化的绝对路径）。 */
const within = (dir: string, p: string): boolean => p === dir || p.startsWith(`${dir}/`);

/** 一个字符 JSON 转义以后的 UTF-8 字节数。 */
function jsonBytes(ch: string): number {
  return Buffer.byteLength(JSON.stringify(ch), "utf8") - 2;
}

/**
 * 按 JSON 转义以后的字节数截断（7.2"一次回复 ≤ 1 MiB"），按码点截，不切开一个字符。
 * 没超返回 kept=null；超了返回留下的码点数。
 */
export function capReplyText(text: string, maxJsonBytes = WS_READ_MAX_TEXT_JSON_BYTES): { text: string; kept: number | null } {
  if (Buffer.byteLength(JSON.stringify(text), "utf8") - 2 <= maxJsonBytes) return { text, kept: null };
  let bytes = 0;
  let kept = 0;
  let out = "";
  for (const ch of text) {
    const b = jsonBytes(ch);
    if (bytes + b > maxJsonBytes) break;
    bytes += b;
    kept++;
    out += ch;
  }
  return { text: out, kept };
}

/** S/workspace/read.ts 的结果 → 协议里的结果（超了 1 MiB 截断）。offset 是 doc_diff 这一页的起点（码点）。 */
export function toWsResult(r: ReadResult, offset: number | null): WsReadResult {
  if (r.kind === "error") return { kind: "error", code: r.code, message: r.message.slice(0, 4096) };
  const c = capReplyText(r.text);
  const docPath = r.docPath ?? null;
  if (c.kept === null) return { kind: "ok", text: r.text, truncated: r.truncated, nextOffset: r.nextOffset, docPath };
  // 截断了：doc_diff 的下一页从截断的地方接着读；别的操作只标截断了
  return { kind: "ok", text: c.text, truncated: true, nextOffset: offset === null ? null : offset + c.kept, docPath };
}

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
      // D1（第 7 节）：Dot 读服务器上的文件
      "ws.read": async (raw, ctx) => {
        const p = raw as WsReadParams;
        const git = this.readGit(p.git, ctx);
        const r = await workspaceRead({ git, workspacePath: p.workspacePath, docRules: p.docRules, params: p.params });
        return toWsResult(r, null);
      },
      "ws.docDiff": async (raw, ctx) => {
        const p = raw as WsDocDiffParams;
        const git = this.readGit(p.git, ctx);
        const r = await docDiff({ git, workspacePath: p.workspacePath, startCommit: p.startCommit, path: p.path, docRules: p.docRules, offset: p.offset });
        return toWsResult(r, p.offset);
      },
      "ws.probeProject": async (raw, ctx) => {
        const p = raw as { git: string; path: string };
        return this.probeProject(this.readGit(p.git, ctx), p.path);
      },
    };
  }

  /** 读文件用的 Git：exec 是助手自己跑的平台 git（只认探测到的 git，3.6），本机取消了就杀掉。 */
  private readGit(binary: string, ctx: HandlerContext): Git {
    const L = this.o.layout;
    const local = createLocalHost({
      exec: this.o.git.capture(ctx.signal),
      env: this.o.env ?? process.env,
      tmpDir: posix.join(L.instanceDir, "tmp"),
      worktreesDir: L.worktreesDir,
      emptyHooksDir: L.emptyHooksDir,
    });
    // 和目录无关的命令（git version）在实例目录里跑，不用助手的当前目录
    const host = { ...local, dirs: { ...local.dirs, neutralCwd: () => L.instanceDir } };
    return new Git({ host, binary });
  }

  /** 登记项目前（2.4）：realpath、是不是目录、是不是 git 仓库、当前分支、git 版本。 */
  private async probeProject(git: Git, path: string): Promise<WsProbeProjectResult> {
    const gitVersion = await git.version().then(
      (v) => v.raw.slice(0, 200),
      (e: unknown) => {
        if (e instanceof GitError) return null;
        throw e;
      },
    );
    const real = await realpath(path).catch(() => null);
    if (real === null || !isCanonicalPosixPath(real)) return { realPath: null, isDir: false, isGitRepo: false, defaultBranch: null, gitVersion };
    const st = await stat(real).catch(() => null);
    if (!st?.isDirectory()) return { realPath: real, isDir: false, isGitRepo: false, defaultBranch: null, gitVersion };
    const repo = git.repo(real);
    // GIT_CEILING_DIRECTORIES 是上一级（minimalGitEnv）：只认这个目录本身是仓库，不往上找
    const top = await repo.out(["rev-parse", "--show-toplevel"]).catch((e: unknown) => {
      if (e instanceof GitError) return "";
      throw e;
    });
    if (!top) return { realPath: real, isDir: true, isGitRepo: false, defaultBranch: null, gitVersion };
    const branch = await repo.out(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch((e: unknown) => {
      if (e instanceof GitError) return "";
      throw e;
    });
    const defaultBranch = branch && !/[\0\r\n]/.test(branch) && branch.length <= 256 ? branch : null;
    return { realPath: real, isDir: true, isGitRepo: true, defaultBranch, gitVersion };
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
