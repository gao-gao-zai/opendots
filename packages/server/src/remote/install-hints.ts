// SPDX-License-Identifier: GPL-3.0-or-later
// 检测缺什么（m7-spec 2.3、9.2）：探测脚本收集的事实对照要求生成检测表，缺的每一项给一条在服务器上要跑的命令，
// 用户复制过去自己跑。OpenDots 不替用户 sudo、不替用户装系统软件。
// 命令按发行版（/etc/os-release 的 ID、ID_LIKE）给 apt、dnf 的写法，别的发行版只给官方文档链接。
// 9.2"没核对过的不写进去"：只写在真服务器（a reference host，Ubuntu 24.04.3）上核对过的命令——
// `apt-get install -y git`、`apt-get install -y bubblewrap`（`apt-cache policy`、`apt-get -s install` 核对过，2026-11-29），
// `npm install -g @openai/codex`（服务器上的 codex 就在 npm 全局目录 /usr/lib/node_modules/@openai/codex 下）。
// 别的（NodeSource 的安装脚本、git-core PPA、dnf 系的写法、claude 的 install.sh）还没核对，只给文档链接和说明，
// 核对过以后再把命令补进来。`verified` 恒等于 command 不为 null。
import { CLAUDE_MIN_CLI_VERSION, CLAUDE_TESTED_SDK_VERSION } from "@opendots/adapter-claude";
import { compareVersions, TESTED_CODEX_VERSION, versionMessage } from "@opendots/adapter-codex";
import { REMOTE_GIT_MIN_VERSION, type Machine, type MachineCheckRow, type MachineFacts, type RemoteIsolation, type RemoteLogin, type RemoteProgram } from "@opendots/contracts";
import { archName, unsupportedReason, type ProbeFacts, type ProgramFact } from "./facts.ts";

export type HintItem = "node" | "npm" | "git" | "bwrap" | "codex" | "claude";
export type DistroFamily = "apt" | "dnf" | "other";

const CODEX_REQUIREMENT = `App Server 协议基线 ${TESTED_CODEX_VERSION}`;

export interface InstallHint {
  item: HintItem;
  family: DistroFamily;
  /** 在服务器上要跑的命令（一行，可能带 &&）；没核对过、只给文档链接时为 null。 */
  command: string | null;
  docUrl: string;
  /** 这条命令有没有在真服务器上核对过（没核对过的不给命令，所以等于 command 不为 null）。 */
  verified: boolean;
  /** 补充说明（没有 sudo 时怎么办、装到哪了）。 */
  note: string | null;
}

/** 最低版本（2.3 的表、第 20 节第 5、6 题）。 */
export const REMOTE_REQUIREMENTS = Object.freeze({ nodeMajor: 22, git: REMOTE_GIT_MIN_VERSION, claude: CLAUDE_MIN_CLI_VERSION });

/** 按 /etc/os-release 的 ID、ID_LIKE 分：debian 系用 apt，fedora / rhel 系用 dnf。 */
export function distroFamily(os: { id: string | null; idLike: readonly string[] }): DistroFamily {
  const ids = [os.id ?? "", ...os.idLike].map((s) => s.toLowerCase());
  if (ids.some((i) => i === "debian" || i === "ubuntu")) return "apt";
  if (ids.some((i) => i === "fedora" || i === "rhel" || i === "centos")) return "dnf";
  return "other";
}

const DOCS: Record<HintItem, string> = {
  node: "https://nodejs.org/en/download",
  npm: "https://nodejs.org/en/download",
  git: "https://git-scm.com/downloads/linux",
  bwrap: "https://github.com/containers/bubblewrap",
  codex: "https://github.com/openai/codex",
  claude: "https://code.claude.com/docs/en/setup",
};

const NODE_NOTE = "发行版自带的 Node 通常太旧。没有 sudo 时可以用 nvm（https://github.com/nvm-sh/nvm）装在自己的 home 下，装好后在机器设置里填 node 的绝对路径。";

/** 核对过的命令（9.2）。 */
function verified(item: HintItem, family: DistroFamily, command: string, note: string | null = null): InstallHint {
  return { item, family, command, docUrl: DOCS[item], verified: true, note };
}

