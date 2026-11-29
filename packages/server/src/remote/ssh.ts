// SPDX-License-Identifier: GPL-3.0-or-later
// 拼 ssh 命令行（m7-spec 14.1）、校验别名、ssh 的环境变量白名单、Windows 上把 ssh.exe 放进"关闭即结束"的 Job（2.8、14.1）。
// 参数一律是数组，不经 shell；远端命令只有三个固定的字符串（sh -s、sh .opendots-remote/run.sh、exit），要用的值全经 stdin。
// OpenDots 自己不读 ~/.ssh：别名、跳板机、密钥都由 ssh 程序按用户的配置去解析。
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as nodePath from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { instanceKey, readFirstLine, waitExit } from "../process/backend.ts";
import { spawnChild } from "../process/pgroup.ts";
import { windowsJoin } from "../process/quote.ts";
import { envGet, realResolveFs, resolveCommand, type ResolveFs } from "../process/resolve.ts";
import { jobName, odjobEnv, parseHandshake } from "../process/windows.ts";
import { redactPlatformTokens } from "../secrets/redact.ts";

/** 固定的远端命令（14.1）。 */
export const REMOTE_COMMAND = Object.freeze({
  /** 探测、安装：stdin 是内置的 POSIX sh 脚本（3.5）。 */
  script: "sh -s",
  /** 主连接：sshd 在 home 下起命令（X1），run.sh 读第一行核对后 exec 助手。 */
  main: "sh .opendots-remote/run.sh",
  /** 拿主机指纹（14.2）：认证一定失败，命令不会跑。 */
  fingerprint: "exit",
});
export type RemoteCommandKind = keyof typeof REMOTE_COMMAND;

export class SshConfigError extends Error {
  /** 哪一项不合格：alias、port、machineId、knownHosts、program。 */
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = "SshConfigError";
    this.field = field;
  }
}

/** 一台机器的 ssh 参数（12.1 的 Machine 里的部分，加上本机算出来的路径）。 */
export interface SshTarget {
  /** ssh 程序的绝对路径（resolveSshProgram）。 */
  program: string;
  /** `~/.ssh/config` 里的 Host，或 `user@host`。 */
  alias: string;
  port: number | null;
  /** 机器编号，作 `HostKeyAlias`：known_hosts 按它记，别名、端口、跳板机变了不影响核对。 */
  machineId: string;
  /** OpenDots 自己的 known_hosts（`<数据目录>/remote/known_hosts`）。 */
  knownHostsPath: string;
  /** 本机平台（决定路径写法、要不要 Job）。 */
  platform: NodeJS.Platform;
}

// ---------- 校验 ----------

/**
 * ssh 别名：`gpu1`、`user@host`、`user@10.0.0.1`、`user@[::1]`。不能以 `-` 开头（就算有 `--` 也不收），
 * 不能有空白、控制字符、引号、`%`（ssh 的展开记号）、`/`（不收 `ssh://` 这种 URI 写法），最多一个 `@`。
 */
export function sshAliasProblem(alias: string): string | null {
  if (alias.length === 0) return "ssh 别名不能是空的";
  if (alias.length > 255) return "ssh 别名太长（最多 255 个字符）";
  if (alias.startsWith("-")) return "ssh 别名不能以 - 开头";
  if (!/^[A-Za-z0-9._@:[\]+-]+$/.test(alias)) return "ssh 别名只能有字母、数字和 . _ @ : [ ] + -";
  const at = alias.split("@");
  if (at.length > 2) return "ssh 别名里最多一个 @";
  if (at.some((p) => p.length === 0)) return "ssh 别名里 @ 两边都不能是空的";
  const host = at[at.length - 1]!;
  if (host.startsWith("-")) return "主机名不能以 - 开头";
  return null;
}

export function assertSshAlias(alias: string): string {
  const p = sshAliasProblem(alias);
  if (p) throw new SshConfigError("alias", p);
  return alias;
}

/** HostKeyAlias 用的机器编号：只许字母、数字、下划线、横线（进 known_hosts 的主机名一栏，也进 Job 名）。 */
export function assertSshMachineId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new SshConfigError("machineId", `机器编号不合格：${JSON.stringify(id)}`);
  return id;
}

export function assertSshPort(port: number | null): number | null {
  if (port === null) return null;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new SshConfigError("port", `端口应是 1～65535 的整数：${port}`);
  return port;
}

