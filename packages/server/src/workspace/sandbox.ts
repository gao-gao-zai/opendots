// SPDX-License-Identifier: GPL-3.0-or-later
// 在 Codex 沙箱里跑一条不可信的命令（m1-spec 6.4，D-133、D-134、D-166、D-167）：
// `codex sandbox -C <目录> -c permissions.<名字>={...} -c shell_environment_policy.* -P <名字> -- sh -c <命令>`。
// 本机实测（Codex 0.169.0，Linux）：退出码原样传出；拒绝读取对文件和目录都生效；`.git` 只读；
// network.enabled=false 时连本机端口也连不上（EPERM）；inherit="core" 只留 HOME、PATH 等，额外的变量用 set 传。
// 沙箱里的命令在新的会话里（setsid），结束时必须结束整棵进程树（进程管理器负责，4.5）。
import { createWriteStream, mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ManagedChild, ProcessManager, ProcessOwnerKind, SpawnMachine, TerminateReason } from "@opendots/contracts";
import type { Host } from "../host/api.ts";
import { pickEnv } from "../git/git.ts";
import { throwIfLost } from "../remote/errors.ts";
import { ensureDir, removeDir } from "../runtime/tmp.ts";
import { assertNoSandboxDenyReadConflict, sandboxArgs, type SandboxPreset } from "./sandbox-args.ts";

export {
  SANDBOX_ENV_EXCLUDE,
  SANDBOX_PROFILE_PREFIX,
  newSandboxProfileName,
  WINDOWS_PS_UTF8_PREFIX,
  permissionProfileToml,
  sandboxArgs,
  sandboxDenyReadConflicts,
  SandboxDenyReadConflictError,
  shellFor,
  tomlInlineTable,
  tomlString,
  type SandboxArgsInput,
  type SandboxPreset,
} from "./sandbox-args.ts";

export type SandboxStatus = "passed" | "failed" | "timed_out" | "cancelled";

/** 定时器（测试里注入，不用真实时间）。返回取消函数。 */
export type Schedule = (ms: number, fn: () => void) => () => void;
export const realSchedule: Schedule = (ms, fn) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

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
export function codexHostEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  codexHome: string | null,
  /** codex 跑在哪个平台上（服务器上是 linux，不看本机，m7-spec 8.4）。 */
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env = pickEnv(hostEnv, platform === "win32" ? CODEX_HOST_ENV_WIN : CODEX_HOST_ENV_POSIX);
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
  /** 决定用 sh 还是 PowerShell 跑命令，默认 process.platform。服务器上是 linux。 */
  platform?: NodeJS.Platform;
  /**
   * 在哪台机器上跑（m7-spec 6.6）：默认本机。服务器上的 codex 经助手起（`SpawnSpec.machine`），时限另带给助手兜底，
   * 私有临时目录走 host.fs（这时必须给 host）。
   */
  machine?: SpawnMachine;
  /** 服务器的 Host（machine 是 remote 时必须给）：私有临时目录的建、删。 */
  host?: Host;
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
/** 服务器上的时限比本机的晚这么多（本机的计时器在时先由本机结束、记超时）。 */
export const REMOTE_DEADLINE_GRACE_MS = 5_000;
const TAIL_MAX_CHARS = 8000;

/** 输出的最后若干行（6.4：约 50 行）。 */
export function tailOf(text: string, lines: number): string {
  const all = text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
  let tail = all.slice(-lines).join("\n");
  if (tail.length > TAIL_MAX_CHARS) tail = tail.slice(-TAIL_MAX_CHARS);
  return tail;
}

export async function runSandboxed(input: SandboxRunInput): Promise<SandboxRunResult> {
  // 拒绝读取盖住工作目录、正好等于可写目录的（m7-spec 8.4）：不跑，抛 SandboxDenyReadConflictError（检查记失败）
  assertNoSandboxDenyReadConflict({ cwd: input.cwd, preset: input.preset, denyRead: input.denyRead, tmpDir: input.tmpDir ?? null });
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
    tmpDir: input.tmpDir ?? null,
  });
  const machine: SpawnMachine = input.machine ?? { kind: "local" };
  const remoteHost = machine.kind === "remote" ? input.host : null;
  if (machine.kind === "remote" && (remoteHost === null || remoteHost === undefined || remoteHost.machineId !== machine.machineId)) {
    throw new Error("服务器上的沙箱命令要给那台机器的 Host（私有临时目录在服务器上）");
  }
  const hostEnv = codexHostEnv(input.hostEnv ?? process.env, input.codexHome ?? null, input.platform ?? process.platform);
  if (input.tmpDir) hostEnv.TMPDIR = input.tmpDir;
  // 私有临时目录（D-170）：本机照旧；服务器上走 host.fs（只许在 clients/<实例编号>/ 下面），先清掉上一次没跑完留下的
  const dropTmp = async () => {
    if (!input.tmpDir) return;
    if (remoteHost) await remoteHost.fs.removeManaged(input.tmpDir).catch(() => {});
    else await removeDir(input.tmpDir).catch(() => {});
  };
  const makeTmp = async (dir: string) => {
    if (remoteHost) {
      await remoteHost.fs.removeManaged(dir);
      await remoteHost.fs.mkdirp(dir);
    } else await ensureDir(dir);
  };
  let child: ManagedChild;
  try {
    if (input.tmpDir) await makeTmp(input.tmpDir);
    child = await input.processes.spawn({
      machine,
      owner: input.owner,
      agentId: input.agentId,
      generation: input.generation ?? 0,
      command: input.codexBinary ?? "codex",
      args,
      cwd: input.cwd,
      env: hostEnv,
      // 6.6：助手到点自己杀，本机的计时器丢了也不会跑过头。比本机的时限晚一点，平常照旧由本机记"超时"
      ...(machine.kind === "remote" ? { deadlineMs: input.timeoutMs + REMOTE_DEADLINE_GRACE_MS } : {}),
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
