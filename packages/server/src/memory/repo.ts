// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆仓库的 git 提交（m3-spec 3.3、3.4、3.7，D-113）。每个 Dot 一个 isomorphic-git 仓库，用户档案单独一个。
// 以事件为准（3.1）：文件和提交都是按 MemoryWrite 写出的投影，盘上直接改的不读回。
// 只用 isomorphic-git 的 init、add、remove、commit、resolveRef、readCommit（log 只在测试里用），文件系统传 node:fs；
// 不用它的网络功能（不 import isomorphic-git/http/*）。传给它的 filepath 都是仓库内的 POSIX 写法。
// 一个仓库同一时间只有一个写入：动作按排队键 memory:<scope> 串行，进程里再加一把按 scope 的锁兜底（清除泄露的重建也拿它）。
import fs from "node:fs";
import { join } from "node:path";
import { add, commit, init, readCommit, remove, resolveRef } from "isomorphic-git";
import { PROFILE_SCOPE, type MemoryWrite } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import { RepoFold, commitMessage, entryText, gitTimestamp, indexText, parseTrailers, profileText } from "./format.ts";
import { DOT_ID_RE, INDEX_FILE, PROFILE_FILE, entryFile, isMemoryScope, repoDir } from "./paths.ts";

/** 动作结果（contracts 的 EffectResults["memory.commit"]）。 */
export interface RepoCommitResult {
  committedRev: number;
  headOid: string | null;
}

export interface MemoryRepoWriterDeps {
  /** Paths.memoryDir。 */
  memoryDir: string;
  /** 读 MemoryWrite（读模型）。 */
  store: Pick<StateView, "find">;
}

const AUTHOR = { name: "OpenDots", email: "opendots@localhost" } as const;

/** 清除泄露还没重建完的仓库，记在记忆目录下的这个文件里（3.7）。 */
export const PURGE_PENDING_FILE = "purge-pending.json";

/** 环境问题（磁盘满、没权限、文件被占用、只读）：重建也没用，照常抛出让执行器重试。 */
const ENVIRONMENT_CODES = new Set(["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EBUSY", "EMFILE", "ENFILE", "EIO", "EAGAIN"]);

function isEnvironmentError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && ENVIRONMENT_CODES.has(code);
}

/** 按 scope 排队的锁：同一个 scope 的任务一个接一个跑，不同 scope 互不影响。 */
class KeyedLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => {},
      () => {},
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

type HeadState = { rev: number; writeId: string; oid: string } | "broken";

export class MemoryRepoWriter {
  readonly memoryDir: string;
  private readonly store: Pick<StateView, "find">;
  private readonly lock = new KeyedLock();

  constructor(deps: MemoryRepoWriterDeps) {
    this.memoryDir = deps.memoryDir;
    this.store = deps.store;
  }

  /** 仓库目录（编号不对时抛 MemoryPathError，不拼路径）。 */
  dirOf(scope: string): string {
    return repoDir(this.memoryDir, scope);
  }

  /**
   * memory.commit（3.3）：把 git 里还没有的写入按 rev 从小到大逐条提交。
   * 1. 仓库不存在或坏了：重建。
   * 2. 读 HEAD 提交说明里的 OpenDots-Rev（不信 MemoryRepo.committedRev：动作结果回来之前崩溃时它会落后）。
   * 3. 取 rev 更大的写入，逐条写文件、重写 index.md、add/remove、提交。工作区的半截改动整份覆盖。
   * 4. 返回 { committedRev, headOid }。出错抛出，执行器按默认策略重试。
   */
  async commit(scope: string): Promise<RepoCommitResult> {
    const dir = this.dirOf(scope);
    return this.lock.run(scope, async () => {
      const writes = this.writesOf(scope);
      // 清除泄露还没把这个仓库重建完（中途失败或者进程退出）：git 历史里可能还有泄露值，不能接着往上提交（3.7）。
      if (this.purgePending().includes(scope)) return this.rebuildAndClear(scope, dir, writes);
      const head = await this.headState(dir);
      if (head === "broken") return this.rebuildLocked(scope, dir, writes);
      // HEAD 必须是读模型里同一个版本的那次写入，不然（数据库换过、仓库是别的东西）整个重建。
      const same = writes.find((x) => x.rev === head.rev);
      if (!same || same.id !== head.writeId) return this.rebuildLocked(scope, dir, writes);
      try {
        return await this.appendLocked(scope, dir, writes, head);
      } catch (e) {
        // 磁盘满、没权限这类环境问题照常抛出，执行器按默认策略重试（3.3 第 5 步）。
        // 其余的（.git/index 写到一半被截断、对象坏了，isomorphic-git 报 InternalError 之类）重试多少次都一样：
        // 仓库能按 MemoryWrite 整个重新生成，当它坏了，重建一次（3.3 第 1 步）。重建也失败就抛出。
        if (isEnvironmentError(e)) throw e;
        return this.rebuildLocked(scope, dir, writes);
      }
    });
  }

