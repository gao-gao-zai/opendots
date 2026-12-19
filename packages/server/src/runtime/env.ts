// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体的环境变量和拒绝读取的路径（4.4、D-134、D-162）。
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import type { Paths } from "../types.ts";
import { isInsideDir, legacyMasterKeyFile, masterKeyConfigDir } from "./master-key.ts";
import { pickEnv } from "../git/git.ts";
import { CODEX_HOST_ENV_WIN, codexHostEnv, proxyEnv, windowsCoreExtras } from "../workspace/sandbox.ts";
import {
  type ListedEntry,
  type NodeKind,
  controlSocketCandidates,
  controlSocketFinals,
  controlSocketParents,
  isControlSocketDir,
  resolveDenyRead,
  vetControlSockets,
} from "./deny-read-extra.ts";

/**
 * 平台环境（hostEnv）里的主目录：Windows 取 USERPROFILE，其余取 HOME；没有、为空或者不是绝对路径时退回 fallback
 * （默认 os.homedir()）。正式运行时 hostEnv 就是 process.env，两者一样；场景测试经 hostEnv 给一个干净的主目录，
 * 信息搜集的本地读取按它算浏览器配置、凭据目录的位置，不碰开发机真的主目录。
 */
export function hostHomeDir(
  hostEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  fallback: () => string = homedir,
): string {
  const v = (platform === "win32" ? hostEnv.USERPROFILE : hostEnv.HOME)?.trim();
  const api = platform === "win32" ? win32 : posix;
  return v && api.isAbsolute(v) ? v : fallback();
}

/**
 * app-server 进程自己的环境：白名单里的系统变量，加上代理设置（它要连模型服务）。
 * 模型执行的命令看不到代理变量：线程配置里 shell_environment_policy 排除了 *_PROXY（ENV_EXCLUDE），
 * 联网的 Agent 再通过 agentEnv 显式补上（D-162 第 4 点）。
 */
export function codexBaseEnv(hostEnv: Readonly<Record<string, string | undefined>>, _platform: NodeJS.Platform): Record<string, string> {
  return { ...codexHostEnv(hostEnv, null), ...proxyEnv(hostEnv) };
}

/**
 * Agent 执行命令时补上的变量（shell_environment_policy.set）：Windows 上每个 Agent 都补 D-167 第 1 点那几个系统变量，
 * 代理变量只给联网的 Agent（D-162 第 4 点）。
 */
export function agentEnvFrom(
  hostEnv: Readonly<Record<string, string | undefined>>,
  network: boolean,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return { ...windowsCoreExtras(hostEnv, platform), ...(network ? proxyEnv(hostEnv) : {}) };
}

/** 本机地址：NO_PROXY、no_proxy 里一律有（m4-spec 9.3）。模型接口代理和汇报服务都在本机，不能经 HTTP 代理绕出去。 */
export const LOOPBACK_NO_PROXY: readonly string[] = ["127.0.0.1", "localhost", "::1"];

/** 外部智能体（Claude、ACP）进程的环境变量白名单（m4-spec 9.3）。HOME 另取真的；TMPDIR 换成私有临时目录。 */
const EXTERNAL_ENV_POSIX = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "USER", "LOGNAME", "SHELL", "TZ"];

/** 把本机地址并进 NO_PROXY（保留原有的，去重）。 */
export function withLoopbackNoProxy(...values: (string | undefined)[]): string {
  const out: string[] = [...LOOPBACK_NO_PROXY];
  for (const v of values) {
    for (const part of (v ?? "").split(",")) {
      const t = part.trim();
      if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
    }
  }
  return out.join(",");
}

/**
 * Claude、ACP 智能体进程的环境变量（m4-spec 9.3，照 D-134 从零拼）：PATH、真的 HOME、语言区域等白名单变量，
 * TMPDIR 是这个 Agent 的私有临时目录（D-170；dsh 不用，由 ACP 适配器去掉）。代理变量只给 effectiveNetwork 为 true 的；
 * NO_PROXY 和 no_proxy 不管联不联网都含本机地址。父进程的 *_API_KEY、ANTHROPIC_*、OPENAI_*、OPENDOTS_* 一律不带。
 * 适配器再加条目的 launch.env、模型接口的地址和令牌。
 */
