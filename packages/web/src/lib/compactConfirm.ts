// SPDX-License-Identifier: GPL-3.0-or-later
// "现在压缩"、"重试压缩"的确认（m3-spec 7.12）：对话页的头部、横幅和收件箱的通知都用这一份，
// 收件箱里的旧通知只在 Dot 现在还需要时才给"重试压缩"。
// 按大脑分说法（审查 DOT-4）：API 大脑先存记忆、写摘要、换成新会话；Codex、Claude 上的 Dot 让对方自己压缩，
// 压缩后补回状态板和记忆索引，还是这个会话（m5-spec 2.12 主动压缩）。走订阅额度的写"用订阅额度"，不写花钱。
import type { Dot, DotBrain, NotificationKind } from "@opendots/contracts";
import { brainText } from "../i18n/zh.ts";

/** API 大脑的"现在压缩"确认框。 */
export const COMPACT_NOW_CONFIRM =
  "现在压缩这个会话？Dot 正在跑的这一轮会先做完，然后先存一次记忆，再写摘要、换成新会话。存记忆和写摘要要花一次模型请求的钱。";

/**
 * "现在压缩"、"重试压缩"的确认框，按大脑写。metered 是服务端说的这个 Dot 自己的对话计不计量（GET /dots/:id/costs 的 metered）：
 * false 是走订阅额度（或登录方式不明），不计入花费；还没读到为 null，不提钱。
 */
export function compactNowConfirm(kind: DotBrain["kind"] = "api", metered: boolean | null = null): string {
  if (kind === "api") return COMPACT_NOW_CONFIRM;
  const name = brainText.kindShort[kind];
  const pay = metered === false ? "这两轮用订阅额度，不计入花费。" : metered === true ? "存记忆和压缩各是一轮模型请求，按用量计费。" : "";
  return `现在压缩这个会话？Dot 正在跑的这一轮会先做完，然后先存一次记忆，再让 ${name} 按 OpenDots 的要求压缩，压缩后补回状态板和记忆索引。还是这个会话，不换新会话。${pay}`;
}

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
