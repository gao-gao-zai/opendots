// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器自己用 npm 装 Claude Agent SDK（m7-spec 8.2，A2 块）：助手这一头的 claude.installSdk。
//
// SDK 是 Anthropic 的商业条款，不从本机传、不随 OpenDots 分发（D-346）：你在机器页看过条款点了"让服务器装 SDK"，本机才发这个请求，
// 助手用服务器上的 npm 从 npm 源装。参数照 m4-spec 5.2，只把 npm 换成服务器上的、--prefix 换成服务器上的目录：
//   npm install --prefix <暂存目录> --ignore-scripts --no-audit --no-fund --fetch-retries 5 --fetch-timeout 600000 <四个包> [--omit=optional]
//
// 过程：
//   1. 拿锁 `<根>/claude-sdk/.install-<版本>.lock`（O_EXCL，内容是 pid 和启动滴答；Node 没有 flock，照 proc/lock.ts 的做法）。
//      `claude-sdk/` 归同一个账号下的所有实例共用：锁着的进程还活着就回 sdk_install_busy；活不了的是上一次留下的，删掉重拿。
//   2. 清这个版本上次没装完留下的 `.staging-<版本>-*`、`.old-<版本>-*`（换到一半崩了、正式目录不在而旧目录里有完整的一份时先挪回来）。
//   3. 建同一级的暂存目录（有自己的 package.json，npm 不往上找），npm 照 4.2 记运行记录（kind platform，归助手管），断线时收尾杀掉。
//   4. 照本机 findClaudeSdk 的规则核对：入口文件 `node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs` 在、package.json 的版本对，
//      才换到正式位置 `<根>/claude-sdk/<版本>/`（原来有一份就先挪开、换好再删）。
//   5. 放锁。
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { posix } from "node:path";
import { redactUrlUserinfo } from "./protocol/clone.ts";
import { type Handler, OpError } from "./protocol/rpc.ts";
import {
  CLAUDE_SDK_ERROR,
  type ClaudeInstallSdkParams,
  claudeInstallSdkParamsSchema,
  type ClaudeInstallSdkProgressEvt,
  type ClaudeInstallSdkResult,
  type Evt,
  RPC_ERROR,
} from "./protocol/schema.ts";
import type { ProcFs } from "./proc/procfs.ts";
import { isAliveState } from "./proc/procfs.ts";
import { PROC_ERROR, type ProcessService } from "./proc/service.ts";

/** SDK 包在 node_modules 下的位置和入口文件（照 server 的 runtimes/claude-install.ts）。 */
export const SDK_PACKAGE_DIR = posix.join("node_modules", "@anthropic-ai", "claude-agent-sdk");
export const SDK_ENTRY_FILE = posix.join(SDK_PACKAGE_DIR, "sdk.mjs");

/** npm 装 SDK（带 371 MB 的 claude）可能很慢（照本机的 30 分钟）。 */
export const SDK_INSTALL_TIMEOUT_MS = 30 * 60_000;

/** npm 的参数（m4-spec 5.2、m7-spec 8.2）。 */
export function sdkInstallArgs(prefix: string, packages: readonly string[], omitOptional: boolean): string[] {
  return [
    "install",
    "--prefix",
    prefix,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--fetch-retries",
    "5",
    "--fetch-timeout",
    "600000",
    ...(omitOptional ? ["--omit=optional"] : []),
    // 包名都以字母、数字或 @ 开头（schema 核过），不会被 npm 当成选项
    ...packages,
  ];
}

