// SPDX-License-Identifier: GPL-3.0-or-later
// 在 Codex 沙箱里跑一条不可信的命令（m1-spec 6.4，D-133、D-134、D-166、D-167）：
// `codex sandbox -C <目录> -c permissions.<名字>={...} -c shell_environment_policy.* -P <名字> -- sh -c <命令>`。
// 本机实测（Codex 0.169.0，Linux）：退出码原样传出；拒绝读取对文件和目录都生效；`.git` 只读；
// network.enabled=false 时连本机端口也连不上（EPERM）；inherit="core" 只留 HOME、PATH 等，额外的变量用 set 传。
// 沙箱里的命令在新的会话里（setsid），结束时必须结束整棵进程树（进程管理器负责，4.5）。
import { createWriteStream, mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ManagedChild, ProcessManager, ProcessOwnerKind, SpawnSpec, TerminateReason } from "@opendots/contracts";
import { pickEnv } from "../git/git.ts";
import { throwIfLost } from "../remote/errors.ts";
import { ensureDir, removeDir } from "../runtime/tmp.ts";

export type SandboxPreset = "read_only" | "workspace_write";
export type SandboxStatus = "passed" | "failed" | "timed_out" | "cancelled";

/** 定时器（测试里注入，不用真实时间）。返回取消函数。 */
export type Schedule = (ms: number, fn: () => void) => () => void;
export const realSchedule: Schedule = (ms, fn) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export const SANDBOX_PROFILE = "opendots_check";

/** TOML 基本字符串（JSON 的转义规则是它的子集）。 */
export function tomlString(s: string): string {
  return JSON.stringify(s);
}

export function tomlInlineTable(obj: Record<string, string>): string {
  return `{${Object.entries(obj)
    .map(([k, v]) => `${tomlString(k)}=${tomlString(v)}`)
    .join(", ")}}`;
}

/**
 * 权限配置：只读继承 :read-only，工作区可写继承 :workspace，加上拒绝读取和联网开关（4.6）。
 * restrictSlashTmp：/tmp 改为只读（D-170），临时文件写进私有的 TMPDIR（`:tmpdir` 仍可写）。
 */
export function permissionProfileToml(preset: SandboxPreset, network: boolean, denyRead: readonly string[], restrictSlashTmp = false): string {
  const parts = [`extends=${tomlString(preset === "read_only" ? ":read-only" : ":workspace")}`];
  const fs = denyRead.map((p) => `${tomlString(p)}="deny"`);
  if (restrictSlashTmp && preset === "workspace_write") fs.push(`":slash_tmp"="read"`);
  if (fs.length > 0) parts.push(`filesystem={${fs.join(", ")}}`);
  parts.push(`network={enabled=${network ? "true" : "false"}}`);
  return `{${parts.join(", ")}}`;
}

/** D-167：沙箱里不留代理、Codex 和 OpenDots 自己的变量（联网时代理用 set 显式补上）。 */
export const SANDBOX_ENV_EXCLUDE = ["*_PROXY", "CODEX_*", "OPENDOTS_*"];

export interface SandboxArgsInput {
  cwd: string;
  commandLine: string;
  preset: SandboxPreset;
  network: boolean;
  denyRead: readonly string[];
  /** 沙箱里的命令能看到的额外变量。 */
  env?: Record<string, string>;
  /** 额外的 -c 配置，比如 Windows 上的 `windows.sandbox="mxc"`（D-164）。 */
  extraConfig?: readonly string[];
  platform?: NodeJS.Platform;
  /** /tmp 改为只读（D-170）。 */
  restrictSlashTmp?: boolean;
}

/**
 * Windows 上命令前面加的一段（WIN-09）：Windows PowerShell 5.1 被重定向时按 OEM 代码页输出（简体中文系统是 936），
 * 服务按 UTF-8 解码，中文的报错就成了乱码；这里改成不带 BOM 的 UTF-8。没有控制台时设它会抛错（.NET Framework 要调
 * SetConsoleOutputCP），所以包 try。副作用：PowerShell 解码它截获的原生程序输出时也按 UTF-8，node、git 这样的正好；
 * 少数按 OEM 代码页输出的老程序（cmd 的内置命令之类）反而成了乱码。
 */
export const WINDOWS_PS_UTF8_PREFIX = "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}; ";

/**
 * 跑命令用的 shell。Windows 上是 Windows PowerShell 5.1：
 * - `-ExecutionPolicy Bypass`（WIN-01）：Windows 客户端默认的执行策略是 Restricted，npm、npx 和 npm 全局装的 pnpm、tsc 之类
 *   先解析到同目录的 .ps1 shim，会被拦下（"running scripts is disabled on this system"）。elevated 下命令以沙箱账户跑，
 *   你给自己账户设的 CurrentUser 策略也不管用。执行策略不是安全边界（Microsoft 文档 about_Execution_Policies），
 *   这里跑的本来就是沙箱里的不可信命令，设成 Bypass 不降低安全性。组策略设的 MachinePolicy、UserPolicy 仍然盖过它，
 *   那样的机器上 .ps1 照样被拦，就绪检查会报出来（sandbox-probe.ts）。命令里再起的 powershell 靠环境变量
 *   PSExecutionPolicyPreference 继承（windowsCoreExtras）。
 * - 命令前面加 WINDOWS_PS_UTF8_PREFIX（WIN-09）。
 */
