// SPDX-License-Identifier: GPL-3.0-or-later
// 加固过的 git 调用（m1-spec 6.7，D-133）：
// - 一律关掉 fsmonitor 和 hooks，关掉签名、自动 gc，命令行配置优先于仓库里的配置；
// - 环境变量只带最少的那些，设 GIT_CONFIG_NOSYSTEM=1、LANG/LC_ALL=C，不透传平台自己的 GIT_*；
// - .gitattributes 能引用的过滤器（clean/smudge/process）和自定义合并驱动一律不执行：
//   按名字逐个覆盖成空命令（合并驱动换成 git 自带的 merge-file），名字取自实际生效的配置，
//   因为只有配置里定义过的驱动才会执行命令；
// - 看 diff 的命令由调用方加 DIFF_SAFE（--no-textconv --no-ext-diff）。
//
// 里程碑 7（m7-spec 3.3、6.1）：Git 收一个 Host（没有默认值），在哪台机器上跑、路径怎么算、文件怎么看都按它：
// 服务器上的 Git 的 exec 是 RemoteExec（经助手的 git.run），路径用 path.posix，环境变量取服务器的事实。
import type { Host, PathApi } from "../host/api.ts";
import type { Exec, ExecResult } from "./exec.ts";
import { PlatformLockTracker, indexLockPathOf, stampOf, writesIndex } from "./locks.ts";

export const DIFF_SAFE = ["--no-textconv", "--no-ext-diff", "--no-color"] as const;

export const FALLBACK_IDENTITY = { name: "OpenDots", email: "opendots@localhost" } as const;

/** 合并驱动统一换成 git 自带的三方合并（有冲突时退出码大于 0，和内置驱动一样算冲突）。 */
export const SAFE_MERGE_DRIVER = "git merge-file --marker-size=%L %A %O %B";

export type GitErrorKind = "failed" | "timeout" | "version" | "unsafe_repo";

export class GitError extends Error {
  readonly kind: GitErrorKind;
  readonly args: readonly string[];
  readonly code: number | null;
  readonly stderr: string;
  constructor(kind: GitErrorKind, message: string, args: readonly string[] = [], code: number | null = null, stderr = "") {
    super(message);
    this.name = "GitError";
    this.kind = kind;
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export interface GitOptions {
  /** 在哪台机器上（3.3）。必填。 */
  host: Host;
  /** 空的 hooks 目录。默认 host.dirs.emptyHooks（本机是 Paths.emptyHooksDir，服务器是 `clients/<实例编号>/empty-hooks`）。 */
  hooksDir?: string;
  /** 换掉 host.exec（测试用）。 */
  exec?: Exec;
  /** 本机默认 PATH 里的 git；服务器上是探测到的 git 的绝对路径（6.1）。 */
  binary?: string;
  /** 平台自己的环境，只从里面挑白名单变量。默认 host.env（服务器上是探测到的事实，不是本机的 process.env）。 */
  hostEnv?: Readonly<Record<string, string | undefined>>;
  /** 允许执行的过滤器名（比如 lfs），只在它的配置全部来自用户全局配置时才放行。默认一个都不放行。 */
  allowFilters?: readonly string[];
  /** 单条命令的默认超时。 */
  timeoutMs?: number;
}

export interface RunOptions {
  /** 除 0 以外当作正常返回的退出码。 */
  allowCodes?: readonly number[];
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 额外的环境变量。 */
  env?: Record<string, string>;
  /** 提交类命令：补上提交身份（用户 git 配置里没有时用 OpenDots）。 */
  identity?: boolean;
}

const POSIX_ENV = ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME"];
const WINDOWS_ENV = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
];

/** 从平台环境里按名字挑变量（Windows 上名字不分大小写）。 */
export function pickEnv(hostEnv: Readonly<Record<string, string | undefined>>, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const upper = new Map<string, string>();
  for (const k of Object.keys(hostEnv)) upper.set(k.toUpperCase(), k);
  for (const n of names) {
    const k = upper.get(n.toUpperCase());
    const v = k === undefined ? undefined : hostEnv[k];
    if (k !== undefined && v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * 平台调用 git 的最小环境。pathApi、platform 是 git 跑在的那台机器的（6.1）：服务器上是 path.posix 和 linux，
 * hostEnv 也是那台机器的（服务器上是探测到的事实）。
 */
export function minimalGitEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  cwd: string,
  pathApi: PathApi,
  platform: NodeJS.Platform,
): Record<string, string> {
  const names = platform === "win32" ? WINDOWS_ENV : POSIX_ENV;
  return {
    ...pickEnv(hostEnv, names),
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    // 读的命令（status、diff）不顺手刷新索引、不拿 index.lock：平台只在真要写索引时才拿锁（6.7）
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: ":",
    // 不往上找仓库：工作区坏了时不会误用上层目录（比如家目录）的仓库
    GIT_CEILING_DIRECTORIES: pathApi.dirname(pathApi.resolve(cwd)),
  };
}

export function hardeningArgs(hooksDir: string): string[] {
  const kv = [
    "core.fsmonitor=false",
    `core.hooksPath=${hooksDir}`,
    "commit.gpgsign=false",
    "tag.gpgsign=false",
    "log.showSignature=false",
    "gc.auto=0",
    "maintenance.auto=false",
    "core.quotePath=false",
    "safe.bareRepository=explicit",
    "advice.detachedHead=false",
  ];
  return ["--no-pager", ...kv.flatMap((x) => ["-c", x])];
}

export function parseGitVersion(raw: string): GitVersion | null {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0), raw: raw.trim() };
}

export class Git {
  readonly host: Host;
  readonly binary: string;
  readonly hooksDir: string;
  readonly exec: Exec;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly allowFilters: readonly string[];
  readonly timeoutMs: number;
  /** 平台 git 的记账：哪些目录里有平台 git 在跑、哪里留下了平台的锁文件（6.7）。 */
  readonly locks: PlatformLockTracker;

