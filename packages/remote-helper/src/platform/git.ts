// SPDX-License-Identifier: GPL-3.0-or-later
// 平台 git（m7-spec 3.6 `git.run`、6.1、6.3）：在平台容器里跑探测到的 git，不经 shell、不登记运行记录，
// 和本机的 runPlatform（S/process/manager.ts）一样：容器里的进程树确认结束才回。
// - stdout、stderr 经本机开的两个通道流回去（控制 JSON 有 1 MiB 上限，装不下 8 MiB 的输出）；
//   处理函数一开头就同步接下这两个通道，之后不管成败都在上面发 END。
// - 时限到了自己杀（本机计时器丢了也不会跑过头）；stdout 超过 maxStdout 也杀，回 output_too_large。
// - index.lock 的证据（6.3，D-174）：每条 git 跑的时候记"这个目录里有平台 git 在跑"；写索引的（lockEvidence）
//   开始前记下锁文件的样子，被杀以后记下它留下的锁。证据在这里（服务器上），以后的 ws.unlockIndex 按它判断。
//   记账用 server 包的 PlatformLockTracker，配服务器自己的本机文件操作和 path.posix。
import { realpath, stat } from "node:fs/promises";
import { posix } from "node:path";
import type { Readable } from "node:stream";
import type { Exec, ExecResult } from "@opendots/server/git/exec";
import { PlatformLockTracker, indexLockPathOf, stampOf, type LockHost, type LockStamp } from "@opendots/server/git/locks";
import { nodeHostFs } from "@opendots/server/host/local";
import { type Backend, type ContainerHandle, delay, type Launched, waitExit } from "@opendots/server/process/backend";
import type { Channel, Mux } from "../protocol/mux.ts";
import { type Handler, type HandlerContext, OpError } from "../protocol/rpc.ts";
import { FS_ERROR, GIT_RUN_MAX_STDERR, GIT_RUN_MAX_STDOUT, type GitRunParams, type GitRunResult, RPC_ERROR } from "../protocol/schema.ts";

/** 服务器自己的文件和路径（助手跑在服务器上）。 */
export const SERVER_LOCK_HOST: LockHost = { fs: nodeHostFs, pathApi: posix };

export interface GitRunnerOptions {
  backend: () => Backend;
  log: (line: string) => void;
  /** 机器设置里填的 git（HELLO 的 settings.paths.git）；填了的话只认它（realpath 以后）。 */
  settingsGit: string | null;
  /** 收尾时等还在跑的 git 结束最多多久。 */
  killWaitMs?: number;
  /** 进程树结束后最多再等多久让输出管道关闭。 */
  streamCloseTimeoutMs?: number;
  /**
   * 这次助手起来时清上一个助手的平台容器（G2：上一个助手被 SIGKILL 时，它的平台 git 可能还在）。
   * 清完之前不跑任何平台 git：清理会把容器里的进程全杀掉，包括新起的。
   */
  platformReady?: Promise<unknown>;
}

/** 平台 git 的输出往哪写：本机开的通道（git.run），或者助手自己收在内存里（ws.*）。 */
export interface OutSink {
  readonly destroyed: boolean;
  write(b: Buffer): boolean;
  once(ev: "drain" | "close", f: () => void): unknown;
}

