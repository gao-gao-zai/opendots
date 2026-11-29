// SPDX-License-Identifier: GPL-3.0-or-later
// 探测脚本、助手报来的事实怎么校验（m7-spec 3.5 的"事实校验表"）。拒绝读取清单、环境变量、各种路径都是本机拿这些事实算的：
// HOME 带尾斜杠、经过符号链接、含 .. 或换行时，拒绝读取的条目和 Codex 规范化以后的路径对不上，~/.ssh 就悄悄没挡住。
// 所以逐项核对，有一项不合格就抛 FactError（握手失败，link 记 unsupported，原因写是哪一项），不退回默认值。
import { createHash } from "node:crypto";
import type { RemoteLogin } from "@opendots/contracts";
import { isCanonicalPosixPath, type HelperHello } from "@opendots/remote-helper/protocol";
import { isFetchBadPort } from "../proxy/ports.ts";

export class FactError extends Error {
  /** 哪一项事实不合格（探测输出里的键名，或 HELLO 里的字段名）。 */
  readonly fact: string;
  constructor(fact: string, message: string) {
    super(`服务器报来的事实不合格（${fact}）：${message}`);
    this.name = "FactError";
    this.fact = fact;
  }
}

export const PROGRAM_NAMES = ["node", "git", "codex", "claude", "bwrap", "npm"] as const;
export type ProgramName = (typeof PROGRAM_NAMES)[number];

/** 程序是从哪找到的（3.5 找 Node 的顺序）。`setting_bad`：机器设置里填的路径不存在或不能执行。 */
export const PROGRAM_SOURCES = ["setting", "setting_bad", "path", "login", "interactive", "dir", "node_dir"] as const;
export type ProgramSource = (typeof PROGRAM_SOURCES)[number];

export interface ProgramFact {
  /** 没找到时为 null。 */
  source: ProgramSource | null;
  /** 服务器上 realpath 后的路径；没找到时为 null。 */
  path: string | null;
  /** `--version` 输出的第一行（最多 200 个字符）。 */
  versionText: string | null;
  /** 按 semver 解析出来的版本；解析不了为 null（"版本未知"，按不满足要求处理）。 */
  version: string | null;
}

/**
 * 探测脚本跑 `codex login status` 得到的种类（2.3、9.2）：脚本只报这个，不报输出。空串是没找到 codex（没跑）；
 * `no_timeout` 是服务器上没有 timeout 命令（没跑）；`error:<退出码>` 是没跑成或者看不懂输出（codex 太旧、没有这个子命令）。
 */
export type CodexLoginToken = "" | "chatgpt" | "api_key" | "logged_in" | "not_logged_in" | "timeout" | "no_timeout" | `error:${number}`;
const CODEX_LOGIN_RE = /^(|chatgpt|api_key|logged_in|not_logged_in|timeout|no_timeout|error:\d{1,3})$/;

export interface ProxyFact {
  /** 变量名（`https_proxy`、`HTTPS_PROXY` 等）。 */
  name: string;
  /** 打码后的主机（`*.example.com`）；`NO_PROXY` 只收名字，为 null。 */
  host: string | null;
}