/**
 * `-o UserKnownHostsFile=<路径>` 里路径的写法（14.1）：ssh 会展开 `%` 记号（转义成 `%%`）和 `${变量}`（没有转义写法，直接拒绝）；
 * 带空白、引号、反斜杠时整个加双引号，里面的 `\`、`"` 用反斜杠转义（OpenSSH 8.7 起 `-o` 按 argv_split 拆）。
 * Windows 上反斜杠换成正斜杠（Win32-OpenSSH 两种都认，正斜杠不受转义规则影响；X8 待在真机核对）。
 */
export function sshPathOption(p: string, platform: NodeJS.Platform): string {
  if (/[\0\r\n]/.test(p)) throw new SshConfigError("knownHosts", "known_hosts 的路径里不能有 NUL、回车、换行");
  const abs = platform === "win32" ? nodePath.win32.isAbsolute(p) : nodePath.posix.isAbsolute(p);
  if (!abs) throw new SshConfigError("knownHosts", `known_hosts 的路径应是绝对路径：${p}`);
  if (p.includes("${")) throw new SshConfigError("knownHosts", "known_hosts 的路径里不能有 ${（ssh 会当成环境变量展开）");
  let v = platform === "win32" ? p.replaceAll("\\", "/") : p;
  v = v.replaceAll("%", "%%");
  if (/[\s"'\\]/.test(v)) v = `"${v.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  return v;
}

// ---------- 命令行 ----------

/**
 * 每种连接都带的安全选项（14.1），顺序固定：`-o` 写在命令行上，优先于用户配置里的同名项。
 * 比 14.1 多一项 `GlobalKnownHostsFile=<空设备>`：不然 ssh 还会查系统的 known_hosts（/etc/ssh/ssh_known_hosts、
 * Windows 上 %ProgramData%\ssh\ssh_known_hosts），那里 `*` 通配的行、`@cert-authority *` 能匹配 HostKeyAlias，
 * 绕开"只认 OpenDots 自己的 known_hosts 里你确认过的密钥"。拿指纹（14.2、X9）本来就这么设，Windows 上的 NUL 实测可用。
 */
function commonOptions(t: SshTarget, knownHosts: string, strict: "yes" | "accept-new"): string[] {
  return [
    "-T",
    "-e",
    "none",
    "-o",
    "BatchMode=yes",
    "-o",
    `StrictHostKeyChecking=${strict}`,
    "-o",
    `UserKnownHostsFile=${sshPathOption(knownHosts, t.platform)}`,
    "-o",
    `GlobalKnownHostsFile=${nullDevice(t.platform)}`,
    "-o",
    `HostKeyAlias=${assertSshMachineId(t.machineId)}`,
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "RemoteCommand=none",
    "-o",
    "RequestTTY=no",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    "-o",
    "ConnectTimeout=20",
    "-o",
    "LogLevel=ERROR",
  ];
}

function tail(t: SshTarget, remote: string): string[] {
  const port = assertSshPort(t.port);
  return [...(port === null ? [] : ["-p", String(port)]), "--", assertSshAlias(t.alias), remote];
}

/** 探测、安装（`sh -s`）和主连接的参数（不含程序本身），照 14.1 一个不多一个不少（加上 GlobalKnownHostsFile，见 commonOptions）。 */
export function sshArgs(t: SshTarget, kind: "script" | "main"): string[] {
  return [...commonOptions(t, t.knownHostsPath, "yes"), ...tail(t, REMOTE_COMMAND[kind])];
}

/** 系统的空设备（GlobalKnownHostsFile）。 */
function nullDevice(platform: NodeJS.Platform): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

/**
 * 拿指纹的参数（14.2，X9 实测）：临时的 known_hosts，`accept-new`，`PreferredAuthentications=none`，远端命令 `exit`。
 * 认证一定失败，主机密钥已经写进临时文件。`GlobalKnownHostsFile` 指空设备在共用选项里（系统的 known_hosts 认识这台机器时
 * accept-new 就不写了）；另加 `HashKnownHosts=no`（用户配置里开了的话，主机名一栏会被哈希，核对不了是不是 HostKeyAlias）。
 */
export function fingerprintArgs(t: SshTarget, tmpKnownHosts: string): string[] {
  return [
    ...commonOptions(t, tmpKnownHosts, "accept-new"),
    "-o",
    "HashKnownHosts=no",
    "-o",
    "PreferredAuthentications=none",
    ...tail(t, REMOTE_COMMAND.fingerprint),
  ];
}

// ---------- 环境变量 ----------

const ENV_COMMON = ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "LANG"] as const;
const ENV_WINDOWS = ["SystemRoot", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData"] as const;

/** ssh 能拿到的环境变量名（14.1）。 */
export function sshEnvNames(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? [...ENV_COMMON, ...ENV_WINDOWS] : ENV_COMMON;
}

/**
 * 给 ssh 的环境：只有白名单里的变量（Windows 上变量名不区分大小写，按白名单里的写法给）。
 * OpenDots 自己的变量、密钥一个都不带。
 */
export function sshEnv(hostEnv: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const src: Record<string, string> = {};
  for (const [k, v] of Object.entries(hostEnv)) if (typeof v === "string") src[k] = v;
  const out: Record<string, string> = {};
  for (const name of sshEnvNames(platform)) {
    const v = envGet(src, name, platform === "win32");
    if (v !== undefined) out[name] = v;
  }
  return out;
}

// ---------- ssh 程序 ----------

/** 报错里指给你的那一项（网页 设置 → 机器 → 本机的 ssh 程序，存在 settings.remote.sshProgram）。 */
export const SSH_PROGRAM_SETTING = "设置 → 机器 的“本机的 ssh 程序”";

/**
 * ssh 程序的绝对路径（14.1，第 20 节第 15 题）：设置里填了（`settings.remote.sshProgram`，设置 → 机器 的"本机的 ssh 程序"）
 * 就用它（必须是绝对路径、存在、可执行）；没填时 Linux 用 PATH 里的 `ssh`，Windows 用 `%SystemRoot%\System32\OpenSSH\ssh.exe`。
 */
export function resolveSshProgram(opts: { platform: NodeJS.Platform; hostEnv: NodeJS.ProcessEnv; configured?: string | null; fs?: ResolveFs }): string {
  const fs = opts.fs ?? realResolveFs;
  const win = opts.platform === "win32";
  const pathApi = win ? nodePath.win32 : nodePath.posix;
  const check = (p: string, what: string, tail = ""): string => {
    if (!pathApi.isAbsolute(p)) throw new SshConfigError("program", `${what}应是绝对路径：${p}${tail}`);
    if (!fs.isExecutable(p)) throw new SshConfigError("program", `${what}不存在或不能执行：${p}${tail}`);
    return p;
  };
  if (opts.configured) return check(opts.configured, "设置里的 ssh 程序");
  if (win) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.hostEnv)) if (typeof v === "string") env[k] = v;
    const root = envGet(env, "SystemRoot", true) ?? "C:\\Windows";
    return check(
      nodePath.win32.join(root, "System32", "OpenSSH", "ssh.exe"),
      "系统自带的 ssh ",
      `。请在 Windows 的"可选功能"里装 OpenSSH 客户端，或在 ${SSH_PROGRAM_SETTING} 里填 ssh.exe 的绝对路径`,
    );
  }
  const env: Record<string, string> = {};
  const p = opts.hostEnv.PATH;
  if (p !== undefined) env.PATH = p;
  try {
    return resolveCommand("ssh", { env, cwd: "/", platform: opts.platform, fs });
  } catch {
    throw new SshConfigError("program", `PATH 里找不到 ssh，请安装 OpenSSH 客户端，或在 ${SSH_PROGRAM_SETTING} 里填 ssh 程序的绝对路径`);
  }
}

