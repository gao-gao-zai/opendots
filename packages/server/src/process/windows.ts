// SPDX-License-Identifier: GPL-3.0-or-later
// Windows：每个受管进程一个命名 Job，由 odjob 小程序建（D-168，docs/spikes/windows.md 第 3 节）。
// odjob 第一次用时用系统自带的 Windows PowerShell 5.1 编译到数据目录里；也可以直接给一个预编译好的路径。
// 平台 git 共用一个 Job（--shared）。odjob 不是 detached 启动的，留在 Node 的 Job 里：服务崩溃时 odjob 被结束，
// 它持有的 Job 句柄随之关闭，KILL_ON_JOB_CLOSE 会结束整棵树。
import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { ManagedProcess } from "@opendots/contracts";
import type { Logger } from "./api.ts";
import { instanceKey, readFirstLine, waitExit, type Backend, type ContainerHandle, type LaunchInput, type Launched } from "./backend.ts";
import { spawnChild } from "./pgroup.ts";
import { windowsJoin } from "./quote.ts";
import { ODJOB_SOURCE, ODJOB_VERSION } from "./odjob-source.ts";

export interface WindowsBackendOptions {
  dataDir: string;
  logger?: Logger;
  /** 预编译好的 odjob.exe；不给就在数据目录里编译。 */
  odjobPath?: string;
  /** 平台自己的环境变量（编译和 odjob kill 用），默认 process.env。 */
  hostEnv?: NodeJS.ProcessEnv;
}

/** odjob 启动子进程前要删掉的、只为 odjob 自己加的变量，以及传命令行用的变量。 */
export const ODJOB_CMDLINE_VAR = "OPENDOTS_ODJOB_CMDLINE";
export const ODJOB_UNSET_VAR = "OPENDOTS_ODJOB_UNSET";
/** .NET 运行时需要的系统变量；spec 里没有时从平台环境补上，交给子进程前再删掉。 */
const RUNTIME_VARS = ["SystemRoot", "windir"];

/**
 * 给 odjob 的环境：spec 的变量（变量名不区分大小写，后出现的覆盖前面的），补上运行时需要的系统变量，
 * 再加上命令行和要删掉的变量名。子进程最终拿到的环境和 spec 完全一样。
 */
export function odjobEnv(spec: Record<string, string>, hostEnv: NodeJS.ProcessEnv, cmdline: string): Record<string, string> {
  const byLower = new Map<string, [string, string]>();
  for (const [k, v] of Object.entries(spec)) byLower.set(k.toLowerCase(), [k, v]);
  const unset: string[] = [];
  for (const name of RUNTIME_VARS) {
    if (byLower.has(name.toLowerCase())) continue;
    const hostKey = Object.keys(hostEnv).find((k) => k.toLowerCase() === name.toLowerCase());
    const v = hostKey ? hostEnv[hostKey] : undefined;
    if (v === undefined) continue;
    byLower.set(name.toLowerCase(), [name, v]);
    unset.push(name);
  }
  for (const n of [ODJOB_CMDLINE_VAR, ODJOB_UNSET_VAR]) {
    if (byLower.has(n.toLowerCase())) throw new Error(`环境变量 ${n} 是保留的`);
  }
  const env: Record<string, string> = {};
  for (const [k, v] of byLower.values()) env[k] = v;
  env[ODJOB_CMDLINE_VAR] = cmdline;
  env[ODJOB_UNSET_VAR] = unset.join("\n");
  return env;
}

export type OdjobHandshake = { ok: true; pid: number; createdAt: string } | { ok: false; code: number; message: string };

export function parseHandshake(line: string): OdjobHandshake | null {
  const ok = /^ODJOB1 ok (\d+) (\S+)$/.exec(line);
  if (ok) return { ok: true, pid: Number(ok[1]), createdAt: ok[2]! };
  const err = /^ODJOB1 err (\d+) ?(.*)$/.exec(line);
  if (err) return { ok: false, code: Number(err[1]), message: err[2] ?? "" };
  return null;
}

