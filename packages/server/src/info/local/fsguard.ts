// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取的路径解析和打开（m2-spec 4.3 第 3 条"路径检查"第 2–5 步、"拒绝读取"）。
// 只用只读的调用：lstat、readlink、realpath、readdir、只读 open、fstat。
//
// 解析：先在字符串上检查（paths.ts），再从根目录往下逐段 lstat。遇到符号链接先 readlink，在字符串上检查目标
// （UNC、设备名等，Windows 上不让 realpath 去连 SMB），目标不在任何根目录下就直接拒绝、不跟过去；
// 在的话从目标所在的根目录接着解析。解析完再 realpath 一次，结果必须还在根目录下，名字检查也对 realpath 的结果再做一遍
// （Windows 的 8.3 短名 `CREDEN~1` 经 realpath.native 变回长名）。
// 打开：lstat 是普通文件、nlink 为 1 → 只读 + O_NONBLOCK + O_NOFOLLOW 打开 → fstat 还是普通文件、dev/ino 和 lstat 一致
// → Linux 上再读 /proc/self/fd/N 核对路径。FIFO、套接字、设备在 lstat 时就挡掉，不会去 open；
// 万一检查和打开之间被换成 FIFO，O_NONBLOCK 让 open 立即返回，fstat 再挡掉，不会占着 libuv 的线程池。
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, readlink, realpath, type FileHandle } from "node:fs/promises";
import { deniedSegment, innermostRoot, isWithin, pathApi, pathStringProblem, relPosix, type PathApi } from "./paths.ts";
import type { ScopeFilter } from "./scope.ts";

export interface LocalRoot {
  /** 登记时存的路径。 */
  path: string;
  /** realpath 之后的。 */
  real: string;
  /** 根目录本身在数据目录里（本任务的 worktree）：数据目录的拒绝对它下面不生效。 */
  inDataDir: boolean;
}

export interface Located {
  root: number;
  abs: string;
  /** 相对根目录，用 / 分隔；根目录本身是空串。 */
  rel: string;
}

export class PathDenied extends Error {
  override readonly name = "PathDenied";
}

/** 平台不支持的打开标志取 0（Windows 没有 O_NONBLOCK、O_NOFOLLOW，见 docNotes）。 */
const O_NONBLOCK = (constants as Record<string, number | undefined>).O_NONBLOCK ?? 0;
const O_NOFOLLOW = (constants as Record<string, number | undefined>).O_NOFOLLOW ?? 0;
const O_DIRECTORY = (constants as Record<string, number | undefined>).O_DIRECTORY ?? 0;
/** 检查和打开之间被换成终端设备（经上级目录的符号链接）时，不让它变成平台进程的控制终端。 */
const O_NOCTTY = (constants as Record<string, number | undefined>).O_NOCTTY ?? 0;
const MAX_LINK_HOPS = 40;

/**
 * 拒绝读取用的"在不在下面"：macOS 的文件系统默认不区分大小写，`~/.OPENDOTS/...` 打开的就是数据目录，
 * realpath 万一不把大小写规范回来，按原样比对就漏了，所以 macOS 上拒绝读取的比对不区分大小写（多拒不少拒）。
 * Windows 的 isWithin 本来就不区分。放行用的根目录判断不放宽，照旧用 isWithin。
 */
function deniedWithin(parent: string, child: string, platform: NodeJS.Platform): boolean {
  return platform === "darwin" ? isWithin(parent.toLowerCase(), child.toLowerCase(), platform) : isWithin(parent, child, platform);
}

export function kindOf(st: Stats): string {
  if (st.isFile()) return "文件";
  if (st.isDirectory()) return "目录";
  if (st.isSymbolicLink()) return "符号链接";
  if (st.isFIFO()) return "命名管道";
  if (st.isSocket()) return "套接字";
  if (st.isCharacterDevice() || st.isBlockDevice()) return "设备文件";
  return "特殊文件";
}

export interface LocalGuardInit {
  roots: readonly string[];
  dataDir: string;
  /** 拒绝读取的路径（文件或目录，本身和下面都不读）。 */
  denyPaths: readonly string[];
  platform: NodeJS.Platform;
  scope: ScopeFilter;
  /** 根目录是选定的工作区（专业 Dot）：只有这时根目录才可以在数据目录下面（worktree 就在那里）。 */
  workspaceRoots: boolean;
}

export class LocalGuard {
  readonly roots: LocalRoot[];
  readonly platform: NodeJS.Platform;
  readonly scope: ScopeFilter;
  private readonly api: PathApi;
  private readonly denyPaths: string[];
  private readonly dataDirs: string[];