/** 和 ssh 同目录的工具（`ssh-keyscan`）。 */
export function sshSibling(program: string, name: string, platform: NodeJS.Platform): string {
  const pathApi = platform === "win32" ? nodePath.win32 : nodePath.posix;
  return pathApi.join(pathApi.dirname(program), platform === "win32" ? `${name}.exe` : name);
}

// ---------- stderr ----------

export const STDERR_TAIL_BYTES = 64 * 1024;

/** ssh 的 stderr 只留最后 64 KiB（14.1），取出来时先打码。 */
export class StderrTail {
  private chunks: Buffer[] = [];
  private size = 0;
  private readonly max: number;
  constructor(max = STDERR_TAIL_BYTES) {
    this.max = max;
  }
  push(chunk: Buffer | string): void {
    const b = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this.chunks.push(b);
    this.size += b.length;
    while (this.size > this.max && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const over = this.size - this.max;
      if (head.length <= over) {
        this.chunks.shift();
        this.size -= head.length;
      } else {
        this.chunks[0] = head.subarray(over);
        this.size -= over;
      }
    }
  }
  /** 打码后的文字。`redact` 是密钥库的脱敏（不给就只换平台令牌）。 */
  text(redact?: (s: string) => string): string {
    const s = Buffer.concat(this.chunks).toString("utf8");
    return redact ? redact(s) : redactPlatformTokens(s);
  }
}

