// SPDX-License-Identifier: GPL-3.0-or-later
// 第 7 步的自检里跑组装好的服务（m6-spec 3.2 第 7 步）：`node app/server.mjs --version` 的 stdout 必须恰好是 `<版本号>\n`、
// 退出码 0，否则构建失败。只在构建机自己的平台上跑（别的平台的 node 跑不起来）。
// 子进程用临时的主目录、配置目录、临时目录、数据目录（OPENDOTS_DATA_DIR）、端口 0：万一 --version 坏了、服务真起来了，
// 也不碰构建机上真的 ~/.config、数据目录，不占 7787；超时就结束它。--version 不该碰数据目录：数据目录被建出来也算失败。
// 构建脚本不是产品，不经进程管理器。
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Target } from "./node-dist.ts";

/** 这个目标是不是构建机自己的平台（附带的 node 能在这台机器上跑）。 */
export function isNativeTarget(target: Target, platform: NodeJS.Platform = process.platform, arch: string = process.arch): boolean {
  if (arch !== "x64") return false;
  return target === "linux-x64" ? platform === "linux" : platform === "win32";
}

/** 附带的 node 在组装好的目录里的位置。 */
export function bundledNode(root: string, target: Target): string {
  return target === "win-x64" ? join(root, "node", "node.exe") : join(root, "node", "bin", "node");
}

export interface ServerVersionCheck {
  node: string;
  serverMjs: string;
  expected: string;
  /** 默认 30 秒。 */
  timeoutMs?: number;
}

/** 跑 `node app/server.mjs --version`，不对就抛错（错误里带实际的 stdout 和 stderr 的末尾）。 */
export async function checkServerVersion(o: ServerVersionCheck): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "od-build-version-"));
  try {
    const dataDir = join(scratch, "data");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: scratch,
      USERPROFILE: scratch,
      APPDATA: join(scratch, "AppData", "Roaming"),
      LOCALAPPDATA: join(scratch, "AppData", "Local"),
      XDG_CONFIG_HOME: join(scratch, ".config"),
      XDG_DATA_HOME: join(scratch, ".local", "share"),
      TMPDIR: scratch,
      TEMP: scratch,
      TMP: scratch,
      OPENDOTS_DATA_DIR: dataDir,
      OPENDOTS_PORT: "0",
    };
    if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const r = await runWithTimeout(o.node, [o.serverMjs, "--version"], env, o.timeoutMs ?? 30_000);
    const what = `${o.node} ${o.serverMjs} --version`;
    const tail = r.stderr.trim().split("\n").slice(-10).join("\n");
    if (r.timedOut) throw new Error(`${what} 没有退出（${o.timeoutMs ?? 30_000} 毫秒），可能没认 --version、真的起了服务${tail ? `\n${tail}` : ""}`);
    if (r.code !== 0 || r.signal !== null) throw new Error(`${what} 的退出码是 ${r.code ?? r.signal}，应该是 0${tail ? `\n${tail}` : ""}`);
    if (r.stdout !== `${o.expected}\n`) throw new Error(`${what} 的输出是 ${JSON.stringify(r.stdout)}，应该恰好是 ${JSON.stringify(`${o.expected}\n`)}`);
    if (existsSync(dataDir)) throw new Error(`${what} 建了数据目录（--version 不该碰数据目录）`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** 只核对预编译 helper 协议版本；真实沙箱隔离另由 builtin probe 验证。 */
export async function checkWindowsSandboxVersion(o: { executable: string; expected: number; timeoutMs?: number }): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "od-sandbox-version-"));
  try {
    const env: NodeJS.ProcessEnv = { HOME: scratch, USERPROFILE: scratch, TEMP: scratch, TMP: scratch };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const r = await runWithTimeout(o.executable, ["--version"], env, o.timeoutMs ?? 10_000);
    if (r.timedOut || r.code !== 0 || r.signal !== null) throw new Error(`od-sandbox.exe --version 没有成功退出：${r.code ?? r.signal ?? "timeout"}`);
    checkWindowsSandboxVersionOutput(r.stdout, o.expected);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function checkWindowsSandboxVersionOutput(stdout: string, expected: number): void {
  if (stdout.replaceAll("\r\n", "\n") !== `ODSANDBOX ${expected}\n`) throw new Error(`od-sandbox.exe 协议版本不匹配：${JSON.stringify(stdout)}`);
}

interface TimedRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runWithTimeout(cmd: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<TimedRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}