export interface ClaudeSdkServiceOptions {
  service: ProcessService;
  /** `~/.opendots-remote`。 */
  root: string;
  procfs: ProcFs;
  log: (line: string) => void;
  timeoutMs?: number;
  randomHex?: () => string;
  /** 自己的 pid（测试注入）。 */
  selfPid?: number;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** 比这短的值不打码（照本机 secrets/redact.ts 的 SECRET_MIN_LENGTH：短值误伤太多，也不是真的密钥）。 */
const MASK_MIN_LENGTH = 8;

/**
 * npm 输出的打码（8.2"服务器上的密钥值不进事件日志、本机日志"）：先把 `scheme://user:pass@` 的用户信息换成 `***`
 * （源地址、代理地址里的口令），再把助手从登录环境填进来的值（npm_config_*、NPM_CONFIG_*、代理）原样出现的地方换成 `***`。
 * 本机自己给的值（env）本机知道，不算；NO_PROXY 不是密钥。
 */
export function npmOutputRedactor(given: Readonly<Record<string, string>>, filled: Readonly<Record<string, string>>): (line: string) => string {
  const values = [
    ...new Set(
      Object.entries(filled)
        .filter(([k, v]) => k !== "NO_PROXY" && k !== "no_proxy" && given[k] !== v && v.length >= MASK_MIN_LENGTH)
        .flatMap(([, v]) => [v, redactUrlUserinfo(v)])
        .filter((v) => v.length >= MASK_MIN_LENGTH),
    ),
  ].sort((a, b) => b.length - a.length);
  return (line) => {
    let out = redactUrlUserinfo(line);
    for (const v of values) out = out.split(v).join("***");
    return out;
  };
}

/** 装上的 SDK 的 package.json 里的版本；读不出为 null。 */
export async function installedSdkVersion(prefix: string): Promise<string | null> {
  try {
    const j = JSON.parse(await readFile(posix.join(prefix, SDK_PACKAGE_DIR, "package.json"), "utf8")) as { version?: unknown };
    return typeof j.version === "string" ? j.version : null;
  } catch {
    return null;
  }
}

/** SDK 自带的 claude 装上了没有（可选依赖 `claude-agent-sdk-linux-<架构>`）。 */
async function hasBundledClaude(prefix: string): Promise<boolean> {
  const scope = posix.join(prefix, "node_modules", "@anthropic-ai");
  let names: string[];
  try {
    names = await readdir(scope);
  } catch {
    return false;
  }
  for (const n of names) {
    if (n.startsWith("claude-agent-sdk-linux-") && (await exists(posix.join(scope, n, "claude")))) return true;
  }
  return false;
}

export class ClaudeSdkService {
  private readonly o: ClaudeSdkServiceOptions;

  constructor(o: ClaudeSdkServiceOptions) {
    this.o = o;
  }

  get sdkRoot(): string {
    return posix.join(this.o.root, "claude-sdk");
  }

  handler(deps: { emit: (evt: Evt) => void }): Handler {
    return (params, ctx) => this.install(claudeInstallSdkParamsSchema.parse(params), deps.emit, ctx.signal);
  }

  private async install(p: ClaudeInstallSdkParams, emit: (evt: Evt) => void, signal: AbortSignal): Promise<ClaudeInstallSdkResult> {
    await mkdir(this.o.root, { recursive: true, mode: 0o700 });
    await mkdir(this.sdkRoot, { recursive: true, mode: 0o700 });
    const st = await lstat(this.sdkRoot);
    if (!st.isDirectory()) throw new OpError(RPC_ERROR.failed, `${this.sdkRoot} 不是目录`);
    const lockFile = posix.join(this.sdkRoot, `.install-${p.version}.lock`);
    await this.acquire(lockFile);
    try {
      return await this.installLocked(p, emit, signal);
    } finally {
      await this.release(lockFile);
    }
  }

  // ---- 锁 ----

  private async acquire(lockFile: string): Promise<void> {
    const pid = this.o.selfPid ?? process.pid;
    const me = await this.o.procfs.stat(pid);
    const content = JSON.stringify({ pid, startTicks: me?.startTicks ?? null });
    for (let i = 0; i < 3; i++) {
      try {
        const fh = await open(lockFile, "wx", 0o600);
        try {
          await fh.writeFile(content);
          await fh.sync();
        } finally {
          await fh.close();
        }
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new OpError(RPC_ERROR.failed, `建不了锁文件 ${lockFile}：${errText(e)}`);
      }
      if (await this.holderAlive(lockFile)) throw new OpError(CLAUDE_SDK_ERROR.busy, "这个版本的 Claude Agent SDK 正在装（可能是另一个 OpenDots），等它装完再试");
      this.o.log(`装 SDK 的锁 ${lockFile} 是上一次留下的，删掉重拿`);
      await rm(lockFile, { force: true });
    }
    throw new OpError(CLAUDE_SDK_ERROR.busy, `拿不到装 SDK 的锁 ${lockFile}`);
  }

