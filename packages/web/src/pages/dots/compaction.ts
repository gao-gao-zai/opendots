// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话页上和压缩有关的纯函数（m3-spec 7.8、7.9、7.12、9.2）：头部的用量、"正在压缩"徽标、
// 两条横幅的文字、会话分隔线、种子消息。组件只管显示，这些都能单测。
import { COMPACTION_TERMINAL, dotToolCommandSessionId, type DotCompactionListItem, type DotSession, type MemoryWrite, type Notification } from "@opendots/contracts";
import { formatTokens } from "../../lib/format.ts";
import { compactionPhase, compactionTrigger, label } from "../../i18n/zh.ts";
import { formatCost } from "../info/info.ts";

/** "新开会话"的确认框（m3-spec 7.12）。 */
export const NEW_SESSION_CONFIRM = "新会话里没有现在这段对话的摘要，只有记忆、用户档案和状态板。只是上下文太长的话，用“现在压缩”。";

/** "现在压缩"的确认框（和收件箱共用，放在 lib/compactConfirm.ts）。 */
export { COMPACT_NOW_CONFIRM } from "../../lib/compactConfirm.ts";

/** 头部的用量："上下文 N / 触发点 M"（m3-spec 9.2）。没有读数时为 null。 */
export function usageText(lastContextTokens: number | null | undefined, trigger: number | null | undefined): string | null {
  if (lastContextTokens === null || lastContextTokens === undefined) return null;
  const base = `上下文 ${formatTokens(lastContextTokens)}`;
  return trigger ? `${base} / 触发点 ${formatTokens(trigger)}` : base;
}

/**
 * 压缩记录按开始时间排成新的在前。服务端给的列表本来就是，但 SSE 推来的新记录会追加在缓存列表的末尾，
 * 所以取"最近一次"时不能只看列表顺序。
 */
export function newestFirst<T extends Pick<DotCompactionListItem, "startedAt">>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** 最近一次失败的压缩（按开始时间，不看列表顺序）。 */
export function lastFailedCompaction<T extends Pick<DotCompactionListItem, "startedAt" | "status">>(list: readonly T[]): T | null {
  return newestFirst(list).find((c) => c.status === "failed") ?? null;
}

/** 还在进行的那次压缩（列表新的在前）。 */
export function activeCompaction<T extends Pick<DotCompactionListItem, "status">>(list: readonly T[]): T | null {
  return list.find((c) => !COMPACTION_TERMINAL.includes(c.status)) ?? null;
}

/** "正在压缩：存记忆 / 生成摘要 / 换会话"的徽标文字。Dot.compacting 为真但还没读到记录时只写"正在压缩"。 */
export function compactingBadgeText(active: Pick<DotCompactionListItem, "status"> | null): string {
  return active ? `正在压缩：${label(compactionPhase, active.status)}` : "正在压缩";
}

/**
 * 自动压缩失败到上限时的横幅（m3-spec 7.8）："自动压缩已经失败 3 次，不再自动重试：<最后的原因>"。
 * 不到上限、或者 Dot 正在压缩时为 null。"最后的原因"按开始时间取最近的一次，不看列表顺序。
 */
export function autoFailLimitText(
  session: Pick<DotSession, "id" | "compactFailures"> | null,
  autoFailuresMax: number,
  compactions: readonly Pick<DotCompactionListItem, "sessionId" | "trigger" | "status" | "error" | "startedAt">[],
): string | null {
  if (!session || session.compactFailures < autoFailuresMax) return null;
  const last = newestFirst(compactions).find((c) => c.sessionId === session.id && c.trigger === "threshold" && c.status === "failed");
  return `自动压缩已经失败 ${session.compactFailures} 次，不再自动重试：${last?.error ?? "原因没有记下"}`;
}

/**
 * context_full 横幅（m3-spec 7.9）。有这个 Dot 的 context_full 通知时照通知的正文（决策函数按 tokensEstimate、
 * contextWindow 写好的"<Dot> 紧急压缩后仍然放不下这一批（约 N token，窗口 M）……"）；没有时按最近一次失败的压缩写。
 */
export function contextFullText(
  dotName: string,
  notification: Pick<Notification, "body"> | null,
  lastFailed: Pick<DotCompactionListItem, "error" | "tokensBefore"> | null,
): string {
  if (notification?.body) return notification.body;
  const tail = "可以点“重试压缩”，或者“新开会话”从头开始。";
  if (lastFailed?.error) return `${dotName} 的上下文放不下了，压缩没有成功：${lastFailed.error}。${tail}`;
  return `${dotName} 的上下文放不下了（约 ${formatTokens(lastFailed?.tokensBefore ?? null)} token）。${tail}`;
}

/**
 * 压缩那一轮存了几条记忆：存记忆那一轮的工具命令编号是 cmd:dot:<旧会话>:<消息序号>:<第几个调用>，
 * 序号不小于 flushFromOrdinal 的就是（m3-spec 7.4）。writes 是这个 Dot 仓库的写入。
 */
export function savedMemoryCount(
  c: Pick<DotCompactionListItem, "sessionId" | "flushFromOrdinal">,
  writes: readonly Pick<MemoryWrite, "commandId" | "memoryId">[],
): number {
  if (c.flushFromOrdinal === null) return 0;
  let n = 0;
  for (const w of writes) {
    if (!w.memoryId || dotToolCommandSessionId(w.commandId) !== c.sessionId) continue;
    const ordinal = Number(w.commandId.split(":")[3]);
    if (Number.isInteger(ordinal) && ordinal >= c.flushFromOrdinal) n++;
  }
  return n;
}

/** 会话分隔线（m3-spec 9.2）："压缩（自动 / 紧急 / 手动）：N → M token，存了 K 条记忆，花费 $x"。 */
export function compactionDividerText(
  c: Pick<DotCompactionListItem, "trigger" | "tokensBefore" | "tokensAfter" | "costUsd" | "memoryFlush">,
  saved: number,
): string {
  const parts = [`压缩（${label(compactionTrigger, c.trigger)}）：${formatTokens(c.tokensBefore)} → ${formatTokens(c.tokensAfter)} token`];
  parts.push(c.memoryFlush === "skipped" ? "没有存记忆" : `存了 ${saved} 条记忆`);
  parts.push(`花费 ${formatCost(c.costUsd)}`);
  return parts.join("，");
}

/** 种子消息（ordinal 小于 seedCount）默认折叠：把对话分成种子和其余（m3-spec 9.2）。 */
export function splitSeed<T extends { message: { ordinal: number } }>(entries: readonly T[], seedCount: number): { seed: T[]; rest: T[] } {
  const seed: T[] = [];
  const rest: T[] = [];
  for (const e of entries) (e.message.ordinal < seedCount ? seed : rest).push(e);
  return { seed, rest };
}
