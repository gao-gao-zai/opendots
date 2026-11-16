// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩出来的新会话（m3-spec 7.6）：选切点、复制和处理原文、收集原话、拼种子、估算。OpenDots 自己的代码，归 C 块（m3-spec 第 11 节）。
// 第 0 步只交出暂定的签名：输入照 7.6、7.9 列全了拼种子要用的东西，C 块第一天按实现需要定稿（可以改），D 块照 C 块定稿的签名接。
import type { CompactionTrigger, DotMessage, DotMessageInput } from "@opendots/contracts";

/**
 * dot.session.compacted 负载的上限（m3-spec 7.6）：runtime 提交前按负载 JSON 的 UTF-8 字节数核对，
 * 超了先不保留原文，还超就这次压缩失败。不做成设置项。
 */
export const MAX_SWAP_PAYLOAD_BYTES = 2 * 1024 * 1024;

/**
 * 一条要带进新会话的用户原话（7.6"用户原话"）。暂定。
 * 来源两处：旧会话里送达的 source=user 投递（kind 是 user_message、user_reply、user_agent_action），
 * 和旧会话种子里的 earlier_user_message（压缩链上更早的原话）。
 */
export interface UserMessageSource {
  /** 原来的投递编号（dlv_…），写进 `delivery=` 属性。 */
  deliveryId: string;
  /** 原来的时间，写进 `at=` 属性（格式和批次消息里的时间一样）。 */
  at: string;
  /** 原文，不转义（source=user 的规矩）。单条超过 2000 字由 prepareNewSession 截。 */
  text: string;
  /**
   * 旧会话里带进它的那条消息的序号，用来去掉已经在保留原文里的；
   * 来自旧种子的 earlier_user_message 为 null（种子从不复制）。
   */
  ordinal: number | null;
}

/** 紧急压缩的额外信息（7.6"紧急压缩例外"、7.9）。暂定。 */
export interface EmergencyInput {
  /**
   * 触发紧急压缩的那段输入从旧会话第几条开始（到最后一条为止）：
   * 最后一条成功的助手回复之后的消息。它们一定原样复制进新会话，不受"不保留原文"管。
   */
  fromOrdinal: number;
  /** 序列化的摘要覆盖的最早时间，写进种子里那句"摘要只覆盖了从 <时间> 起的内容"。 */
  summaryFrom: string;
}

export interface PrepareNewSessionInput {
  /** 这个 Dot 自己的编号：摘要条目的 `from_dot=`。 */
  dotId: string;
  /** 这次压缩的编号（dcp_…）：摘要条目的 `compaction=`。 */
  compactionId: string;
  trigger: CompactionTrigger;
  /** 旧会话的信封标记，新会话沿用（7.2）：种子里的各项用它拼 `<<od:<nonce>:item …>>`。 */
  nonce: string;
  /** 旧会话的全部消息（按序号）。 */
  messages: readonly DotMessage[];
  /** 旧会话开头有几条种子消息。 */
  seedCount: number;
  /** 摘要正文（已经过 cleanText 和密钥脱敏，7.5 第 5 步）。 */
  summary: string;
  /** 存记忆那一批从第几条开始；没有存记忆为 null。保留的原文停在它之前。 */
  flushFromOrdinal: number | null;
  /** 要带进新会话的用户原话的来源，顺序不限（prepareNewSession 按时间排、从新往旧取）。 */
  userMessages: readonly UserMessageSource[];
  /** trigger 是 emergency 时必填，其他为 null。 */
  emergency: EmergencyInput | null;
  /** 新会话的系统提示词和工具集（估算用）。 */
  systemPrompt: string;
  tools: readonly { name: string; description: string; parameters: unknown }[];
  /** settings.compaction 里用到的几项。 */
  keepRecentTokens: number;
  userMessagesMaxChars: number;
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
  // TODO(C 块)
  throw new Error("未实现（里程碑 3 第 1 步）：prepareNewSession");
}