  /** 锁里记的进程还活着、启动时间对得上。读不出锁的内容按活着算（宁可回 busy，也不和别人一起装）。 */
  private async holderAlive(lockFile: string): Promise<boolean> {
    let v: unknown;
    try {
      v = JSON.parse(await readFile(lockFile, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      // 别人刚建了、还没写进去：当活着
      return true;
    }
    const { pid, startTicks } = (v ?? {}) as { pid?: unknown; startTicks?: unknown };
    if (!Number.isInteger(pid) || (pid as number) < 1) return false;
    const st = await this.o.procfs.stat(pid as number);
    if (st === null || !isAliveState(st.state)) return false;
    return startTicks === null || startTicks === undefined || st.startTicks === startTicks;
  }

  private async release(lockFile: string): Promise<void> {
    try {
      const v = JSON.parse(await readFile(lockFile, "utf8")) as { pid?: unknown };
      if (v.pid !== (this.o.selfPid ?? process.pid)) return;
      await rm(lockFile, { force: true });
    } catch {
      // 已经没了
    }
  }

  // ---- 装 ----

  /** 清上次没装完留下的暂存、旧目录（在锁里，没有别人在用）。 */
  private async sweep(version: string, prefix: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.sdkRoot);
    } catch {
      return;
    }
    const leftover = new RegExp(`^\\.(staging|old)-${esc(version)}-[0-9a-f]{8,32}$`);
    const mine = names.filter((n) => leftover.test(n));
    if (!(await exists(prefix))) {
      for (const n of mine) {
        if (!n.startsWith(".old-") || !(await exists(posix.join(this.sdkRoot, n, SDK_ENTRY_FILE)))) continue;
        try {
          await rename(posix.join(this.sdkRoot, n), prefix);
          mine.splice(mine.indexOf(n), 1);
          this.o.log(`上次换到一半没换完：把 ${n} 挪回 ${prefix}`);
        } catch {
          // 挪不回来就照常删掉，下面重装
        }
        break;
      }
    }
    for (const n of mine) {
      await rm(posix.join(this.sdkRoot, n), { recursive: true, force: true }).catch(() => {});
    }
  }

