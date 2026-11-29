// SPDX-License-Identifier: GPL-3.0-or-later
// 执行外部程序的最小接口。默认用 node:child_process；生产环境里由集成方换成在平台 git 容器里执行的版本（6.7），
// 服务器上换成经助手 git.run 的 RemoteExec（S/remote/exec.ts，m7-spec 6.1）。
import { spawn } from "node:child_process";

export interface ExecOptions {
  cwd: string;
  /** 完整的环境变量，不继承平台的环境。 */
  env: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 写进标准输入的内容；不给时标准输入为空。 */
  input?: string;
  /**
   * 服务器上：这是写索引的命令，请助手记 index.lock 的证据（m7-spec 6.3）。本机的 exec 不管它
   * （本机的证据由 GitRepo 自己记）。
   */
  lockEvidence?: boolean;
}

export interface ExecResult {
  /** 退出码；被信号结束（包括超时）时为 null。 */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** 程序不存在等启动失败时 reject；被 signal 取消时 reject（AbortError）。 */
export type Exec = (file: string, args: readonly string[], opts: ExecOptions) => Promise<ExecResult>;

export const defaultExec: Exec = (file, args, opts) =>
  new Promise<ExecResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(abortError());
      return;
    }
    const child = spawn(file, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已经退出
      }
    };
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            kill();
          }, opts.timeoutMs)
        : null;
    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(abortError());
        return;
      }
      resolve({
        code: timedOut ? null : code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        ...(timedOut ? { timedOut: true } : {}),
      });
    });
    child.stdin.on("error", () => {
      // 子进程提前退出时写标准输入会 EPIPE，忽略
    });
    child.stdin.end(opts.input ?? "");
  });

function abortError(): Error {
  const e = new Error("操作已取消");
  e.name = "AbortError";
  return e;
}
