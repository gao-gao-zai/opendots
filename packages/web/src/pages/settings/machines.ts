// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 机器（m7-spec 13.1）的纯逻辑：状态的叫法、登记表单的核对（和 contracts、core 的规则一样算）、机器设置的表单、
// 各个按钮能不能点、放弃进程的确认文字（4.5）、删机器后要手动删的目录（第 20 节第 9 题）。MachinesSettings.tsx 用。
import {
  ENV_NAME_PATTERN,
  MACHINE_NAME_PATTERN,
  REMOTE_ROOT_DIR,
  RESERVED_INHERIT_ENV_NAMES,
  REMOTE_RUNTIME_KINDS,
  posixAbsPathProblem,
  proxyUrlProblem,
  remoteRuntimeName,
  sshAliasProblem,
  type MachineCheckRow,
  type MachineLinkState,
  type MachineSettings,
  type MachineUnconfirmedProcess,
  type MachineView,
} from "@opendots/contracts";
import type { DotKind } from "../../lib/status.ts";

export const machinesText = {
  section: "机器",
  sectionDesc: "在 SSH 服务器上做项目：登记以后，项目、Agent 可以放在服务器上。和服务器的连接一断，上面的 Agent 就停下。",
  add: "添加机器",
  addTitle: "添加机器",
  name: "名字",
  nameHint: "小写字母、数字和 -，最多 32 个字符，登记后不能改。服务器上的外部智能体叫“Codex@名字”“Claude@名字”",
  sshAlias: "ssh 别名",
  sshAliasHint: "~/.ssh/config 里的 Host，或者 user@host。别名、跳板机、密钥都由 ssh 按你的配置解析，OpenDots 不读你的 ~/.ssh",
  port: "端口",
  portHint: "为空用 ssh 自己的（你的 ~/.ssh/config 或 22）",
  singleUser: "这台服务器只有我一个人用",
  singleUserWhy:
    "同一台服务器上的其他用户能连到助手在 127.0.0.1 上开的端口、看到进程列表（从里面能读到 Agent 的汇报令牌）。所以只支持你一个人用的服务器，多用户以后再做。不勾不能添加。",
  addSubmit: "添加",
  addNext: "添加后 OpenDots 用一个不登录的 ssh 去拿主机指纹，拿到后请你核对。",
  empty: "还没有登记机器",
  never: "还没连上过",
  lastReady: "上次连上",
  // 指纹（2.2）
  hostKeyTitle: "核对主机指纹",
  hostKeyChangedTitle: "主机指纹变了",
  hostKeyDesc: "下面是 OpenDots 拿到的指纹。请在服务器上跑这条命令，自己核对每一行（ed25519、ecdsa、rsa 都会列出来）：",
  hostKeyChangedDesc: "这次拿到的指纹和你以前确认的不一样，连接已被拒绝。可能是服务器重装了，也可能是有人冒充。核对之前不会再连。",
  hostKeyNew: "拿到的指纹",
  hostKeyOld: "以前确认的指纹",
  hostKeyConfirm: "指纹对得上",
  hostKeyFetching: "正在拿主机指纹…",
  hostKeyRefetch: "重新拿指纹",
  // 身份（3.5）
  identityTitle: "服务器的身份变了",
  identityDesc:
    "握手时报的身份（machine-id 的哈希、uid）和以前记下的对不上：服务器可能重装了，别名可能指到了别的机器，或者换了账号。确认之前不放写锁、不派活。确认后重新连一次，清掉上一次留下的进程；清不到的旧记录由你放弃。",
  identityOld: "以前的",
  identityNew: "现在的",
  identityConfirm: "确认是这台机器",
  // 检测表（2.3）
  checksTitle: "检测",
  checksDesc: "缺的每一项后面给一条在服务器上要跑的命令，你复制过去自己跑。OpenDots 不替你 sudo、不替你装系统软件。程序装了却找不到（比如 nvm 装的 Node），在下面的机器设置里填绝对路径。",
  checksNone: "还没检测过：连上以后会自动检测",
  checksRequired: "要求",
  checksResult: "结果",
  refresh: "重新检测",
  refreshing: "正在检测…",
  copy: "复制",
  copied: "已复制",
  docs: "文档",
  unverified: "这条命令还没在真服务器上核对过，只给文档链接",
  ccSwitch: "推荐用 CC Switch 统一管理服务器上 Codex、Claude 的登录和接口。",
  ccSwitchUrl: "https://github.com/farion1231/cc-switch",
  login: "codex、claude 怎么登录由你在服务器上管，OpenDots 只检测能不能用。",
  // 机器设置
  settingsTitle: "机器设置",
  enabled: "启用",
  enabledHint: "停用就断开、不再自动连；上面的 Agent 会停下",
  paths: "程序路径",
  pathsHint: "服务器上的绝对路径。为空在服务器的 PATH 和常见目录里找",
  proxy: "代理",
  proxyHint: "填了就用这里的，服务器环境里的代理变量不继承；不填用服务器登录环境里的。带用户名密码的代理请在服务器的环境里配",
  inheritEnv: "要继承的环境变量",
  inheritEnvHint: "只填名字，每行一个（比如 Codex 的 config.toml 里 env_key 指的变量）。值由服务器上的助手从你的登录环境里填，不回本机",
  maxHostAgents: "电脑任务并发上限",
  maxHostAgentsHint: "这台机器上同时跑的电脑任务最多几个",
  saved: "已保存",
  appliesOnReconnect: "已保存。连着的时候改了别名、端口或设置，下次连接才生效（重连会停下上面的 Agent）。",
  // 按钮
  connect: "连接",
  connecting: "正在连接…",
  disconnect: "断开",
  disconnectTitle: (name: string) => `断开服务器 ${name}？`,
  disconnectBody: "断线就停：上面在跑的 Agent 会停下，空闲的会话随连接断掉。断开后不自动重连，等你点“连接”。",
  installSdk: "让服务器装 SDK",
  installSdkPending: "排队中…",
  installSdkRunning: "正在装 SDK…",
  installSdkTitle: "让服务器装 Claude Agent SDK？",
  installSdkBody:
    "服务器会用它自己的 npm 把 Claude Agent SDK 装到 ~/.opendots-remote/claude-sdk/ 下（走这台机器的代理）。Claude Agent SDK 受 Anthropic 的商业条款约束，OpenDots 不分发它，由服务器自己从 npm 下载。",
  installSdkTerms: "Anthropic 商业条款",
  installSdkTermsUrl: "https://www.anthropic.com/legal/commercial-terms",
  installSdkConfirm: "安装",
  abandon: "放弃这台机器上的进程",
  abandonTitle: "放弃这些进程？",
  abandonRisk: "服务器上这些进程可能还在跑，还在改工作区。放弃后写锁放开，新的 Agent 可能和它们同时写同一个工作区。",
  abandonNote: "服务器那头的运行记录不动，下次连上照样清理。",
  abandonConfirm: "放弃",
  remove: "删除",
  removeTitle: (name: string) => `删除服务器 ${name}？`,
  removeBody: "只删 OpenDots 里的登记：这台机器上没有 Agent 用过的“Codex@”“Claude@”条目一起删，有 Agent 用过的停用留着。服务器上的文件不删。",
  removedTitle: (name: string) => `已删除服务器 ${name}`,
  removedBody: "OpenDots 没删服务器上的文件。要删的话，在服务器上跑：",
  removedAll: (root: string) => `这台服务器上不再有别的 OpenDots（开发版、正式版各算一份）要用的话，整个 ${root} 都可以删。`,
  removedOk: "知道了",
  pendingRestart: "OpenDots 重启后，上一次留下的进程要等连上、清掉后才确认",
  // 本机的 ssh 程序（14.1，第 20 节第 15 题）：所有机器共用
  sshProgramTitle: "本机的 ssh 程序",
  sshProgramDesc: "连所有服务器都用这个 ssh。改了下次连接（拿指纹、连接、重连）才用新的。",
  sshProgram: "ssh 程序",
  sshProgramHint: (platform: string | null) =>
    platform === "win32"
      ? "ssh.exe 的绝对路径。为空用系统自带的 %SystemRoot%\\System32\\OpenSSH\\ssh.exe；装在别处（比如 C:\\Program Files\\OpenSSH）时填这里"
      : "ssh 的绝对路径。为空用 PATH 里的 ssh",
} as const;

