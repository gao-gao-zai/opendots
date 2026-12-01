// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的进程的环境、拒绝读取、程序路径（m7-spec 8.4、9.1、3.5）：一律按服务器的事实（Machine.facts，3.5 校验过）和
// 机器设置算，只用 node:path/posix，不碰本机的 process.env、fs、path（12.4 第 5 条）。
//
// 环境分两部分（8.2、9.1）：
//   1. 本机拼的：PATH、HOME、USER、SHELL、LANG（没有时 C.UTF-8），机器设置里填了代理时的代理变量，NO_PROXY、no_proxy 带回环地址；
//   2. 助手填的：本机只给名字和前缀（SpawnMachine.inheritEnv），值由助手从服务器的登录环境里填，不回本机。
//      机器设置里"要继承的环境变量"的名字，加上没填代理时的代理变量名。
import * as posix from "node:path/posix";
import { type AgentRuntime, type Machine, type MachineFacts, RESERVED_INHERIT_ENV_NAMES, type RemoteInheritEnv } from "@opendots/contracts";
import {
  controlSocketCandidates,
  controlSocketFinals,
  controlSocketParents,
  type ListedEntry,
  type NodeKind,
  resolveDenyRead,
  vetControlSockets,
} from "../runtime/deny-read-extra.ts";
import { isMachineUnavailableError } from "./errors.ts";
import { remoteInstanceDir } from "./paths.ts";

/** 本机的回环地址（和 runtime/env.ts 的 LOOPBACK_NO_PROXY 一样）：服务器上的 Agent 经助手的转发端口连回汇报服务。 */
export const LOOPBACK_NO_PROXY: readonly string[] = ["127.0.0.1", "localhost", "::1"];

/** 代理变量的名字（9.1）：大写、小写都有。 */
export const REMOTE_PROXY_VARS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"] as const;

/** 把回环地址并进 NO_PROXY（保留原有的，去重，不分大小写）。 */
export function withLoopback(...values: (string | undefined)[]): string {
  const out: string[] = [...LOOPBACK_NO_PROXY];
  for (const v of values) {
    for (const part of (v ?? "").split(",")) {
      const t = part.trim();
      if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
    }
  }
  return out.join(",");
}

/** 机器设置里填了代理没有（9.1：https、http、all 有一个就算填了；只填 NO_PROXY 不算）。 */
export function hasMachineProxy(m: Pick<Machine, "settings">): boolean {
  const p = m.settings.proxy;
  return !!(p.https || p.http || p.all);
}

/** NO_PROXY、no_proxy：回环地址加上机器设置里的 NO_PROXY（两条路都保证带回环地址，9.1）。 */
function noProxyEnv(m: Pick<Machine, "settings">): Record<string, string> {
  const v = withLoopback(m.settings.proxy.noProxy);
  return { NO_PROXY: v, no_proxy: v };
}

/** 机器设置里的代理变量（本机拼进环境，9.1）。没填为空。 */
export function machineProxyEnv(m: Pick<Machine, "settings">): Record<string, string> {
  if (!hasMachineProxy(m)) return {};
  const p = m.settings.proxy;
  const env: Record<string, string> = {};
  const set = (name: string, v: string | undefined) => {
    if (v) {
      env[name] = v;
      env[name.toLowerCase()] = v;
    }
  };
  set("HTTPS_PROXY", p.https);
  set("HTTP_PROXY", p.http);
  set("ALL_PROXY", p.all);
  return { ...env, ...noProxyEnv(m) };
}

/** 服务器的事实里的基本变量（8.4）：PATH、HOME、USER、SHELL、LANG（没有时 C.UTF-8）。不拿本机 process.env 的任何值。 */
export function remoteBaseEnv(facts: MachineFacts): Record<string, string> {
  const env: Record<string, string> = { HOME: facts.home, LANG: facts.env.LANG || "C.UTF-8" };
  if (facts.env.PATH) env.PATH = facts.env.PATH;
  if (facts.env.USER) {
    env.USER = facts.env.USER;
    env.LOGNAME = facts.env.USER;
  }
  const shell = facts.env.SHELL || facts.shell;
  if (shell) env.SHELL = shell;
  return env;
}

