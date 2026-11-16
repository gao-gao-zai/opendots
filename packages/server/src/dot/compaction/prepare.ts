// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩出来的新会话（m3-spec 7.6）：选切点、复制和处理原文、收集原话、拼种子、估算。OpenDots 自己的代码，归 D 块；第 0 步只交出签名。
import type { DotMessage, DotMessageInput } from "@opendots/contracts";

/**
 * dot.session.compacted 负载的上限（m3-spec 7.6）：runtime 提交前按负载 JSON 的 UTF-8 字节数核对，
 * 超了先不保留原文，还超就这次压缩失败。不做成设置项。
 */
export const MAX_SWAP_PAYLOAD_BYTES = 2 * 1024 * 1024;

export interface PrepareNewSessionInput {
  /** 旧会话的全部消息（按序号）。 */
  messages: readonly DotMessage[];
  /** 旧会话开头有几条种子消息。 */
  seedCount: number;
  /** 摘要正文。 */
  summary: string;
  /** 存记忆那一批从第几条开始；没有存记忆为 null。保留的原文停在它之前。 */
  flushFromOrdinal: number | null;
  /** 新会话的系统提示词和工具集（估算用）。 */
  systemPrompt: string;
  tools: readonly { name: string; description: string; parameters: unknown }[];
  /** settings.compaction 里用到的几项。 */
  keepRecentTokens: number;
  /** 触发点（token 数）：新上下文的估算不能超过它。 */
  triggerTokens: number;
}

export interface PreparedNewSession {
  /** 新会话的消息：前 seedCount 条是种子，其余是复制的原文。 */
  messages: DotMessageInput[];
  seedCount: number;
  /** 保留的原文从旧会话第几条开始；不保留原文为 null。 */
  cutOrdinal: number | null;
  /** 新上下文的估算（系统提示词 + 工具 + 种子 + 原文，estimateTextTokens）。 */
  contextTokens: number;
}

export function prepareNewSession(_input: PrepareNewSessionInput): PreparedNewSession {
  // TODO(D 块)
  throw new Error("未实现（里程碑 3 第 1 步）：prepareNewSession");
}
