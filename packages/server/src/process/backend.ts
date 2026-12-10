// SPDX-License-Identifier: GPL-3.0-or-later
// 各平台的实现共用的内部接口：启动一个放进容器的进程，结束整个容器，启动时清理残留。
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ManagedProcess } from "@opendots/contracts";

export interface LaunchInput {
  /** 已解析成绝对路径的命令和参数。 */
  argv: [string, ...string[]];
  cwd: string;
  env: Record<string, string>;
  /** managed：一个登记的受管进程，processId 用来给容器起名；platform：放进平台 git 用的容器。 */
  target: { kind: "managed"; processId: string } | { kind: "platform" };
  /** 仅本机 POSIX（Linux bwrap --ro-bind-data）：从 startFd 起额外挂 count 条立即 EOF 的空管道。 */
  extraEmptyPipes?: { startFd: number; count: number };
}

export interface ContainerHandle {
  pid: number;
  /** 记进 processes.container：`cgroup:<路径>`、`job:<Job 名>` 或 `pgid:<进程组号>`。 */
  container: string;
  startedAtOs: string;
  /**
   * 结束容器里还在的所有进程，等到确认没有了才返回。
   * rootExited 为 true 时根进程已经自己退出，只清理剩下的后代。可以重复调用。
   */
  ensureGone(rootExited: boolean): Promise<void>;
  /** 确认结束之后的收尾，比如删掉空的 cgroup 目录。 */
  release(): Promise<void>;
}

export interface Launched {
  child: ChildProcess;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** 进程已经进了容器、开始运行真正的命令。失败时 reject，子进程和容器已经收拾掉。 */
  ready: Promise<ContainerHandle>;
}

export interface Backend {
  /** systemd / cgroup / pgroup / job / darwin-pgroup。 */
  strategy(): Promise<string>;
  launch(input: LaunchInput): Promise<Launched>;
  /** 按记录清理一个残留进程（5.8 第 1 步）；返回 true 表示确认已经没有残留。 */
  cleanupRecord(rec: ManagedProcess): Promise<boolean>;
  /** 清掉本实例目录下没有记录的容器（只有 Linux 的 cgroup 方案做得到）。 */
  cleanupOrphans(): Promise<void>;
  /**
   * 结束平台 git 的容器里的所有进程（5.8 第 1 步）。返回 true 表示确认平台的 git 都已结束；
   * 没有平台容器的方式（进程组：macOS、Linux 的回退）做不到，返回 false（6.7：不能据此删锁）。
   */
  cleanupPlatform(): Promise<boolean>;
  /**
   * 正常关闭时，所有进程都结束之后，收掉本实例自己的空容器（Linux：systemd 的实例 slice 或自建的实例目录）。
   * 里面还有进程就不动。下次启动时会重新建。
   */
  releaseInstance?(): Promise<void>;
}

/**
 * 防漏（m7-spec 12.4 第 3 条、4.10）：本机后端（linux.ts、windows.ts、pgroup.ts）收到远端进程的记录（container 以 remote: 开头，
 * 或者带 machineId）直接抛错，绝不按本机的 cgroup、进程组、Job 去杀。
 * 前缀就是 contracts 的 REMOTE_CONTAINER_PREFIX：这里不引 contracts 的值，这个文件要打进服务器上的助手（只许 zod 和这几个文件，3.5）。
 */
export const REMOTE_RECORD_PREFIX = "remote:";

export function assertLocalRecord(rec: Pick<ManagedProcess, "id" | "container"> & { machineId?: string | null }): void {
  if (rec.container.startsWith(REMOTE_RECORD_PREFIX) || (rec.machineId ?? null) !== null) {
    throw new Error(`进程记录 ${rec.id} 是服务器上的（${rec.container}），本机的进程管理不碰它`);
  }
}

/** 读第一行（不含换行）。流结束还没读到换行就返回 null；rest 是这一行之后已经读到的字节。 */
export function readFirstLine(stream: Readable, maxBytes = 8192): Promise<{ line: string; rest: Buffer } | null> {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (v: { line: string; rest: Buffer } | null) => {
      if (done) return;
      done = true;
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onEnd);
      resolve(v);
    };
    const onData = (chunk: Buffer | string) => {
      buf = Buffer.concat([buf, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl >= 0) {
        stream.pause();
        finish({ line: buf.subarray(0, nl).toString("utf8").replace(/\r$/, ""), rest: buf.subarray(nl + 1) });
      } else if (buf.length > maxBytes) finish(null);
    };
    const onEnd = () => finish(null);
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("close", onEnd);
    stream.on("error", onEnd);
  });
}

/** 子进程退出（exit 事件）；已经退出时立即返回。 */
export function waitExit(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

/** 等一段时间；定时器不挡住进程退出。 */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export function isErrno(e: unknown, ...codes: string[]): boolean {
  return typeof e === "object" && e !== null && codes.includes(String((e as { code?: unknown }).code));
}

/** 本实例的短名字（按数据目录算），用在 slice、cgroup 目录和 Job 的名字里，几个实例互不干扰。 */
export function instanceKey(dataDir: string): string {
  return createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 8);
}