  /** memory.repo.rebuild（3.7）：删掉 .git 和工作区，按 MemoryWrite 从 rev 1 起重新提交。清除泄露也用它。 */
  async rebuild(scope: string): Promise<RepoCommitResult> {
    const dir = this.dirOf(scope);
    return this.lock.run(scope, () => this.rebuildAndClear(scope, dir, this.writesOf(scope)));
  }

  /**
   * 清除泄露要重建的仓库（3.7），在改写数据库的同一个事务里记下（secrets/purge.ts 的 PurgeTouched.persist）：
   * 记在记忆目录里的一个小文件，和已有的合在一起。重建成功一个划掉一个；中途失败或进程退出时还留着，
   * 再清除一次、这个仓库的下一次 memory.commit、或者下次启动（app.ts）都会先把它重建完。
   * 写不进去就抛出，改写数据库的事务随之回滚，清除整个失败（不会出现库改了、却没人记得要重建 git 的情况）。
   */
  markPurgePending(scopes: Iterable<string>): void {
    const all = new Set(this.purgePending());
    for (const s of scopes) if (isMemoryScope(s)) all.add(s);
    this.writePurgePending(all);
  }

  /**
   * 还没重建完的仓库。文件不在就是没有；文件读不出来（坏了）时，盘上所有仓库都算：宁可多重建。
   */
  purgePending(): string[] {
    const file = join(this.memoryDir, PURGE_PENDING_FILE);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    try {
      const v = JSON.parse(text) as { scopes?: unknown };
      if (Array.isArray(v.scopes) && v.scopes.every((x) => typeof x === "string")) return (v.scopes as string[]).filter(isMemoryScope).sort();
    } catch {
      // 落到下面
    }
    return this.repoDirsOnDisk();
  }

  private clearPurgePending(scope: string): void {
    const all = new Set(this.purgePending());
    if (!all.delete(scope)) return;
    this.writePurgePending(all);
  }