/** 没核对过的：只给文档链接和说明（9.2"没核对过的不写进去"）。 */
function docsOnly(item: HintItem, family: DistroFamily, note: string | null = null): InstallHint {
  return { item, family, command: null, docUrl: DOCS[item], verified: false, note };
}

/** 一项缺了（或版本不够）时给的命令。`outdated` 为真时给升级的说明（目前只有 git 不一样）。 */
export function installHint(item: HintItem, os: { id: string | null; idLike: readonly string[] }, outdated = false): InstallHint {
  const fam = distroFamily(os);
  switch (item) {
    case "node":
    case "npm": {
      const nodeNote = fam === "apt" || fam === "dnf" ? `可以用 NodeSource 的软件源装（https://github.com/nodesource/distributions）。${NODE_NOTE}` : NODE_NOTE;
      return docsOnly(item, fam, item === "npm" ? `npm 随 Node 一起装。${nodeNote}` : nodeNote);
    }
    case "git":
      if (fam === "apt") {
        return outdated ? docsOnly(item, fam, "发行版自带的 git 低于 2.38 时，Ubuntu 可以用 git-core 的 PPA（https://launchpad.net/~git-core/+archive/ubuntu/ppa）。") : verified(item, fam, "sudo apt-get install -y git");
      }
      return docsOnly(item, fam);
    case "bwrap": {
      const note = "没有 bubblewrap 时，这台机器上的 Codex 只能完全访问（8.3）。";
      if (fam === "apt") return verified(item, fam, "sudo apt-get install -y bubblewrap", note);
      return docsOnly(item, fam, note);
    }
    case "codex":
      return verified(item, fam, "npm install -g @openai/codex", "npm 的全局目录要有写权限（root，或者用 nvm 装的 Node）。装好后在服务器上登录 codex。");
    case "claude":
      return docsOnly(item, fam, "照官方文档装 claude（默认装到 ~/.local/bin/claude）。也可以在机器页点\"让服务器装 SDK\"，用 SDK 自带的 claude。");
  }
}

// ---------- 检测表 ----------

export type CheckItem = "os" | "node" | "git" | "codex" | "claude" | "bwrap" | "isolation" | "proxy";
export type CheckStatus = "ok" | "warn" | "missing" | "outdated" | "unsupported";

export interface CheckRow {
  item: CheckItem;
  /** 要求（显示在"要求"一栏）。 */
  required: string;
  status: CheckStatus;
  /** 结果（显示在"结果"一栏）。 */
  detail: string;
  hint: InstallHint | null;
  /** 这一项不满足时这台机器能不能连（os、node 不满足就不能连）。 */
  blocking: boolean;
}

function versionOrUnknown(p: ProgramFact): string {
  return p.version ?? "版本未知";
}

function programRow(
  item: "git" | "codex" | "claude" | "bwrap",
  p: ProgramFact,
  os: ProbeFacts["osRelease"],
  required: string,
  min: string | null,
): CheckRow {
  if (p.path === null) {
    const detail = p.source === "setting_bad" ? "机器设置里填的路径不存在或不能执行" : "没找到";
    return { item, required, status: item === "bwrap" ? "warn" : "missing", detail, hint: installHint(item, os), blocking: false };
  }
  if (min !== null && (p.version === null || compareVersions(p.version, min) < 0)) {
    return { item, required, status: "outdated", detail: `${versionOrUnknown(p)}（${p.path}）`, hint: installHint(item, os, true), blocking: false };
  }
  return { item, required, status: "ok", detail: `${versionOrUnknown(p)}（${p.path}）`, hint: null, blocking: false };
}

/**
 * 检测表（2.3）：系统、Node、git、codex、claude、沙箱程序、进程隔离、代理。
 * 登录状态、`codex sandbox` 探测、SDK 是连上以后经助手测的（A1、A2、W1 往表里补行），这里不出。
 * 进程隔离按事实推测（root 加系统 systemd、systemd 用户实例、其余进程组），实际用哪种以助手 HELLO 报的为准。
 */
