// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7（m7-spec 12.1、3.5）：登记的 SSH 服务器（Machine）和它的事实、设置、身份。
// 服务器是不可信的一方（14.4）：探测脚本和助手报来的事实，本机按这里的结构逐项核对，一项不合格整个握手失败，不退回默认值。
// 服务器上的路径一律用 posixAbsPath()，搬数据目录时不改写（abs-path.ts 的 ABS_PATH_KEEP）。
import { z } from "zod";
import { posixAbsPath } from "./abs-path.ts";

const Iso = z.string();

/** 机器名（m7-spec 12.1）：唯一，登记后不能改（D-347）；条目名"Codex@<名字>""Claude@<名字>"由它拼（8.1）。 */
export const MACHINE_NAME_PATTERN = /^[a-z0-9-]{1,32}$/;
export const MachineName = z.string().regex(MACHINE_NAME_PATTERN, "机器名只能用小写字母、数字和 -，1～32 个字符");

/** 远端条目的名字（m7-spec 8.1）：机器名本身唯一，又不能手动加远端条目，所以条目名照旧全局唯一就够了。 */
export function remoteRuntimeName(kind: "codex" | "claude", machineName: string): string {
  return `${kind === "codex" ? "Codex" : "Claude"}@${machineName}`;
}

/** 远端条目只有这两种（m7-spec 8.1）：ACP 没有远端条目。 */
export const REMOTE_RUNTIME_KINDS = ["codex", "claude"] as const;
export type RemoteRuntimeKind = (typeof REMOTE_RUNTIME_KINDS)[number];

/** 远端条目的编号（m7-spec 8.1）：`rt:codex@<机器编号>`、`rt:claude@<机器编号>`；账号照 accountIdFor 是 `acc:codex@<机器编号>`。 */
export function remoteRuntimeId(kind: RemoteRuntimeKind, machineId: string): string {
  return `rt:${kind}@${machineId}`;
}

/**
 * ssh 别名的问题（m7-spec 12.1、14.1）：`~/.ssh/config` 的 Host 或 `user@host`。
 * 不能以 - 开头（会被 ssh 当成选项）；不含空白、控制字符；不含 %（ssh 会当 token 展开）。合格返回 null。
 */