/**
 * 本机的 ssh 程序（settings.remote.sshProgram）填得对不对：为空（用默认的），或者是本机这种系统的绝对路径
 * （platform 是 GET /system 报的本机平台，还不知道时两种写法都认）。这里只看写法；存不存在、能不能执行由后台每次拨号时核对，
 * 出错写在机器的连接状态里。
 */
export function sshProgramProblem(text: string, platform: string | null): string | null {
  const v = text.trim();
  if (v === "") return null;
  if (/[\0\n\r]/.test(v)) return "路径里不能有换行或 NUL";
  const win = /^[A-Za-z]:[\\/]/.test(v) || v.startsWith("\\\\");
  const posix = v.startsWith("/");
  if (platform === "win32" ? win : platform === null ? win || posix : posix) return null;
  return platform === "win32" ? "要填绝对路径，比如 C:\\Program Files\\OpenSSH\\ssh.exe" : platform === null ? "要填绝对路径" : "要填绝对路径，比如 /usr/bin/ssh";
}

/** 核对指纹的命令（2.2）：每种密钥一行。 */
export const HOST_KEY_CHECK_COMMAND = 'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done';

const LINK_LABEL: Record<MachineLinkState, string> = {
  unknown: "还没连过",
  connecting: "连接中",
  ready: "已连接",
  offline: "连不上",
  host_key_changed: "主机指纹变了",
  auth_failed: "认证失败",
  identity_changed: "身份变了",
  unsupported: "不支持",
};