/**
 * 要从服务器登录环境继承的变量（8.2、9.1）：机器设置里"要继承的环境变量"，联网的（network）再加代理变量（机器设置里填了代理时不继承，
 * 用本机拼的）。prefixes 是调用方另加的（Claude 的 ANTHROPIC_、CLAUDE_CODE_，归 A2）。
 * 保留的名字（CODEX_HOME、CLAUDE_CONFIG_DIR、XDG_CONFIG_HOME）不继承：命令那头已经拒绝，这里再滤一次，挡住以前存下的设置。
 */
export function remoteInheritEnv(m: Pick<Machine, "settings">, o: { network: boolean; prefixes?: readonly string[] }): RemoteInheritEnv {
  const names = new Set<string>(m.settings.inheritEnv.filter((n) => !RESERVED_INHERIT_ENV_NAMES.includes(n)));
  if (o.network && !hasMachineProxy(m)) for (const n of REMOTE_PROXY_VARS) names.add(n);
  return { names: [...names].sort(), prefixes: [...new Set(o.prefixes ?? [])].sort() };
}

/**
 * Codex app-server 进程的环境（本机拼的那部分，8.4、9.1）：服务器的基本变量，加机器设置里的代理（没填就只放带回环地址的
 * NO_PROXY，代理由助手从登录环境填）。app-server 要连模型服务，总是联网的。
 */
export function remoteCodexAppServerEnv(m: Pick<Machine, "settings">, facts: MachineFacts): Record<string, string> {
  return { ...remoteBaseEnv(facts), ...(hasMachineProxy(m) ? machineProxyEnv(m) : noProxyEnv(m)) };
}

/** 服务器上的 Claude 要从登录环境继承的前缀（8.2）。 */
export const CLAUDE_INHERIT_PREFIXES: readonly string[] = ["ANTHROPIC_", "CLAUDE_CODE_"];

/**
 * 服务器上的 Claude 进程（runner 和它起的 claude）的环境里本机拼的那部分（8.2、8.4、9.1）：服务器的基本变量，联网的加机器设置里的代理
 * （没填只放带回环地址的 NO_PROXY，代理由助手从登录环境填）。`network` 照本机的 externalAgentEnv，由监工按 effectiveNetwork 给：
 * Claude 的联网开关只挡网页工具（levels.ts 的 enforcement），effectiveNetwork 总是 true，和本机的 Claude 一样总拿代理。装 SDK 的 npm 按联网算。
 */
export function remoteClaudeEnv(m: Pick<Machine, "settings">, facts: MachineFacts, o: { network: boolean } = { network: true }): Record<string, string> {
  return o.network ? remoteCodexAppServerEnv(m, facts) : { ...remoteBaseEnv(facts), ...noProxyEnv(m) };
}

/** 服务器上的 Claude 要继承的变量（8.2）：ANTHROPIC_*、CLAUDE_CODE_*、机器设置里的名字；联网的（会话总是）再加代理变量。 */
export function remoteClaudeInheritEnv(m: Pick<Machine, "settings">, o: { network: boolean }): RemoteInheritEnv {
  return remoteInheritEnv(m, { network: o.network, prefixes: CLAUDE_INHERIT_PREFIXES });
}

/**
 * Codex Agent 执行命令时补的变量（shell_environment_policy.set，D-162 第 4 点）：联网的给机器设置里的代理。
 * 没填代理（用服务器登录环境里的）时本机不知道值，这里没有；命令照 remoteCodexAgentInheritEnv 的名字从 app-server 的环境里带。
 */
export function remoteCodexAgentEnv(m: Pick<Machine, "settings">, network: boolean): Record<string, string> {
  return network && hasMachineProxy(m) ? machineProxyEnv(m) : {};
}

/**
 * Codex Agent 执行命令时从 app-server 的环境里带过去的变量名（9.1、OpenSessionInput.inheritEnv）：联网的、机器设置里没填代理时，
 * 是全部代理变量。app-server 的环境里这些值由助手从服务器的登录环境填（remoteCodexMachine 按联网发名字），NO_PROXY、no_proxy
 * 由助手并上回环地址，登录环境里没有时是本机拼的回环地址（remoteCodexAppServerEnv）；值不回本机。断网的、填了代理的为空。
 */