export function sshAliasProblem(value: string): string | null {
  if (value.length === 0) return "ssh 别名是空的";
  if (value.length > 255) return "ssh 别名超过 255 个字符";
  if (value.startsWith("-")) return "ssh 别名不能以 - 开头";
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return "ssh 别名里不能有空白或控制字符";
  if (value.includes("%")) return "ssh 别名里不能有 %";
  return null;
}
export const SshAlias = z.string().superRefine((value, ctx) => {
  const problem = sshAliasProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

/** ssh 端口：null 用 ssh 自己的（你的 ~/.ssh/config 或 22）。 */
export const SshPort = z.number().int().min(1).max(65535);

/** 主机指纹（m7-spec 2.2、14.2）：`ssh-keygen -lf` 给的 `SHA256:<43 个 base64 字符>`。known_hosts 行存在本机文件里，实体里只存指纹。 */
export const HostKeyFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/, "需要 SHA256:... 格式的主机指纹");

/** 定长小写十六进制（m7-spec 3.5 的事实校验表：boot id、machine-id 哈希、助手版本）。 */
function hex(length: number, what: string) {
  return z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`), `${what}要是 ${length} 位小写十六进制`);
}
/** `/etc/machine-id` 的 sha256。 */
export const MachineIdHash = hex(64, "machine-id 哈希");
/** 服务器的 boot id：`/proc/sys/kernel/random/boot_id` 去掉连字符。 */
export const BootId = hex(32, "boot id");
/**
 * 实例编号（m7-spec 3.4，D-351）：第一次 machine.create 时 core 生成，经 remote.instance_created 投影进 platform_state，
 * 重放、搬数据目录后不变。`run.sh` 用 case 核对它只含十六进制，所以是 32 位小写十六进制。
 */
export const RemoteInstanceId = hex(32, "实例编号");

/** 机器的身份（m7-spec 3.5）：握手里报的和记下的对不上，link 记成 identity_changed，等你确认。 */
export const MachineIdentity = z.object({ machineIdHash: MachineIdHash, uid: z.number().int().nonnegative() });
export type MachineIdentity = z.infer<typeof MachineIdentity>;

/**
 * 连接状态（m7-spec 12.1）。unknown：登记后还没连过；host_key_changed、auth_failed 不自动重试（4.7）；
 * identity_changed 不放锁、不派活，等 machine.confirm_identity（3.5）；unsupported：事实校验没过、不是 Linux 等（3.5）。
 */
export const MachineLinkState = z.enum([
  "unknown",
  "connecting",
  "ready",
  "offline",
  "host_key_changed",
  "auth_failed",
  "identity_changed",
  "unsupported",
]);
export type MachineLinkState = z.infer<typeof MachineLinkState>;

export const MachineLink = z.object({ state: MachineLinkState, reason: z.string().nullable(), since: Iso });
export type MachineLink = z.infer<typeof MachineLink>;

/**
 * 服务器上管进程树的方式（m7-spec 4.1）：systemd 用户 scope、root 用系统 systemd 的 scope、委派的 cgroup v2 子树、
 * setsid 加进程组（带环境变量标记扫描和后代列表兜底；网页给黄色提示）。
 */
export const RemoteIsolation = z.enum(["systemd_user_scope", "systemd_system_scope", "cgroup", "pgroup"]);
export type RemoteIsolation = z.infer<typeof RemoteIsolation>;

/** 环境变量名（m7-spec 3.5）。 */
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const EnvName = z.string().max(256).regex(ENV_NAME_PATTERN, "环境变量名只能用字母、数字和 _，不能以数字开头");

/**
 * 不许放进"要继承的环境变量"的名字（m7-spec 8.2、8.4）：它们会把 Codex、Claude 或 XDG 的配置目录换到别处，
 * 拒绝读取清单还按 `~/.codex`、`~/.claude`、`~/.config` 算，沙箱里的命令就能读到那边的凭据。
 * 配置目录要换，在服务器上的 Codex、Claude 条目里填（`remote.configDir`）。
 */
export const RESERVED_INHERIT_ENV_NAMES: readonly string[] = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"];

/** 机器设置里"要继承的环境变量"能填的名字：环境变量名，且不是保留的那几个。只用在命令上（存着的旧记录照样能读，服务器拼环境时再滤掉）。 */
export const InheritEnvNames = z
  .array(EnvName.refine((n) => !RESERVED_INHERIT_ENV_NAMES.includes(n), { message: `${RESERVED_INHERIT_ENV_NAMES.join("、")} 不能继承（会换掉配置目录），配置目录在服务器上的 Codex、Claude 条目里填` }))
  .max(64);

/** 环境变量的值：不含 NUL、换行（m7-spec 3.5）。 */
// eslint-disable-next-line no-control-regex
const EnvValue = z.string().max(65_536).regex(/^[^\u0000\n\r]*$/, "环境变量的值里不能有 NUL 或换行");

/** 一个服务器上的程序：路径（已经 realpath）、版本（解析不了为 null，按不满足要求处理）。没找到时整项为 null。 */
export const RemoteProgram = z.object({ path: posixAbsPath(), version: z.string().max(200).nullable() });
export type RemoteProgram = z.infer<typeof RemoteProgram>;

/**
 * 服务器上 codex、claude 的登录状态（m7-spec 2.3、9.2）。只存状态和一句说明，不存令牌、密钥（哪怕打了码）、账号、邮箱。
 * logged_in：能用；not_logged_in：只读检查说没登录；unknown：没法知道（没装、检查超时、没有只读的检查命令）。
 */
export const RemoteLoginState = z.enum(["logged_in", "not_logged_in", "unknown"]);
export type RemoteLoginState = z.infer<typeof RemoteLoginState>;
export const RemoteLogin = z.object({ state: RemoteLoginState, detail: z.string().max(300) });
export type RemoteLogin = z.infer<typeof RemoteLogin>;

/** 服务器上 git 的最低版本（m7-spec 2.3、第 20 节第 5 题：要 `merge-tree --write-tree`）。 */
export const REMOTE_GIT_MIN_VERSION = "2.38.0";

/**
 * 服务器上的项目能不能登记（第 20 节第 5 题）：按事实里探测到的 git 版本。能登记为 null，不能时返回原因（不带升级命令）。
 * 事实里没有 git、没有版本、版本解析不了的都不能登记，要先重新检测。
 */
export function remoteGitProblem(machineName: string, facts: Pick<MachineFacts, "programs"> | null): string | null {
  if (facts === null) return `还没检测过服务器 ${machineName}，请先在机器页点"重新检测"`;
  const git = facts.programs.git;
  if (git === null) return `服务器 ${machineName} 上没找到 git，装好后在机器页点"重新检测"`;
  const m = git.version === null ? null : /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(git.version);
  if (m === null) return `不知道服务器 ${machineName} 上 git 的版本，请先在机器页点"重新检测"`;
  const [maj, min] = [Number(m[1]), Number(m[2])];
  const [needMaj, needMin] = REMOTE_GIT_MIN_VERSION.split(".").map(Number) as [number, number];
  if (maj > needMaj || (maj === needMaj && min >= needMin)) return null;
  return `服务器 ${machineName} 上的 git 是 ${git.version}，要 ${REMOTE_GIT_MIN_VERSION} 以上才能登记项目。请先升级 git，再在机器页点"重新检测"`;
}

/** 代理只存打码后的主机（m7-spec 9.1）：值可能带口令，不回本机。 */
const MaskedProxyHost = z.string().max(300).nullable();

/**
 * 最近一次探测的事实（m7-spec 3.5、2.3、8.3）。环境变量只存 PATH、HOME、USER、SHELL、LANG 的值，别的只存名字；
 * 代理只存打码后的主机。密钥、带口令的代理地址不进这里，也不进事件、读模型、本机日志。
 */
export const MachineFacts = z.object({
  probedAt: Iso,
  /** `uname -s` 小写，只支持 linux（1.2）。 */
  os: z.string().max(64),
  /** x64、arm64（照 Node 的 process.arch 写法）。 */
  arch: z.string().max(64),
  libc: z.enum(["glibc", "musl", "unknown"]),
  /** `/etc/os-release` 的 ID、ID_LIKE、PRETTY_NAME（S/remote/install-hints.ts 按它给 apt、dnf 的写法，9.2）。 */
  distro: z.object({ id: z.string().max(64).nullable(), idLike: z.array(z.string().max(64)).max(16), prettyName: z.string().max(200).nullable() }),
  uid: z.number().int().nonnegative(),
  /** 这个 uid 的 home（getent passwd，realpath 后）。 */
  home: posixAbsPath(),
  /** `$SHELL`。 */
  shell: posixAbsPath().nullable(),
  bootId: BootId,
  machineIdHash: MachineIdHash,
  /** 各程序；没找到的为 null（2.3 的检测表，缺的给安装命令）。 */
  programs: z.object({
    node: RemoteProgram.nullable(),
    npm: RemoteProgram.nullable(),
    git: RemoteProgram.nullable(),
    codex: RemoteProgram.nullable(),
    claude: RemoteProgram.nullable(),
    bwrap: RemoteProgram.nullable(),
  }),
  /** 服务器上的 CODEX_HOME（为空是 ~/.codex，探测时没设的为 null）。 */
  codexHome: posixAbsPath().nullable(),
  /** 服务器自己 npm 装的 Claude Agent SDK（8.2）：版本和目录；没装为 null。 */
  claudeSdk: z.object({ version: z.string().max(100), dir: posixAbsPath() }).nullable(),
  systemdUser: z.boolean(),
  cgroupV2: z.boolean(),
  /** 进程隔离方式（4.1），助手在握手里报；只跑过探测脚本、还没握手的为 null。 */
  isolation: RemoteIsolation.nullable(),
  /** 沙箱探测的结果（8.3，sandbox.probe）。还没探测为 null。 */
  sandbox: z
    .discriminatedUnion("state", [
      z.object({ state: z.literal("ok") }),
      z.object({ state: z.literal("unavailable"), reason: z.string().max(2000) }),
    ])
    .nullable(),
  /** `~/.opendots-remote` 所在文件系统的剩余字节数；读不到为 null。 */
  diskFreeBytes: z.number().int().nonnegative().nullable(),
  /** 环境变量：PATH、HOME、USER、SHELL、LANG 的值（没有的不写），别的只有名字（最多 512 个）。 */
  env: z.object({
    PATH: EnvValue.optional(),
    HOME: posixAbsPath().optional(),
    USER: EnvValue.optional(),
    SHELL: EnvValue.optional(),
    LANG: EnvValue.optional(),
    names: z.array(EnvName).max(512),
  }),
  /** 服务器环境里的代理（9.1）：只存打码后的主机；没设为 null。 */
  proxy: z.object({ https: MaskedProxyHost, http: MaskedProxyHost, all: MaskedProxyHost, noProxySet: z.boolean() }),
  /** codex、claude 的登录状态（2.3、9.2），探测脚本跑只读检查得来。这一项加上之前存下的事实里没有，重新检测后才有。 */
  logins: z.object({ codex: RemoteLogin, claude: RemoteLogin }).optional(),
});
export type MachineFacts = z.infer<typeof MachineFacts>;

const PROXY_SCHEMES = new Set(["http", "https", "socks4", "socks4a", "socks5", "socks5h"]);

/** 机器设置里的代理地址的问题（m7-spec 9.1）：带用户名密码的拒绝，提示"在服务器的环境里配"。合格返回 null。 */
export function proxyUrlProblem(value: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return "代理地址里不能有空白或控制字符";
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(value);
  if (!m) return "代理地址要写成 http://主机:端口 这样";
  if (!PROXY_SCHEMES.has(m[1]!.toLowerCase())) return "代理地址只能是 http、https、socks 的";
  const authority = m[2]!;
  if (authority.includes("@")) return "代理地址不能带用户名密码，请在服务器的环境里配";
  if (!authority || authority.startsWith(":")) return "代理地址里没有主机";
  return null;
}
export const ProxyUrl = z
  .string()
  .max(2048)
  .superRefine((value, ctx) => {
    const problem = proxyUrlProblem(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

/** 机器设置（m7-spec 12.1）。只能你在网页上改。 */
export const MachineSettings = z.object({
  /** 程序路径（9.2）：找不到但你确实装了时填服务器上的绝对路径。 */
  paths: z
    .object({ node: posixAbsPath().optional(), git: posixAbsPath().optional(), codex: posixAbsPath().optional(), claude: posixAbsPath().optional() })
    .default({}),
  /** 代理（9.1）：填了就用这里的，服务器环境里的代理变量不继承。 */
  proxy: z
    .object({
      https: ProxyUrl.optional(),
      http: ProxyUrl.optional(),
      all: ProxyUrl.optional(),
      // eslint-disable-next-line no-control-regex
      noProxy: z.string().max(4096).regex(/^[^\s\u0000-\u001f\u007f]*$/, "NO_PROXY 里不能有空白或控制字符").optional(),
    })
    .default({}),
  /** 要继承的服务器环境变量名（8.2），只存名字，值由助手在服务器上填。默认空。 */
  inheritEnv: z.array(EnvName).max(64).default([]),
  /** 这台机器上电脑任务的并发上限（11.2），默认 1。 */
  maxConcurrentHostAgents: z.number().int().min(1).max(16).default(1),
});
export type MachineSettings = z.infer<typeof MachineSettings>;
export type MachineSettingsInput = z.input<typeof MachineSettings>;

/** 上次清理没确认的进程记录（m7-spec 4.4、4.5）：杀不掉的、不知道的、助手一个字没提的。 */
export const MachinePendingCleanup = z.object({ stuck: z.array(z.string()), unknown: z.array(z.string()), unmentioned: z.array(z.string()) });
export type MachinePendingCleanup = z.infer<typeof MachinePendingCleanup>;

export const Machine = z.object({
  /** mch_<uuidv7>。 */
  id: z.string(),
  name: MachineName,
  sshAlias: SshAlias,
  port: SshPort.nullable(),
  /** 登记时你勾了"这台服务器只有我一个人用"（D-352）。 */
  singleUserAck: z.literal(true),
  enabled: z.boolean(),
  /** 你确认过的指纹。 */
  hostKeys: z.array(HostKeyFingerprint),
  /** 拿到了、还没确认的指纹（第一次拿到，或者指纹变了）。 */
  pendingHostKeys: z.array(HostKeyFingerprint).nullable(),
  link: MachineLink,
  /** 最近一次连上（link 变 ready）的时间，网页列表显示（13.1）；没连上过为 null。 */
  lastReadyAt: Iso.nullable().default(null),
  facts: MachineFacts.nullable(),
  /** 第一次连上时记下；为 null 时直接记。 */
  identity: MachineIdentity.nullable(),
  /** 身份变了、等你确认的（3.5）。 */
  pendingIdentity: MachineIdentity.nullable(),
  pendingCleanup: MachinePendingCleanup.nullable(),
  settings: MachineSettings,
  createdAt: Iso,
  updatedAt: Iso,
});
export type Machine = z.infer<typeof Machine>;

// ---------- 远端进程记录的容器（m7-spec 4.2、12.4 第 2、3 条） ----------

/** 远端进程记录的 container 前缀。本机后端（linux.ts、windows.ts、pgroup.ts）看到它直接抛错，RemoteProcessManager 看到不是它的也抛错。 */
export const REMOTE_CONTAINER_PREFIX = "remote:";

/** 远端进程记录的 container：`remote:<机器编号>:<boot id>:<助手里的容器>`。 */
export function remoteProcessContainer(machineId: string, bootId: string, inner: string): string {
  if (!machineId || machineId.includes(":")) throw new Error(`机器编号不合格：${machineId}`);
  if (!BootId.safeParse(bootId).success) throw new Error(`boot id 不合格：${bootId}`);
  if (!inner) throw new Error("助手里的容器是空的");
  return `${REMOTE_CONTAINER_PREFIX}${machineId}:${bootId}:${inner}`;
}

/** 这个 container 是不是远端进程的。 */
export function isRemoteProcessContainer(container: string): boolean {
  return container.startsWith(REMOTE_CONTAINER_PREFIX);
}

/** 拆开远端进程的 container；不是远端的、格式不对的返回 null。 */
export function parseRemoteProcessContainer(container: string): { machineId: string; bootId: string; inner: string } | null {
  if (!isRemoteProcessContainer(container)) return null;
  const rest = container.slice(REMOTE_CONTAINER_PREFIX.length);
  const a = rest.indexOf(":");
  if (a <= 0) return null;
  const b = rest.indexOf(":", a + 1);
  if (b < 0) return null;
  const machineId = rest.slice(0, a);
  const bootId = rest.slice(a + 1, b);
  const inner = rest.slice(b + 1);
  if (!BootId.safeParse(bootId).success || !inner) return null;
  return { machineId, bootId, inner };
}

// ---------- 网页的机器页（m7-spec 13.1）：GET /machines 的每一项 ----------

/** 服务器上 OpenDots 的目录（m7-spec 3.4，第 20 节第 14 题：固定，不能改），在服务器上这个账号的 home 下。 */
export const REMOTE_ROOT_DIR = ".opendots-remote";

/** 检测表一项缺了时给的命令（server/src/remote/install-hints.ts 的 InstallHint）。 */
export interface MachineInstallHint {
  item: string;
  family: "apt" | "dnf" | "other";
  /** 在服务器上要跑的命令；没在真服务器上核对过、只给文档链接时为 null（9.2）。 */
  command: string | null;
  docUrl: string;
  verified: boolean;
  note: string | null;
}

/**
 * 检测表的一行（m7-spec 2.3、9.2）。status：ok 满足；warn 能用但要留意；missing 没找到；outdated 版本不够；
 * unsupported 这台机器不能用；unknown 还不知道（连上以后才测的项）。blocking：这一项不满足时不能连。
 */
export interface MachineCheckRow {
  item: string;
  required: string;
  status: "ok" | "warn" | "missing" | "outdated" | "unsupported" | "unknown";
  detail: string;
  hint: MachineInstallHint | null;
  blocking: boolean;
}

/**
 * 没确认清掉的进程记录（m7-spec 2.6 第 4 条、4.5）。范围照 4.5 的表：连着时只限 pendingCleanup 里还是 running 的
 * （stuck 杀不掉的、unknown 助手不知道的、unmentioned 助手一个字没提的），连不上时是这台机器上所有还是 running 的（lost）。
 */
export interface MachineUnconfirmedProcess {
  id: string;
  category: "lost" | "stuck" | "unknown" | "unmentioned";
  ownerKind: string;
  agentId: string | null;
  /** Agent 的标题（没有 Agent 或 Agent 不在了为 null）。 */
  agentTitle: string | null;
  updatedAt: string;
}

/** 这台机器上排着、正在跑的动作（machine:<编号> 队列），网页显示"正在拿指纹""正在装 SDK"这类进度。 */
export interface MachineActivity {
  probe: "host_key" | "facts" | null;
  connect: "connect" | "disconnect" | "reconnect" | null;
  installSdk: "pending" | "running" | null;
}

/** GET /machines、GET /machines/:id 的一项：机器加上服务端按读模型算的几样（m7-spec 13.1）。 */
export interface MachineView extends Machine {
  /** 检测表（2.3）：还没探测过为 null。 */
  checks: MachineCheckRow[] | null;
  /** 没确认清掉的进程记录，也就是"放弃这台机器上的进程"的范围（4.5）。 */
  unconfirmed: MachineUnconfirmedProcess[];
  /** 这台机器上还是 running 的进程记录数（删机器要求为 0，4.5 末）。 */
  runningProcesses: number;
  /** 这台机器上还没停下的 Agent 数（删机器要求为 0，照 core 的 machine.delete）。 */
  liveAgents: number;
  /** 本机这一份 OpenDots 的实例编号（3.4）：服务器上的 clients/<实例编号>/；还没生成为 null。 */
  instanceId: string | null;
  activity: MachineActivity;
}
