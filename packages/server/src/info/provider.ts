// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集运行器和各类工具之间的接口（m2-spec 4.3）。运行器（server/src/info/ 下 D-net 写）按任务的模式
// 组装工具：web 模式 = 搜索 + 抓取 + 勾选的远程 MCP 工具（mcp/），local 模式 = 本地读取（local/）。
// 同一个任务里本地和联网二选一（4.3 第 5 条），由运行器保证：一个任务只调一种模式的提供者。
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { InfoMcpChange, InfoTask, Settings } from "@opendots/contracts";
import type { HttpRequestOptions } from "./net/http.ts";
import type { ProxyEnv } from "./net/proxy.ts";

/** 工具执行时计数用的种类（m2-spec 4.6 的上限）。 */
export type InfoBudgetKind = "tool_call" | "page" | "chars";

export interface InfoToolContext {
  task: InfoTask;
  settings: Settings;
  /** 平台的数据目录（本地读取一律不读它，只放行本任务 scope.roots 里的工作区）。 */
  dataDir: string;
  /** 任务被停止、超时或平台关闭时触发。工具必须尽快返回。 */
  signal: AbortSignal;
  /** 已知密钥值换成占位符（D-134 第 4 点）。工具交给模型的文字都先过它。 */
  redact: (text: string) => string;
  /** 写进这个任务的日志（`<数据目录>/info/<id>/log.jsonl`）。外发的搜索词、网址、MCP 调用参数必须记。 */
  log: (entry: { kind: string; detail: Record<string, unknown> }) => void;
  /**
   * 上限计数：工具每做一次计数的事之前调 take；返回 false 表示到了上限，工具应当返回一段
   * "已到上限，请用 submit_result 交回"的文字，不要抛错。
   */
  budget: { take(kind: InfoBudgetKind, n?: number): boolean };
  /**
   * 远程 MCP 服务上勾选的工具变了或不在了（这次不提供）：运行器把它放进 info.run 结果的 mcpChanged，
   * 决策函数据此给你发 info_mcp_changed 通知（m2-spec 4.7）。同一个服务报多次时以最后一次为准。不给时不报。
   */
  reportMcpChange?: (change: InfoMcpChange) => void;
  /**
   * 出网的设置（运行器从 InfoEffectDeps 带过来）：读代理用的环境变量（平台的 hostEnv）、只给测试信任的自签证书。
   * 远程 MCP 照它走代理，和搜索来源同一套规则（m2-spec 4.3 第 1 条）。不给时按没配代理直连。
   */
  net?: { env: ProxyEnv; ca?: HttpRequestOptions["ca"] };
}

/** 一组工具的提供者。close 在任务结束时调用（关连接、结束 worker）。 */
export interface InfoToolSet {
  tools: AgentTool<any>[];
  close: () => Promise<void>;
}

export type InfoToolProvider = (ctx: InfoToolContext) => Promise<InfoToolSet>;