export interface ProbeFacts {
  kernel: string;
  arch: string;
  libc: "glibc" | "musl" | "unknown";
  osRelease: { id: string | null; idLike: string[]; versionId: string | null; prettyName: string | null };
  uid: number;
  userName: string | null;
  /** 这个 uid 的 home（`getent passwd` 取、realpath 过，等于环境里的 HOME）。 */
  home: string;
  /** sshd 起命令时的工作目录（realpath 过，等于 home），布局的根在它下面的 .opendots-remote/。 */
  cwd: string;
  env: { path: string; user: string | null; shell: string | null; lang: string | null; names: string[] };
  /** 探测时服务器环境里的 CODEX_HOME（realpath 过）；没设、目录不在为 null（Codex 默认的 ~/.codex）。 */
  codexHome: string | null;
  bootId: string;
  machineIdHash: string;
  programs: Record<ProgramName, ProgramFact>;
  /** codex 的登录状态（只读检查的种类，见 CodexLoginToken）。 */
  codexLogin: CodexLoginToken;
  /** `clients/<实例编号>/node` 指向的路径和它的 sha256（主连接第一行的第三个字段）。没找到 Node 时为 null。 */
  nodeLink: { path: string; sha256: string } | null;
  systemd: { user: boolean; system: boolean };
  cgroupV2: boolean;
  diskFreeKiB: number | null;
  proxies: ProxyFact[];
  installed: { helper: boolean; runSh: boolean; runner: boolean | null };
  /** 服务器自己 npm 装的 Claude Agent SDK（8.2）：正式目录（realpath 过）和 package.json 的版本；没装为 null。 */
  claudeSdk: { dir: string; version: string } | null;
}

// ---------- 单项规则 ----------

const utf8 = new TextDecoder("utf-8", { fatal: true });

function text(fact: string, b: Buffer, max: number): string {
  let s: string;
  try {
    s = utf8.decode(b);
  } catch {
    throw new FactError(fact, "不是合法的 UTF-8");
  }
  if (s.length > max) throw new FactError(fact, `太长（最多 ${max} 个字符）`);
  return s;
}

/** 不含 NUL、回车、换行的值（PATH、USER、SHELL、LANG 等）。 */
function line(fact: string, b: Buffer, max: number): string {
  const s = text(fact, b, max);
  if (/[\0\r\n]/.test(s)) throw new FactError(fact, "含 NUL、回车或换行");
  return s;
}

/**
 * 服务器上的路径：规范化的 posix 绝对路径（`path.posix.normalize` 后不变、不带尾斜杠），不含 NUL、换行、`..` 段，长度 ≤ 4096。
 * 别的块（A1 的 CODEX_HOME、A2 的 Claude 配置目录、D1 的 realpath 结果）也用这条。
 */
export function factPath(fact: string, value: string): string {
  if (!isCanonicalPosixPath(value)) throw new FactError(fact, `应是规范化的 posix 绝对路径（不带尾斜杠，不含 NUL、换行、.. 段，最长 4096）：${JSON.stringify(value.slice(0, 200))}`);
  return value;
}

function pathFact(fact: string, b: Buffer): string {
  return factPath(fact, text(fact, b, 4096));
}

function optional<T>(b: Buffer, f: (b: Buffer) => T): T | null {
  return b.length === 0 ? null : f(b);
}

function yesNo(fact: string, b: Buffer): boolean {
  const s = b.toString("latin1");
  if (s === "yes") return true;
  if (s === "no") return false;
  throw new FactError(fact, "应是 yes 或 no");
}