/** 列表和详情里的状态（13.1）：连不上、不支持带上原因；停用的一律"已停用"。 */
export function linkText(m: Pick<MachineView, "enabled" | "link">): string {
  if (!m.enabled) return "已停用";
  const base = LINK_LABEL[m.link.state];
  if ((m.link.state === "offline" || m.link.state === "unsupported" || m.link.state === "auth_failed") && m.link.reason) return `${base}（${m.link.reason}）`;
  return base;
}

/** 状态点的颜色：连着绿，连接中琥珀，要你处理的红，别的灰。 */
export function linkKind(m: Pick<MachineView, "enabled" | "link">): DotKind {
  if (!m.enabled) return "idle";
  switch (m.link.state) {
    case "ready":
      return "run";
    case "connecting":
      return "wait";
    case "unknown":
      return "todo";
    default:
      return "err";
  }
}

// ---------- 登记表单（2.1） ----------

/** 机器名的问题（和 core 的 machine.create 一样）：格式、重名、会让"Codex@名字""Claude@名字"和已有条目撞上。合格返回 null。 */
export function machineNameIssue(name: string, machines: readonly { name: string }[], runtimes: readonly { name: string }[]): string | null {
  if (name === "") return "要填名字";
  if (!MACHINE_NAME_PATTERN.test(name)) return "机器名只能用小写字母、数字和 -，1～32 个字符";
  if (machines.some((m) => m.name === name)) return `已经有叫「${name}」的服务器了`;
  const taken = new Set(runtimes.map((r) => r.name));
  for (const kind of REMOTE_RUNTIME_KINDS) {
    const rt = remoteRuntimeName(kind, name);
    if (taken.has(rt)) return `外部智能体「${rt}」已经有了，换一个服务器名`;
  }
  return null;
}

/** 端口：空是用 ssh 自己的；要是 1～65535 的整数。 */
export function portIssue(text: string): string | null {
  const s = text.trim();
  if (s === "") return null;
  if (!/^\d{1,5}$/.test(s) || Number(s) < 1 || Number(s) > 65535) return "端口要是 1～65535 的整数";
  return null;
}

export function portValue(text: string): number | null {
  const s = text.trim();
  return s === "" ? null : Number(s);
}

export interface MachineAddForm {
  name: string;
  sshAlias: string;
  port: string;
  singleUserAck: boolean;
}

export interface FieldIssues {
  name: string | null;
  sshAlias: string | null;
  port: string | null;
  singleUserAck: string | null;
}

