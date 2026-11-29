// SPDX-License-Identifier: GPL-3.0-or-later
// 检测缺什么（m7-spec 2.3、9.2）：探测脚本收集的事实对照要求生成检测表，缺的每一项给一条在服务器上要跑的命令，
// 用户复制过去自己跑。OpenDots 不替用户 sudo、不替用户装系统软件。
// 命令按发行版（/etc/os-release 的 ID、ID_LIKE）给 apt、dnf 的写法，别的发行版只给官方文档链接。
// 命令文字按 2026-11 的官方文档写（NodeSource 的 DEV_README、code.claude.com/docs/en/setup、Codex 的 npm 包）；
// `verified` 记有没有在真服务器（a reference host，Ubuntu 24.04）上核对过：核对过的是 apt 源里确有 git、bubblewrap，
// 服务器上的 node 就是 NodeSource 装的、codex 就是 npm -g 装的。其余的要在实测（X1、X2、X12）时再核对一遍。
import { CLAUDE_MIN_CLI_VERSION } from "@opendots/adapter-claude";
import { compareVersions, versionMessage } from "@opendots/adapter-codex";
import { archName, unsupportedReason, type ProbeFacts, type ProgramFact } from "./facts.ts";

export type HintItem = "node" | "npm" | "git" | "bwrap" | "codex" | "claude";
export type DistroFamily = "apt" | "dnf" | "other";

export interface InstallHint {
  item: HintItem;
  family: DistroFamily;
  /** 在服务器上要跑的命令（一行，可能带 &&）；只给文档链接时为 null。 */
  command: string | null;
  docUrl: string;
  /** 这条命令有没有在真服务器上核对过。 */
  verified: boolean;
  /** 补充说明（没有 sudo 时怎么办、装到哪了）。 */
  note: string | null;
}

/** 最低版本（2.3 的表、第 20 节第 5、6 题）。 */
export const REMOTE_REQUIREMENTS = Object.freeze({ nodeMajor: 22, git: "2.38.0", claude: CLAUDE_MIN_CLI_VERSION });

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

function hint(item: HintItem, family: DistroFamily, command: string | null, verified: boolean, note: string | null = null): InstallHint {
  return { item, family, command, docUrl: DOCS[item], verified: command !== null && verified, note };
}

/** 一项缺了（或版本不够）时给的命令。`outdated` 为真时给升级的写法（目前只有 git 不一样）。 */
export function installHint(item: HintItem, os: { id: string | null; idLike: readonly string[] }, outdated = false): InstallHint {
  const fam = distroFamily(os);
  switch (item) {
    case "node":
    case "npm": {
      const note = item === "npm" ? `npm 随 Node 一起装。${NODE_NOTE}` : NODE_NOTE;
      if (fam === "apt") {
        return hint(
          item,
          fam,
          "sudo apt install -y curl && curl -fsSL https://deb.nodesource.com/setup_lts.x -o nodesource_setup.sh && sudo -E bash nodesource_setup.sh && sudo apt install -y nodejs",
          false,
          note,
        );
      }
      if (fam === "dnf") {
        return hint(
          item,
          fam,
          "sudo yum install -y curl && curl -fsSL https://rpm.nodesource.com/setup_lts.x -o nodesource_setup.sh && sudo bash nodesource_setup.sh && sudo yum install -y nodejs",
          false,
          note,
        );
      }
      return hint(item, fam, null, false, note);
    }
    case "git":
      if (fam === "apt") {
        return outdated
          ? hint(item, fam, "sudo add-apt-repository -y ppa:git-core/ppa && sudo apt-get update && sudo apt-get install -y git", false, "发行版自带的 git 低于 2.38 时，Ubuntu 可以用 git-core 的 PPA。")
          : hint(item, fam, "sudo apt-get install -y git", true);
      }
      if (fam === "dnf") return hint(item, fam, "sudo dnf install -y git", false);
      return hint(item, fam, null, false);
    case "bwrap": {
      const note = "没有 bubblewrap 时，这台机器上的 Codex 只能完全访问（8.3）。";
      if (fam === "apt") return hint(item, fam, "sudo apt-get install -y bubblewrap", true, note);
      if (fam === "dnf") return hint(item, fam, "sudo dnf install -y bubblewrap", false, note);
      return hint(item, fam, null, false, note);
    }
    case "codex":
      return hint(item, fam, "npm install -g @openai/codex", true, "npm 的全局目录要有写权限（root，或者用 nvm 装的 Node）。装好后在服务器上登录 codex。");
    case "claude":
      return hint(item, fam, "curl -fsSL https://claude.ai/install.sh | bash", false, "官方安装脚本装到 ~/.local/bin/claude。也可以在机器页点\"让服务器装 SDK\"，用 SDK 自带的 claude。");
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

  const codex = programRow("codex", f.programs.codex, os, "照本机的版本要求", null);
  if (codex.status === "ok") {
    const msg = versionMessage(f.programs.codex.version);
    if (msg) {
      codex.status = "warn";
      codex.detail = `${codex.detail}：${msg}`;
    }
  }
  rows.push(codex);
  rows.push(programRow("claude", f.programs.claude, os, `≥ ${REMOTE_REQUIREMENTS.claude}，或者用 SDK 自带的`, REMOTE_REQUIREMENTS.claude));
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
