// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话页上和压缩有关的纯函数（m3-spec 7.8、7.9、7.12、9.2）：头部的用量、"正在压缩"徽标、
// 两条横幅的文字、会话分隔线、种子消息。组件只管显示，这些都能单测。
import {
  COMPACTION_TERMINAL,
  dotToolCommandSessionId,
  type DotBrain,
  type DotCompactionListItem,
  type DotListItem,
  type DotMessage,
  type DotSession,
  type MemoryWrite,
  type Notification,
} from "@opendots/contracts";
import { formatTokens } from "../../lib/format.ts";
import { brainText, compactionPhase, compactionPhaseExternal, compactionTrigger, label } from "../../i18n/zh.ts";
import { formatCost } from "../info/info.ts";
import { friendlyTime } from "./time.ts";

/** "新开会话"的确认框（m3-spec 7.12）。 */
export const NEW_SESSION_CONFIRM = "新会话里没有现在这段对话的摘要，只有记忆、用户档案和状态板。只是上下文太长的话，用“现在压缩”。";

/** "现在压缩"的确认框（和收件箱共用，放在 lib/compactConfirm.ts）。 */
export { COMPACT_NOW_CONFIRM, compactNowConfirm } from "../../lib/compactConfirm.ts";

/** 悬停"新开会话"的说明（头部按钮和顶栏菜单共用）。 */
export const NEW_SESSION_TITLE = "不要摘要、从头开始：新会话里只有记忆、用户档案和状态板";

/** 悬停"现在压缩"的说明，按大脑写（审查 DOT-4）：外部大脑让对方自己压缩，还是这个会话（m5-spec 2.12）。 */
export function compactTitle(kind: DotBrain["kind"]): string {
  if (kind === "api") return "先存一次记忆，再写摘要、换成新会话。Dot 正在跑的这一轮会先做完";
  return `先存一次记忆，再让 ${brainText.kindShort[kind]} 按要求压缩，压缩后补回状态板和记忆索引；还是这个会话。Dot 正在跑的这一轮会先做完`;
}

/** 头部的用量："上下文 N / 触发点 M"（m3-spec 9.2）。没有读数时为 null。 */
export function usageText(lastContextTokens: number | null | undefined, trigger: number | null | undefined): string | null {
  if (lastContextTokens === null || lastContextTokens === undefined) return null;
  const base = `上下文 ${formatTokens(lastContextTokens)}`;
  return trigger ? `${base} / 触发点 ${formatTokens(trigger)}` : base;
}

/**
 * 模型没报上下文窗口时的提示（m3-spec 7.1 末段、9.2）："这个模型没有上下文窗口信息，按 N token 触发压缩"。
 * N 是列表上服务端算的触发点（窗口为 0 时就是 usage.warnAbsoluteTokens）；没有当前会话时列表上的触发点为 null，按设置算。
 * 窗口已知、还没读到列表、列表项里还没有 contextWindow（SSE 刚推来的新 Dot）时为 null。
 */
