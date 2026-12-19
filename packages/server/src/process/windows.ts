// SPDX-License-Identifier: GPL-3.0-or-later
// Windows：每个受管进程一个命名 Job，由 odjob 小程序建（D-168，docs/spikes/windows.md 第 3 节）。
// odjob 可以直接给一个预编译好的路径（正式包）；不给（开发版）就在第一次用时，用 .NET Framework 自带的 csc.exe 编译到数据目录里。
// 原来用 PowerShell 的 Add-Type，数据目录里有 [ 或 ] 时 -OutputAssembly 直接报错（审查 add-type-path-wildcard）。
// 平台 git 共用一个 Job（--shared）。odjob 不是 detached 启动的，留在 Node 的 Job 里：服务崩溃时 odjob 被结束，
// 它持有的 Job 句柄随之关闭，KILL_ON_JOB_CLOSE 会结束整棵树。
import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { ManagedProcess } from "@opendots/contracts";
import type { Logger } from "./api.ts";
import { assertLocalRecord, instanceKey, readFirstLine, waitExit, type Backend, type ContainerHandle, type LaunchInput, type Launched } from "./backend.ts";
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
  /** 仅内置 MXC 命令启用：可信清理和输出完成后绕过 PSEC 不兼容的 CLR 退出阶段。 */
  nativeExit?: boolean;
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

/**
 * odjob kill 的参数。给了根进程（握手里的进程号和创建时间）就带上：根进程已经自己退出时，
 * odjob 从它往下找跳出 Job 的后代（审查 odjob-escaped-after-root-exit、WIN-04）。形状不对的不带。
 */
export function killArgs(name: string, root?: { pid: number; createdAt: string } | null): string[] {
  if (root && Number.isSafeInteger(root.pid) && root.pid > 0 && root.pid <= 0xffffffff && /^\S+$/.test(root.createdAt)) {
    return ["kill", name, String(root.pid), root.createdAt];
  }
  return ["kill", name];
}

