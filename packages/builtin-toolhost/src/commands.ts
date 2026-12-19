// SPDX-License-Identifier: GPL-3.0-or-later
// 只负责工具宿主里的短命令；审批在受信任的平台通道外层完成。非沙箱的命令仍能自行读写/联网，
// cwd 检查不是系统隔离。POSIX 用独立进程组、启动时间及 Linux 随机标记回收后代；Windows 复用 odjob。
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, closeSync, openSync, writeSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import * as path from "node:path";
import type { Readable } from "node:stream";
import { collectTree, darwinProcTable, linuxProcTable, type ProcInfo, type ProcTable } from "../../server/src/process/proctable.ts";
import { createWindowsBackend } from "../../server/src/process/windows.ts";
import { RUN_MODEL_OUTPUT_BYTES, ToolError, integerArg, stringArg, type ToolHostConfig } from "./protocol.ts";
import { resolveConfigPath } from "./files-policy.ts";
import { managedHostLayout } from "./host-layout.ts";
import { requestedPrivateWindowsPath } from "./private-windows-paths.ts";

const RUN_MARKER = "OPENDOTS_BUILTIN_RUN";
const OUTPUT_MARKER = "\n… output truncated …\n";
const CLEANUP_TIMEOUT_MS = 10_000;

export type RunReason = "completed" | "timeout" | "cancelled" | "output_limit";
export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  reason: RunReason;
  output: string;
  outputFile: string;
  /** 收到的字节数；文件最多保存 maxOutputBytes 字节。 */
  outputBytes: number;
  truncated: boolean;
  /** 仅在受管 Job 或所有已发现的进程组/标记/后代均确认退出后返回。 */
  treeCleaned: true;
}