/** semver 的数字部分（带可选的预发布、构建标记）；解析不了为 null。 */
export function parseSemver(s: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(s);
  return m?.[1] ?? null;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_ENV_NAMES = 512;
const PROXY_NAMES = new Set(["http_proxy", "https_proxy", "all_proxy", "no_proxy"]);

// ---------- 整张表 ----------

/** 探测输出（parseProbeOutput 解出来的原始字节）→ 校验过的事实。缺项、多一项不合格都抛 FactError。 */
export function validateProbeFields(fields: ReadonlyMap<string, Buffer>): ProbeFacts {
  const get = (k: string): Buffer => {
    const v = fields.get(k);
    if (v === undefined) throw new FactError(k, "探测输出里没有这一项");
    return v;
  };

  const kernel = line("kernel", get("kernel"), 64);
  const arch = line("arch", get("arch"), 64);
  const libcText = line("libc", get("libc"), 16);
  if (libcText !== "glibc" && libcText !== "musl" && libcText !== "unknown") throw new FactError("libc", "应是 glibc、musl 或 unknown");

  const uidText = line("uid", get("uid"), 10);
  if (!/^\d{1,10}$/.test(uidText) || Number(uidText) > 0xffff_ffff) throw new FactError("uid", "应是非负整数");
  const uid = Number(uidText);

  const passwdHome = pathFact("passwd_home", get("passwd_home"));
  const envHomeRaw = get("env_home");
  if (envHomeRaw.length === 0) throw new FactError("env_home", "服务器的环境里没有 HOME，或者 HOME 指的目录不存在");
  const envHome = pathFact("env_home", envHomeRaw);
  if (envHome !== passwdHome) throw new FactError("env_home", `HOME（${envHome}）不是这个 uid 的 home（${passwdHome}）`);

  const cwd = pathFact("cwd", get("cwd"));
  // 布局的根按 sshd 的工作目录算（`R=.opendots-remote`、`sh .opendots-remote/run.sh`），拒绝读取、fs.* 的允许前缀按 home 算（3.4）：
  // 两者不一样（home 进不去时 sshd 退到 /，或者别的原因）时路径会悄悄错开，所以要求工作目录就是 home。
  if (cwd !== passwdHome) throw new FactError("cwd", `sshd 起命令时的工作目录（${cwd}）不是这个 uid 的 home（${passwdHome}）`);

  const envPath = line("env_path", get("env_path"), 32 * 1024);
  for (const seg of envPath.split(":")) {
    if (!seg.startsWith("/")) throw new FactError("env_path", `PATH 的每一段都应是绝对路径：${JSON.stringify(seg.slice(0, 200))}`);
  }
  const envUser = optional(get("env_user"), (b) => line("env_user", b, 256));
  const envShell = optional(get("env_shell"), (b) => line("env_shell", b, 4096));
  const envLang = optional(get("env_lang"), (b) => line("env_lang", b, 256));
  const codexHome = optional(get("codex_home"), (b) => pathFact("codex_home", b));

  const namesText = text("env_names", get("env_names"), 512 * 300);
  const names = [...new Set(namesText.split("\n").filter((n) => n !== ""))];
  if (names.length > MAX_ENV_NAMES) throw new FactError("env_names", `环境变量名超过 ${MAX_ENV_NAMES} 个`);
  for (const n of names) if (n.length > 256 || !ENV_NAME_RE.test(n)) throw new FactError("env_names", `环境变量名不合格：${JSON.stringify(n.slice(0, 100))}`);

  const bootText = line("boot_id", get("boot_id"), 64).trim().toLowerCase().replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(bootText)) throw new FactError("boot_id", "应是 32 位十六进制");
  const machineIdHash = line("machine_id_hash", get("machine_id_hash"), 64);
  if (!/^[0-9a-f]{64}$/.test(machineIdHash)) throw new FactError("machine_id_hash", "应是 64 位十六进制");

  const programs = {} as Record<ProgramName, ProgramFact>;
  for (const name of PROGRAM_NAMES) {
    const src = line(`${name}_src`, get(`${name}_src`), 32);
    if (src !== "" && !(PROGRAM_SOURCES as readonly string[]).includes(src)) throw new FactError(`${name}_src`, "来源不认识");
    const p = optional(get(`${name}_path`), (b) => pathFact(`${name}_path`, b));
    const versionText = optional(get(`${name}_ver`), (b) => line(`${name}_ver`, b, 200));
    if ((p === null) !== (src === "" || src === "setting_bad")) throw new FactError(`${name}_path`, "路径和来源对不上");
    programs[name] = { source: src === "" ? null : (src as ProgramSource), path: p, versionText, version: versionText === null ? null : parseSemver(versionText) };
  }

  const codexLogin = line("codex_login", get("codex_login"), 16);
  if (!CODEX_LOGIN_RE.test(codexLogin)) throw new FactError("codex_login", "不认识的登录状态");

  const linkRaw = get("node_link");
  let nodeLink: ProbeFacts["nodeLink"] = null;
  if (linkRaw.length > 0) {
    const lp = pathFact("node_link", linkRaw);
    if (lp !== programs.node.path) throw new FactError("node_link", "node 链接指向的不是选中的 Node");
    nodeLink = { path: lp, sha256: createHash("sha256").update(linkRaw).digest("hex") };
  } else if (programs.node.path !== null) {
    throw new FactError("node_link", "找到了 Node，但没建好 clients/<实例编号>/node 链接");
  }

  const disk = line("disk_free_kib", get("disk_free_kib"), 20);
  if (disk !== "" && !/^\d{1,18}$/.test(disk)) throw new FactError("disk_free_kib", "应是非负整数");

  const proxies: ProxyFact[] = [];
  for (const l of text("proxies", get("proxies"), 64 * 1024).split("\n")) {
    if (l === "") continue;
    const tab = l.indexOf("\t");
    const name = tab < 0 ? l : l.slice(0, tab);
    const host = tab < 0 ? "" : l.slice(tab + 1);
    if (!ENV_NAME_RE.test(name) || !PROXY_NAMES.has(name.toLowerCase())) throw new FactError("proxies", `不是代理变量：${JSON.stringify(name.slice(0, 100))}`);
    // 打码后的主机只拿来显示：字符不对就整个换成 ***，不算不合格
    proxies.push({ name, host: name.toLowerCase() === "no_proxy" ? null : /^[A-Za-z0-9.*[\]_-]{0,255}$/.test(host) ? host : "***" });
  }

  const runnerText = line("runner_installed", get("runner_installed"), 8);
  if (runnerText !== "yes" && runnerText !== "no" && runnerText !== "none") throw new FactError("runner_installed", "应是 yes、no 或 none");

  // 服务器上的 SDK（8.2）：目录和版本要么都有、要么都没有；目录在 <根>/claude-sdk/ 下面的不再核对（本机只拿来拼入口文件，助手是你的账号）
  const sdkDirRaw = get("claude_sdk_dir");
  const sdkVerText = line("claude_sdk_ver", get("claude_sdk_ver"), 100);
  let claudeSdk: ProbeFacts["claudeSdk"] = null;
  if (sdkDirRaw.length > 0 || sdkVerText !== "") {
    if (sdkDirRaw.length === 0 || sdkVerText === "") throw new FactError("claude_sdk_dir", "SDK 的目录和版本要么都有、要么都没有");
    if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(sdkVerText)) throw new FactError("claude_sdk_ver", "应是 x.y.z");
    claudeSdk = { dir: pathFact("claude_sdk_dir", sdkDirRaw), version: sdkVerText };
  }

  const osLine = (k: string) => optional(get(k), (b) => line(k, b, 256));
  const idLike = osLine("os_id_like");

  return {
    kernel,
    arch,
    libc: libcText,
    osRelease: {
      id: osLine("os_id"),
      idLike: idLike === null ? [] : idLike.split(/\s+/).filter((s) => s !== ""),
      versionId: osLine("os_version_id"),
      prettyName: osLine("os_pretty"),
    },
    uid,
    userName: optional(get("user_name"), (b) => line("user_name", b, 256)),
    home: passwdHome,
    cwd,
    env: { path: envPath, user: envUser, shell: envShell, lang: envLang, names },
    codexHome,
    bootId: bootText,
    machineIdHash,
    programs,
    codexLogin: codexLogin as CodexLoginToken,
    nodeLink,
    systemd: { user: yesNo("systemd_user", get("systemd_user")), system: yesNo("systemd_system", get("systemd_system")) },
    cgroupV2: yesNo("cgroup2", get("cgroup2")),
    diskFreeKiB: disk === "" ? null : Number(disk),
    proxies,
    installed: {
      helper: yesNo("helper_installed", get("helper_installed")),
      runSh: yesNo("runsh_installed", get("runsh_installed")),
      runner: runnerText === "none" ? null : runnerText === "yes",
    },
    claudeSdk,
  };
}

