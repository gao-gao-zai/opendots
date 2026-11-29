// SPDX-License-Identifier: GPL-3.0-or-later
// DotRuntime 的依赖（m1-spec 3.1）。都由 main.ts 注入，测试里换成假的。
import type { DotToolParams, ModelRef, Workspace, Agent } from "@opendots/contracts";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { Clock, CommandSink, EventFeed, IdGen, ReadStore } from "../types.ts";

/** doc_diff 的一页：text 是这一页，nextOffset 是下一页的起点（码点数），没有了是 null。 */
export interface DocDiffPage {
  text: string;
  nextOffset: number | null;
}

/** 定时器（退避重试用）。测试里注入手动触发的实现。 */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DotLogger {
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface DotRuntimeDeps {
  sink: CommandSink;
  feed: EventFeed;
  store: ReadStore;
  clock: Clock;
  ids: IdGen;
  randomBytes(n: number): Uint8Array;
  /** 按 Dot 的模型配置找到 pi-ai 的模型和密钥。 */
  resolveModel(ref: ModelRef): Promise<{ model: Model<any>; apiKey?: string }>;
  /** workspace_read 的实际读取（6.5），由工作区模块提供。归属已经检查过。 */
  workspaceRead(ws: Workspace, params: DotToolParams<"specialist", "workspace_read">): Promise<string>;
  /** 文档类文件的 diff（D-107）。路径已经按文档规则检查过。offset 是码点偏移，一次回一页（m7-spec 7.6）。 */
  docDiff(agent: Agent, path: string, offset: number): Promise<DocDiffPage>;
  /** 读汇报全文之类的文本文件（4.7）。 */
  readTextFile(path: string): Promise<string>;
  /**
   * 数据目录（m2-spec 4.5）：info_read 从 `<dataDir>/info/<id>/result.md` 读信息搜集结果的全文。
   * 没给时只能读截过的 InfoTask.result。
   */
  dataDir?: string;
  /** 已知密钥值换成占位符（vault.redactText）：web 模式的信息搜集问题提交前先过它（m2-spec 4.2）。没给时只做内容扫描。 */
  redactText?: (text: string) => string;
  /** 发请求的函数；默认用 `@earendil-works/pi-ai/compat` 的 streamSimple。测试里传假模型的。 */
  streamSimple?: StreamFn;
  /** 供应商临时错误的退避间隔，默认 2、8、30 秒（3.7）。 */
  retryDelaysMs?: number[];
  timers?: Timers;
  logger?: DotLogger;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const consoleLogger: DotLogger = {
  warn: (m, d) => console.warn(`[dot] ${m}`, d ?? ""),
  error: (m, d) => console.error(`[dot] ${m}`, d ?? ""),
};