export interface CommandRunner {
  run(args: Record<string, unknown>, signal?: AbortSignal): Promise<RunResult>;
  close(): Promise<void>;
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

async function canonicalCandidate(p: string, config: ToolHostConfig): Promise<string> {
  if (config.privateWindowsPaths) return resolveConfigPath(config, p);
  try {
    return await realpath(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    const parent = path.dirname(p);
    if (parent === p) return p;
    return path.join(await canonicalCandidate(parent, config), path.basename(p));
  }
}

async function commandCwd(config: ToolHostConfig, args: Record<string, unknown>): Promise<string> {
  const raw = stringArg(args, "cwd", config.root);
  const requested = config.privateWindowsPaths ? requestedPrivateWindowsPath(config.root, raw) : path.resolve(config.root, raw);
  const cwd = await resolveConfigPath(config, requested);
  if (!(await lstat(cwd)).isDirectory()) throw new ToolError("invalid_params", "cwd 不是目录");
  const [root, tmp] = await Promise.all([resolveConfigPath(config, config.root), resolveConfigPath(config, config.tmpDir)]);
  const output = config.hostWorkRoot ? await resolveConfigPath(config, config.outputDir) : null;
  if (config.preset !== "full_access" && !inside(root, cwd) && !inside(tmp, cwd) && !(output && inside(output, cwd))) {
    throw new ToolError("path_denied", "命令目录必须在工作区或私有临时目录内");
  }
  for (const entry of [...config.denyRead, ...config.denyWrite]) {
    const denied = path.resolve(entry);
    if (inside(denied, requested) || inside(await canonicalCandidate(denied, config), cwd)) {
      throw new ToolError("path_denied", "命令目录位于保护路径内");
    }
  }
  return cwd;
}

async function outputDirectory(config: ToolHostConfig): Promise<string> {
  const [tmp, out, stat] = await Promise.all([resolveConfigPath(config, config.tmpDir), resolveConfigPath(config, config.outputDir), lstat(config.outputDir)]);
  // 宿主初始化负责创建私有目录；这里不递归创建，避免先跟随恶意父目录写入后才发现越界。
  const valid = config.hostWorkRoot ? managedHostLayout({ ...config, tmpDir: tmp, outputDir: out }) : inside(tmp, out) && out !== tmp;
  if (!stat.isDirectory() || stat.isSymbolicLink() || !valid) {
    throw new ToolError("path_denied", "结果目录没有通过当前工作环境验证");
  }
  return out;
}

/** 纯命令计划，便于离线核对 Windows 参数；真正的 Windows 命令只能经 odjob 启动。 */
export function commandArgv(config: ToolHostConfig, command: string, platform: NodeJS.Platform = process.platform): [string, ...string[]] {
  if (platform === "win32") {
    if (!config.odjobPath || !path.win32.isAbsolute(config.odjobPath)) {
      throw new ToolError("job_unavailable", "Windows 命令需要已配置的 odjob.exe，不能降级成不受管的进程");
    }
    const sys = Object.entries(config.env).find(([key]) => key.toLowerCase() === "systemroot")?.[1];
    const powershell = sys ? path.win32.join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
    // PSEC can block PowerShell's drive discovery above the staged cwd.
    // Keep the process cwd and expose just that directory as a provider drive.
    const setup = config.privateWindowsPaths
      ? "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
        "New-PSDrive -Name OD -PSProvider FileSystem -Root ([Environment]::CurrentDirectory) -Scope Global -ErrorAction Stop | Out-Null; " +
        "Set-Location -LiteralPath 'OD:\\' -ErrorAction Stop; "
      : "";
    return [powershell, "-NoProfile", "-NonInteractive", "-Command", setup + command];
  }
  if (platform !== "linux" && platform !== "darwin") throw new ToolError("unsupported_platform", "此系统尚不支持轻量助手命令");
  return ["/bin/sh", "-c", command];
}

class OutputSample {
  #first = Buffer.alloc(0);
  #tail = Buffer.alloc(0);
  #bytes = 0;
  push(data: Buffer): void {
    this.#bytes += data.length;
    if (this.#first.length < RUN_MODEL_OUTPUT_BYTES) {
      this.#first = Buffer.concat([this.#first, data.subarray(0, RUN_MODEL_OUTPUT_BYTES - this.#first.length)]);
    }
    const keep = Math.ceil((RUN_MODEL_OUTPUT_BYTES - Buffer.byteLength(OUTPUT_MARKER)) / 2);
    this.#tail = Buffer.concat([this.#tail, data.subarray(-keep)]).subarray(-keep);
  }
  text(): string {
    if (this.#bytes <= RUN_MODEL_OUTPUT_BYTES) return utf8Bounded(this.#first, RUN_MODEL_OUTPUT_BYTES, false);
    const firstBytes = Math.floor((RUN_MODEL_OUTPUT_BYTES - Buffer.byteLength(OUTPUT_MARKER)) / 2);
    const tailBytes = RUN_MODEL_OUTPUT_BYTES - firstBytes - Buffer.byteLength(OUTPUT_MARKER);
    return utf8Bounded(this.#first.subarray(0, firstBytes), firstBytes, false) + OUTPUT_MARKER + utf8Bounded(this.#tail, tailBytes, true);
  }
}

function utf8Bounded(input: Buffer, budget: number, tail: boolean): string {
  let start = 0;
  // 尾片段可能从一个字符的中间开始；流式解码同时舍弃被截断的最后一个字符。
  if (tail) while (start < input.length && (input[start]! & 0xc0) === 0x80) start++;
  const text = new TextDecoder().decode(input.subarray(start), { stream: true });
  const encoded = Buffer.from(text);
  // 无效原始字节可能解码成三个字节的替换字符，因此解码后也必须核对模型字节限额。
  if (encoded.length <= budget) return text;
  const clipped = tail ? encoded.subarray(-budget) : encoded.subarray(0, budget);
  start = 0;
  if (tail) while (start < clipped.length && (clipped[start]! & 0xc0) === 0x80) start++;
  return new TextDecoder().decode(clipped.subarray(start), { stream: true });
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function within<T>(pending: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ToolError("cleanup_failed", message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

class PosixTree {
  readonly #table: ProcTable;
  readonly #pgid: number;
  readonly #marker: string;
  readonly #known = new Map<number, string>();
  #queue: Promise<void> = Promise.resolve();
  #sampling = false;
  readonly #interval: NodeJS.Timeout;

  constructor(pid: number, marker: string) {
    this.#pgid = pid;
    this.#marker = marker;
    this.#table = process.platform === "linux" ? linuxProcTable() : darwinProcTable();
    // A busy host can take longer than the timer period to enumerate /proc.
    // Never queue stale polling ticks ahead of the mandatory final marker scan.
    this.#interval = setInterval(() => {
      if (this.#sampling) return;
      this.#sampling = true;
      void this.#scan(false).catch(() => {}).finally(() => { this.#sampling = false; });
    }, 25);
    this.#interval.unref();
  }

  #scan(markers: boolean): Promise<void> {
    const next = this.#queue.catch(() => {}).then(async () => {
      const procs = await this.#table.list();
      const roots: number[] = [];
      for (const [pid, started] of this.#known) {
        if ((await this.#table.startTime(pid)) === started) roots.push(pid);
      }
      const found = collectTree(procs, roots, this.#pgid);
      if (markers && process.platform === "linux") {
        const needle = Buffer.from(`${RUN_MARKER}=${this.#marker}\0`);
        await Promise.all(procs.filter((p) => !found.has(p.pid) && p.pid > 1 && p.pid !== process.pid).map(async (p) => {
          try {
            const env = await readFile(`/proc/${p.pid}/environ`);
            // 查完整环境项，不能把变量值里的同样文字当标记。
            const index = env.indexOf(needle);
            if (index >= 0 && (index === 0 || env[index - 1] === 0)) found.add(p.pid);
          } catch {
            // 其他用户的进程可能不可读；本命令的进程组和已发现后代仍按启动时间核对。
          }
        }));
        // 标记找回的逃逸进程仍可能带着清空了环境的子进程，同一快照内也沿父子关系补齐。
        for (const pid of collectTree(procs, found, null)) found.add(pid);
      }
      for (const pid of found) {
        if (pid <= 1 || pid === process.pid || this.#known.has(pid)) continue;
        const started = await this.#table.startTime(pid);
        if (started !== null) this.#known.set(pid, started);
      }
    });
    this.#queue = next;
    return next;
  }

  async #alive(): Promise<ProcInfo[]> {
    const procs = await this.#table.list();
    const alive: ProcInfo[] = [];
    for (const p of procs) {
      if (p.state === "Z" || p.state === "X") continue;
      const started = this.#known.get(p.pid);
      if (started !== undefined && (await this.#table.startTime(p.pid)) === started) alive.push(p);
    }
    return alive;
  }

  async cleanup(): Promise<void> {
    clearInterval(this.#interval);
    const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
    for (;;) {
      await this.#scan(true);
      const alive = await this.#alive();
      if (alive.length === 0) return;
      for (const p of alive) {
        // 每次发送信号前重新核对身份，避免已回收的 PID 被重用。
        if ((await this.#table.startTime(p.pid)) !== this.#known.get(p.pid)) continue;
        try { process.kill(p.pid, "SIGKILL"); } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw new ToolError("cleanup_failed", "命令后代进程未能结束，不能释放占用");
        }
      }
      if (Date.now() >= deadline) throw new ToolError("cleanup_failed", "命令进程树仍未确认结束，不能释放占用");
      await pause(15);
    }
  }
}

interface Launch {
  child: ChildProcess;
  stdout: Readable;
  stderr: Readable;
  ready: Promise<{ ensureGone(rootExited: boolean): Promise<void> }>;
}

async function launch(config: ToolHostConfig, command: string, cwd: string, env: Record<string, string>, marker: string): Promise<Launch> {
  const argv = commandArgv(config, command);
  if (process.platform === "win32") {
    const backend = createWindowsBackend({
      dataDir: config.tmpDir, odjobPath: config.odjobPath!, hostEnv: env,
      ...(config.privateWindowsPaths ? { nativeExit: true } : {}),
    });
    const launched = await backend.launch({ argv, cwd, env, target: { kind: "managed", processId: `builtin-${marker}` } });
    return {
      ...launched,
      // odjob run 的退出码来自命令本身；即使它已退出，也再执行一次显式 Job 查询/回收。
      ready: launched.ready.then((handle) => ({ ensureGone: () => handle.ensureGone(false) })),
    };
  }
  const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const tree = new PosixTree(child.pid!, marker);
  return { child, stdout: child.stdout!, stderr: child.stderr!, ready: Promise.resolve({ ensureGone: () => tree.cleanup() }) };
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });
}

async function execute(config: ToolHostConfig, args: Record<string, unknown>, signal: AbortSignal): Promise<RunResult> {
  const command = stringArg(args, "command");
  if (!command.trim()) throw new ToolError("invalid_params", "command 不能为空");
  if (!Number.isSafeInteger(config.commandTimeoutMs) || config.commandTimeoutMs < 1 || config.commandTimeoutMs > 600_000) {
    throw new ToolError("invalid_config", "命令超时上限必须在 1～600000 毫秒内");
  }
  if (!Number.isSafeInteger(config.maxOutputBytes) || config.maxOutputBytes < 1 || config.maxOutputBytes > 64 * 1024 * 1024) {
    throw new ToolError("invalid_config", "命令输出上限必须在 1～64 MiB 内");
  }
  const timeoutMs = integerArg(args, "timeoutMs", Math.min(120_000, config.commandTimeoutMs), 1, config.commandTimeoutMs);
  const cwd = await commandCwd(config, args);
  const outDir = await outputDirectory(config);
  // 在创建输出文件之前验证 Windows 的 Job 前提，不能悄悄降级。
  commandArgv(config, command);
  const outputFile = path.join(outDir, `${randomUUID()}.log`);
  const fd = openSync(outputFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  const marker = randomUUID();
  const env = { ...config.env, TMPDIR: config.tmpDir, TMP: config.tmpDir, TEMP: config.tmpDir, [RUN_MARKER]: marker };
  const sample = new OutputSample();
  let bytes = 0;
  let stored = 0;
  let reason: RunReason = "completed";
  let outputError: unknown;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  let detachOutput: (() => void) | undefined;
  try {
    if (signal.aborted) return { exitCode: null, signal: null, reason: "cancelled", output: "", outputFile, outputBytes: 0, truncated: false, treeCleaned: true };
    let proc: Launch;
    try { proc = await launch(config, command, cwd, env, marker); } catch (e) {
      if (e instanceof ToolError && e.code === "cleanup_failed") throw e;
      throw new ToolError("spawn_failed", `命令没有启动：${(e as Error).message}`);
    }
    const child = proc.child;
    const exited = exitOf(child);
    const state: { handle?: Awaited<Launch["ready"]> } = {};
    let readyError: unknown;
    let wake!: () => void;
    const stopped = new Promise<void>((resolve) => { wake = resolve; });
    const stop = (why: RunReason): void => {
      if (reason === "completed") reason = why;
      // 握手前关闭 odjob：尚未恢复真正命令，Job 句柄关闭也会结束其成员。
      if (process.platform === "win32" && !state.handle) child.kill();
      wake();
    };
    const ready = proc.ready.then((h) => { state.handle = h; }, (e) => { readyError = e; });
    const capture = (data: Buffer | string): void => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      bytes += chunk.length;
      const keep = chunk.subarray(0, Math.max(0, config.maxOutputBytes - stored));
      if (keep.length) {
        sample.push(keep);
        try {
          let written = 0;
          while (written < keep.length) {
            const count = writeSync(fd, keep, written, keep.length - written);
            if (count === 0) throw new Error("输出文件写入没有进展");
            written += count;
          }
          stored += keep.length;
        } catch (e) { outputError = e; stop("output_limit"); }
      }
      if (bytes > config.maxOutputBytes) stop("output_limit");
    };
    proc.stdout.on("data", capture);
    proc.stderr.on("data", capture);
    detachOutput = () => {
      proc.stdout.removeListener("data", capture);
      proc.stderr.removeListener("data", capture);
      proc.stdout.destroy();
      proc.stderr.destroy();
    };
    // Windows 的 odjob 需要管道句柄；不给命令任何输入。
    child.stdin?.end();
    onAbort = () => stop("cancelled");
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => stop("timeout"), timeoutMs);
    if (signal.aborted) stop("cancelled");
    let executionFailed = false;
    let executionFailure: unknown;
    try {
      await Promise.race([ready, stopped]);
      if (readyError instanceof ToolError && readyError.code === "cleanup_failed") throw readyError;
      if (readyError && reason === "completed") throw new ToolError("spawn_failed", `命令宿主启动失败：${(readyError as Error).message}`);
      if (reason === "completed") await Promise.race([exited, stopped]);
    } catch (error) {
      executionFailed = true;
      executionFailure = error;
    }
    // 清理失败优先于命令错误；平台必须据此保留写锁与占用记录。
    clearTimeout(timer);
    try {
      if (!state.handle) {
        child.kill();
        await within(ready, 2000, "命令宿主仍未确认启动或结束");
      }
      if (readyError instanceof ToolError && readyError.code === "cleanup_failed") throw readyError;
      await state.handle?.ensureGone(child.exitCode !== null || child.signalCode !== null);
    } catch (e) {
      if (e instanceof ToolError && e.code === "cleanup_failed") throw e;
      throw new ToolError("cleanup_failed", `命令进程树未能确认结束：${(e as Error).message}`);
    }
    if (executionFailed) throw executionFailure;
    const ending = await within(exited, 2000, "命令根进程仍未退出");
    // 根进程 exit 不保证管道读完；后台后代清理后等两条输出流收尾。
    const ended = (stream: Readable): Promise<void> => stream.readableEnded || stream.destroyed ? Promise.resolve() : new Promise((resolve) => {
      stream.once("end", resolve);
      stream.once("close", resolve);
    });
    await within(Promise.all([ended(proc.stdout), ended(proc.stderr)]), 2000, "命令仍有未关闭的输出管道，后代未确认结束");
    if (outputError) throw new ToolError("output_write_failed", `保存命令输出失败：${(outputError as Error).message}`);
    return { exitCode: ending.code, signal: ending.signal, reason, output: sample.text(), outputFile, outputBytes: bytes, truncated: bytes > RUN_MODEL_OUTPUT_BYTES || bytes > config.maxOutputBytes, treeCleaned: true };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    detachOutput?.();
    closeSync(fd);
  }
}

export function createCommandRunner(input: ToolHostConfig): CommandRunner {
  const config: ToolHostConfig = { ...input, env: { ...input.env }, denyRead: [...input.denyRead], denyWrite: [...input.denyWrite] };
  let closed = false;
  let fatal: ToolError | undefined;
  const active = new Map<AbortController, Promise<RunResult>>();
  return {
    async run(args, signal) {
      if (fatal) throw fatal;
      if (closed) throw new ToolError("closed", "命令执行器已关闭");
      const abort = new AbortController();
      const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      const result = execute(config, args, combined);
      active.set(abort, result);
      try { return await result; } catch (error) {
        if (error instanceof ToolError && error.code === "cleanup_failed") fatal ??= error;
        throw error;
      } finally { active.delete(abort); }
    },
    async close() {
      closed = true;
      const running = [...active.entries()];
      for (const [abort] of running) abort.abort();
      const settled = await Promise.allSettled(running.map(([, result]) => result));
      for (const result of settled) {
        if (result.status === "rejected" && result.reason instanceof ToolError && result.reason.code === "cleanup_failed") fatal ??= result.reason;
      }
      // 已结束的调用也可能留下未确认退出的后代；不能因 active 已移除而假称关闭成功。
      if (fatal) throw fatal;
    },
  };
}