export function addFormIssues(f: MachineAddForm, machines: readonly { name: string }[], runtimes: readonly { name: string }[]): FieldIssues {
  return {
    name: machineNameIssue(f.name.trim(), machines, runtimes),
    sshAlias: sshAliasProblem(f.sshAlias.trim()),
    port: portIssue(f.port),
    singleUserAck: f.singleUserAck ? null : "不勾不能添加",
  };
}

export function hasIssue(issues: object): boolean {
  return Object.values(issues).some((v) => v !== null && v !== undefined);
}

// ---------- 机器设置（9.1、9.2、8.2、11.2） ----------

export const PATH_KEYS = ["node", "git", "codex", "claude"] as const;
export const PROXY_KEYS = [
  ["https", "HTTPS_PROXY"],
  ["http", "HTTP_PROXY"],
  ["all", "ALL_PROXY"],
] as const;

export interface MachineSettingsForm {
  sshAlias: string;
  port: string;
  enabled: boolean;
  paths: Record<(typeof PATH_KEYS)[number], string>;
  proxy: { https: string; http: string; all: string; noProxy: string };
  inheritEnv: string;
  maxConcurrentHostAgents: number | null;
}

export function settingsFormOf(m: Pick<MachineView, "sshAlias" | "port" | "enabled" | "settings">): MachineSettingsForm {
  const s = m.settings;
  return {
    sshAlias: m.sshAlias,
    port: m.port === null ? "" : String(m.port),
    enabled: m.enabled,
    paths: { node: s.paths.node ?? "", git: s.paths.git ?? "", codex: s.paths.codex ?? "", claude: s.paths.claude ?? "" },
    proxy: { https: s.proxy.https ?? "", http: s.proxy.http ?? "", all: s.proxy.all ?? "", noProxy: s.proxy.noProxy ?? "" },
    inheritEnv: s.inheritEnv.join("\n"),
    maxConcurrentHostAgents: s.maxConcurrentHostAgents,
  };
}

/** 一行一个、逗号空白分开都认；去掉重复。 */
export function envNamesOf(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((s) => s !== ""))];
}

export interface SettingsIssue {
  field: string;
  message: string;
}

/** 机器设置表单的问题（照 contracts 的 MachineSettings 校验）。 */
export function settingsIssues(f: MachineSettingsForm): SettingsIssue[] {
  const out: SettingsIssue[] = [];
  const alias = sshAliasProblem(f.sshAlias.trim());
  if (alias) out.push({ field: "sshAlias", message: alias });
  const port = portIssue(f.port);
  if (port) out.push({ field: "port", message: port });
  for (const k of PATH_KEYS) {
    const v = f.paths[k].trim();
    const p = v === "" ? null : posixAbsPathProblem(v);
    if (p) out.push({ field: `paths.${k}`, message: `${k} 的路径不合格：${p}` });
  }
  for (const [k, name] of PROXY_KEYS) {
    const v = f.proxy[k].trim();
    const p = v === "" ? null : proxyUrlProblem(v);
    if (p) out.push({ field: `proxy.${k}`, message: `${name}：${p}` });
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(f.proxy.noProxy.trim())) out.push({ field: "proxy.noProxy", message: "NO_PROXY 里不能有空白或控制字符（用逗号分开）" });
  const names = envNamesOf(f.inheritEnv);
  const bad = names.filter((n) => n.length > 256 || !ENV_NAME_PATTERN.test(n));
  if (bad.length) out.push({ field: "inheritEnv", message: `环境变量名只能用字母、数字和 _，不能以数字开头：${bad.slice(0, 3).join("、")}` });
  const reserved = names.filter((n) => RESERVED_INHERIT_ENV_NAMES.includes(n));
  if (reserved.length) out.push({ field: "inheritEnv", message: `${reserved.join("、")} 不能继承（会换掉配置目录），配置目录在服务器上的 Codex、Claude 条目里填` });
  if (names.length > 64) out.push({ field: "inheritEnv", message: "要继承的环境变量最多 64 个" });
  const max = f.maxConcurrentHostAgents;
  if (max === null || !Number.isInteger(max) || max < 1 || max > 16) out.push({ field: "maxConcurrentHostAgents", message: "电脑任务并发上限要是 1～16 的整数" });
  return out;
}