  constructor(opts: GitOptions) {
    this.host = opts.host;
    this.binary = opts.binary ?? "git";
    this.hooksDir = opts.hooksDir ?? opts.host.dirs.emptyHooks;
    this.exec = opts.exec ?? opts.host.exec;
    this.hostEnv = opts.hostEnv ?? opts.host.env;
    this.locks = new PlatformLockTracker(opts.host);
    this.allowFilters = opts.allowFilters ?? [];
    this.timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  }

  /** 绑定到一个目录。过滤器和身份在第一次用到时查一次，之后在这个对象里缓存。每次操作新建一个。 */
  repo(cwd: string): GitRepo {
    return new GitRepo(this, cwd);
  }

  async version(): Promise<GitVersion> {
    const cwd = this.host.dirs.neutralCwd();
    const r = await this.exec(this.binary, ["version"], { cwd, env: minimalGitEnv(this.hostEnv, cwd, this.host.pathApi, this.host.platform), timeoutMs: 30_000 });
    const v = r.code === 0 ? parseGitVersion(r.stdout) : null;
    if (!v) throw new GitError("version", `无法识别 git 版本：${(r.stdout + r.stderr).trim() || "没有输出"}`);
    return v;
  }

  /** 要求 git 2.38 以上（merge-tree --write-tree，6.1）。 */
  async requireGit238(): Promise<GitVersion> {
    const v = await this.version();
    if (v.major < 2 || (v.major === 2 && v.minor < 38)) {
      throw new GitError("version", `需要 git 2.38 以上，当前是 ${v.major}.${v.minor}.${v.patch}`);
    }
    return v;
  }
}

interface ConfigEntry {
  scope: string;
  key: string;
  value: string | null;
}

/** 解析 `git config -z --show-scope --get-regexp` 的输出。 */
export function parseConfigZ(out: string): ConfigEntry[] {
  const fields = out.split("\0");
  const entries: ConfigEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i] ?? "";
    const kv = fields[i + 1] ?? "";
    const nl = kv.indexOf("\n");
    entries.push(nl < 0 ? { scope, key: kv, value: null } : { scope, key: kv.slice(0, nl), value: kv.slice(nl + 1) });
  }
  return entries;
}