export function detectionTable(f: ProbeFacts, opts: { machineProxy?: boolean } = {}): CheckRow[] {
  const rows: CheckRow[] = [];
  const os = f.osRelease;
  const arch = archName(f.arch);
  const osOk = f.kernel === "Linux" && arch !== null;
  rows.push({
    item: "os",
    required: "Linux x64 或 arm64",
    status: osOk ? "ok" : "unsupported",
    detail: `${os.prettyName ?? f.kernel} ${arch ?? f.arch}，${f.libc}`,
    hint: null,
    blocking: !osOk,
  });

  const node = f.programs.node;
  const nodeProblem = osOk ? unsupportedReason(f, REMOTE_REQUIREMENTS.nodeMajor) : null;
  rows.push({
    item: "node",
    required: `≥ ${REMOTE_REQUIREMENTS.nodeMajor}`,
    status: nodeProblem === null ? "ok" : node.path === null ? "missing" : "outdated",
    detail: nodeProblem ?? `${versionOrUnknown(node)}（${node.path}）`,
    hint: nodeProblem === null ? null : installHint("node", os),
    blocking: nodeProblem !== null,
  });

  rows.push(programRow("git", f.programs.git, os, `≥ ${REMOTE_REQUIREMENTS.git}`, REMOTE_REQUIREMENTS.git));

  const codex = programRow("codex", f.programs.codex, os, CODEX_REQUIREMENT, null);
  if (codex.status === "ok") {
    const msg = versionMessage(f.programs.codex.version);
    if (msg) {
      codex.status = "warn";
      codex.detail = `${codex.detail}：${msg}`;
    }
  }
  rows.push(codex);
  const claude = programRow("claude", f.programs.claude, os, `≥ ${REMOTE_REQUIREMENTS.claude}，或者用 SDK 自带的`, REMOTE_REQUIREMENTS.claude);
  // claude 可以不装，用 SDK 自带的（8.2，EDGE-5）：没找到不算缺了必需的（机器设置里填错了路径的照样算）。SDK 连上后才测，这里只提醒
  if (claude.status === "missing" && f.programs.claude.source !== "setting_bad") {
    claude.status = "warn";
    claude.detail = `${claude.detail}：可以不装，用 Claude Agent SDK 自带的`;
  }
  rows.push(claude);
  rows.push(programRow("bwrap", f.programs.bwrap, os, "有 bubblewrap（Codex 的沙箱）", null));

  const iso =
    f.uid === 0 && f.systemd.system
      ? { status: "ok" as const, detail: "预计用系统 systemd 的 scope（root 登录）" }
      : f.systemd.user
        ? { status: "ok" as const, detail: "预计用 systemd 用户 scope" }
        : { status: "warn" as const, detail: "预计只能用进程组：逃出进程组的进程靠环境变量标记和后代记录兜底" };
  rows.push({ item: "isolation", required: "systemd 用户 scope / 委派 cgroup / 进程组", ...iso, hint: null, blocking: false });

  const serverProxy = f.proxies.find((p) => p.name.toLowerCase() === "https_proxy") ?? f.proxies.find((p) => p.host !== null);
  rows.push({
    item: "proxy",
    required: "机器设置里的，或服务器环境里的",
    status: "ok",
    detail: opts.machineProxy
      ? "用机器设置里的代理"
      : serverProxy
        ? `用服务器的 ${serverProxy.name}（${serverProxy.host ?? "主机已打码"}，值不回本机）`
        : "服务器环境里没有代理变量",
    hint: null,
    blocking: false,
  });
  return rows;
}

// ---------- 机器页的检测表（m7-spec 13.1）：按读模型里存的 MachineFacts 算 ----------
// 读模型里只有核对过、打过码的事实（3.5），没有程序的来源，所以"机器设置里填的路径不对"按"填了路径、却没找到程序"推。
// 比探测时的表多五行：codex、claude 的登录状态（探测脚本跑的只读检查，2.3、9.2）、Claude Agent SDK（8.2）、
// 沙箱探测（8.3）、实际的进程隔离方式（助手在握手里报的，4.1）。

const ISOLATION_TEXT: Record<RemoteIsolation, string> = {
  systemd_user_scope: "systemd 用户 scope",
  systemd_system_scope: "系统 systemd 的 scope（root 登录）",
  cgroup: "委派的 cgroup v2 子树",
  pgroup: "进程组：逃出进程组的进程靠环境变量标记和后代记录兜底",
};

function programText(p: RemoteProgram): string {
  return `${p.version ?? "版本未知"}（${p.path}）`;
}