export function shellFor(platform: NodeJS.Platform, commandLine: string): string[] {
  return platform === "win32"
    ? ["powershell", "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `${WINDOWS_PS_UTF8_PREFIX}${commandLine}`]
    : ["sh", "-c", commandLine];
}

export function sandboxArgs(input: SandboxArgsInput): string[] {
  const c = (kv: string) => ["-c", kv];
  return [
    "sandbox",
    "-C",
    input.cwd,
    ...c(`permissions.${SANDBOX_PROFILE}=${permissionProfileToml(input.preset, input.network, input.denyRead, input.restrictSlashTmp ?? false)}`),
    ...c(`shell_environment_policy.inherit="core"`),
    ...c(`shell_environment_policy.ignore_default_excludes=false`),
    ...c(`shell_environment_policy.exclude=[${SANDBOX_ENV_EXCLUDE.map(tomlString).join(", ")}]`),
    ...(input.env && Object.keys(input.env).length > 0 ? c(`shell_environment_policy.set=${tomlInlineTable(input.env)}`) : []),
    ...(input.extraConfig ?? []).flatMap(c),
    "-P",
    SANDBOX_PROFILE,
    "--",
    ...shellFor(input.platform ?? process.platform, input.commandLine),
  ];
}

export const CODEX_HOST_ENV_POSIX = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME"];
export const CODEX_HOST_ENV_WIN = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "SYSTEMDRIVE",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "TEMP",
  "TMP",
  "USERNAME",
  "USERDOMAIN",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PSMODULEPATH",
  "ALLUSERSPROFILE",
  "PUBLIC",
];

/** 启动 codex 自己用的干净环境（D-167 第 3 点）：不继承平台的环境，只挑最少的变量。 */
export function codexHostEnv(hostEnv: Readonly<Record<string, string | undefined>>, codexHome: string | null): Record<string, string> {
  const env = pickEnv(hostEnv, process.platform === "win32" ? CODEX_HOST_ENV_WIN : CODEX_HOST_ENV_POSIX);
  if (codexHome) env.CODEX_HOME = codexHome;
  return env;
}

const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];

/** 联网的命令要显式带上代理设置（D-162 第 4 点）。 */
export function proxyEnv(hostEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PROXY_VARS) {
    const v = hostEnv[k];
    if (v !== undefined && v !== "") out[k] = v;
  }
  return out;
}

/**
 * Windows 上 PowerShell 进程作用域的执行策略（WIN-01）：PowerShell 启动时读这个变量当 Process 作用域的策略，
 * 命令里再起的 powershell、Codex Agent 自己用 PowerShell 跑的命令也就不被执行策略拦下 npm 的 .ps1 shim。
 * 优先级照旧：组策略（MachinePolicy、UserPolicy）> Process > CurrentUser > LocalMachine。为什么可以设成 Bypass 见 shellFor。
 */
export const WINDOWS_PS_POLICY_ENV: Readonly<Record<string, string>> = { PSExecutionPolicyPreference: "Bypass" };

/**
 * Windows 上 inherit="core" 会去掉的几个系统变量，用 set 补上（D-167 第 1 点）；再加上 PowerShell 的执行策略
 * （WINDOWS_PS_POLICY_ENV，WIN-01）。项目检查、初始化和 Codex Agent 都用它。
 */
export function windowsCoreExtras(hostEnv: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== "win32") return {};
  return { ...pickEnv(hostEnv, ["OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PSModulePath", "ALLUSERSPROFILE", "PUBLIC"]), ...WINDOWS_PS_POLICY_ENV };
}

export interface SandboxRunInput {
  cwd: string;
  commandLine: string;
  preset: SandboxPreset;
  network: boolean;
  denyRead: readonly string[];
  timeoutMs: number;
  /** 沙箱里的命令能看到的额外变量（不要放密钥）。 */
  env?: Record<string, string>;
  signal?: AbortSignal;
  processes: ProcessManager;
  owner: { kind: ProcessOwnerKind; id: string };
  agentId: string | null;
  generation?: number;
  codexBinary?: string;
  codexHome?: string | null;
  /** 平台自己的环境，只用来挑 codex 进程需要的最少变量。默认 process.env。 */
  hostEnv?: Readonly<Record<string, string | undefined>>;
  extraConfig?: readonly string[];
  /** 决定用 sh 还是 PowerShell 跑命令，默认 process.platform。 */
  platform?: NodeJS.Platform;
  /** 完整输出写到这里。 */
  outputFile: string;
  /**
   * 私有临时目录（D-170）：跑之前建好，作为 codex 进程的 TMPDIR（命令里看到的也是它），/tmp 改为只读；
   * 跑完删掉。null 或不给就沿用原来的行为。
   */
  tmpDir?: string | null;
  /** 已知密钥值换成占位符（D-134 第 4 点）：完整输出文件和输出尾巴都先脱敏再存。 */
  redactText?: (text: string) => string;
  schedule?: Schedule;
  now?: () => number;
  tailLines?: number;
  /** 超时结束进程时记的原因：检查用 check_timeout（默认），初始化用 command_timeout。 */
  timeoutReason?: TerminateReason;
  /** 子进程启动后回调（测试用来等事件）。 */
  onSpawn?: (child: ManagedChild) => void;
}