export function remoteCodexAgentInheritEnv(m: Pick<Machine, "settings">, network: boolean): string[] {
  return network && !hasMachineProxy(m) ? [...REMOTE_PROXY_VARS] : [];
}

/** 服务器上的 codex：条目设置里的 → 机器设置里的 → 探测到的 → 按 PATH 找 codex（9.2）。 */
export function remoteCodexBinary(m: Pick<Machine, "settings" | "facts">, rt: Pick<AgentRuntime, "remote"> | null): string {
  return rt?.remote?.executable ?? m.settings.paths.codex ?? m.facts?.programs.codex?.path ?? "codex";
}

/** 服务器上的 CODEX_HOME：条目设置里的 → 探测时服务器环境里的 → null（Codex 默认的 ~/.codex）。 */
export function remoteCodexHome(m: Pick<Machine, "facts">, rt: Pick<AgentRuntime, "remote"> | null): string | null {
  return rt?.remote?.configDir ?? m.facts?.codexHome ?? null;
}

/** 检测用的工作目录（3.2）：服务器上的 `clients/<实例编号>/tmp/`（助手握手时建好）。 */
export function remoteProbeCwd(home: string, instanceId: string): string {
  return posix.join(remoteInstanceDir(home, instanceId), "tmp");
}

/** fs.list 的一项。 */
export interface RemoteDirEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
}