  private constructor(roots: LocalRoot[], denyPaths: string[], dataDirs: string[], platform: NodeJS.Platform, scope: ScopeFilter) {
    this.roots = roots;
    this.denyPaths = denyPaths;
    this.dataDirs = dataDirs;
    this.platform = platform;
    this.scope = scope;
    this.api = pathApi(platform);
  }

  /** 解析根目录（realpath）；根目录不在、不是目录时抛错（运行器按失败处理）。拒绝读取的路径和数据目录同时记下原样和 realpath 两种写法。 */
  static async create(init: LocalGuardInit): Promise<LocalGuard> {
    const api = pathApi(init.platform);
    const both = async (p: string): Promise<string[]> => {
      const r = api.resolve(p);
      const real = await realpath(r).catch(() => null);
      return real && real !== r ? [r, real] : [r];
    };
    const denyPaths = (await Promise.all(init.denyPaths.filter((p) => api.isAbsolute(p)).map(both))).flat();
    const dataDirs = await both(init.dataDir);
    const roots: LocalRoot[] = [];
    for (const r of init.roots) {
      const bad = pathStringProblem(r, init.platform);
      if (bad) throw new PathDenied(`根目录 ${r} 不能读：${bad}`);
      let real: string;
      try {
        real = await realpath(api.resolve(r));
      } catch {
        throw new PathDenied(`根目录 ${r} 不存在了`);
      }
      const st = await lstat(real);
      if (!st.isDirectory()) throw new PathDenied(`根目录 ${r} 不是目录`);
      // 只有工作区（专业 Dot 选定的 worktree）可以在数据目录里，而且必须在它下面、不能就是数据目录本身。
      const under = (p: string) => dataDirs.some((d) => deniedWithin(d, p, init.platform));
      const strictlyUnder = (p: string) => dataDirs.some((d) => deniedWithin(d, p, init.platform) && !deniedWithin(p, d, init.platform));
      const touches = under(real) || under(api.resolve(r));
      if (touches && !(init.workspaceRoots && strictlyUnder(real) && strictlyUnder(api.resolve(r)))) {
        throw new PathDenied(`根目录 ${r} 是 OpenDots 的数据目录，不读`);
      }
      roots.push({ path: api.resolve(r), real, inDataDir: touches });
    }
    return new LocalGuard(roots, denyPaths, dataDirs, init.platform, init.scope);
  }

  /** 第 1 步：纯字符串。相对路径按第一个根目录解析；绝对路径必须落在某个根目录下（原样或 realpath 的写法）。 */
  locate(input: string | undefined): Located {
    const raw = (input ?? "").trim();
    if (raw === "" || raw === ".") return { root: 0, abs: this.roots[0]!.real, rel: "" };
    const bad = pathStringProblem(raw, this.platform);
    if (bad) throw new PathDenied(bad);
    const api = this.api;
    if (api.isAbsolute(raw)) {
      const placed = this.place(api.resolve(raw));
      if (!placed) throw new PathDenied(`${raw} 不在可读的范围里`);
      return placed;
    }
    const rel = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    const segs = rel.split("/").filter((s) => s !== "" && s !== ".");
    // 相对路径里的 \ 统一当成分隔符：Linux、macOS 上 `..\..\x` 在第 1 步的字符串检查里是一整段名字，
    // 换成 / 之后才露出 ..，这里要再挡一次（不然会去 lstat 根目录以外的路径，从报错能看出外面的文件在不在）。
    if (segs.includes("..")) throw new PathDenied("路径里不能有 ..");
    return { root: 0, abs: segs.length === 0 ? this.roots[0]!.real : api.join(this.roots[0]!.real, ...segs), rel: segs.join("/") };
  }

  /** 绝对路径落在哪个根目录下（按 realpath 的写法），没有返回 -1。根目录套在一起时取最里面的那个（innermostRoot）。 */
  rootOf(abs: string): number {
    return innermostRoot(this.roots.map((r) => r.real), abs, this.platform);
  }

  /**
   * 绝对路径（realpath 的写法，或者登记时的写法）换成某个根目录下的 realpath 写法；不在任何根目录下返回 null。只在字符串上算。
   * 先按 realpath 的写法找，再按登记时的写法找；根目录套在一起时取最里面的那个（innermostRoot）。
   */
  place(abs: string): Located | null {
    for (const key of ["real", "path"] as const) {
      const i = innermostRoot(this.roots.map((r) => r[key]), abs, this.platform);
      if (i < 0) continue;
      const r = this.roots[i]!;
      const rel = relPosix(r[key], abs, this.platform);
      return { root: i, abs: rel === "" ? r.real : this.api.join(r.real, ...rel.split("/")), rel };
    }
    return null;
  }