/**
 * 助手 HELLO 里的事实（3.5 表里 zod 管不到的部分）：转发端口不在 `isFetchBadPort` 的禁用表里。
 * boot id、身份、助手版本的格式 H1 的 helperHelloSchema 已经核过。`expectedHelperVersion` 给了就核对助手版本。
 */
export function validateHelloFacts(hello: HelperHello, expectedHelperVersion?: string): void {
  if (hello.forwardPort !== null && isFetchBadPort(hello.forwardPort)) throw new FactError("forwardPort", `转发端口 ${hello.forwardPort} 在 fetch 的禁用端口表里`);
  if (expectedHelperVersion !== undefined && hello.helperVersion !== expectedHelperVersion) {
    throw new FactError("helperVersion", "助手报的版本和本机传过去的不一样");
  }
}

/** 机器能不能用（1.2、3.5）：不是 Linux、架构不支持、没有 Node 22 以上都不能连。能用时为 null。 */
export function unsupportedReason(f: ProbeFacts, nodeMinMajor = 22): string | null {
  if (f.kernel !== "Linux") return `服务器不是 Linux（${f.kernel}），只支持 Linux 服务器`;
  if (archName(f.arch) === null) return `服务器的架构 ${f.arch} 不支持（只支持 x64、arm64）`;
  const node = f.programs.node;
  if (node.path === null) return node.source === "setting_bad" ? "机器设置里填的 node 路径不存在或不能执行" : `服务器上没有 Node ${nodeMinMajor} 以上`;
  const major = node.version === null ? null : Number(node.version.split(".")[0]);
  if (major === null || !(major >= nodeMinMajor)) return `服务器上的 Node ${node.version ?? "（版本未知）"} 低于 ${nodeMinMajor}`;
  return null;
}