export function jobName(key: string, suffix: string): string {
  return `Local\\opendots-${key}-${suffix}`;
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** 编译 odjob 的 PowerShell 命令（-EncodedCommand，免得路径里的引号出问题）。 */
export function compileCommand(hostEnv: NodeJS.ProcessEnv, csPath: string, exePath: string): { file: string; args: string[] } {
  const sysRoot = hostEnv.SystemRoot ?? hostEnv.SYSTEMROOT ?? "C:\\Windows";
  const script = `$ErrorActionPreference = 'Stop'; Add-Type -Path ${psQuote(csPath)} -OutputAssembly ${psQuote(exePath)} -OutputType ConsoleApplication`;
  return {
    file: path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
  };
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export function createWindowsBackend(opts: WindowsBackendOptions): Backend {
  const hostEnv = opts.hostEnv ?? process.env;
  const K = instanceKey(opts.dataDir);
  const logger = opts.logger;
  const platformJob = jobName(K, "platform");
  let exePromise: Promise<string> | null = null;

  const buildOdjob = async (): Promise<string> => {
    if (opts.odjobPath) return opts.odjobPath;
    const hash = createHash("sha256").update(ODJOB_SOURCE).digest("hex").slice(0, 12);
    const dir = path.join(opts.dataDir, "bin");
    const exe = path.join(dir, `odjob-v${ODJOB_VERSION}-${hash}.exe`);
    try {
      await access(exe);
      return exe;
    } catch {
      // 还没编译过。
    }
    await mkdir(dir, { recursive: true });
    const tmp = randomBytes(4).toString("hex");
    const cs = path.join(dir, `odjob-${hash}-${tmp}.cs`);
    const tmpExe = path.join(dir, `odjob-${hash}-${tmp}.exe`);
    await writeFile(cs, ODJOB_SOURCE, "utf8");
    try {
      const c = compileCommand(hostEnv, cs, tmpExe);
      const r = await run(c.file, c.args, hostEnv, 180_000);
      if (r.code !== 0) throw new Error(`编译 odjob 失败（退出码 ${r.code}）：${(r.stderr || r.stdout).trim().slice(0, 2000)}`);
      try {
        await rename(tmpExe, exe);
      } catch (e) {
        // 另一个实例同时编译好了：用它的。
        await access(exe).catch(() => {
          throw e;
        });
        await rm(tmpExe, { force: true });
      }
      return exe;
    } finally {
      await rm(cs, { force: true }).catch(() => {});
    }
  };
  const odjob = () => {
    exePromise ??= buildOdjob().catch((e) => {
      exePromise = null;
      throw e;
    });
    return exePromise;
  };

  const killJob = async (name: string): Promise<void> => {
    const exe = await odjob();
    const r = await run(exe, ["kill", name], hostEnv, 120_000);
    if (r.code !== 0) throw new Error(`结束 Job ${name} 失败（退出码 ${r.code}）：${r.stderr.trim().slice(0, 500)}`);
  };

  return {
    strategy: async () => "job",
    async launch(input: LaunchInput): Promise<Launched> {
      const exe = await odjob();
      const name = input.target.kind === "managed" ? jobName(K, input.target.processId) : platformJob;
      const shared = input.target.kind === "platform";
      const cmdline = windowsJoin(input.argv);
      const child: ChildProcess = await spawnChild(exe, ["run", name, ...(shared ? ["--shared"] : [])], {
        cwd: input.cwd,
        env: odjobEnv(input.env, hostEnv, cmdline),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      // 标准错误输出的第一行是 odjob 的握手，之后的原样转给调用方。
      const stderr = new PassThrough();
      const ready = (async (): Promise<ContainerHandle> => {
        const first = await readFirstLine(child.stderr!);
        const hs = first ? parseHandshake(first.line) : null;
        if (!first || !hs || !hs.ok) {
          child.kill();
          await waitExit(child);
          stderr.end();
          throw new Error(hs && !hs.ok ? `odjob 启动失败（${hs.code}）：${hs.message}` : "odjob 没有回应");
        }
        if (first.rest.length) stderr.write(first.rest);
        child.stderr!.on("data", (c: Buffer) => stderr.write(c));
        child.stderr!.once("end", () => stderr.end());
        child.stderr!.resume();
        const childPid = hs.pid;
        return {
          pid: childPid,
          container: `job:${name}`,
          startedAtOs: hs.createdAt,
          async ensureGone(rootExited) {
            // 不带 --shared 时 odjob 自己在子进程结束后清理干净才退出。
            if (rootExited && !shared) return;
            if (shared) {
              // 公共 Job 不能整个结束，只结束这一条命令。
              if (!rootExited) {
                try {
                  process.kill(childPid);
                } catch {
                  // 已经结束。
                }
              }
              return;
            }
            await killJob(name);
          },
          release: async () => {},
        };
      })();
      return { child, stdin: child.stdin!, stdout: child.stdout!, stderr, ready };
    },
    async cleanupRecord(rec: ManagedProcess) {
      if (!rec.container.startsWith("job:")) {
        logger?.warn("不认识的容器记录，跳过", { processId: rec.id, container: rec.container });
        return false;
      }
      await killJob(rec.container.slice("job:".length));
      return true;
    },
    async cleanupOrphans() {},
    async cleanupPlatform() {
      // odjob kill 等 Job 里的进程都结束才返回；失败会抛错。
      await killJob(platformJob);
      return true;
    },
  };
}