  private async installLocked(p: ClaudeInstallSdkParams, emit: (evt: Evt) => void, signal: AbortSignal): Promise<ClaudeInstallSdkResult> {
    const svc = this.o.service;
    const prefix = posix.join(this.sdkRoot, p.version);
    await this.sweep(p.version, prefix);
    const rand = (): string => this.o.randomHex?.() ?? randomBytes(4).toString("hex");
    const staging = posix.join(this.sdkRoot, `.staging-${p.version}-${rand()}`);
    try {
      await mkdir(staging, { mode: 0o700 });
      // 有自己的 package.json，npm 就不会往上找别的项目
      await writeFile(posix.join(staging, "package.json"), `${JSON.stringify({ name: "opendots-claude-sdk", private: true }, null, 2)}\n`);
    } catch (e) {
      throw new OpError(RPC_ERROR.failed, `建不了暂存目录 ${staging}：${errText(e)}`);
    }
    const cleanup = (): Promise<void> => rm(staging, { recursive: true, force: true }).catch(() => {});
    const env = await svc.withInherited(p.env, p.inherit);
    // npm 的输出经事件、错误信息回本机：发出去之前打码（源、代理地址里的口令，从登录环境填的值）
    const redact = npmOutputRedactor(p.env, env);
    let pending = "";
    let tail: string[] = [];
    const onLine = (line: string): void => {
      const l = redact(line.trimEnd()).slice(0, 500);
      if (l === "") return;
      tail.push(l);
      if (tail.length > 40) tail = tail.slice(-40);
      const evt: ClaudeInstallSdkProgressEvt = { event: "claude.installSdk.progress", installId: p.installId, line: l };
      emit(evt);
    };
    const onChunk = (chunk: Buffer): void => {
      const parts = (pending + chunk.toString("utf8")).split(/[\r\n]/);
      pending = parts.pop() ?? "";
      if (pending.length > 4096) pending = "";
      for (const l of parts) onLine(l);
    };
    let run;
    try {
      run = await svc.spawnOwned({
        processId: p.installId,
        kind: "platform",
        command: p.npm,
        args: sdkInstallArgs(staging, p.packages, p.omitOptional),
        cwd: staging,
        env,
        scratch: null,
        onStderr: onChunk,
        onStdout: onChunk,
      });
    } catch (e) {
      await cleanup();
      if (e instanceof OpError && e.code === PROC_ERROR.commandNotFound) throw new OpError(CLAUDE_SDK_ERROR.npmNotFound, `服务器上找不到 npm：${e.message}`);
      throw e;
    }
    const timeoutMs = this.o.timeoutMs ?? SDK_INSTALL_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const stop = new Promise<"aborted" | "timeout">((resolve) => {
      if (signal.aborted) resolve("aborted");
      else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([run.exited, stop]);
    clearTimeout(timer);
    if (outcome === "aborted" || outcome === "timeout") {
      if (svc.isClosing) throw new OpError(RPC_ERROR.cancelled, "连接断了");
      const killed = await svc.terminateOwned(p.installId);
      if (killed.exited) {
        await run.exited;
        await cleanup();
        await svc.forgetOwned(p.installId).catch((e: unknown) => this.o.log(`删装 SDK 的运行记录失败：${errText(e)}`));
      } else {
        this.o.log(`装 SDK 的 npm ${p.installId} 没能确认结束，暂存目录和记录留着下次清`);
      }
      if (outcome === "timeout") throw new OpError(CLAUDE_SDK_ERROR.npmFailed, `npm 在 ${Math.round(timeoutMs / 60_000)} 分钟内没装完，已经停下`);
      throw new OpError(RPC_ERROR.cancelled, "本机取消了");
    }
    if (svc.isClosing) throw new OpError(RPC_ERROR.cancelled, "连接断了");
    if (pending !== "") onLine(pending);
    await svc.forgetOwned(p.installId).catch((e: unknown) => this.o.log(`删装 SDK 的运行记录失败：${errText(e)}`));
    if (outcome.code !== 0) {
      await cleanup();
      const why = outcome.code === null ? `npm 被信号 ${outcome.signal ?? "?"} 结束` : `npm 退出码 ${outcome.code}`;
      throw new OpError(CLAUDE_SDK_ERROR.npmFailed, `${why}${tail.length ? `：\n${tail.slice(-20).join("\n")}` : ""}`.slice(0, 3800));
    }
    // 照本机 findClaudeSdk 核对：入口文件在、版本对
    const version = await installedSdkVersion(staging);
    if (!(await exists(posix.join(staging, SDK_ENTRY_FILE))) || version !== p.version) {
      await cleanup();
      throw new OpError(CLAUDE_SDK_ERROR.verifyFailed, `npm 说装好了，但找不到 Claude Agent SDK ${p.version} 的入口文件（装上的版本 ${String(version)}）`);
    }
    const bundledClaude = await hasBundledClaude(staging);
    await this.replace(staging, prefix, rand);
    const dir = await realpath(prefix);
    return { dir, version, entry: posix.join(dir, SDK_ENTRY_FILE), bundledClaude };
  }

  /** 暂存目录换到正式位置；原来有一份就先挪开、换好再删。 */
  private async replace(staging: string, prefix: string, rand: () => string): Promise<void> {
    const old = (await exists(prefix)) ? posix.join(this.sdkRoot, `.old-${posix.basename(prefix)}-${rand()}`) : null;
    try {
      if (old) await rename(prefix, old);
    } catch (e) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw new OpError(CLAUDE_SDK_ERROR.moveFailed, `装好了，但挪不开原来的 ${prefix}：${errText(e)}`);
    }
    try {
      await rename(staging, prefix);
    } catch (e) {
      if (old) await rename(old, prefix).catch(() => {});
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw new OpError(CLAUDE_SDK_ERROR.moveFailed, `装好了，但换不到 ${prefix}：${errText(e)}`);
    }
    if (old) await rm(old, { recursive: true, force: true }).catch(() => {});
  }
}
