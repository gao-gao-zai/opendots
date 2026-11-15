// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP 层的依赖（由 main.ts 接起来）。
import type { SystemInfo, Workspace } from "@opendots/contracts";
import type {
  Clock,
  CommandSink,
  EventFeed,
  IdGen,
  OutputFeed,
  ReadStore,
  SecretVault,
  WebSessionStore,
} from "../types.ts";
import type { PairingManager } from "./auth.ts";
import type { Scheduler } from "./sse.ts";

/** 只记方法和路径，不记查询串（配对码在查询串里，7.4）。 */
export interface HttpLogger {
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface PurgeLeakInput {
  values: string[];
  secretNames: string[];
}

export interface HttpAppDeps {
  sink: CommandSink;
  feed: EventFeed;
  output: OutputFeed;
  store: ReadStore;
  clock: Clock;
  /** 预留：HTTP 层目前不需要生成编号。 */
  ids: IdGen;
  vault: SecretVault;
  sessions: WebSessionStore;
  pairing: PairingManager;
  systemInfo: () => Promise<SystemInfo>;
  /** 监听的端口，Host 和 Origin 校验用（7.4）。 */
  port: number;
  /** 读数据目录下的大块内容（命令完整输出、汇报全文、检查输出，D-145、4.7）。 */
  readTextFile: (path: string) => Promise<string>;
  /** worktree 的磁盘占用（字节），算不出来返回 null。 */
  workspaceDiskUsage?: (ws: Workspace) => Promise<number | null>;
  /**
   * 清除泄露内容（D-134）：改写事件和文件，返回的报告放进 secret.purge_leak 命令。
   * commandId 是这条命令的编号：同一命令已经改写过（并发的重试）时不再改写，返回 null。
   */
  purgeLeak?: (commandId: string, input: PurgeLeakInput) => Promise<unknown>;
  /** purgeLeak 改写过的命令提交完了（被接受、被拒绝、算重复或者没提交成）。 */
  purgeSettled?: (commandId: string) => void;
  /** 登记项目前探测目录（git rev-parse）；结果覆盖 project.create 里的 isGitRepo、defaultBranch。 */
  probeProject?: (rootPath: string) => Promise<{ isGitRepo: boolean; defaultBranch: string }>;
  /** 构建好的网页（web 包的 dist），没有就不提供静态文件。 */
  staticDir?: string | null;
  logger?: HttpLogger;
  /** SSE 心跳间隔，默认 15 秒（7.3）。 */
  heartbeatMs?: number;
  /** SSE 心跳用的定时器（测试注入）。 */
  scheduler?: Scheduler;
}