/** ssh 退出码 255 时按 stderr 判断原因（给连接管理、拿指纹用）。 */
export type SshFailure = "host_key_changed" | "host_key_unknown" | "auth_failed" | "unreachable" | "other";

export function classifySshFailure(code: number | null, stderr: string): SshFailure {
  if (code !== 255) return "other";
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for \S+ has changed/i.test(stderr)) return "host_key_changed";
  if (/Host key verification failed|No \S+ host key is known|host key is not known/i.test(stderr)) return "host_key_unknown";
  if (/Permission denied \(|Too many authentication failures|No more authentication methods/i.test(stderr)) return "auth_failed";
  if (
    /Could not resolve hostname|Name or service not known|Temporary failure in name resolution|Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection reset|Connection closed by|kex_exchange_identification|Broken pipe/i.test(
      stderr,
    )
  ) {
    return "unreachable";
  }
  return "other";
}

// ---------- 起 ssh ----------

export interface SshSpawnOptions {
  platform: NodeJS.Platform;
  /** 本机平台自己的环境（取白名单变量、Windows 上给 odjob 补系统变量）。 */
  hostEnv: NodeJS.ProcessEnv;
  /** Windows：odjob.exe 的路径（windows.ts 的 createOdjobProvider）。Linux 上不用。 */
  odjob?: () => Promise<string>;
  /** Windows：Job 名里的实例键（数据目录算出来的，和进程后端一致）。 */
  dataDir?: string;
  /** Windows：等 odjob 握手行最多多久（默认 15 秒），超过就杀掉 odjob，抛 SshSpawnTimeoutError。 */
  handshakeTimeoutMs?: number;
}

export const ODJOB_HANDSHAKE_TIMEOUT_MS = 15_000;

/** Windows 上 odjob 在限定时间里没给握手行。 */
export class SshSpawnTimeoutError extends Error {
  constructor(ms: number) {
    super(`odjob ${ms} 毫秒内没有回应握手`);
    this.name = "SshSpawnTimeoutError";
  }
}

export interface SshChild {
  child: ChildProcess;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** Windows 上是 Job 名，Linux 上为 null。 */
  job: string | null;
  exited: Promise<{ code: number | null; signal: string | null }>;
}

/**
 * 起 ssh（`args` 是 sshArgs、fingerprintArgs 拼出来的）。环境只给白名单里的变量，不 detached，`windowsHide: true`。
 * Windows 上 ssh.exe 经 odjob 放进一个设了"关闭即结束"的 Job：OpenDots 崩溃或被强杀时 odjob 跟着结束，
 * Job 句柄关闭，ssh.exe 跟着结束，TCP 断开，服务器那头读到 EOF（2.8，不全靠管道 stdin 的 EOF）。
 */