  /** 原子地写（先写临时文件、落盘，再改名）；一个都不剩时删掉文件。 */
  private writePurgePending(scopes: ReadonlySet<string>): void {
    const file = join(this.memoryDir, PURGE_PENDING_FILE);
    if (scopes.size === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(this.memoryDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify({ scopes: [...scopes].sort() })}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  /** 盘上所有仓库：memory/dots 下名字像 Dot 编号的目录，加上 memory/profile。 */
  private repoDirsOnDisk(): string[] {
    const out: string[] = [];
    const dots = join(this.memoryDir, "dots");
    if (fs.existsSync(dots)) {
      for (const e of fs.readdirSync(dots, { withFileTypes: true })) if (e.isDirectory() && DOT_ID_RE.test(e.name)) out.push(e.name);
    }
    if (fs.existsSync(join(this.memoryDir, "profile"))) out.push(PROFILE_SCOPE);
    return out.sort();
  }

  /** 整个重建，成功后从"清除泄露还没重建完"里划掉。 */
  private async rebuildAndClear(scope: string, dir: string, writes: readonly MemoryWrite[]): Promise<RepoCommitResult> {
    const r = await this.rebuildLocked(scope, dir, writes);
    this.clearPurgePending(scope);
    return r;
  }

  /** 在 HEAD（版本 head.rev）上接着提交更新的写入。 */
  private async appendLocked(scope: string, dir: string, writes: readonly MemoryWrite[], head: { rev: number; oid: string }): Promise<RepoCommitResult> {
    const fold = new RepoFold();
    for (const w of writes) if (w.rev <= head.rev) fold.apply(w);
    let oid: string = head.oid;
    let rev = head.rev;
    const cache = {};
    for (const w of writes) {
      if (w.rev <= head.rev) continue;
      oid = await this.commitOne(scope, dir, fold, w, cache);
      rev = w.rev;
    }
    return { committedRev: rev, headOid: oid };
  }

  /**
   * 数据目录里有、读模型里没有的仓库目录（8.8 第 1 条：不动，只记日志）。
   * 只看 memory/dots 下面的目录名；名字不像 Dot 编号的也列出来。
   */
  orphanDirs(knownScopes: ReadonlySet<string>): string[] {
    const dots = join(this.memoryDir, "dots");
    if (!fs.existsSync(dots)) return [];
    return fs
      .readdirSync(dots, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !(DOT_ID_RE.test(e.name) && knownScopes.has(e.name)))
      .map((e) => e.name)
      .sort();
  }

  private writesOf(scope: string): MemoryWrite[] {
    const writes = this.store.find("memoryWrites", { scope }, { orderBy: "rev" });
    // 先核对所有记忆编号再动盘（3.2）：编号不对的一条都不写。
    for (const w of writes) if (w.op !== "profile") entryFile(w.memoryId ?? "");
    return writes;
  }

  private async rebuildLocked(scope: string, dir: string, writes: readonly MemoryWrite[]): Promise<RepoCommitResult> {
    // dir 是按核对过的编号拼出来的固定位置（memory/dots/<Dot 编号> 或 memory/profile）。
    fs.rmSync(dir, { recursive: true, force: true });
    if (writes.length === 0) return { committedRev: 0, headOid: null };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    await init({ fs, dir, defaultBranch: "main" });
    const fold = new RepoFold();
    const cache = {};
    let oid: string | null = null;
    let rev = 0;
    for (const w of writes) {
      oid = await this.commitOne(scope, dir, fold, w, cache);
      rev = w.rev;
    }
    return { committedRev: rev, headOid: oid };
  }

  /** 读 HEAD 的提交和它的 OpenDots-Rev。目录、.git 不在，还没有提交，读不出来，提交说明里没有尾注的，都算坏了。 */
  private async headState(dir: string): Promise<HeadState> {
    if (!fs.existsSync(join(dir, ".git", "HEAD"))) return "broken";
    let oid: string;
    try {
      oid = await resolveRef({ fs, dir, ref: "HEAD" });
    } catch {
      // 读不出来，或者刚 init、还没有提交（重建时在第一次提交之前崩溃）：一个提交都没有，暂存区里却可能有上次的东西，
      // 从第 1 版接着提交会把它们带进去，所以一样整个重建（反正要从第 1 版提交）。
      return "broken";
    }
    try {
      const c = await readCommit({ fs, dir, oid });
      const t = parseTrailers(c.commit.message);
      return t ? { rev: t.rev, writeId: t.writeId, oid } : "broken";
    } catch {
      return "broken";
    }
  }

  /** 套用一次写入：写（或删）文件、重写 index.md、暂存、提交。返回新的提交。 */
  private async commitOne(scope: string, dir: string, fold: RepoFold, w: MemoryWrite, cache: object): Promise<string> {
    const before = w.memoryId ? fold.memories.get(w.memoryId) : undefined;
    const m = fold.apply(w);
    if (scope === PROFILE_SCOPE || w.op === "profile") {
      fs.writeFileSync(join(dir, PROFILE_FILE), profileText(fold.profile));
      await add({ fs, dir, filepath: PROFILE_FILE, cache });
    } else {
      const file = entryFile(w.memoryId ?? "");
      const abs = join(dir, ...file.split("/"));
      fs.writeFileSync(join(dir, INDEX_FILE), indexText(fold));
      if (m && m.status === "live") {
        fs.mkdirSync(join(dir, "entries"), { recursive: true, mode: 0o700 });
        fs.writeFileSync(abs, entryText(m));
        // 两个文件一次暂存：暂存区（.git/index）只读写一遍
        await add({ fs, dir, filepath: [file, INDEX_FILE], cache });
      } else {
        fs.rmSync(abs, { force: true });
        await remove({ fs, dir, filepath: file, cache });
        await add({ fs, dir, filepath: INDEX_FILE, cache });
      }
    }
    const who = { ...AUTHOR, timestamp: gitTimestamp(w.at), timezoneOffset: 0 };
    const title = m?.content.title ?? before?.content.title ?? null;
    return commit({ fs, dir, message: commitMessage(w, title), author: who, committer: who, cache });
  }
}

/** 记忆目录可写（m3-spec 8.8 第 3 条）：写一个临时文件再删掉。不可写时返回一句说明。 */
export function memoryDirProblem(memoryDir: string): string | null {
  const probe = join(memoryDir, `.write-check-${process.pid}`);
  try {
    fs.mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
    return null;
  } catch (e) {
    return `记忆目录 ${memoryDir} 不可写：${(e as Error).message}`;
  }
}
