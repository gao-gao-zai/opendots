// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩的切点（m3-spec 7.6、7.13）。归 C 块（m3-spec 第 11 节）；第 0 步只交出暂定的签名，C 块第一天定稿。
// C 块照 pi 1.5.2 的 findValidCutPoints、isCutPointMessage 的思路按 DotMessage[] 重写；
// 要是照抄了 pi 的代码，文件头改成 `GPL-3.0-or-later AND MIT` 并注明出处（7.13）。
import type { DotMessage } from "@opendots/contracts";

export interface CutPointOptions {
  /** 往回保留多少 token 的原文（settings.compaction.keepRecentTokens），按 estimateTextTokens 算。 */
  keepRecentTokens: number;
  /** 旧会话开头有几条种子消息：不在种子上切。 */
  seedCount: number;
  /** 只看这个序号之前的消息（存记忆那一批之前）；null 表示看到最后一条。 */
  beforeOrdinal: number | null;
}

/**
 * 找切点：从 beforeOrdinal 之前最新的消息往回累计估算的 token，到 keepRecentTokens 为止，切在那里或之后最近的合法位置
 * （一批 user/system 消息或助手消息，不切在工具结果、种子、excluded 的消息上）。返回切点消息的序号；没有合法位置返回 null（不保留原文）。
 */
export function findCutPoint(_messages: readonly DotMessage[], _opts: CutPointOptions): number | null {
  // TODO(C 块)：第 0 步的占位一律不保留原文。
  return null;
}
