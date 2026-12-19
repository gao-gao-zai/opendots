// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 之间的投递（m2-spec 3.5）：总闸、转交的原始报告单独成条、旧会话、收件方不在线时的提示。
// 任务单相关的投递（workorder.ts）和 dot_send（dotmail.ts）共用。A 块的文件。
import { DOT_WORK_MIN_TOOLSET, DeliveryKind, type Delivery, type Dot } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { clip, deliver, notify } from "./helpers.ts";
import { forwardedReportText, forwardedViaAttrs, type ForwardedVia, type ResolvedReport } from "./workorder-rules.ts";

export const HOUR_MS = 3_600_000;

/** 这个时间是不是在过去一小时以内（按毫秒比，不按字符串比：存的时间格式可能不同）。 */
export function withinLastHour(d: Draft, at: string): boolean {
  return Date.parse(d.now) - Date.parse(at) < HOUR_MS;
}

/** 按时间倒序取最近 limit 条，取满而且最早那条在一小时以内，就是这一小时已经到了上限（m2-spec 3.5 的查法）。 */
export function hourlyLimitHit<T extends { createdAt: string }>(d: Draft, latest: readonly T[], limit: number): boolean {
  return latest.length >= limit && withinLastHour(d, latest[limit - 1]!.createdAt);
}

/**
 * 收件方当前会话是 M1 留下的（m2-spec 3.6 第 3 条；和 DOT_WORK_MIN_TOOLSET 比，m3-spec 5.1）：旧系统提示词和工具集办不了总 Dot 的单和 Dot 的消息。
 * 还没有会话的按新会话算。返回拒绝理由，null 表示可以。
 */
export function oldSessionProblem(d: Draft, dot: Dot): string | null {
  if (dot.archivedAt) return `「${clip(dot.name, 60)}」已归档`;
  if (!dot.currentSessionId) return null;
  const s = d.get("dotSessions", dot.currentSessionId);
  if (!s || s.toolsetVersion >= DOT_WORK_MIN_TOOLSET) return null;
  return `「${clip(dot.name, 60)}」（${dot.id}）还在旧会话，请让用户先给它新开会话`;
}

const OFFLINE: Partial<Record<Dot["status"], string>> = { paused: "暂停了", error: "出错了", context_full: "上下文满了" };

/** 收件方暂停、出错、上下文满时附在工具结果里的一句（m2-spec 3.2、3.5）。 */
export function recipientNote(dot: Dot): string | null {
  const st = OFFLINE[dot.status];
  return st ? `「${clip(dot.name, 60)}」（${dot.id}）现在${st}，它恢复后才会看到` : null;
}

/** 总闸计数的投递种类：除了定时任务到点的（m5-spec 7.5："不占 Dot 互相唤醒的名额"）。 */
const WAKE_COUNTED_KINDS: DeliveryKind[] = DeliveryKind.options.filter((k) => k !== "scheduled_task");

/**
 * Dot 之间的总闸（m2-spec 3.5）：收件方过去一小时收到的 source=dot 投递已有 settings.dots.dotWakesPerHour 条时，
 * 新的这一条（和同一事务里的转交报告）改成 held，不唤醒，随下一批送进去；同时通知你 dot_wake_limited，每个 Dot 每小时最多一条。
 * 转交的报告是 source=agent，不计数。定时任务到点的投递（kind=scheduled_task，来源是指令的作者）也不计数（m5-spec 7.5）。
 */
export function dotWakeLimited(d: Draft, to: Dot): boolean {
  const limit = d.settings().dots.dotWakesPerHour;
  const latest = d.find("deliveries", { dotId: to.id, source: "dot", kind: WAKE_COUNTED_KINDS }, { orderBy: "createdAt", desc: true, limit });
  if (!hourlyLimitHit(d, latest, limit)) return false;
  const last = d.find("notifications", { dotId: to.id, kind: "dot_wake_limited" }, { orderBy: "createdAt", desc: true, limit: 1 })[0];
  if (!last || !withinLastHour(d, last.createdAt)) {
    notify(
      d,
      "dot_wake_limited",
      `${clip(to.name, 60)} 收到的 Dot 之间的投递太多`,
      `Dot 之间可能在来回：「${clip(to.name, 60)}」（${to.id}）过去一小时已经收到 ${limit} 条来自其他 Dot 的投递（任务单、更新、结果、取消、消息）。` +
        "之后这一小时里的这类投递不再单独唤醒它，改成随下一批送进去。可以去对话页看看它们在聊什么。",
      { dotId: to.id },
    );
  }
  return true;
}

export interface DotItem {
  kind: DeliveryKind;
  text: string;
  attrs: Record<string, string>;
}

/**
 * 投一条 source=dot 的投递给 to，附上原样转交的报告：每份单独成条、标 source=agent、在同一个事务里，所以总在同一批里到（m2-spec 3.5）。
 * forward.via 是报告从哪条路转交的（任务单的更新或消息），决定报告的 attrs 和"怎么看全文"里 workOrderId 填什么。
 * 过了总闸的一并改成 held。返回主投递。
 */
export function deliverFromDot(
  d: Draft,
  to: Dot,
  from: Dot,
  item: DotItem,
  forward: { reports: readonly ResolvedReport[]; via: ForwardedVia } | null = null,
): Delivery {
  const held = dotWakeLimited(d, to);
  const main = deliver(d, { dotId: to.id, kind: item.kind, source: "dot", text: item.text, attrs: item.attrs, held });
  if (!forward) return main;
  const { reports, via } = forward;
  const max = d.settings().dots.forwardedReportMaxChars;
  for (const r of reports) {
    deliver(d, {
      dotId: to.id,
      kind: "forwarded_report",
      source: "agent",
      text: forwardedReportText(r.report, r.ref, via, max, r.fullTextSaved),
      attrs: { agent: r.ref.agentId, turn: r.ref.turnId, ...forwardedViaAttrs(via), from_dot: from.id },
      agentId: r.ref.agentId,
      held,
    });
  }
  return main;
}
