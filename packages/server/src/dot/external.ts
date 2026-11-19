// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的 Dot（m5-spec 第 2 节）：ExternalDotRuntime 的管理、启动时的记账和唤醒（2.14）、空闲停进程（2.13）。
// A 块的文件；app.ts 已经接好（启动在 Dot 的运行时之后，关闭时在它之后停）。
import type { McpReportServer } from "../mcp/report-server.ts";
import type { Timers } from "./deps.ts";
import type { DotRuntimeManager } from "./manager.ts";
import { idleService, type BlockDeps, type BlockService, type DotBrainDrivers } from "../wiring.ts";

/** 测试用的替换（OpenDotsOptions.dotBrains.external）。 */
export interface ExternalDotsOverrides {
  /** 退避、空闲停进程、超时用的定时器。 */
  timers?: Timers;
  /** 大脑进程意外退出后的退避间隔（默认 executor.retryDelaysMs）。 */
  retryDelaysMs?: number[];
}

export interface ExternalDotsDeps extends BlockDeps {
  /** API 大脑的 Dot 的运行时管理器（pi）。 */
  dots: DotRuntimeManager;
  /** 按种类的大脑驱动：Codex（A 块，dot/codex-brain.ts）、Claude（B 块，runtimes/claude-dot.ts）。 */
  brains: DotBrainDrivers;
  /** 汇报服务：Dot 的 MCP 服务挂在它的监听上，路径 /dot-mcp（m5-spec 2.5）。 */
  mcp: McpReportServer;
  overrides?: ExternalDotsOverrides;
}

/** 外部大脑的 Dot 的管理。A 块按需要加方法（网页的 GET /api/dots/:id/brain 经 HttpAppDeps.externalDots 读这里）。 */
export type ExternalDots = BlockService;

export function createExternalDots(_deps: ExternalDotsDeps): ExternalDots {
  // A 块实现。
  return idleService();
}