export interface RemoteDenyReadInput {
  /** 服务器的 home（facts.home）。 */
  home: string;
  instanceId: string;
  /** 实际用的 CODEX_HOME；null 是 ~/.codex。 */
  codexHome: string | null;
  /** 这台机器上 Claude 条目实际用的配置目录；null 是 ~/.claude。 */
  claudeConfigDir: string | null;
  /**
   * 别的可能登录过的 CODEX_HOME（探测时服务器环境里的 `CODEX_HOME`）：条目换了配置目录时，它们的 auth.json 照样拒绝
   * （和 `~/.codex/auth.json` 总是拒绝一个道理）。
   */
  otherCodexHomes?: readonly (string | null)[];
  /**
   * 经助手的 fs.list 现列一层；目录不在返回 null。连不上抛 MachineUnavailableError。
   * prefix：只要名字以它开头的（助手在截到 1000 个之前筛，/tmp 有几万个条目时也找得全 ssh-*）。
   */
  list(dir: string, opts?: { prefix?: string }): Promise<RemoteDirEntry[] | null>;
  /** 经助手的 fs.statBatch（follow=false）看一批路径的样子，不跟随符号链接（和 paths 一一对应；不存在为 null）。控制套接字的候选用。 */
  lstat(paths: readonly string[]): Promise<(RemoteDirEntry["type"] | null)[]>;
  /** 服务器上这个用户的 uid（facts.uid）：用户运行目录 `/run/user/<uid>` 按它算（root 整个 /run/user）。 */
  uid: number | null;
  /** 经助手的 fs.realpathBatch 解析一批路径（和 paths 一一对应；不存在、解析不了为 null）。连不上抛 MachineUnavailableError。 */
  realpath(paths: readonly string[]): Promise<(string | null)[]>;
  /** 列完以后问一次：CODEX_HOME 是不是没列出来（要整个拒绝）。整个拒绝的那一条也要解析符号链接，所以放在这里加。 */
  codexHomeUnlisted?: () => boolean;
  /** 解析后盖住了 home、实例目录、要去掉的条目，不对的控制套接字候选，列不全的目录记一条。 */
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** fs.statBatch 的样子换成 deny-read-extra 的：助手把套接字、FIFO、设备都报成 "other"，当套接字（拒绝 FIFO、设备也无害）。 */
function nodeKindOf(t: RemoteDirEntry["type"] | null): NodeKind | null {
  return t === null ? null : t === "other" ? "socket" : t;
}

/** fs.list 的一项换成 deny-read-extra 用的样子（套接字在 fs.list 里是 "other"）。 */
function listedOf(entries: RemoteDirEntry[] | null): ListedEntry[] | null {
  return entries === null ? null : entries.map((e) => ({ name: e.name, dir: e.type === "dir", socket: e.type === "other" }));
}

const CODEX_SQLITE_FILE = /\.sqlite(?:-wal|-shm|-journal)?$/;

/** 照本机清单（S/runtime/env.ts 的 denyReadEntries）的那几条凭据，换成服务器的 home。 */
const HOME_DENY_ENTRIES: readonly (readonly string[])[] = [
  [".ssh"],
  [".aws"],
  [".azure"],
  [".config", "gcloud"],
  [".config", "gh"],
  [".gnupg"],
  [".docker", "config.json"],
  [".kube", "config"],
  [".netrc"],
  [".git-credentials"],
  [".npmrc"],
  [".pypirc"],
  // 照本机：不管条目用哪个配置目录，默认位置的 Claude 登录凭据总是拒绝（服务器上原来用 ~/.claude 登录过、后来条目换了目录的）
  [".claude", ".credentials.json"],
  // Claude 的全局配置（没设 CLAUDE_CONFIG_DIR 时在 home 下、不在 ~/.claude 里）：MCP 服务的 env、headers 令牌，可能还有 primaryApiKey
  [".claude.json"],
  // 同理：Codex 条目换了 CODEX_HOME，默认位置的 Codex 登录凭据照样拒绝（服务器上原来在 ~/.codex 跑过 codex login 的）
  [".codex", "auth.json"],
];

/**
 * 服务器上的拒绝读取清单（8.4，D-350 修订 D-166），全是 posix 路径。服务器沙箱里的 Codex（Agent、项目检查、沙箱探测）都用这一份
 * （deny-read.ts 的 remoteDenyReadEntries 也调它），改一处就够：
 * - home 下各 CLI 的凭据（照本机清单 env.ts，换成服务器的 home），加 `~/.claude/.credentials.json`、`~/.claude.json`、`~/.codex/auth.json`
 *   和 otherCodexHomes 的 auth.json；
 * - Claude 条目实际用的配置目录，整个（填了别的目录时 `~/.claude` 的凭据照上一条照样拒绝；那个目录里的 `.claude.json` 随整个目录）；
 * - CODEX_HOME 的 auth.json、sessions/、archived_sessions/，和顶层现有的 sqlite 文件（每次现列，照 D-312）；
 * - 助手自己的文件：本实例的 runs/、instance.json、helper.lock、helper.pid 和现列出来的其他 helper.*；
 * - clients/ 下别的实例的整个目录（别的实例的 worktree）；
 * - 控制套接字（D-Bus、systemd、Docker、用户运行目录……，runtime/deny-read-extra.ts）：联网的沙箱放开了 AF_UNIX，经它们能在沙箱外跑命令。只加存在的；
 *   候选只解析上级目录，最后一级不跟随（助手的 fs.statBatch follow=false），只留真套接字、真目录（vetControlSockets）；
 *   /tmp 的 ssh-*、/run/systemd 的 io.systemd.* 让助手按前缀筛了再列（/tmp 常有上万个条目，列 1000 个就截断）；
 * 最后经助手把符号链接换成真实路径（bubblewrap 挂不上符号链接）；解析后是 `/` 或者盖住 home、实例目录的去掉、记警告。
 * 本机的数据目录、主密钥、记忆、outputs/ 在服务器上不存在，不列；Windows 那几条不列。
 * 列目录的错由 `list` 自己决定抛还是当没有（返回 null）。
 */
export async function remoteDenyRead(input: RemoteDenyReadInput): Promise<string[]> {
  const h = input.home;
  const j = (...p: string[]) => posix.join(...p);
  const codexHome = input.codexHome ?? j(h, ".codex");
  const instanceDir = remoteInstanceDir(h, input.instanceId);
  const clientsDir = posix.dirname(instanceDir);
  const claudeDir = input.claudeConfigDir && input.claudeConfigDir.startsWith("/") ? posix.normalize(input.claudeConfigDir) : j(h, ".claude");
  // /run/systemd、/tmp 只是找控制套接字，尽力而为：按前缀筛了再列；列不出来、筛完还超过上限列不全的当没有、记警告（断线照样抛）
  const bestEffort = (dir: string, prefix: string) =>
    input.list(dir, { prefix }).catch((e: unknown) => {
      if (isMachineUnavailableError(e)) throw e;
      input.warn?.(`列不出服务器上 ${dir} 里 ${prefix}* 的条目，这次不找里面的控制套接字（这一类套接字在沙箱里连得上）`, { error: e instanceof Error ? e.message : String(e) });
      return null;
    });
  const [codexEntries, ownEntries, clientEntries, runSystemd, tmp] = await Promise.all([
    input.list(codexHome),
    input.list(instanceDir),
    input.list(clientsDir),
    bestEffort("/run/systemd", "io.systemd."),
    bestEffort("/tmp", "ssh-"),
  ]);
  const helperFiles = new Set(["helper.lock", "helper.pid", ...(ownEntries ?? []).filter((e) => e.name.startsWith("helper.")).map((e) => e.name)]);
  const list = [
    ...HOME_DENY_ENTRIES.map((segs) => j(h, ...segs)),
    claudeDir,
    ...(input.otherCodexHomes ?? []).filter((d): d is string => !!d && d.startsWith("/")).map((d) => j(posix.normalize(d), "auth.json")),
    j(codexHome, "auth.json"),
    j(codexHome, "sessions"),
    j(codexHome, "archived_sessions"),
    ...(codexEntries ?? [])
      .filter((e) => e.type === "file" && CODEX_SQLITE_FILE.test(e.name))
      .map((e) => j(codexHome, e.name))
      .sort(),
    j(instanceDir, "runs"),
    j(instanceDir, "instance.json"),
    ...[...helperFiles].sort().map((n) => j(instanceDir, n)),
    ...(clientEntries ?? [])
      .filter((e) => e.name !== input.instanceId && (e.type === "dir" || e.type === "symlink"))
      .map((e) => j(clientsDir, e.name))
      .sort(),
    ...(input.codexHomeUnlisted?.() ? [codexHome] : []),
  ];
  const fixed = [...new Set(list)];
  // 控制套接字（联网的沙箱放开了 AF_UNIX，经它们能在沙箱外跑命令）：上级目录和清单一起由助手解析成真实路径，最后一级不跟随
  const candidates = controlSocketCandidates(input.uid, { runSystemd: listedOf(runSystemd), tmp: listedOf(tmp) }).filter((p) => !fixed.includes(p));
  const parents = controlSocketParents(candidates);
  const resolved = await input.realpath([...fixed, ...parents]);
  if (resolved.length !== fixed.length + parents.length) throw new Error(`服务器回的真实路径条数不对：要 ${fixed.length + parents.length} 条，回了 ${resolved.length} 条`);
  const finals = controlSocketFinals(candidates, parents, resolved.slice(fixed.length));
  const toStat = [...new Set(finals.filter((f): f is string => f !== null))];
  const types = toStat.length > 0 ? await input.lstat(toStat) : [];
  if (types.length !== toStat.length) throw new Error(`服务器回的文件样子条数不对：要 ${toStat.length} 条，回了 ${types.length} 条`);
  const typeOf = new Map(toStat.map((f, n) => [f, nodeKindOf(types[n] ?? null)]));
  const v = vetControlSockets({ candidates, finals, kinds: finals.map((f) => (f === null ? null : (typeOf.get(f) ?? null))), uid: input.uid });
  for (const d of v.dropped) input.warn?.("服务器上控制套接字的候选不对（符号链接、类型或位置不对），不加进拒绝读取", d);
  const r = resolveDenyRead({
    paths: [...fixed, ...v.kept.map((k) => k.path)],
    real: [...resolved.slice(0, fixed.length), ...v.kept.map((k) => k.real)],
    optional: new Set(v.kept.map((k) => k.path)),
    protect: [h, instanceDir],
  });
  for (const s of r.skipped) input.warn?.("服务器上拒绝读取的条目是符号链接，真实位置盖住了 home 或实例目录，这一条去掉", s);
  return r.paths;
}