export function externalAgentEnv(input: {
  hostEnv: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  network: boolean;
  tmpDir: string | null;
}): Record<string, string> {
  const { hostEnv, platform } = input;
  const env = pickEnv(hostEnv, platform === "win32" ? CODEX_HOST_ENV_WIN : EXTERNAL_ENV_POSIX);
  if (platform === "win32") env.USERPROFILE = hostHomeDir(hostEnv, platform);
  else env.HOME = hostHomeDir(hostEnv, platform);
  if (input.tmpDir) env.TMPDIR = input.tmpDir;
  const proxy = input.network ? proxyEnv(hostEnv) : {};
  Object.assign(env, proxy);
  const noProxy = withLoopbackNoProxy(proxy.NO_PROXY, proxy.no_proxy);
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

/** 拒绝读取列表里的一条：是文件还是目录（elevated 遇到不存在的文件会建一个同名目录，见 denyReadFilesToCreate）。 */
export interface DenyReadEntry {
  path: string;
  kind: "file" | "dir";
}

type DenyReadInput = {
  paths: Paths;
  home: string;
  codexHome: string | null;
  /** 各 Claude 条目自己的配置目录（订阅登录时里面有凭据，m4-spec 9.4）。 */
  claudeConfigDirs?: readonly string[];
  /** 各 Antigravity 条目自己的配置目录。 */
  antigravityConfigDirs?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  /**
   * 调用方另加的拒绝读取（m5-spec 第 14 节 S 块）：排在固定清单后面，重复的去掉。
   * 比如外部大脑的 Dot 线程按自己的需要再拒绝一些位置（A 块，第 3.2 节）。
   */
  extra?: readonly DenyReadEntry[];
  /**
   * Linux 上（m7-spec 8.4）：加控制套接字、把符号链接换成真实路径（runtime/deny-read-extra.ts）。下面几项是给测试换的：
   * uid 默认 process.getuid()；realpath 默认 realpathSync（不存在、解析不了为 null）；listDir 默认 readdirSync（列不了为 null）；
   * lstat 默认 lstatSync（不跟随符号链接，控制套接字的候选用；不存在为 null）。
   */
  uid?: number | null;
  /** false：不加控制套接字（denyReadFilesToCreate 用：套接字、目录不是要先建的文件）。默认加。 */
  controlSockets?: boolean;
  realpath?: (p: string) => string | null;
  listDir?: (dir: string) => ListedEntry[] | null;
  lstat?: (p: string) => NodeKind | null;
  /** 解析后盖住了 home、数据目录的条目、不对的控制套接字候选去掉时记一条。 */
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
};

function codexHomeOf(input: DenyReadInput): string {
  return input.codexHome ?? join(input.home, ".codex");
}

function codexAuthFile(input: DenyReadInput): string {
  return join(codexHomeOf(input), "auth.json");
}

export const CODEX_SQLITE_FILE = /\.sqlite(?:-wal|-shm|-journal)?$/;

/**
 * `<CODEX_HOME>` 顶层现有的 sqlite 库文件（m5-spec 3.1、D-312）：别的线程（含 Codex 上的 Dot）的对话文字在 `-wal` 里是明文（V50）。
 * 库名里的数字跟着 Codex 版本变，所以按后缀现列，不写死；只列当时存在的普通文件（不存在的文件型条目在 Windows elevated 下会被建成目录）。
 * 目录读不了（不存在、没权限）就当没有。
 */
export function codexSqliteFiles(codexHome: string): string[] {
  try {
    return readdirSync(codexHome, { withFileTypes: true })
      .filter((d) => d.isFile() && CODEX_SQLITE_FILE.test(d.name))
      .map((d) => join(codexHome, d.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * 拒绝读取（D-134）：OpenDots 数据目录（worktree 除外）、主密钥文件（新位置和数据目录里的旧位置）、~/.ssh、Codex 的登录凭据和对话记录、其他 CLI 的凭据。
 * 不整个拒绝 ~/.codex（D-312：你选了只拒绝对话记录文件），只拒绝 auth.json、sessions/、archived_sessions/ 和顶层现有的 sqlite 库。每条标出是文件还是目录。
 * 主密钥：
 * - 文件本身总是拒绝；数据目录里的旧位置只在它还存在时才列进来（不存在的文件型条目在 Windows 上会被补建成空文件）。
 * - OpenDots 专用的配置目录（默认位置所在的目录，含各数据目录的 keys/ 子目录、搬迁中途留下的临时文件）在主密钥就放在里面、
 *   或者目录已经存在时整个拒绝；用 OPENDOTS_MASTER_KEY_FILE 指到别处时只拒绝文件本身，那个目录可能是 home。
 */
export function denyReadEntries(input: DenyReadInput): DenyReadEntry[] {
  const h = input.home;
  const p = input.paths;
  const win = (input.platform ?? process.platform) === "win32";
  const file = (path: string): DenyReadEntry => ({ path, kind: "file" });
  const dir = (path: string): DenyReadEntry => ({ path, kind: "dir" });
  // 数据目录里除了 worktree 以外的部分（worktree 就在数据目录下，是 Agent 干活的地方，不能整个拒绝）。
  const list = [
    file(p.dbFile),
    file(`${p.dbFile}-wal`),
    file(`${p.dbFile}-shm`),
    file(p.masterKeyFile),
    // 切换主密钥时的 .next（m5-spec 9.2、9.7）。Windows 上不存在的文件型条目会被补建成空文件，只在它存在时列进来。
    ...[`${p.masterKeyFile}.next`].filter((f) => (input.platform ?? process.platform) !== "win32" || existsSync(f)).map(file),
    ...[legacyMasterKeyFile(p.dataDir)].filter((f) => existsSync(f)).map(file),
    dir(p.outputsDir),
    dir(p.reportsDir),
    dir(p.logsDir),
    // 信息搜集任务的文件（m2-spec 4.8）：本地模式读到的内容、抓到的网页存在这里，不该让 Codex Agent 读到。
    dir(join(p.dataDir, "info")),
    // Dot 的记忆和用户档案的 git 仓库（m3-spec 3.2）：只给 Dot 看，Codex Agent 不该读到。
    dir(join(p.dataDir, "memory")),
    // 按 Agent 分的智能体状态目录（dsh 的 home、API 密钥模式的 Claude 配置目录，m4-spec 4.2、5.3、9.4）：会话记录和自动记忆，Agent 之间互不可见。
    dir(join(p.dataDir, "agents")),
    // 外部大脑的 Dot 的目录（m5-spec 2.13）：Claude Dot 的会话记录（整段 Dot 对话）和临时文件。
    dir(join(p.dataDir, "dots")),
    dir(join(h, ".ssh")),
    file(codexAuthFile(input)),
    // Codex 的对话记录（m5-spec 3.1、D-309）：Codex 上的 Dot 的整段对话，也挡住 Agent 互相读对方的 rollout。
    // Codex 自己读写 rollout 不经沙箱，Agent 恢复会话不受影响（V50 核对）。
    dir(join(codexHomeOf(input), "sessions")),
    dir(join(codexHomeOf(input), "archived_sessions")),
    // Codex 的 sqlite 库（D-312）：每次算清单时现列。CODEX_HOME 其余文件（config.toml、技能脚本）照旧可读，你没选整个拒绝。
    ...codexSqliteFiles(codexHomeOf(input)).map(file),
    dir(join(h, ".aws")),
    dir(join(h, ".azure")),
    dir(join(h, ".config", "gcloud")),
    dir(join(h, ".config", "gh")),
    file(join(h, ".docker", "config.json")),
    file(join(h, ".kube", "config")),
    // Windows 上只在存在时列（WIN-02）：预先建出空的 .netrc，curl（git 的 HTTP 也走它）先找到它，就不再读你的 _netrc 了
    ...[join(h, ".netrc")].filter((f) => !win || existsSync(f)).map(file),
    file(join(h, ".git-credentials")),
    file(join(h, ".npmrc")),
    file(join(h, ".pypirc")),
    dir(join(h, ".gnupg")),
    file(join(h, ".claude", ".credentials.json")),
    dir(join(h, ".gemini", "antigravity")),
    dir(join(h, ".gemini", "antigravity-cli")),
    ...(win ? windowsCredentialEntries(h, input.env ?? process.env) : []),
    ...masterKeyDirs(p.masterKeyFile, h, input.env, input.platform).map(dir),
    ...(input.claudeConfigDirs ?? []).filter((d) => d.trim() !== "").map(dir),
    ...(input.antigravityConfigDirs ?? []).filter((d) => d.trim() !== "").map(dir),
  ];
  const linux = (input.platform ?? process.platform) === "linux";
  // 控制套接字排在固定清单后面、调用方另加的前面（另加的照旧排最后）
  const sockets = linux && input.controlSockets !== false ? linuxControlSockets(input) : { entries: [], real: new Map<string, string>() };
  const all = [...list, ...sockets.entries, ...(input.extra ?? []).filter((e) => e.path.trim() !== "")];
  const seen = new Set<string>();
  const unique = all.filter((e) => (seen.has(e.path) ? false : (seen.add(e.path), true)));
  return linux ? resolveLinuxDenyRead(unique, sockets.real, input) : unique;
}

function localRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function localLstat(p: string): NodeKind | null {
  try {
    const st = lstatSync(p);
    return st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isSocket() ? "socket" : st.isFile() ? "file" : "other";
  } catch {
    return null;
  }
}

function localListDir(dir: string): ListedEntry[] | null {
  try {
    return readdirSync(dir, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory(), socket: d.isSocket() }));
  } catch {
    return null;
  }
}

/**
 * Linux 上的控制套接字（m7-spec 8.4，runtime/deny-read-extra.ts）：联网的沙箱放开了 AF_UNIX，经 D-Bus、systemd、Docker 这些
 * 能在沙箱外跑命令。只解析上级目录，最后一级不跟随（lstat）：只留存在的真套接字、真目录（vetControlSockets），别的去掉、记警告。
 * real：留下的候选 -> 要拒绝的真实位置。
 */
function linuxControlSockets(input: DenyReadInput): { entries: DenyReadEntry[]; real: Map<string, string> } {
  const listDir = input.listDir ?? localListDir;
  const realpath = input.realpath ?? localRealpath;
  const lstat = input.lstat ?? localLstat;
  const uid = input.uid !== undefined ? input.uid : (process.getuid?.() ?? null);
  const candidates = controlSocketCandidates(uid, { runSystemd: listDir("/run/systemd"), tmp: listDir("/tmp") });
  const parents = controlSocketParents(candidates);
  const finals = controlSocketFinals(candidates, parents, parents.map(realpath));
  const v = vetControlSockets({ candidates, finals, kinds: finals.map((f) => (f === null ? null : lstat(f))), uid });
  for (const d of v.dropped) input.warn?.("控制套接字的候选不对（符号链接、类型或位置不对），不加进拒绝读取", d);
  return {
    entries: v.kept.map((k): DenyReadEntry => ({ path: k.path, kind: isControlSocketDir(k.path, uid) ? "dir" : "file" })),
    real: new Map(v.kept.map((k) => [k.path, k.real])),
  };
}

/**
 * Linux 上把符号链接换成真实路径（m7-spec 8.4）：bubblewrap 挂不上符号链接（或者路径上有符号链接的），有一条就所有沙箱命令都起不来。
 * 不存在的照旧（控制套接字的候选不存在就去掉）；解析后是 `/` 或者盖住 home、数据目录的去掉、记警告。
 */
function resolveLinuxDenyRead(entries: DenyReadEntry[], socketReal: ReadonlyMap<string, string>, input: DenyReadInput): DenyReadEntry[] {
  const realpath = input.realpath ?? localRealpath;
  const paths = entries.map((e) => e.path);
  // 控制套接字用核对过的位置（最后一级没跟随），别的整条解析
  const real = paths.map((p) => socketReal.get(p) ?? realpath(p));
  const r = resolveDenyRead({ paths, real, optional: new Set(socketReal.keys()), protect: [input.home, input.paths.dataDir] });
  for (const s of r.skipped) input.warn?.("拒绝读取的条目是符号链接，真实位置盖住了 home 或数据目录，这一条去掉", s);
  // 换成真实路径的条目沿用原来那条的种类
  const kindOf = new Map<string, DenyReadEntry["kind"]>();
  entries.forEach((e, n) => {
    const at = real[n] ?? e.path;
    if (!kindOf.has(at)) kindOf.set(at, e.kind);
  });
  return r.paths.map((path) => ({ path, kind: kindOf.get(path) ?? "file" }));
}

/**
 * Windows 上其他 CLI 凭据的真实位置（WIN-02，D-134 第 3 点）。上面 Linux 的那几条（~/.config/gcloud、~/.config/gh、~/.gnupg）
 * 照旧列着（Git for Windows 自带的 gpg 用 ~/.gnupg），另加：
 * - Google Cloud CLI：%APPDATA%\gcloud（credentials.db、access_tokens.db、application_default_credentials.json），设了 CLOUDSDK_CONFIG 时也列它；
 * - GitHub CLI：%APPDATA%\GitHub CLI（hosts.yml），设了 GH_CONFIG_DIR 时也列它，设了 XDG_CONFIG_HOME 时也列其中的 gh；
 * - Gpg4win：%APPDATA%\gnupg，设了 GNUPGHOME 时也列它；
 * - curl、git 认的 ~\_netrc：文件型条目，只在存在时列（不存在的文件型条目 elevated 会建成同名目录，denyReadFilesToCreate 也会建出空文件）。
 * 目录型条目不存在也照列：elevated 只给不存在的文件型条目建东西。环境变量的值不是绝对路径的不列（相对路径不知道相对谁）。
 * 变量名不分大小写地找（Windows 上的环境变量名本来就不分）。
 */
function windowsCredentialEntries(home: string, env: Readonly<Record<string, string | undefined>>): DenyReadEntry[] {
  // 和清单里别的条目一样用本机的 join（生产环境就跑在 Windows 上）；环境变量的值按 Windows 的规矩看是不是绝对路径
  const j = join;
  const abs = (name: string): string | null => {
    const v = Object.values(pickEnv(env, [name]))[0]?.trim();
    return v && win32.isAbsolute(v) ? v : null;
  };
  const appData = abs("APPDATA") ?? j(home, "AppData", "Roaming");
  const xdg = abs("XDG_CONFIG_HOME");
  const dirs = [abs("CLOUDSDK_CONFIG"), j(appData, "gcloud"), abs("GH_CONFIG_DIR"), xdg ? j(xdg, "gh") : null, j(appData, "GitHub CLI"), abs("GNUPGHOME"), j(appData, "gnupg")];
  const netrc = j(home, "_netrc");
  return [...dirs.filter((d): d is string => d !== null).map((path): DenyReadEntry => ({ path, kind: "dir" })), ...(existsSync(netrc) ? [{ path: netrc, kind: "file" as const }] : [])];
}

export function denyReadPaths(input: DenyReadInput): string[] {
  return denyReadEntries(input).map((e) => e.path);
}

/** 先建好的空文件里写什么：.json 写 `{}`（docker 等工具解析空文件会报错）；Codex 的 auth.json 留空（写 `{}` 会被当成"已用 ChatGPT 登录"）。 */
function placeholderFor(file: string, input: DenyReadInput): string {
  if (file === codexAuthFile(input)) return "";
  return file.endsWith(".json") ? "{}\n" : "";
}

/**
 * 用 elevated 之前要先建好的文件（docs/spikes/windows.md 4.1、D-166）：拒绝读取的路径如果是一个不存在的文件，
 * elevated 会在那里建一个同名目录，之后 npm、git 之类读它就坏了。主密钥文件这时已经存在；
 * 旧位置的主密钥不建（建出来的空文件会被当成要迁移的旧密钥）。
 */
export function denyReadFilesToCreate(input: DenyReadInput): { path: string; content: string }[] {
  // Codex 的 sqlite 库也不建：列出来时它们就在，中途被删了再建一个空的 -wal、-shm 反而可能坏库（D-312）。
  const skip = new Set([input.paths.masterKeyFile, legacyMasterKeyFile(input.paths.dataDir), ...codexSqliteFiles(codexHomeOf(input))]);
  // 控制套接字（Linux）不是要先建的文件
  return denyReadEntries({ ...input, controlSockets: false })
    .filter((e) => e.kind === "file" && !skip.has(e.path))
    .map((e) => ({ path: e.path, content: placeholderFor(e.path, input) }));
}

/**
 * 把不存在的文件建出来（父目录 mkdir -p，文件用 `wx` 打开，已经有了就不动）。返回这次新建的文件；
 * 有一个建不了（比如那里已经是个目录）就抛错，不能带着缺口用 elevated。
 */
export function ensureFilesExist(files: readonly { path: string; content: string }[]): string[] {
  const created: string[] = [];
  const problems: string[] = [];
  for (const f of files) {
    try {
      if (existsSync(f.path)) {
        if (!statSync(f.path).isFile()) problems.push(`${f.path} 不是文件`);
        continue;
      }
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.path, f.content, { flag: "wx", mode: 0o600 });
      created.push(f.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      problems.push(`${f.path}：${(e as Error).message}`);
    }
  }
  if (problems.length > 0) throw new Error(`没能先建好拒绝读取的文件：${problems.join("；")}`);
  return created;
}

/** OpenDots 专用、可能放着主密钥的配置目录：当前系统的配置目录，以及 Linux 习惯的 ~/.config/opendots。 */
function masterKeyDirs(masterKeyFile: string, home: string, env: Readonly<Record<string, string | undefined>> | undefined, platform: NodeJS.Platform | undefined): string[] {
  const dirs = new Set([masterKeyConfigDir({ home, ...(env ? { env } : {}), ...(platform ? { platform } : {}) }), join(home, ".config", "opendots")]);
  return [...dirs].filter((d) => isInsideDir(d, masterKeyFile) || existsSync(d));
}