  /** 拒绝读取的理由（名字、拒绝列表、数据目录），可以读返回 null。abs 必须在第 root 个根目录下。 */
  denyReason(root: number, abs: string): string | null {
    const r = this.roots[root];
    if (!r) return "不在可读的范围里";
    const rel = relPosix(r.real, abs, this.platform);
    const seg = deniedSegment(rel, this.platform);
    if (seg !== null) return `按名字拒绝读取（${seg}：可能有密钥或凭据）`;
    if (this.denyPaths.some((d) => deniedWithin(d, abs, this.platform))) return "在拒绝读取的列表里（凭据、主密钥、浏览器配置等）";
    if (!r.inDataDir && this.dataDirs.some((d) => deniedWithin(d, abs, this.platform))) return "是 OpenDots 的数据目录，不读";
    return null;
  }

  /** scope.paths 之外（4.2）。目录只要求"通往范围"，列目录时再按项过滤。 */
  outOfScope(root: number, abs: string, isDir: boolean): boolean {
    const r = this.roots[root];
    if (!r) return true;
    const rel = relPosix(r.real, abs, this.platform);
    return isDir ? this.scope.dir(root, rel) === "no" : !this.scope.covers(root, rel);
  }

  private check(root: number, abs: string, isDir: boolean): string | null {
    return this.denyReason(root, abs) ?? (this.outOfScope(root, abs, isDir) ? "不在这次任务限定的路径里" : null);
  }

  /** 给模型看的路径：只有一个根目录时写相对路径，几个根目录时写绝对路径（不然分不清是哪个根目录下的）。 */
  displayPath(root: number, rel: string): string {
    if (this.roots.length === 1) return rel === "" ? "." : rel;
    const r = this.roots[root]!;
    return rel === "" ? r.real : this.api.join(r.real, ...rel.split("/"));
  }

  /**
   * 第 2 步：从根目录往下逐段解析，符号链接单独检查（见文件头）。返回解析后的真实路径和它所在的根目录。
   * 请求的路径本身也先过一遍 denyReason（名字、拒绝列表），再对解析结果过一遍。
   */
  async resolve(input: string | undefined, opts: { isDir?: boolean } = {}): Promise<Located> {
    const loc = this.locate(input);
    const first = this.check(loc.root, loc.abs, opts.isDir ?? false);
    if (first) throw new PathDenied(`${input ?? "."}：${first}`);
    const resolved = await this.walk(loc.root, loc.rel);
    let real: string;
    try {
      real = await realpath(resolved);
    } catch {
      throw new PathDenied(`找不到 ${input}`);
    }
    const root = this.rootOf(real);
    if (root < 0) throw new PathDenied(`${input}：经符号链接指向可读范围以外`);
    const reason = this.check(root, real, opts.isDir ?? false);
    if (reason) throw new PathDenied(`${input}：${reason}`);
    return { root, abs: real, rel: relPosix(this.roots[root]!.real, real, this.platform) };
  }

  /** 逐段 lstat；符号链接 readlink 后先在字符串上检查、再看目标在不在根目录下，在的话接着走。 */
  private async walk(root: number, rel: string): Promise<string> {
    const api = this.api;
    let base = this.roots[root]!.real;
    let rest = rel === "" ? [] : rel.split("/");
    let hops = 0;
    let cur = base;
    while (rest.length > 0) {
      const seg = rest.shift()!;
      const next = api.join(cur, seg);
      let st: Stats;
      try {
        st = await lstat(next);
      } catch {
        throw new PathDenied(`找不到 ${this.displayPath(root, relPosix(base, next, this.platform))}`);
      }
      if (!st.isSymbolicLink()) {
        cur = next;
        continue;
      }
      if (++hops > MAX_LINK_HOPS) throw new PathDenied("符号链接太多层（可能绕成了环）");
      const placed = this.place(await this.linkTarget(next));
      if (!placed) throw new PathDenied(`${seg} 是符号链接，指向可读范围以外`);
      // 目标本身被拒（名字、拒绝列表、数据目录）就停下；scope.paths 留到最后对整个路径判断
      const why = this.denyReason(placed.root, placed.abs);
      if (why) throw new PathDenied(`${seg} 是符号链接，指向的位置不能读：${why}`);
      root = placed.root;
      base = this.roots[root]!.real;
      rest = [...(placed.rel === "" ? [] : placed.rel.split("/")), ...rest];
      cur = base;
    }
    return cur;
  }