function trimmedRecord<K extends string>(keys: readonly K[], get: (k: K) => string): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) {
    const v = get(k).trim();
    if (v !== "") out[k] = v;
  }
  return out;
}

export interface MachineUpdateBody {
  sshAlias?: string;
  port?: number | null;
  enabled?: boolean;
  settings?: Partial<Pick<MachineSettings, "paths" | "proxy" | "inheritEnv" | "maxConcurrentHostAgents">>;
}

/** 和机器现在的比，只带改了的（settings 里给的那几组整组替换，照 machine.update）。 */
export function updateBodyOf(m: Pick<MachineView, "sshAlias" | "port" | "enabled" | "settings">, f: MachineSettingsForm): MachineUpdateBody {
  const body: MachineUpdateBody = {};
  const alias = f.sshAlias.trim();
  if (alias !== m.sshAlias) body.sshAlias = alias;
  const port = portValue(f.port);
  if (port !== m.port) body.port = port;
  if (f.enabled !== m.enabled) body.enabled = f.enabled;
  const settings: NonNullable<MachineUpdateBody["settings"]> = {};
  const paths = trimmedRecord(PATH_KEYS, (k) => f.paths[k]);
  if (JSON.stringify(sortKeys(paths)) !== JSON.stringify(sortKeys(m.settings.paths))) settings.paths = paths;
  const proxy = trimmedRecord(["https", "http", "all", "noProxy"] as const, (k) => f.proxy[k]);
  if (JSON.stringify(sortKeys(proxy)) !== JSON.stringify(sortKeys(m.settings.proxy))) settings.proxy = proxy;
  const env = envNamesOf(f.inheritEnv);
  if (env.join("\n") !== m.settings.inheritEnv.join("\n")) settings.inheritEnv = env;
  if (f.maxConcurrentHostAgents !== null && f.maxConcurrentHostAgents !== m.settings.maxConcurrentHostAgents) settings.maxConcurrentHostAgents = f.maxConcurrentHostAgents;
  if (Object.keys(settings).length) body.settings = settings;
  return body;
}

function sortKeys(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
}

// ---------- 按钮能不能点 ----------

/** "连接"：照 core 的 connectBlocker。还没拿到指纹的，点了是重新去拿指纹。能点返回 null。 */
export function connectBlocker(m: MachineView): string | null {
  if (!m.enabled) return "已停用，先在机器设置里启用";
  if (m.pendingHostKeys !== null) return m.hostKeys.length > 0 ? "主机指纹变了，先核对新指纹" : "先核对主机指纹";
  if (m.pendingIdentity !== null || m.link.state === "identity_changed") return "身份变了，先确认";
  if (m.link.state === "ready") return "已经连着";
  if (m.link.state === "connecting" || m.activity.connect === "connect" || m.activity.connect === "reconnect") return "正在连接";
  return null;
}

/** "断开"：连着、正在连、断线后在退避重连的才能点。 */
export function disconnectBlocker(m: MachineView): string | null {
  if (m.link.state === "ready" || m.link.state === "connecting" || (m.enabled && m.link.state === "offline")) return null;
  return "没有连着";
}

/** "让服务器装 SDK"（8.2）：要连着；已经排着、正在装的不重复排。 */
export function installSdkBlocker(m: MachineView): string | null {
  if (m.activity.installSdk === "running") return machinesText.installSdkRunning;
  if (m.activity.installSdk === "pending") return machinesText.installSdkPending;
  if (m.link.state !== "ready") return "连上后才能装";
  return null;
}

/** "重新检测"：要连着（core 的 machine.refresh）。 */
export function refreshBlocker(m: MachineView): string | null {
  if (m.activity.probe === "facts") return machinesText.refreshing;
  if (m.link.state !== "ready") return "先连接";
  return null;
}

