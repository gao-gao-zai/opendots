// SPDX-License-Identifier: GPL-3.0-or-later
// "现在压缩"、"重试压缩"的确认（m3-spec 7.12）：对话页的头部、横幅和收件箱的通知都用这一份，
// 收件箱里的旧通知只在 Dot 现在还需要时才给"重试压缩"。
import type { Dot, NotificationKind } from "@opendots/contracts";

/** "现在压缩"的确认框。 */
export const COMPACT_NOW_CONFIRM =
  "现在压缩这个会话？Dot 正在跑的这一轮会先做完，然后先存一次记忆，再写摘要、换成新会话。存记忆和写摘要要花一次模型请求的钱。";

/** 先确认再压缩：要花一次模型请求的钱。 */
export function confirmCompact(go: () => void): void {
  if (window.confirm(COMPACT_NOW_CONFIRM)) go();
}

/**
 * 通知上要不要给"重试压缩"：通知可能是很久以前的（M1、M2 留下的 context_full 也算），只看 Dot 现在的样子。
 * context_full 的通知：Dot 现在还是 context_full；compaction_failed 的通知：Dot 有当前会话、没在压缩也没在换会话。
 * 还没读到 Dot 时不给。
 */
export function compactRetryAllowed(
  kind: NotificationKind,
  dot: Pick<Dot, "status" | "compacting" | "rotating" | "currentSessionId"> | null | undefined,
): boolean {
  if (!dot || !dot.currentSessionId || dot.compacting || dot.rotating) return false;
  if (kind === "context_full") return dot.status === "context_full";
  return kind === "compaction_failed";
}