/** .NET Framework 4 自带的 csc.exe（Windows 10、11 都带 4.8），先找 64 位的。 */
export function cscCandidates(hostEnv: NodeJS.ProcessEnv): string[] {
  const sysRoot = hostEnv.SystemRoot ?? hostEnv.SYSTEMROOT ?? "C:\\Windows";
  return [path.win32.join(sysRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), path.win32.join(sysRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")];
}

/**
 * 编 odjob 的 csc 参数，和 scripts/package/build-windows.ps1 编 odjob.exe 的一样（控制台程序，只引用 mscorlib，C# 5）。
 * /codepage:65001：源文件是不带 BOM 的 UTF-8；/utf8output：报错按 UTF-8 输出，Node 按 UTF-8 读。
 */
export const ODJOB_CSC_FLAGS: readonly string[] = ["/nologo", "/noconfig", "/langversion:5", "/target:exe", "/platform:anycpu", "/optimize+", "/codepage:65001", "/utf8output"];

/**
 * 编 odjob 的命令：直接跑 csc.exe，参数数组（不经过 PowerShell，路径不会被当成通配符）。工作目录是 dir，
 * 源文件和输出只给文件名（odjob-<哈希>-<随机>，都是十六进制），数据目录的路径里有空格、引号、[ ] 都不进命令行。
 */
export function compileCommand(csc: string, dir: string, csName: string, exeName: string): { file: string; args: string[]; cwd: string } {
  for (const n of [csName, exeName]) {
    if (!/^[\w.-]+$/.test(n)) throw new Error(`编 odjob 的文件名只能有字母、数字、下划线、点、横线：${n}`);
  }
  return { file: csc, args: [...ODJOB_CSC_FLAGS, `/out:${exeName}`, csName], cwd: dir };
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, cwd?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...(cwd ? { cwd } : {}) }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function firstExisting(files: readonly string[]): Promise<string | null> {
  for (const f of files) {
    try {
      await access(f);
      return f;
    } catch {
      // 下一个。
    }
  }
  return null;
}

/**
 * 拿 odjob.exe 的路径：给了预编译好的就用它，不给就在数据目录里编译一次（同一个 provider 只编一次，失败了下次再试）。
 * 进程后端和 ssh（m7-spec 14.1：ssh.exe 也放进"关闭即结束"的 Job）共用。
 */
export function createOdjobProvider(opts: { dataDir: string; odjobPath?: string; hostEnv?: NodeJS.ProcessEnv }): () => Promise<string> {
  const hostEnv = opts.hostEnv ?? process.env;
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
    const csName = `odjob-${hash}-${tmp}.cs`;
    const tmpName = `odjob-${hash}-${tmp}.exe`;
    const cs = path.join(dir, csName);
    const tmpExe = path.join(dir, tmpName);
    await writeFile(cs, ODJOB_SOURCE, "utf8");
    try {
      const csc = await firstExisting(cscCandidates(hostEnv));
      if (!csc) throw new Error(`编译 odjob 失败：找不到 .NET Framework 4 自带的 csc.exe（${cscCandidates(hostEnv).join("、")}）`);
      const c = compileCommand(csc, dir, csName, tmpName);
      const r = await run(c.file, c.args, hostEnv, 180_000, c.cwd);
      if (r.code !== 0) throw new Error(`编译 odjob 失败（${csc} 退出码 ${r.code}）：${(r.stderr || r.stdout).trim().slice(0, 2000)}`);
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
  return () => {
    exePromise ??= buildOdjob().catch((e) => {
      exePromise = null;
      throw e;
    });
    return exePromise;
  };
}

export function createWindowsBackend(opts: WindowsBackendOptions): Backend {
  const hostEnv = opts.hostEnv ?? process.env;
  const K = instanceKey(opts.dataDir);
  const logger = opts.logger;
  const platformJob = jobName(K, "platform");
  const odjob = createOdjobProvider(opts);

  const killJob = async (name: string, root?: { pid: number; createdAt: string }): Promise<void> => {
    const exe = await odjob();
    const r = await run(exe, [...(opts.nativeExit ? ["--native-exit"] : []), ...killArgs(name, root)], hostEnv, 120_000);
    if (r.code !== 0) throw new Error(`结束 Job ${name} 失败（退出码 ${r.code}）：${r.stderr.trim().slice(0, 500)}`);
  };

  return {
    strategy: async () => "job",
    async launch(input: LaunchInput): Promise<Launched> {
      if (input.extraEmptyPipes && input.extraEmptyPipes.count > 0) {
        throw new Error("Windows 进程后端不支持 extraEmptyPipes");
      }
      const exe = await odjob();
      const name = input.target.kind === "managed" ? jobName(K, input.target.processId) : platformJob;
      const shared = input.target.kind === "platform";
      const cmdline = windowsJoin(input.argv);
      const child: ChildProcess = await spawnChild(exe, [...(opts.nativeExit ? ["--native-exit"] : []), "run", name, ...(shared ? ["--shared"] : [])], {
        cwd: input.cwd,
        env: odjobEnv(input.env, hostEnv, cmdline),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      // 标准错误输出的第一行是 odjob 的握手，之后的原样转给调用方。
      const stderr = new PassThrough();
      let cleanupFailed = false, errorTail = "";
      const observeCleanupFailure = (bytes: Buffer): void => {
        const text = errorTail + bytes.toString("utf8");
        // 命令本身也可能伪造此负向帧；只能导致安全停止，不能伪造清理成功。
        if (/(?:^|\n)ODJOB1 cleanup_failed(?: |\r?$)/m.test(text)) cleanupFailed = true;
        errorTail = text.slice(-64);
      };
      let stderrUnconfirmed = child.stderr!.destroyed && !child.stderr!.readableEnded;
      const stderrEnded = child.stderr!.readableEnded || child.stderr!.destroyed ? Promise.resolve() : new Promise<void>(resolve => {
        child.stderr!.once("end", resolve);
        child.stderr!.once("error", () => { stderrUnconfirmed = true; resolve(); });
        child.stderr!.once("close", () => { if (!child.stderr!.readableEnded) stderrUnconfirmed = true; resolve(); });
      });
      const ready = (async (): Promise<ContainerHandle> => {
        const first = await readFirstLine(child.stderr!);
        const hs = first ? parseHandshake(first.line) : null;
        if (!first || !hs || !hs.ok) {
          child.kill();
          await waitExit(child);
          stderr.end();
          throw new Error(hs && !hs.ok ? `odjob 启动失败（${hs.code}）：${hs.message}` : "odjob 没有回应");
        }
        if (first.rest.length) { observeCleanupFailure(first.rest); stderr.write(first.rest); }
        child.stderr!.on("data", (c: Buffer) => { observeCleanupFailure(c); stderr.write(c); });
        child.stderr!.once("end", () => stderr.end());
        child.stderr!.resume();
        const childPid = hs.pid;
        return {
          pid: childPid,
          container: `job:${name}`,
          startedAtOs: hs.createdAt,
          async ensureGone(rootExited) {
            // 退出码来自命令；即使宿主已退出，仍显式核实 Job 已消失或完成清理。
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
            // 带上根进程：它可能已经自己退出了（比如 ACP 关掉标准输入以后），odjob kill 照样从它找跳出 Job 的后代。
            await killJob(name, { pid: childPid, createdAt: hs.createdAt });
            // helper 的负向清理证明必须读到流末尾才能判断。只查到 gone 不能覆盖它：
            // helper 关闭 Job 后，仍未结束的 escaped 后代可能已经不在 Job 中。
            let timer: NodeJS.Timeout | undefined;
            try {
              await Promise.race([
                Promise.all([waitExit(child), stderrEnded]),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("odjob 清理输出或退出未确认")), 2000); }),
              ]);
            } finally { clearTimeout(timer); }
            if (stderrUnconfirmed) throw new Error("odjob 清理输出未完整接收，不能确认进程树已结束");
            if (cleanupFailed) throw new Error("odjob 报告后代进程清理失败，不能确认进程树已结束");
          },
          release: async () => {},
        };
      })();
      return { child, stdin: child.stdin!, stdout: child.stdout!, stderr, ready };
    },
    async cleanupRecord(rec: ManagedProcess) {
      assertLocalRecord(rec);
      if (!rec.container.startsWith("job:")) {
        logger?.warn("不认识的容器记录，跳过", { processId: rec.id, container: rec.container });
        return false;
      }
      // 记录里的进程号和创建时间就是握手里的；odjob 按创建时间核对，进程号被复用了就不用。
      await killJob(rec.container.slice("job:".length), { pid: rec.pid, createdAt: rec.startedAtOs });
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