/** `filter.<name>.<key>` 里的名字（名字里可以有点）。 */
function subsection(key: string, section: string): string | null {
  if (!key.toLowerCase().startsWith(`${section}.`)) return null;
  const rest = key.slice(section.length + 1);
  const dot = rest.lastIndexOf(".");
  return dot <= 0 ? null : rest.slice(0, dot);
}

/** 由生效配置算出要覆盖的配置项（按 GIT_CONFIG_COUNT 传，名字里有什么字符都不会被误拆）。 */
export function neutralizingConfig(entries: readonly ConfigEntry[], allowFilters: readonly string[]): [string, string][] {
  const filters = new Map<string, Set<string>>();
  const merges = new Set<string>();
  for (const e of entries) {
    const f = subsection(e.key, "filter");
    if (f !== null) {
      const scopes = filters.get(f) ?? new Set<string>();
      scopes.add(e.scope);
      filters.set(f, scopes);
    }
    const m = subsection(e.key, "merge");
    if (m !== null) merges.add(m);
  }
  const out: [string, string][] = [];
  for (const [name, scopes] of filters) {
    const trusted = allowFilters.includes(name) && [...scopes].every((s) => s === "global");
    if (trusted) continue;
    out.push([`filter.${name}.clean`, ""], [`filter.${name}.smudge`, ""], [`filter.${name}.process`, ""], [`filter.${name}.required`, "false"]);
  }
  for (const name of merges) out.push([`merge.${name}.driver`, SAFE_MERGE_DRIVER]);
  return out;
}

/** exec 因为超时或取消把 git 结束了（不是没启动起来）。 */
function isKilled(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const x = e as { kind?: unknown; name?: unknown };
  return x.kind === "aborted" || x.kind === "timeout" || x.name === "AbortError";
}

export class GitRepo {
  readonly git: Git;
  readonly cwd: string;
  #neutral: Promise<Record<string, string>> | null = null;
  #identity: Promise<string[]> | null = null;

  constructor(git: Git, cwd: string) {
    this.git = git;
    this.cwd = cwd;
  }

  private baseEnv(): Record<string, string> {
    const h = this.git.host;
    return minimalGitEnv(this.git.hostEnv, this.cwd, h.pathApi, h.platform);
  }