/** "删除"（4.5 末，第 20 节第 9 题）：有进程没确认清掉、有 Agent 没停下时不能点，写原因。 */
export function deleteBlocker(m: Pick<MachineView, "runningProcesses" | "liveAgents">): string | null {
  if (m.runningProcesses > 0) return `还有 ${m.runningProcesses} 个进程没确认清掉：先等重新连上清掉，或者放弃这些进程`;
  if (m.liveAgents > 0) return `还有 ${m.liveAgents} 个 Agent 没停下：先停止它们`;
  return null;
}

// ---------- 放弃进程（4.5） ----------

const CATEGORY_TEXT: Record<MachineUnconfirmedProcess["category"], string> = {
  lost: "断线时在跑的或 OpenDots 重启前留下的",
  stuck: "杀不掉的",
  unknown: "助手不知道的",
  unmentioned: "助手没提到的",
};

/** "3 个：2 个断线时在跑的、1 个杀不掉的"（4.5）。 */
export function unconfirmedSummary(list: readonly MachineUnconfirmedProcess[]): string {
  const counts = new Map<MachineUnconfirmedProcess["category"], number>();
  for (const p of list) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  const parts = (["lost", "stuck", "unknown", "unmentioned"] as const).filter((c) => counts.has(c)).map((c) => `${counts.get(c)} 个${CATEGORY_TEXT[c]}`);
  return `${list.length} 个：${parts.join("、")}`;
}

export function categoryText(c: MachineUnconfirmedProcess["category"]): string {
  return CATEGORY_TEXT[c];
}

/** 列表上的"有 N 个进程没确认清掉"；没有为 null。 */
export function unconfirmedBadge(m: Pick<MachineView, "unconfirmed">): string | null {
  return m.unconfirmed.length > 0 ? `有 ${m.unconfirmed.length} 个进程没确认清掉` : null;
}

// ---------- 删机器后（第 20 节第 9 题、3.4） ----------

/** 服务器上要手动删的目录和命令。实例编号是 32 位十六进制（core 生成），直接拼进命令不用转义；不合格的不给命令。 */
export function remoteCleanup(instanceId: string | null, home: string | null): { dir: string; command: string | null; root: string } {
  const root = home ? `${home}/${REMOTE_ROOT_DIR}` : `~/${REMOTE_ROOT_DIR}`;
  if (instanceId === null || !/^[0-9a-f]{32}$/.test(instanceId)) return { dir: `${root}/clients/`, command: null, root };
  return { dir: `${root}/clients/${instanceId}/`, command: `rm -rf ~/${REMOTE_ROOT_DIR}/clients/${instanceId}`, root };
}

// ---------- 检测表 ----------

export const CHECK_ITEM_LABEL: Record<string, string> = {
  os: "系统",
  node: "Node",
  git: "git",
  codex: "codex",
  codex_login: "codex 登录",
  claude: "claude",
  claude_login: "claude 登录",
  claude_sdk: "Claude Agent SDK",
  bwrap: "bubblewrap",
  sandbox: "沙箱",
  isolation: "进程隔离",
  proxy: "代理",
};

export function checkKind(status: MachineCheckRow["status"]): DotKind {
  switch (status) {
    case "ok":
      return "run";
    case "warn":
      return "wait";
    case "unknown":
      return "idle";
    default:
      return "err";
  }
}

export const CHECK_STATUS_LABEL: Record<MachineCheckRow["status"], string> = {
  ok: "满足",
  warn: "留意",
  missing: "没找到",
  outdated: "版本不够",
  unsupported: "不支持",
  unknown: "还不知道",
};

/** 已经停下的会话、排着等这台机器的东西：在详情顶上提醒一句的状态（2.6、2.7）。 */
export function attentionOf(m: MachineView): string | null {
  if (m.link.state === "host_key_changed") return machinesText.hostKeyChangedDesc;
  if (m.link.state === "auth_failed") return `ssh 认证失败${m.link.reason ? `：${m.link.reason}` : ""}。不会自动重试：在你的电脑上把 ssh ${m.sshAlias} 弄通后点“连接”。`;
  if (m.link.state === "unsupported") return `这台机器现在不能用${m.link.reason ? `：${m.link.reason}` : ""}。照下面的检测表补上后点“连接”。`;
  return null;
}