/** 收在内存里，最多留 max 字节。 */
class MemSink implements OutSink {
  readonly destroyed = false;
  private readonly chunks: Buffer[] = [];
  private kept = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  write(b: Buffer): boolean {
    if (this.kept < this.max) {
      const take = b.subarray(0, this.max - this.kept);
      this.chunks.push(take);
      this.kept += take.length;
    }
    return true;
  }
  once(): this {
    return this;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class GitRunner {
  /** 服务器上平台 git 的锁的记账（6.3）。 */
  readonly locks = new PlatformLockTracker(SERVER_LOCK_HOST);
  private readonly o: GitRunnerOptions;
  private closing = false;
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly okBinaries = new Set<string>();
  private ran = false;

  constructor(o: GitRunnerOptions) {
    this.o = o;
  }

  handler(mux: Mux): Handler {
    return (raw, ctx) => {
      const p = raw as GitRunParams;
      // 一开头就同步接下通道：本机发完 REQ 马上就可能往上面发 END、WIN
      let out: Channel;
      let err: Channel;
      try {
        out = mux.acceptChannel(p.stdio.stdout);
      } catch (e) {
        return Promise.reject(new OpError(RPC_ERROR.badParams, errText(e)));
      }
      try {
        err = mux.acceptChannel(p.stdio.stderr);
      } catch (e) {
        out.destroy();
        return Promise.reject(new OpError(RPC_ERROR.badParams, errText(e)));
      }
      // 本机不往这两个通道写，读端读空（对方的 END 才能让通道收掉）
      out.resume();
      err.resume();
      const run = this.run(p, out, err, ctx).finally(() => {
        out.end();
        err.end();
      });
      const tracked = run.catch(() => {});
      this.inflight.add(tracked);
      void tracked.finally(() => this.inflight.delete(tracked));
      return run;
    };
  }

  /** 只跑探测到的 git（3.6）：规范化的绝对路径、文件名是 git、realpath 后不变、是可执行的普通文件。 */
  private async checkBinary(binary: string): Promise<void> {
    if (this.okBinaries.has(binary)) return;
    const bad = (why: string): never => {
      throw new OpError(FS_ERROR.badBinary, `不是探测到的 git（${why}）：${binary}`);
    };
    if (posix.basename(binary) !== "git") bad("文件名不是 git");
    const real = await realpath(binary).catch(() => null);
    if (real !== binary) bad("不是 realpath 以后的路径");
    const st = await stat(binary).catch(() => null);
    if (!st?.isFile() || (st.mode & 0o111) === 0) bad("不是可执行文件");
    if (this.o.settingsGit !== null) {
      const want = await realpath(this.o.settingsGit).catch(() => null);
      if (want !== binary) bad("机器设置里填的是别的 git");
    }
    this.okBinaries.add(binary);
  }

  /**
   * 助手自己要跑的平台 git（ws.copyIgnored、ws.removeWorktreeDir 里复用 server 包的 Git）：规则和 git.run 一样——
   * 只认探测到的 git、在平台容器里跑、进程树确认结束才回、写索引的被杀后记锁的账；输出收在内存里（stdout 最多 8 MiB）。
   */
  exec(signal: AbortSignal): Exec {
    return async (file, args, opts): Promise<ExecResult> => {
      const out = new MemSink(GIT_RUN_MAX_STDOUT);
      const err = new MemSink(GIT_RUN_MAX_STDERR);
      const sig = opts.signal ? AbortSignal.any([signal, opts.signal]) : signal;
      const p: GitRunParams = {
        binary: file,
        args: [...args],
        cwd: opts.cwd,
        env: opts.env,
        input: opts.input ?? null,
        timeoutMs: opts.timeoutMs ?? 5 * 60_000,
        maxStdout: GIT_RUN_MAX_STDOUT,
        lockEvidence: opts.lockEvidence === true,
        stdio: { stdout: 1, stderr: 3 },
      };
      const run = this.run(p, out, err, { id: 0, signal: sig });
      const tracked = run.catch(() => {});
      this.inflight.add(tracked);
      void tracked.finally(() => this.inflight.delete(tracked));
      const r = await run;
      return { code: r.code, stdout: out.text(), stderr: err.text(), ...(r.timedOut ? { timedOut: true } : {}) };
    };
  }

  /**
   * Dot 读服务器上的文件（ws.read、ws.docDiff、ws.probeProject，D1，m7-spec 7.2）用的 Exec：和 exec 一样，
   * 只是取消时按 git 的 Exec 接口 reject AbortError（server 包的读文件代码按它认"取消了"）。
   */
  capture(signal: AbortSignal): Exec {
    const exec = this.exec(signal);
    return async (file, args, opts): Promise<ExecResult> => {
      try {
        return await exec(file, args, opts);
      } catch (e) {
        if (e instanceof OpError && e.code === RPC_ERROR.cancelled) {
          const a = new Error("操作已取消");
          a.name = "AbortError";
          throw a;
        }
        throw e;
      }
    };
  }

  private async run(p: GitRunParams, out: OutSink, err: OutSink, ctx: HandlerContext): Promise<GitRunResult> {
    if (this.closing) throw new OpError(FS_ERROR.closing, "助手正在收尾");
    await this.o.platformReady;
    if (this.closing) throw new OpError(FS_ERROR.closing, "助手正在收尾");
    await this.checkBinary(p.binary);
    if (ctx.signal.aborted) throw new OpError(RPC_ERROR.cancelled, "本机取消了");
    const L = SERVER_LOCK_HOST;
    let before: LockStamp | null = null;
    if (p.lockEvidence) {
      const lock = await indexLockPathOf(L, p.cwd).catch(() => null);
      before = lock ? await stampOf(L.fs, lock) : null;
    }
    const leave = this.locks.enter(p.cwd);
    let stopped: "timeout" | "aborted" | "overflow" | null = null;
    try {
      return await this.launch(p, out, err, ctx, (k) => {
        stopped ??= k;
      });
    } finally {
      leave();
      if (p.lockEvidence && stopped !== null) {
        await this.locks.noteKilled(p.cwd, before).catch((e: unknown) => this.o.log(`记 index.lock 失败：${errText(e)}`));
      }
    }
  }

  private async launch(
    p: GitRunParams,
    out: OutSink,
    err: OutSink,
    ctx: HandlerContext,
    markStopped: (k: "timeout" | "aborted" | "overflow") => void,
  ): Promise<GitRunResult> {
    this.ran = true;
    let launched: Launched;
    try {
      launched = await this.o.backend().launch({ argv: [p.binary, ...p.args], cwd: p.cwd, env: p.env, target: { kind: "platform" } });
    } catch (e) {
      throw new OpError(FS_ERROR.spawnFailed, errText(e));
    }
    const closed = new Promise<void>((r) => launched.child.once("close", () => r()));
    const exitP = waitExit(launched.child);
    launched.stdin.on("error", () => {});
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stop: (k: "timeout" | "aborted" | "overflow") => void = () => {};
    const forward = (src: Readable, ch: OutSink, onChunk: (b: Buffer) => Buffer | null): Promise<void> =>
      new Promise((resolve) => {
        src.on("error", () => {});
        src.on("data", (b: Buffer) => {
          const keep = onChunk(b);
          if (keep === null || keep.length === 0 || ch.destroyed) return;
          if (!ch.write(keep)) {
            src.pause();
            ch.once("drain", () => src.resume());
          }
        });
        ch.once("close", () => src.resume());
        src.once("end", () => resolve());
        src.once("close", () => resolve());
      });
    const outDone = forward(launched.stdout, out, (b) => {
      stdoutBytes += b.length;
      if (stdoutBytes > p.maxStdout) {
        stop("overflow");
        return null;
      }
      return b;
    });
    const errDone = forward(launched.stderr, err, (b) => {
      const room = GIT_RUN_MAX_STDERR - stderrBytes;
      stderrBytes += b.length;
      return room <= 0 ? null : b.subarray(0, room);
    });
    let handle: ContainerHandle;
    try {
      handle = await launched.ready;
    } catch (e) {
      throw new OpError(FS_ERROR.spawnFailed, errText(e));
    }
    launched.stdin.end(p.input ?? "");

    let stopped: "timeout" | "aborted" | "overflow" | null = null;
    stop = (k) => {
      if (stopped !== null) return;
      stopped = k;
      markStopped(k);
      handle.ensureGone(false).catch((e: unknown) => this.o.log(`结束平台 git 失败：${errText(e)}`));
    };
    const timer = setTimeout(() => stop("timeout"), p.timeoutMs);
    timer.unref?.();
    const onAbort = (): void => stop("aborted");
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal.aborted) onAbort();
    let st: { code: number | null; signal: string | null };
    try {
      st = await exitP;
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    }
    // 根进程退出了：容器里剩下的后代也要确认结束（D-174：不能有平台的 git 还拿着锁）
    for (let attempt = 1; ; attempt++) {
      try {
        await handle.ensureGone(true);
        break;
      } catch (e) {
        if (attempt === 1 || attempt % 10 === 0) this.o.log(`平台 git 的进程树没能确认结束，继续等：${errText(e)}`);
        await delay(Math.min(5_000, 200 * 2 ** Math.min(attempt - 1, 5)));
      }
    }
    let timedOut = false;
    await Promise.race([
      Promise.all([closed, outDone, errDone]),
      delay(this.o.streamCloseTimeoutMs ?? 5_000).then(() => {
        timedOut = true;
      }),
    ]);
    if (timedOut) {
      this.o.log("平台 git 的进程树已结束，输出管道还没关，强行断开");
      launched.stdout.destroy();
      launched.stderr.destroy();
    }
    await handle.release().catch(() => {});
    const how = stopped as "timeout" | "aborted" | "overflow" | null;
    if (how === "aborted") throw new OpError(RPC_ERROR.cancelled, "本机取消了");
    if (how === "overflow") throw new OpError(FS_ERROR.outputTooLarge, `git 的输出超过 ${p.maxStdout} 字节`);
    return {
      code: how === "timeout" ? null : st.code,
      signal: st.signal,
      timedOut: how === "timeout",
      stdoutBytes: Math.min(stdoutBytes, p.maxStdout),
      stderrTruncated: stderrBytes > GIT_RUN_MAX_STDERR,
    };
  }

  /** 断线收尾（4.3）：还在跑的 git 已经被取消（连接断了），等它们结束，再把平台容器整个清掉。 */
  async shutdown(): Promise<void> {
    this.closing = true;
    const wait = this.o.killWaitMs ?? 10_000;
    await Promise.race([Promise.all(this.inflight), delay(wait)]);
    if (!this.ran) return;
    await Promise.race([
      this.o
        .backend()
        .cleanupPlatform()
        .catch((e: unknown) => {
          this.o.log(`清平台容器失败：${errText(e)}`);
          return false;
        }),
      delay(wait),
    ]);
  }
}
