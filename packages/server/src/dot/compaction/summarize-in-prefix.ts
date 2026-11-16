// SPDX-License-Identifier: GPL-3.0-or-later
// 沿用前缀生成摘要（m3-spec 7.5 的 in_prefix）：建一个影子 pi Agent，系统提示词、工具集、模型、思考级别、sessionId、
// cacheRetention 都和旧会话的正式 Agent 一样（由调用方用同一个拼法建，请求负载逐字节一样），消息是正式 Agent 当前消息的副本，
// 末尾加一条请求摘要的平台通知，只发一次请求（beforeToolCall 挡掉所有工具调用并 terminate，finishTurn 在第一次回复后结束）。正式 Agent 一点不动：失败了 Dot 照常在旧会话上继续。
// 和正式请求唯一有意的不同是 pi-ai 的 disableContinuation（不使用、不覆盖供应商那边的会话续接状态）。
// 影子请求不走正式 Agent 的 streamRequest / checkBeforeRequest（失控保护、日花费、runAbort、批次和轮次计数都不碰，7.14）。
import type { Agent as PiAgent, AgentMessage, AgentTurnDecision, BeforeToolCallContext, BeforeToolCallResult, StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { costOf } from "../stream.ts";
import { getSummarizationFailure, summaryText } from "./summarize-serialized.ts";

/** 影子 Agent 挡下工具调用时给的理由（模型看不到：这一次请求之后就结束）。 */
export const SHADOW_TOOL_BLOCK_TEXT = "摘要请求不能调用工具";

export interface ShadowHooks {
  streamFn: StreamFn;
  beforeToolCall: (ctx: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
  /**
   * 第一次回复处理完就结束这次运行。beforeToolCall 的 terminate 管不到参数不合 schema、工具不存在的调用
   * （pi 在调 beforeToolCall 之前就给了出错结果），靠这个保证只发一次请求。不进请求负载。
   */
  finishTurn: () => AgentTurnDecision;
}

export interface InPrefixSummaryInput {
  /**
   * 建影子 Agent：和正式 Agent 同一个拼法（DotRuntime 的 agentOptions），只换 streamFn 和 beforeToolCall。
   * 建好的 Agent 的 state.messages 只有开头那条系统消息（系统提示词和工具集）。
   */
  createAgent: (hooks: ShadowHooks) => PiAgent;
  /** 发请求的函数（和正式 Agent 的一样）。 */
  base: StreamFn;
  /** 正式 Agent 的消息副本，不含开头那条系统消息（重建时从读模型读，跳过 excluded 的）。 */
  messages: readonly AgentMessage[];
  /** 末尾那条请求摘要的消息（source=platform kind=compaction_request 的一批，用户角色）。 */
  request: AgentMessage;
  model: Model<any>;
  summaryMaxChars: number;
  /** 建好影子 Agent 后告诉调用方，让它在拆掉、停止时能中止这次请求。 */
  onAgent?: (agent: PiAgent | null) => void;
}

export interface InPrefixSummaryResult {
  ok: boolean;
  /** ok 时的摘要正文（还没过 cleanText 和密钥脱敏）。 */
  summary: string;
  /** 失败的原因。 */
  error: string | null;
  /** 供应商的回复；没发出请求为 null。 */
  response: AssistantMessage | null;
  /** 影子 Agent 新加的消息（请求、回复、被挡下的工具调用的结果），要记成旧会话上 excluded 的 DotMessage。 */
  newMessages: AgentMessage[];
  costUsd: number;
  usage: Usage | null;
}

/**
 * 发一次影子请求并检查回复（m3-spec 7.5 第 1～3 步）。不抛错：pi 的 prompt() 抛出的也算失败。
 * 所有工具调用都由 beforeToolCall 挡掉并 terminate，finishTurn 在第一次回复后结束，所以只有一次请求。
 */
export async function generateInPrefixSummary(input: InPrefixSummaryInput): Promise<InPrefixSummaryResult> {
  const streamFn: StreamFn = (model, context, options) => input.base(model, context, { ...options, cacheRetention: "long", disableContinuation: true });
  const agent = input.createAgent({
    streamFn,
    beforeToolCall: async () => ({ block: true, reason: SHADOW_TOOL_BLOCK_TEXT, terminate: true }),
    finishTurn: () => ({ action: "end" }),
  });
  input.onAgent?.(agent);
  const prefixLen = agent.state.messages.length + input.messages.length;
  agent.state.messages = [...agent.state.messages, ...input.messages];
  let thrown: string | null = null;
  try {
    await agent.prompt(input.request);
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
  } finally {
    input.onAgent?.(null);
  }
  const newMessages = agent.state.messages.slice(prefixLen);
  const response = (newMessages.find((m) => m.role === "assistant") as AssistantMessage | undefined) ?? null;
  const costUsd = response ? costOf(input.model, response.usage) : 0;
  const usage = response?.usage ?? null;
  if (!response) {
    return { ok: false, summary: "", error: `摘要请求没有发出：${thrown ?? "没有回复"}`, response: null, newMessages, costUsd, usage };
  }
  const failure = getSummarizationFailure(response, { summaryMaxChars: input.summaryMaxChars });
  if (failure) return { ok: false, summary: "", error: failure, response, newMessages, costUsd, usage };
  return { ok: true, summary: summaryText(response), error: null, response, newMessages, costUsd, usage };
}
