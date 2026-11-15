// SPDX-License-Identifier: GPL-3.0-or-later
// 进程管理器对外的接口（m1-spec 4.5、5.8 第 1 步、6.7）。
import type { ManagedProcess, ProcessManager, ProcessOwnerKind, TerminateReason } from "@opendots/contracts";

/** 最小的日志接口，和 executor/logger.ts 的结构兼容。 */
export interface Logger {
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  info?(msg: string, meta?: Record<string, unknown>): void;
}

export interface RunPlatformOptions {
  cwd: string;
  /** 完整的环境变量，不继承平台的环境。 */
  env: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 写进标准输入后关闭；不给就直接关闭标准输入。 */
  input?: string;
}

export interface PlatformRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 平台命令没能正常跑完：超时、被取消，或者根本没启动起来。超时和取消时进程树已确认结束。 */
export class PlatformCommandError extends Error {
  readonly kind: "timeout" | "aborted" | "spawn_failed";
  readonly stdout: string;
  readonly stderr: string;
  constructor(kind: "timeout" | "aborted" | "spawn_failed", message: string, stdout = "", stderr = "") {
    super(message);
    this.name = "PlatformCommandError";
    this.kind = kind;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export interface PlatformProcessManager extends ProcessManager {
  /**
   * 结束一个所有者名下所有活着的进程，返回确认结束的进程编号。
   * ownerKind 为 agent 时，也包括挂在这个 Agent 名下的项目检查进程（ownerKind check_run、agentId 相同）；
   * 工作区的初始化进程不包括（2.3、4.5 第 3 步，由决策函数单独结束）。
   */
  terminateOwner(ownerKind: ProcessOwnerKind, ownerId: string, reason: TerminateReason): Promise<string[]>;
  /**
   * 启动时清理残留进程（5.8 第 1 步）。返回确认已经没有残留的记录编号（包括本来就已经结束的）；
   * 清理失败的不在里面，日志里有原因。Linux 上还会顺带清掉本实例目录下没有记录的容器。
   * 不提交 process.exited，结果由 runtime.reconcile 带上。
   */
  cleanupLeftovers(records: ManagedProcess[]): Promise<string[]>;
  /** 在平台专用的容器里跑一条短命令（git，6.7）。不登记、不提交命令。 */
  runPlatform(file: string, args: string[], opts: RunPlatformOptions): Promise<PlatformRunResult>;
  /**
   * 结束平台容器里的所有进程（5.8 第 1 步）。返回 true 表示确认平台的 git 都已结束（systemd、cgroup、Windows 的 Job）；
   * 进程组方式（macOS、Linux 的回退）没有平台容器，崩溃前的平台 git 可能还活着，返回 false。
   */
  cleanupPlatformContainer(): Promise<boolean>;
  /** 正常关闭的最后一步：收掉本实例自己的空容器（见 Backend.releaseInstance）。 */
  releaseInstance?(): Promise<void>;
  /** 实际用的隔离方式，给日志和系统状态看。 */
  strategy(): Promise<string>;
}