  /** 读出符号链接的目标，在字符串上检查（不碰目标），返回规范化后的绝对路径。 */
  async linkTarget(link: string): Promise<string> {
    const t = await readlink(link);
    const bad = pathStringProblem(t, this.platform, { allowDotDot: true });
    if (bad) throw new PathDenied(`符号链接的目标不能读：${bad}`);
    // 目标里的 .. 在这里由 resolve 消掉，结果再按根目录判断
    return this.api.resolve(this.api.dirname(link), t);
  }

  /**
   * 第 5 步：列出一个已经检查过的目录（list_dir、grep 递归用）。expected 是检查时 lstat 的结果。
   * 不能直接 readdir(路径)：lstat 说是目录之后、readdir 之前，可写的 Agent 能把它换成指向外面（~/.ssh）的符号链接，
   * readdir 会跟过去，列出外面的名字和大小。
   * - Linux：只读 + O_DIRECTORY + O_NOFOLLOW 打开，fstat 核对 dev/ino，/proc/self/fd/N 核对路径，再经 /proc/self/fd/N 列出：
   *   列出的一定是打开的那个目录。
   * - 别的系统：列完再 lstat 一次，还是同一个目录才用（尽力而为，换过去又换回来挡不住）。
   * 最多取 max 个名字（一个目录有几百万项时不全读进内存），按名字排序后返回。
   */
  async readDir(absDir: string, expected: Stats, max: number): Promise<string[]> {
    const take = async (dirPath: string): Promise<string[]> => {
      const names: string[] = [];
      const dir = await opendir(dirPath, { bufferSize: 128 });
      for await (const e of dir) {
        names.push(e.name);
        if (names.length >= max) break; // break 时 for await 会关掉目录
      }
      return names.sort();
    };
    const same = (st: Stats) => st.isDirectory() && st.dev === expected.dev && st.ino === expected.ino;
    if (this.platform === "linux" && process.platform === "linux" && O_DIRECTORY !== 0) {
      const fh = await open(absDir, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
        throw new PathDenied(e.code === "ENOTDIR" || e.code === "ELOOP" ? "目录在检查之后变成了符号链接" : `打不开：${e.code ?? e.message}`);
      });
      try {
        if (!same(await fh.stat())) throw new PathDenied("目录在检查和打开之间被换掉了");
        const fdPath = `/proc/self/fd/${fh.fd}`;
        const via = await readlink(fdPath).catch(() => null);
        if (via === null) {
          // 没有 /proc（容器里没挂）：退回下面的做法
        } else {
          if (via !== absDir) throw new PathDenied("目录在检查和打开之间被换掉了");
          return await take(fdPath);
        }
      } finally {
        await fh.close().catch(() => {});
      }
    }
    const names = await take(absDir);
    const after = await lstat(absDir).catch(() => null);
    if (!after || !same(after)) throw new PathDenied("目录在列出时被换掉了");
    return names;
  }

  /**
   * 第 3、4 步：打开一个已经解析好的普通文件。不是普通文件、硬链接、检查和打开之间被换掉，都拒绝。
   * 返回的句柄由调用方关闭。
   */
  async openFile(real: string): Promise<{ fh: FileHandle; size: number }> {
    const st = await lstat(real).catch(() => null);
    if (!st) throw new PathDenied("找不到文件");
    if (st.isDirectory()) throw new PathDenied("这是目录，请用 list_dir");
    if (!st.isFile()) throw new PathDenied(`不是普通文件（${kindOf(st)}），不读`);
    if (st.nlink > 1) throw new PathDenied("是硬链接（同一个文件还有别的名字），不读：可能链接到范围以外的文件");
    const fh = await open(real, constants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_NOCTTY).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ELOOP") throw new PathDenied("文件在检查之后变成了符号链接");
      throw new PathDenied(`打不开：${e.code ?? e.message}`);
    });
    try {
      const fst = await fh.stat();
      if (!fst.isFile()) throw new PathDenied(`不是普通文件（${kindOf(fst)}），不读`);
      if (fst.dev !== st.dev || fst.ino !== st.ino) throw new PathDenied("文件在检查和打开之间被换掉了");
      if (fst.nlink > 1) throw new PathDenied("是硬链接（同一个文件还有别的名字），不读");
      if (this.platform === "linux" && process.platform === "linux") {
        const via = await readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
        if (via !== null && via !== real) throw new PathDenied("文件在检查和打开之间被换掉了");
      }
      return { fh, size: fst.size };
    } catch (e) {
      await fh.close().catch(() => {});
      throw e;
    }
  }
}