export async function spawnSsh(program: string, args: readonly string[], opts: SshSpawnOptions): Promise<SshChild> {
  const env = sshEnv(opts.hostEnv, opts.platform);
  if (opts.platform !== "win32") {
    const child = await spawnChild(program, [...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: false });
    return { child, stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr!, job: null, exited: waitExit(child) };
  }
  if (!opts.odjob || !opts.dataDir) throw new Error("Windows 上起 ssh 要 odjob 和数据目录（放进 Job）");
  const exe = await opts.odjob();
  const job = jobName(instanceKey(opts.dataDir), `ssh-${randomBytes(6).toString("hex")}`);
  const cmdline = windowsJoin([program, ...args]);
  const child = await spawnChild(exe, ["run", job], {
    env: odjobEnv(env, opts.hostEnv, cmdline),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: false,
  });
  const exited = waitExit(child);
  // odjob 的 stderr 第一行是握手，之后才是 ssh 自己的 stderr。odjob 卡住不输出时不能一直等（探测、安装、拿指纹的超时都在这之后才开始算）
  const limit = opts.handshakeTimeoutMs ?? ODJOB_HANDSHAKE_TIMEOUT_MS;
  let hsTimer: NodeJS.Timeout | undefined;
  const first = await Promise.race([
    readFirstLine(child.stderr!),
    new Promise<"timeout">((resolve) => {
      hsTimer = setTimeout(() => resolve("timeout"), limit);
    }),
  ]);
  clearTimeout(hsTimer);
  if (first === "timeout") {
    child.kill();
    await exited;
    throw new SshSpawnTimeoutError(limit);
  }
  const hs = first ? parseHandshake(first.line) : null;
  if (!first || !hs || !hs.ok) {
    child.kill();
    await exited;
    throw new Error(hs && !hs.ok ? `odjob 起 ssh 失败（${hs.code}）：${hs.message}` : "odjob 没有回应");
  }
  const stderr = new PassThrough();
  if (first.rest.length) stderr.write(first.rest);
  child.stderr!.on("data", (c: Buffer) => stderr.write(c));
  child.stderr!.once("end", () => stderr.end());
  child.stderr!.resume();
  return { child, stdin: child.stdin!, stdout: child.stdout!, stderr, job, exited };
}

export interface ShortRunResult {
  code: number | null;
  signal: string | null;
  stdout: Buffer;
  /** 打码后的 stderr 尾巴。 */
  stderr: string;
  timedOut: boolean;
  /** stdout 超过 maxStdout，后面的丢了、ssh 被杀。 */
  overflow: boolean;
}

/**
 * 跑一次短命的 ssh（探测、安装、拿指纹）：把 `input` 整个写进 stdin 再关掉，收 stdout（最多 maxStdout 字节），
 * 超时或超量就杀掉。stdin 写不进去（ssh 已经退出）不算错，看退出码。
 * 超时从起 ssh 之前算起：Windows 上等 odjob 握手的时间也算在里面，等不到握手按超时返回。
 */
export async function runShortSsh(
  program: string,
  args: readonly string[],
  input: string | Buffer,
  opts: SshSpawnOptions & { timeoutMs: number; maxStdout: number; redact?: (s: string) => string },
): Promise<ShortRunResult> {
  const deadline = Date.now() + opts.timeoutMs;
  let s: SshChild;
  try {
    s = await spawnSsh(program, args, { ...opts, handshakeTimeoutMs: Math.min(opts.handshakeTimeoutMs ?? ODJOB_HANDSHAKE_TIMEOUT_MS, opts.timeoutMs) });
  } catch (e) {
    if (e instanceof SshSpawnTimeoutError) return { code: null, signal: null, stdout: Buffer.alloc(0), stderr: "", timedOut: true, overflow: false };
    throw e;
  }
  const out: Buffer[] = [];
  let outSize = 0;
  let overflow = false;
  let timedOut = false;
  const errTail = new StderrTail();
  const stdoutDone = streamDone(s.stdout);
  const stderrDone = streamDone(s.stderr);
  s.stdout.on("data", (c: Buffer) => {
    if (overflow) return;
    outSize += c.length;
    if (outSize > opts.maxStdout) {
      overflow = true;
      s.child.kill();
      return;
    }
    out.push(c);
  });
  s.stderr.on("data", (c: Buffer) => errTail.push(c));
  s.stdin.on("error", () => {});
  s.stdin.end(input);
  const timer = setTimeout(
    () => {
      timedOut = true;
      s.child.kill();
    },
    Math.max(0, deadline - Date.now()),
  );
  try {
    const r = await s.exited;
    // exit 可能比最后的数据先到：等 stdout、stderr 读完（最多 2 秒）
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([stdoutDone, stderrDone]),
      new Promise<void>((resolve) => {
        grace = setTimeout(resolve, 2000);
      }),
    ]);
    clearTimeout(grace);
    return { code: r.code, signal: r.signal, stdout: Buffer.concat(out), stderr: errTail.text(opts.redact), timedOut, overflow };
  } finally {
    clearTimeout(timer);
  }
}

function streamDone(r: Readable): Promise<void> {
  return new Promise((resolve) => {
    r.once("end", () => resolve());
    r.once("close", () => resolve());
    r.once("error", () => resolve());
  });
}