  private async rawRun(args: readonly string[], opts: RunOptions & { env: Record<string, string> }): Promise<ExecResult> {
    const full = [...hardeningArgs(this.git.hooksDir), ...args];
    const tracker = this.git.locks;
    // 写索引的命令：记下开始前锁文件的样子，被结束后据此认出它留下的锁（6.7）。
    // 服务器上的 git 由助手在服务器上记（lockEvidence，6.3），本机不碰服务器的文件。
    const host = this.git.host;
    const writesIdx = writesIndex(args);
    const writer = writesIdx && host.kind === "local";
    const lockPath = writer ? await indexLockPathOf(host, this.cwd) : null;
    const before = lockPath ? await stampOf(host.fs, lockPath) : null;
    const leave = tracker.enter(this.cwd);
    let r: ExecResult;
    try {
      r = await this.git.exec(this.git.binary, full, {
        cwd: this.cwd,
        env: opts.env,
        timeoutMs: opts.timeoutMs ?? this.git.timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.input !== undefined ? { input: opts.input } : {}),
        ...(writesIdx && host.kind === "remote" ? { lockEvidence: true } : {}),
      });
    } catch (e) {
      leave();
      if (writer && isKilled(e)) await tracker.noteKilled(this.cwd, before);
      throw e;
    }
    leave();
    if (r.timedOut) {
      if (writer) await tracker.noteKilled(this.cwd, before);
      throw new GitError("timeout", `git ${args.join(" ")} 超时`, args, null, r.stderr);
    }
    if (r.code !== 0 && !(r.code !== null && opts.allowCodes?.includes(r.code))) {
      throw new GitError("failed", `git ${args.join(" ")} 失败（退出码 ${r.code}）：${r.stderr.trim()}`, args, r.code, r.stderr);
    }
    return r;
  }

  /** 覆盖过滤器和合并驱动的环境变量。读配置本身不会执行任何命令。 */
  neutralEnv(): Promise<Record<string, string>> {
    this.#neutral ??= (async () => {
      const r = await this.rawRun(["config", "-z", "--show-scope", "--get-regexp", "^(filter|merge)\\."], {
        env: this.baseEnv(),
        allowCodes: [1],
      });
      const pairs = r.code === 0 ? neutralizingConfig(parseConfigZ(r.stdout), this.git.allowFilters) : [];
      const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
      pairs.forEach(([k, v], i) => {
        env[`GIT_CONFIG_KEY_${i}`] = k;
        env[`GIT_CONFIG_VALUE_${i}`] = v;
      });
      return env;
    })();
    return this.#neutral;
  }

  /** 提交身份：用户 git 配置里的，没有的那一项用 OpenDots 的。 */
  identityArgs(): Promise<string[]> {
    this.#identity ??= (async () => {
      const env = this.baseEnv();
      const name = await this.rawRun(["config", "--get", "user.name"], { env, allowCodes: [1] });
      const email = await this.rawRun(["config", "--get", "user.email"], { env, allowCodes: [1] });
      const args: string[] = [];
      if (name.code !== 0 || !name.stdout.trim()) args.push("-c", `user.name=${FALLBACK_IDENTITY.name}`);
      if (email.code !== 0 || !email.stdout.trim()) args.push("-c", `user.email=${FALLBACK_IDENTITY.email}`);
      return args;
    })();
    return this.#identity;
  }

  async run(args: readonly string[], opts: RunOptions = {}): Promise<ExecResult> {
    const env = { ...this.baseEnv(), ...(await this.neutralEnv()), ...opts.env };
    const full = opts.identity ? [...(await this.identityArgs()), ...args] : args;
    return this.rawRun(full, { ...opts, env });
  }

  /** 标准输出，去掉末尾换行。 */
  async out(args: readonly string[], opts: RunOptions = {}): Promise<string> {
    const r = await this.run(args, opts);
    return r.stdout.replace(/\r?\n$/, "");
  }

  /** 退出码 0 为 true，1（以及 allowCodes 里的）为 false，其他报错。 */
  async test(args: readonly string[], opts: RunOptions = {}): Promise<boolean> {
    const r = await this.run(args, { ...opts, allowCodes: [1, ...(opts.allowCodes ?? [])] });
    return r.code === 0;
  }

  /** 解析成提交编号；不存在返回 null。 */
  async resolveCommit(rev: string): Promise<string | null> {
    if (rev.startsWith("-")) return null;
    const r = await this.run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], { allowCodes: [1, 128] });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** 分支名解析成提交：先按 refs/heads/<名字>，再按原样。 */
  async resolveBranch(name: string): Promise<string | null> {
    if (!name.startsWith("refs/")) {
      const c = await this.resolveCommit(`refs/heads/${name}`);
      if (c) return c;
    }
    return this.resolveCommit(name);
  }

  /** A work-order boundary must use the exact branch that the caller checked.
   * Never resolve a revision expression, symbolic alias, tag or fallback ref. */
  async exactLocalBranch(name: string): Promise<string> {
    const ref = "refs/heads/" + name;
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(name) || name.startsWith("refs/") ||
        await this.test(["symbolic-ref", "-q", ref], { allowCodes: [128] }))
      throw new GitError("failed", "只允许使用本地分支短名");
    const oid = await this.out(["show-ref", "--verify", "--hash", ref]);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new GitError("failed", "本地分支不存在");
    return oid;
  }

  async head(): Promise<string | null> {
    return this.resolveCommit("HEAD");
  }

  /** 这个目录所在的 git 目录（linked worktree 是 .git/worktrees/<名字>）。 */
  async gitDir(): Promise<string> {
    return this.git.host.pathApi.resolve(this.cwd, await this.out(["rev-parse", "--absolute-git-dir"]));
  }

  /** 确认仓库的工作目录就是 cwd（防止仓库配置里的 core.worktree 把操作引到别处）。 */
  async assertToplevel(): Promise<void> {
    const top = await this.out(["rev-parse", "--show-toplevel"]);
    const fs = this.git.host.fs;
    const [a, b] = await Promise.all([fs.realpath(top), fs.realpath(this.cwd)]);
    if (a !== b) throw new GitError("unsafe_repo", `仓库的工作目录是 ${top}，不是 ${this.cwd}`);
  }
}