function machineProgramRow(
  item: "git" | "codex" | "claude" | "bwrap",
  p: RemoteProgram | null,
  os: MachineFacts["distro"],
  required: string,
  min: string | null,
  settingPath: string | undefined,
): MachineCheckRow {
  const distro = { id: os.id, idLike: os.idLike };
  if (p === null) {
    const detail = settingPath ? `机器设置里填的路径（${settingPath}）不存在或不能执行` : "没找到";
    return { item, required, status: item === "bwrap" ? "warn" : "missing", detail, hint: installHint(item, distro), blocking: false };
  }
  if (min !== null && (p.version === null || compareVersions(p.version, min) < 0)) {
    return { item, required, status: "outdated", detail: programText(p), hint: installHint(item, distro, true), blocking: false };
  }
  return { item, required, status: "ok", detail: programText(p), hint: null, blocking: false };
}

/**
 * 登录状态的一行（2.3、9.2）：已登录 ok；只读检查说没登录 warn（用自定义提供方的可以不登录，不挡）；不知道 unknown。
 * 不教怎么登录（网页表下面写一句 CC Switch）。这一项加上之前存下的事实里没有：写"点重新检测"。
 */
function loginRow(item: "codex_login" | "claude_login", l: RemoteLogin | undefined): MachineCheckRow {
  const required = "能用（OpenDots 只检测，登录由你在服务器上管）";
  if (l === undefined) return { item, required, status: "unknown", detail: "还没检测：点“重新检测”", hint: null, blocking: false };
  const status = l.state === "logged_in" ? "ok" : l.state === "not_logged_in" ? "warn" : "unknown";
  return { item, required, status, detail: l.detail, hint: null, blocking: false };
}

/** 这条连接上沙箱探测最近一次出错（registry 的 sandboxProbeFailure，只在内存里）。 */
export interface SandboxProbeFailureInfo {
  error: string;
  attempts: number;
}

/**
 * 机器页的检测表（2.3）。还没探测过（facts 为 null）返回 null。
 * sandboxProbeFailure：这次连上后的沙箱探测出错了（8.3，N1 复核第 2 条），沙箱那行写出错误、会自动再试。
 */
