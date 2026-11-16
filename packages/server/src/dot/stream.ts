// SPDX-License-Identifier: GPL-3.0-or-later
// streamFn 这一层用到的小工具（m1-spec 3.1、3.7、3.8）：上下文估算、直接中止的请求、花费计算。
import {
  calculateCost,
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";

/** 一次用量读数的上下文 token 数。 */
export function usageTokens(u: Usage | undefined): number {
  if (!u) return 0;
  return u.totalTokens > 0 ? u.totalTokens : u.input + u.output + u.cacheRead + u.cacheWrite;
}

/** 文字的 token 估算，宁可估多：ASCII 按 3 个字符一个 token，其他字符（中文等）一个字符一个 token。 */
export function estimateTextTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3) + other;
}

function failed(m: Message): boolean {
  return m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted");
}

/**
 * 估算这次请求的上下文（3.8 第 2 条）：最后一条正常结束的 assistant 消息的用量读数，
 * 加上它之后新增的消息的估算。没有读数时整段估算（含系统提示词和工具集）。
 * 系统提示词和工具集在哪：pi-ai 1.5.2 的 TranscriptContext 把它们放在消息开头那条 system 消息里
 * （createInitialSystemMessage 的 content 和 toolsAdded），传进来的消息带着它，整段估算就含了它们
 * （m3-spec 7.1 说的"吃整个 TranscriptContext"，TranscriptContext 只有 messages）。stream.test.ts 钉住这个依赖。
 */
export function estimateContextTokens(messages: readonly Message[]): number {
  let base = 0;
  let from = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && !failed(m)) {
      const t = usageTokens(m.usage);
      if (t > 0) {
        base = t;
        from = i + 1;
        break;
      }
    }
  }
  let added = 0;
  for (const m of messages.slice(from)) {
    if (failed(m)) continue;
    added += estimateTextTokens(JSON.stringify(m));
  }
  return base + added;
}

/** 不发请求，直接以"已中止"结束的一次响应。 */
export function abortedStream(model: Model<any>, errorMessage: string, nowMs: number): AssistantMessageEventStream {
  const s = createAssistantMessageEventStream();
  const msg: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "aborted",
    errorMessage,
    timestamp: nowMs,
  };
  queueMicrotask(() => {
    s.push({ type: "error", reason: "aborted", error: msg });
    s.end(msg);
  });
  return s;
}

/** 一条 assistant 消息的花费（美元）：供应商给了就用，否则按模型目录的单价算。 */
export function costOf(model: Model<any>, u: Usage | undefined): number {
  if (!u) return 0;
  if (u.cost && u.cost.total > 0) return u.cost.total;
  const clone: Usage = { ...u, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  return calculateCost(model, clone).total;
}