export interface SandboxRunResult {
  status: SandboxStatus;
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
  outputFile: string;
}

const TAIL_BYTES = 64 * 1024;
const TAIL_MAX_CHARS = 8000;

/** 输出的最后若干行（6.4：约 50 行）。 */
export function tailOf(text: string, lines: number): string {
  const all = text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
  let tail = all.slice(-lines).join("\n");
  if (tail.length > TAIL_MAX_CHARS) tail = tail.slice(-TAIL_MAX_CHARS);
  return tail;
}

export async function runSandboxed(input: SandboxRunInput): Promise<SandboxRunResult> {
  const now = input.now ?? Date.now;
  const schedule = input.schedule ?? realSchedule;
  const started = now();
  mkdirSync(path.dirname(input.outputFile), { recursive: true });
  const out = createWriteStream(input.outputFile);
  let tail = "";
  const append = (chunk: string) => {
    out.write(chunk);
    tail = (tail + chunk).slice(-TAIL_BYTES);
  };
  // 密钥可能被拆在两块输出之间，所以不按块脱敏：写完之后整份文件再过一遍。
  const finishOutput = async () => {
    await new Promise<void>((resolve) => out.end(() => resolve()));
    if (!input.redactText) return;
    const raw = await readFile(input.outputFile, "utf8");
    const clean = input.redactText(raw);
    if (clean !== raw) await writeFile(input.outputFile, clean, "utf8");
    // 尾巴也从脱敏后的全文里取，免得截断处留下半个密钥。
    tail = clean.slice(-TAIL_BYTES);
  };
  const result = (status: SandboxStatus, exitCode: number | null): SandboxRunResult => ({
    status,
    exitCode,
    durationMs: Math.max(0, Math.round(now() - started)),
    outputTail: tailOf(tail, input.tailLines ?? 50),
    outputFile: input.outputFile,
  });

  if (input.signal?.aborted) {
    await finishOutput();
    return result("cancelled", null);
  }
  const args = sandboxArgs({
    cwd: input.cwd,
    commandLine: input.commandLine,
    preset: input.preset,
    network: input.network,
    denyRead: input.denyRead,
    ...(input.env ? { env: input.env } : {}),
    ...(input.extraConfig ? { extraConfig: input.extraConfig } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
    restrictSlashTmp: !!input.tmpDir,
  });
  const hostEnv = codexHostEnv(input.hostEnv ?? process.env, input.codexHome ?? null);
  if (input.tmpDir) hostEnv.TMPDIR = input.tmpDir;
  const dropTmp = async () => {
    if (input.tmpDir) await removeDir(input.tmpDir).catch(() => {});
  };
  // 远端的检查、初始化归 W1（6.6）：接进来时这里换成 Agent 所在的机器
  const machine: SpawnSpec["machine"] = { kind: "local" };
  let child: ManagedChild;
  try {
    if (input.tmpDir) await ensureDir(input.tmpDir);
    child = await input.processes.spawn({
      machine,
      owner: input.owner,
      agentId: input.agentId,
      generation: input.generation ?? 0,
      command: input.codexBinary ?? "codex",
      args,
      cwd: input.cwd,
      env: hostEnv,
    });
  } catch (e) {
    await finishOutput();
    await dropTmp();
    throw e;
  }
  child.onStdout(append);
  child.onStderr(append);
  child.closeStdin();
  input.onSpawn?.(child);

  let ended: "timeout" | "abort" | null = null;
  const stop = (why: "timeout" | "abort", reason: TerminateReason) => {
    if (ended) return;
    ended = why;
    void input.processes.terminate(child.processId, reason).catch(() => undefined);
  };
  const cancelTimer = schedule(input.timeoutMs, () => stop("timeout", input.timeoutReason ?? "check_timeout"));
  const onAbort = () => stop("abort", "stop");
  input.signal?.addEventListener("abort", onAbort, { once: true });
  // 远端进程随连接断了（exited 带 lost，m7-spec 4.6 第 6 条）：进程树没确认结束，不算检查失败，临时目录也不能删
  let lost = false;
  try {
    const exit = await child.exited;
    await finishOutput();
    if (exit.lost) {
      lost = true;
      throwIfLost(exit, machine);
    }
    if (ended === "abort") return result("cancelled", null);
    if (ended === "timeout") return result("timed_out", null);
    return result(exit.code === 0 ? "passed" : "failed", exit.code);
  } finally {
    cancelTimer();
    input.signal?.removeEventListener("abort", onAbort);
    // 进程树已经确认结束（child.exited 之后、没带 lost），临时目录里不会再有人写。随连接断了的留给助手的 fs.pruneTmp（4.4）。
    if (!lost) await dropTmp();
  }
}
