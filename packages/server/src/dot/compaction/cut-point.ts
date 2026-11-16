// SPDX-License-Identifier: GPL-3.0-or-later AND MIT
// 改编自 pi-coding-agent 1.5.2（Copyright (c) 2025 Mario Zechner，MIT），dist/core/compaction/compaction.js
// （findValidCutPoints、isCutPointMessage、findCutPoint 的算法：从新往旧累计到 keepRecentTokens，切在那里或之后最近的合法位置，
// 不切在工具结果上；最近的几条工具结果本身就超过预算时，退回它们前面最近的合法位置）。
// OpenDots 的改动（m3-spec 7.6、7.13，GPL-3.0-or-later）：
// 1. 直接吃 DotMessage[]，不用 pi 的会话条目结构（1.5.2 实际用的 findProjectedCutPoint 依赖它），也没有"半轮"的判断（7.5 不用 pi 的半轮提示词）。
// 2. system 角色的消息（只含平台通知的批次）也是合法切点；pi 的 isCutPointMessage 不认 system。
// 3. 不在种子消息（序号 < seedCount）、excluded 的消息上切，只看 beforeOrdinal 之前（存记忆那一批之前）。
// 4. token 用 OpenDots 的 estimateTextTokens（对消息 JSON.stringify 后估，7.1），不用 pi 的 estimateTokens（4 个字符一个 token）。
// 5. keepRecentTokens ≤ 0 时不保留原文；一个合法位置都没有时返回 null（pi 退回会话开头）。
// 6. 每条消息的大小可以由调用方给（sizeOf）：prepare.ts 按复制后的样子算（读工具结果换成占位以后的大小），
//    切点和新上下文的估算用同一个数，不让马上要换成占位的大结果占掉保留原文的预算。
import type { DotMessage } from "@opendots/contracts";
import { estimateTextTokens } from "../stream.ts";

export interface CutPointOptions {
  /** 往回保留多少 token 的原文（settings.compaction.keepRecentTokens），按 estimateTextTokens 算。≤ 0 时不保留原文。 */
  keepRecentTokens: number;
  /** 旧会话开头有几条种子消息：不在种子上切，也不把种子算进保留的原文。 */
  seedCount: number;
  /** 只看这个序号之前的消息（存记忆那一批之前；紧急压缩时是触发它的那段输入之前）；null 表示看到最后一条。 */
  beforeOrdinal: number | null;
  /** 一条消息算多少 token；不给时用 estimateMessageTokens(m.message)。prepare.ts 传按复制后（换占位、usage 清零）算的。 */
  sizeOf?: (m: DotMessage) => number;
}

/** 一条消息的估算（m3-spec 7.1）：pi 消息 JSON.stringify 后用 estimateTextTokens，和 estimateContextTokens 一样。 */
export function estimateMessageTokens(message: unknown): number {
  return estimateTextTokens(JSON.stringify(message) ?? "");
}

/** 能当切点的消息：一批（user 或 system 角色）或助手消息。工具结果不行：它前面必须有对应的调用。 */
export function isCutPointMessage(m: Pick<DotMessage, "role">): boolean {
  return m.role === "user" || m.role === "system" || m.role === "assistant";
}

/** 参与切点计算的消息：种子之后、beforeOrdinal 之前、没有 excluded 的，按序号排好。 */
export function cutCandidates(messages: readonly DotMessage[], opts: Pick<CutPointOptions, "seedCount" | "beforeOrdinal">): DotMessage[] {
  return messages
    .filter((m) => m.ordinal >= opts.seedCount && (opts.beforeOrdinal === null || m.ordinal < opts.beforeOrdinal) && !m.excluded)
    .sort((a, b) => a.ordinal - b.ordinal);
}

/**
 * 找切点（m3-spec 7.6）：从 beforeOrdinal 之前最新的消息往回累计估算的 token，累计到 keepRecentTokens 时，
 * 切在那条消息或之后最近的合法位置；之后没有合法位置（最近的几条工具结果本身就超过预算）时切在最后一个合法位置（照 pi，
 * 保留这几条工具结果和它们的调用）。累计不到 keepRecentTokens 时全部保留（切在第一个合法位置）。
 * 返回切点消息的序号；没有合法位置或 keepRecentTokens ≤ 0 时返回 null（不保留原文）。
 */
export function findCutPoint(messages: readonly DotMessage[], opts: CutPointOptions): number | null {
  if (opts.keepRecentTokens <= 0) return null;
  const msgs = cutCandidates(messages, opts);
  const cutPoints = msgs.filter(isCutPointMessage).map((m) => m.ordinal);
  if (cutPoints.length === 0) return null;
  let accumulated = 0;
  let cut = cutPoints[0]!;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    const tokens = opts.sizeOf ? opts.sizeOf(m) : estimateMessageTokens(m.message);
    if (tokens === 0) continue;
    accumulated += tokens;
    if (accumulated >= opts.keepRecentTokens) {
      cut = cutPoints.find((c) => c >= m.ordinal) ?? cutPoints[cutPoints.length - 1]!;
      break;
    }
  }
  return cut;
}