export function noContextWindowText(
  item: Pick<DotListItem, "contextWindow" | "compactionTrigger"> | null | undefined,
  warnAbsoluteTokens: number | null | undefined,
): string | null {
  // 只在服务端说了窗口是 0 时提示：SSE 的 dot.created 先把不带 contextWindow 的 Dot 放进列表（重新拉取到之前），那不算"没有窗口"。
  if (!item || item.contextWindow !== 0) return null;
  const n = item.compactionTrigger ?? warnAbsoluteTokens;
  if (n === null || n === undefined) return null;
  return `这个模型没有上下文窗口信息，按 ${formatTokens(n)} token 触发压缩`;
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

/**
 * 一次还在进行的压缩走到哪一步。API 大脑是"存记忆 / 生成摘要 / 换会话"；Codex、Claude 上的 Dot 主动压缩是
 * "存记忆 / 对方在压缩 / 补回状态板"（m5-spec 2.12，审查 DOT-4）。外部大脑在 summarizing 之前还不知道走不走接替
 * （method 到 swapping 才写），只有记录上写明接替（handover）的才照"生成摘要 / 换会话"说。
 */
export function compactionPhaseText(c: Pick<DotCompactionListItem, "status"> & Partial<Pick<DotCompactionListItem, "method">>, external: boolean): string {
  const native = c.method === "native" || (external && c.method !== "handover");
  return label(native ? compactionPhaseExternal : compactionPhase, c.status);
}

/** "正在压缩：存记忆 / ……"的徽标文字。Dot.compacting 为真但还没读到记录时只写"正在压缩"。 */
/**
 * 对话里"对方在这里压缩了上下文"那一行的悬停说明（m5-spec 2.9、2.12，审查 DOT-3）。OpenDots 主动压缩时对方也会压缩、也留一行标记，
 * 这时之前存过记忆；只有对方自己的自动压缩（第一层兜底）才是"没来得及先存记忆"。标记消息本身不带是谁发起的，按时间对压缩记录：
 * 落在一次 OpenDots 发起的压缩的起止之间（前后各放 5 秒）就算主动的。压缩记录还没读到时只写中性的说法。
 */
export function brainMarkerNote(
  at: string,
  records: readonly Pick<DotCompactionListItem, "by" | "startedAt" | "endedAt" | "memoryFlush">[] | null,
): string {
  const t = Date.parse(at);
  const slack = 5_000;
  const ours = records?.find(
    (c) => c.by === "opendots" && Date.parse(c.startedAt) - slack <= t && (c.endedAt === null || t <= Date.parse(c.endedAt) + slack),
  );
  if (ours) {
    if (ours.memoryFlush === "skipped") return "OpenDots 让它压缩的，这次没有存记忆";
    if (ours.memoryFlush === "cut_short") return "OpenDots 让它压缩的，之前存了记忆（存记忆那一轮被截停）";
    return ours.memoryFlush === "done" ? "OpenDots 让它压缩的，之前已经存了记忆" : "OpenDots 让它压缩的";
  }
  if (!records) return "对方压缩了上下文";
  return "对方自己的自动压缩，没来得及先存记忆；OpenDots 压缩后补回了状态板和记忆索引";
}

export function compactingBadgeText(active: (Pick<DotCompactionListItem, "status"> & Partial<Pick<DotCompactionListItem, "method">>) | null, external = false): string {
  return active ? `正在压缩：${compactionPhaseText(active, external)}` : "正在压缩";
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
 * 这个 Dot 最近的一条 context_full 通知（按创建时间，不看列表顺序：服务端按编号给，SSE 推来的追加在末尾，
 * 都是旧的在前，取第一条会取到更早那次的说法）。
 */
export function latestContextFullNotice<T extends Pick<Notification, "kind" | "dotId" | "createdAt">>(list: readonly T[], dotId: string): T | null {
  let best: T | null = null;
  for (const n of list) {
    if (n.kind !== "context_full" || n.dotId !== dotId) continue;
    if (!best || n.createdAt > best.createdAt) best = n;
  }
  return best;
}

/**
 * context_full 横幅（m3-spec 7.9）。有这个 Dot 的 context_full 通知时照通知的正文（决策函数按 tokensEstimate、
 * contextWindow 写好的"<Dot> 紧急压缩后仍然放不下这一批（约 N token，窗口 M）……"）；没有时按最近一次失败的压缩写。
 * 通知之后又有一次压缩失败（你点"重试压缩"没成功：手动压缩失败不改状态，Dot 留在 context_full，7.8）：横幅照旧，
 * 通知的说法后面再接一句"最近一次重试压缩没有成功：<原因>。"。
 */
export function contextFullText(
  dotName: string,
  notification: (Pick<Notification, "body"> & Partial<Pick<Notification, "createdAt">>) | null,
  lastFailed: (Pick<DotCompactionListItem, "error" | "tokensBefore"> & Partial<Pick<DotCompactionListItem, "startedAt">>) | null,
): string {
  const tail = "可以点“重试压缩”，或者“新开会话”从头开始。";
  const failedLater = !!lastFailed?.error && !!notification?.createdAt && !!lastFailed.startedAt && lastFailed.startedAt > notification.createdAt;
  // 横幅照旧（7.8）：通知的说法不变，重试失败的原因另起一句接在后面。
  if (notification?.body) return failedLater ? `${notification.body}最近一次重试压缩没有成功：${lastFailed!.error}。` : notification.body;
  if (lastFailed?.error) return `${dotName} 的上下文放不下了，压缩没有成功：${lastFailed.error}。${tail}`;
  return `${dotName} 的上下文放不下了（约 ${formatTokens(lastFailed?.tokensBefore ?? null)} token）。${tail}`;
}

/** 外部大脑经 MCP 调的工具（m5-spec 2.5）：命令编号是 cmd:dot:<会话>:mcp:<代数>:<MCP 会话序号>:<sha16>，没有消息序号。 */
function isMcpCommandOf(commandId: string, sessionId: string): boolean {
  return dotToolCommandSessionId(commandId) === sessionId && commandId.split(":")[3] === "mcp";
}

/**
 * 数"存了几条记忆"要不要读旧会话存记忆那一轮的消息：只有读到的写入里有旧会话的 MCP 编号（外部大脑存的）时才要。
 * API 大脑的编号带消息序号，不用读，分隔线不多发请求。
 */
export function needsFlushMessages(
  c: Pick<DotCompactionListItem, "sessionId" | "flushFromOrdinal" | "memoryFlush">,
  writes: readonly Pick<MemoryWrite, "commandId" | "memoryId">[],
): boolean {
  if (c.flushFromOrdinal === null || c.memoryFlush === "skipped") return false;
  return writes.some((w) => !!w.memoryId && isMcpCommandOf(w.commandId, c.sessionId));
}

/**
 * 压缩那一轮存了几条记忆（m3-spec 7.4、9.2）。writes 是这个 Dot 仓库的写入，只数记忆的（档案的 memoryId 为 null）。
 * - API 大脑：存记忆那一轮的工具命令编号是 cmd:dot:<旧会话>:<消息序号>:<第几个调用>，序号不小于 flushFromOrdinal 的就是。
 * - 外部大脑（新开会话接替，m5-spec 2.12）：MCP 编号没有消息序号，按 flushMessages（旧会话从 flushFromOrdinal 起读到的消息）对：
 *   编号记在其中某条工具结果的 opendots.commandId 上（不怕落库先后），或者写入时间不早于存记忆那一批（序号 = flushFromOrdinal）
 *   落库的时间（重启后工具结果对不上命令、没记编号时靠它）。接替以后旧会话不再有别的轮次，和"序号不小于 flushFromOrdinal"一个意思；
 *   正在跑的那一轮先做完才存记忆，它的写入早于那一批，不算。消息还没读到时这种写入先不算。
 */
export function savedMemoryCount(
  c: Pick<DotCompactionListItem, "sessionId" | "flushFromOrdinal">,
  writes: readonly Pick<MemoryWrite, "commandId" | "memoryId" | "at">[],
  flushMessages: readonly Pick<DotMessage, "ordinal" | "role" | "createdAt" | "message">[] = [],
): number {
  const from = c.flushFromOrdinal;
  if (from === null) return 0;
  const flushIds = new Set<string>();
  let flushAt = Number.NaN;
  for (const m of flushMessages) {
    if (m.ordinal < from) continue;
    if (m.ordinal === from) flushAt = Date.parse(m.createdAt);
    if (m.role !== "toolResult") continue;
    const id = (m.message as { opendots?: { commandId?: unknown } } | null)?.opendots?.commandId;
    if (typeof id === "string") flushIds.add(id);
  }
  let n = 0;
  for (const w of writes) {
    if (!w.memoryId || dotToolCommandSessionId(w.commandId) !== c.sessionId) continue;
    const part = w.commandId.split(":")[3];
    if (part === "mcp") {
      // NaN（那一批还没读到）比较都是 false
      if (flushIds.has(w.commandId) || Date.parse(w.at) >= flushAt) n++;
      continue;
    }
    const ordinal = Number(part);
    if (Number.isInteger(ordinal) && ordinal >= from) n++;
  }
  return n;
}

/**
 * 读到的写入够不够数存记忆那一轮的：写入按 rev 倒序分页（新的在前），最旧的一条已经早于这次压缩开始的时间、
 * 或者没有下一页了，才算读全。旧会话的压缩可能在第一页（50 条）以外。
 */
export function writesCoverCompaction(c: Pick<DotCompactionListItem, "startedAt">, writes: readonly Pick<MemoryWrite, "at">[], hasNextPage: boolean): boolean {
  if (!hasNextPage) return true;
  const oldest = writes[writes.length - 1];
  return !!oldest && oldest.at < c.startedAt;
}

/** 会话分隔线（m3-spec 9.2）："压缩（自动 / 紧急 / 手动）：N → M token，存了 K 条记忆，花费 $x"。 */
export function compactionDividerText(
  c: Pick<DotCompactionListItem, "trigger" | "tokensBefore" | "tokensAfter" | "costUsd" | "memoryFlush"> & Partial<Pick<DotCompactionListItem, "method">>,
  saved: number,
): string {
  // 外部大脑的第二层兜底（m5-spec 2.12）也开新会话：写"新开会话接替"，和抽屉里的压缩记录一致
  const what = c.method === "handover" ? "新开会话接替" : "压缩";
  const parts = [`${what}（${label(compactionTrigger, c.trigger)}）：${formatTokens(c.tokensBefore)} → ${formatTokens(c.tokensAfter)} token`];
  // cut_short：存记忆那一轮被截停（到了上限、超过硬上限、暂停了、重启时正在跑），已经存下的照数（7.4、7.10）
  parts.push(c.memoryFlush === "skipped" ? "没有存记忆" : c.memoryFlush === "cut_short" ? `存了 ${saved} 条记忆（存记忆那一轮被截停）` : `存了 ${saved} 条记忆`);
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

/** 抽屉里一行压缩记录的小字（m5-spec 2.12）："自动 · 123k → 41k token · 没有存记忆 · 11月19日 14:02"。 */
export function compactionRecordSub(
  c: Pick<DotCompactionListItem, "trigger" | "tokensBefore" | "tokensAfter" | "memoryFlush" | "status" | "error" | "startedAt">,
): string {
  const parts = [
    label(compactionTrigger, c.trigger),
    `${formatTokens(c.tokensBefore)} → ${formatTokens(c.tokensAfter)} token`,
    c.memoryFlush === "skipped" ? "没有存记忆" : c.memoryFlush === "cut_short" ? "存记忆被截停" : c.memoryFlush === "done" ? "存了记忆" : null,
    c.status === "failed" ? `没成功：${c.error ?? "原因没有记下"}` : null,
    friendlyTime(c.startedAt),
  ];
  return parts.filter(Boolean).join(" · ");
}