export function machineDetectionTable(m: Pick<Machine, "facts" | "settings">, opts: { sandboxProbeFailure?: SandboxProbeFailureInfo | null } = {}): MachineCheckRow[] | null {
  const f = m.facts;
  if (f === null) return null;
  const paths = m.settings.paths;
  const os = f.distro;
  const distro = { id: os.id, idLike: os.idLike };
  const rows: MachineCheckRow[] = [];

  const osOk = f.os === "linux" && (f.arch === "x64" || f.arch === "arm64");
  rows.push({ item: "os", required: "Linux x64 或 arm64", status: osOk ? "ok" : "unsupported", detail: `${os.prettyName ?? f.os} ${f.arch}，${f.libc}`, hint: null, blocking: !osOk });

  const node = f.programs.node;
  const need = REMOTE_REQUIREMENTS.nodeMajor;
  const major = node?.version ? Number(node.version.split(".")[0]) : null;
  if (node === null) {
    const detail = paths.node ? `机器设置里填的 node 路径（${paths.node}）不存在或不能执行` : `服务器上没有 Node ${need} 以上`;
    rows.push({ item: "node", required: `≥ ${need}`, status: "missing", detail, hint: installHint("node", distro), blocking: true });
  } else if (major === null || !(major >= need)) {
    rows.push({ item: "node", required: `≥ ${need}`, status: "outdated", detail: `${programText(node)}，低于 ${need}`, hint: installHint("node", distro), blocking: true });
  } else {
    rows.push({ item: "node", required: `≥ ${need}`, status: "ok", detail: programText(node), hint: null, blocking: false });
  }

  rows.push(machineProgramRow("git", f.programs.git, os, `≥ ${REMOTE_REQUIREMENTS.git}`, REMOTE_REQUIREMENTS.git, paths.git));
  const codex = machineProgramRow("codex", f.programs.codex, os, CODEX_REQUIREMENT, null, paths.codex);
  if (codex.status === "ok") {
    const msg = versionMessage(f.programs.codex?.version ?? null);
    if (msg) {
      codex.status = "warn";
      codex.detail = `${codex.detail}：${msg}`;
    }
  }
  rows.push(codex);
  rows.push(loginRow("codex_login", f.logins?.codex));
  const sdk = f.claudeSdk;
  const claude = machineProgramRow("claude", f.programs.claude, os, `≥ ${REMOTE_REQUIREMENTS.claude}，或者用 SDK 自带的`, REMOTE_REQUIREMENTS.claude, paths.claude);
  // claude 可以不装（8.2，EDGE-5）：没找到、机器设置里也没填时用 SDK 自带的。SDK 是测过的版本就算满足，没装 SDK 时只提醒（SDK 那行说要装）。
  // 机器设置里填了路径却找不到的照样算缺：会照填的路径起，起不来。
  if (claude.status === "missing" && !paths.claude) {
    const bundled = sdk !== null && sdk.version === CLAUDE_TESTED_SDK_VERSION;
    claude.status = bundled ? "ok" : "warn";
    claude.detail = bundled ? "没装，用 Claude Agent SDK 自带的" : "没装：可以不装，装了 Claude Agent SDK 后用它自带的";
    if (bundled) claude.hint = null;
  }
  rows.push(claude);
  rows.push(loginRow("claude_login", f.logins?.claude));

  const sdkRequired = `服务器自己从 npm 装的 ${CLAUDE_TESTED_SDK_VERSION}`;
  if (sdk === null) {
    rows.push({ item: "claude_sdk", required: sdkRequired, status: "missing", detail: "没装：点“让服务器装 SDK”", hint: null, blocking: false });
  } else if (sdk.version !== CLAUDE_TESTED_SDK_VERSION) {
    rows.push({ item: "claude_sdk", required: sdkRequired, status: "outdated", detail: `${sdk.version}（${sdk.dir}）：点“让服务器装 SDK”装 ${CLAUDE_TESTED_SDK_VERSION}`, hint: null, blocking: false });
  } else {
    rows.push({ item: "claude_sdk", required: sdkRequired, status: "ok", detail: `${sdk.version}（${sdk.dir}）`, hint: null, blocking: false });
  }

  rows.push(machineProgramRow("bwrap", f.programs.bwrap, os, "有 bubblewrap（Codex 的沙箱）", null, undefined));
  const sb = f.sandbox;
  const pf = opts.sandboxProbeFailure ?? null;
  const pfText = pf === null ? "" : `探测出错了（这次连上后已经试了 ${pf.attempts} 次）：${pf.error}。会自动再试，也可以点“重新检测”`;
  rows.push({
    item: "sandbox",
    required: "codex sandbox 探测通过",
    status: sb === null ? (pf === null ? "unknown" : "warn") : sb.state === "ok" ? "ok" : "warn",
    detail:
      sb === null
        ? pf === null
          ? "还没探测"
          : `还没探测完：${pfText}。探测完之前这台机器上的 Codex 不派活`
        : `${sb.state === "ok" ? "探测通过" : `没过：${sb.reason}。这台机器的 Codex 只能完全访问`}${pf === null ? "" : `（这是上次的结果；${pfText}）`}`,
    hint: null,
    blocking: false,
  });

  const iso = f.isolation;
  rows.push({
    item: "isolation",
    required: "systemd 用户 scope / 委派 cgroup / 进程组",
    status: iso === null ? (f.systemdUser ? "ok" : "unknown") : iso === "pgroup" ? "warn" : "ok",
    detail:
      iso !== null
        ? ISOLATION_TEXT[iso]
        : f.systemdUser
          ? "预计用 systemd 用户 scope（连上后以助手报的为准）"
          : "连上后由助手报（root 用系统 systemd 的 scope，都没有时只能用进程组）",
    hint: null,
    blocking: false,
  });

  const mine = m.settings.proxy;
  const serverProxy = (["https", "http", "all"] as const).find((k) => f.proxy[k] !== null);
  const NAME = { https: "HTTPS_PROXY", http: "HTTP_PROXY", all: "ALL_PROXY" } as const;
  rows.push({
    item: "proxy",
    required: "机器设置里的，或服务器环境里的",
    status: "ok",
    detail:
      mine.https || mine.http || mine.all
        ? "用机器设置里的代理"
        : serverProxy
          ? `用服务器的 ${NAME[serverProxy]}（${f.proxy[serverProxy]}，值不回本机）`
          : "服务器环境里没有代理变量",
    hint: null,
    blocking: false,
  });
  return rows;
}