/** uname -m → x64 / arm64；别的为 null。 */
export function archName(machine: string): "x64" | "arm64" | null {
  if (machine === "x86_64" || machine === "amd64") return "x64";
  if (machine === "aarch64" || machine === "arm64") return "arm64";
  return null;
}

/**
 * 探测结果里的登录状态 → MachineFacts.logins（2.3、9.2）。只有状态和本机写的一句说明，不带服务器输出的原文。
 * claude 没有可靠的只读检查命令（会联网、会刷新令牌的不跑），照实标"未知"。
 */
export function loginFacts(p: Pick<ProbeFacts, "codexLogin" | "programs">): { codex: RemoteLogin; claude: RemoteLogin } {
  return { codex: codexLoginFact(p.codexLogin, p.programs.codex.path !== null), claude: claudeLoginFact(p.programs.claude.path !== null) };
}

function codexLoginFact(t: CodexLoginToken, found: boolean): RemoteLogin {
  switch (t) {
    case "chatgpt":
      return { state: "logged_in", detail: "已登录（ChatGPT）" };
    case "api_key":
      return { state: "logged_in", detail: "已登录（API 密钥）" };
    case "logged_in":
      return { state: "logged_in", detail: "已登录" };
    case "not_logged_in":
      return { state: "not_logged_in", detail: "codex login status 说没登录（用自定义提供方、密钥放在环境变量里的可以不登录）" };
    case "timeout":
      return { state: "unknown", detail: "codex login status 10 秒没结束，登录状态未知" };
    case "no_timeout":
      return { state: "unknown", detail: "服务器上没有 timeout 命令，没检查登录状态" };
    case "":
      return { state: "unknown", detail: found ? "没检查登录状态" : "没找到 codex，没检查登录状态" };
    default:
      return { state: "unknown", detail: `codex login status 没跑成（退出码 ${t.slice("error:".length)}），可能是 codex 太旧，登录状态未知` };
  }
}

function claudeLoginFact(found: boolean): RemoteLogin {
  if (!found) return { state: "unknown", detail: "没找到 claude，没检查登录状态" };
  return { state: "unknown", detail: "claude 没有可靠的只读登录检查命令，登录状态未知（只看了装没装、版本）" };
}
