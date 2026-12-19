// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单看板（m2-spec 8.2）：按状态分栏、已结束一栏按时间筛、计划进度、截止时间、停滞计数。纯函数，便于测试。
import type { PlanStep, WorkOrder, WorkOrderStatus } from "@opendots/contracts";
import type { ClosedWithin, WorkOrderFilter } from "../../lib/router.ts";
import { WORK_ORDER_DONE } from "../../lib/status.ts";

export interface BoardColumn {
  key: "submitted" | "working" | "input_required" | "done";
  title: string;
  statuses: readonly WorkOrderStatus[];
}

export const BOARD_COLUMNS: readonly BoardColumn[] = [
  { key: "submitted", title: "待接受", statuses: ["submitted"] },
  { key: "working", title: "进行中", statuses: ["working"] },
  { key: "input_required", title: "需要补充信息", statuses: ["input_required"] },
  { key: "done", title: "已结束", statuses: WORK_ORDER_DONE },
];

export const CLOSED_WITHIN_LABEL: Record<ClosedWithin, string> = {
  "1d": "最近一天",
  "7d": "最近 7 天",
  "30d": "最近 30 天",
  all: "全部",
};

/** 已结束一栏默认看最近 7 天。 */
export const DEFAULT_CLOSED_WITHIN: ClosedWithin = "7d";

const DAY_MS = 24 * 3600 * 1000;
const WITHIN_DAYS: Record<ClosedWithin, number | null> = { "1d": 1, "7d": 7, "30d": 30, all: null };

/** 已结束的单从什么时候算起；全部的返回 null。 */
export function closedCutoff(within: ClosedWithin, now: Date): string | null {
  const days = WITHIN_DAYS[within];
  return days === null ? null : new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** 结束时间：M2 的单有 closedAt，旧单用最后更新时间。 */
export function closedTime(w: WorkOrder): string {
  return w.closedAt ?? w.updatedAt;
}

/** 截止时间近的排前面，没有截止时间的按最近更新。 */
function openOrder(a: WorkOrder, b: WorkOrder): number {
  if (a.deadline && b.deadline) return a.deadline.localeCompare(b.deadline);
  if (a.deadline) return -1;
  if (b.deadline) return 1;
  return b.updatedAt.localeCompare(a.updatedAt);
}

/** 把任务单分到各栏。 */
export function boardColumns(list: readonly WorkOrder[], within: ClosedWithin, now: Date): { column: BoardColumn; items: WorkOrder[] }[] {
  const cutoff = closedCutoff(within, now);
  return BOARD_COLUMNS.map((column) => {
    let items = list.filter((w) => column.statuses.includes(w.status));
    if (column.key === "done") {
      if (cutoff) items = items.filter((w) => closedTime(w) >= cutoff);
      items.sort((a, b) => closedTime(b).localeCompare(closedTime(a)));
    } else {
      items.sort(openOrder);
    }
    return { column, items };
  });
}

/** 计划进度：做完和跳过的步数 / 总步数。 */
export function planProgress(plan: readonly PlanStep[]): { done: number; total: number } {
  return { done: plan.filter((s) => s.status === "done" || s.status === "skipped").length, total: plan.length };
}

/** 截止时间的状态：过了、24 小时内到期、还早。没有截止时间或已结束的返回 null。 */
export function deadlineState(w: Pick<WorkOrder, "deadline" | "status">, now: Date): "overdue" | "soon" | "ok" | null {
  if (!w.deadline || WORK_ORDER_DONE.includes(w.status)) return null;
  const left = new Date(w.deadline).getTime() - now.getTime();
  if (Number.isNaN(left)) return null;
  if (left < 0) return "overdue";
  if (left < DAY_MS) return "soon";
  return "ok";
}

/** 停滞计数的说明（m2-spec 5.3）：没有停滞时返回 null。 */
export function stallText(w: Pick<WorkOrder, "stall" | "status">): string | null {
  if (WORK_ORDER_DONE.includes(w.status) || !w.stall || w.stall.count <= 0) return null;
  const base = `连续 ${w.stall.count} 次巡检没有进展`;
  if (w.stall.level >= 2) return `${base}，重新规划后仍然停滞`;
  if (w.stall.level >= 1) return `${base}，已提醒 Dot`;
  return base;
}

/** 看板的筛选条件里交给服务端的部分（GET /work-orders 的 dotId、issuerDotId、origin）。 */
export function workOrderQuery(f: WorkOrderFilter): { dotId?: string; issuerDotId?: string; origin?: string } {
  const q: { dotId?: string; issuerDotId?: string; origin?: string } = {};
  if (f.dotId) q.dotId = f.dotId;
  if (f.issuerDotId) q.issuerDotId = f.issuerDotId;
  if (f.origin) q.origin = f.origin;
  return q;
}

/**
 * 按筛选条件在本地再过一遍：M1 的服务端不认 issuerDotId、origin，会把所有单都返回（m2-impl-notes 的 G 块占位）。
 * 服务端已经筛过的，这里过一遍也不会多删。
 */
export function filterWorkOrders(list: readonly WorkOrder[], f: WorkOrderFilter): WorkOrder[] {
  return list.filter(
    (w) =>
      !w.managed?.supersededBy &&
      (!f.dotId || w.dotId === f.dotId) &&
      (!f.issuerDotId || w.issuerDotId === f.issuerDotId) &&
      (!f.origin || (w.origin ?? "user") === f.origin),
  );
}

/**
 * 任务单的编号（#12）：平台没有编号字段，网页按创建先后从 1 数起（同一时刻建的按编号排）。
 * list 要是全部任务单（不筛选），不然编号会跟着筛选变。
 */
export function workOrderNumbers(list: readonly Pick<WorkOrder, "id" | "createdAt">[]): Map<string, number> {
  const sorted = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return new Map(sorted.map((w, i) => [w.id, i + 1]));
}

/** 列表上方的筛选标签：全部，或者看板的某一栏。 */
export type BoardTab = "all" | BoardColumn["key"];

/** 搜索框：按标题或编号（"#12"、"12"）在本地找，不分大小写。 */
export function matchesWorkOrderSearch(w: Pick<WorkOrder, "title" | "managed">, num: number | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (w.title.toLowerCase().includes(q) || w.managed?.goalTitle.toLowerCase().includes(q)) return true;
  const n = q.replace(/^#/, "");
  return num !== undefined && /^\d+$/.test(n) && String(num) === n;
}

/** 截止时间还剩几天（向上取整，过了是负数），写"还有 2 天"用；时间不对返回 null。 */
export function daysLeft(deadline: string, now: Date): number | null {
  const left = new Date(deadline).getTime() - now.getTime();
  if (Number.isNaN(left)) return null;
  return left >= 0 ? Math.ceil(left / DAY_MS) : -Math.ceil(-left / DAY_MS);
}

/** 来源筛选（合并了原来的"下单方""来源"两个下拉框）：值是 ""、"user"、"dot" 或 "issuer:<总 Dot 编号>"。 */
export function originChoice(f: WorkOrderFilter): string {
  if (f.issuerDotId) return `issuer:${f.issuerDotId}`;
  return f.origin ?? "";
}

export function withOriginChoice(f: WorkOrderFilter, v: string): WorkOrderFilter {
  const { origin: _o, issuerDotId: _i, ...rest } = f;
  if (v.startsWith("issuer:")) return { ...rest, issuerDotId: v.slice("issuer:".length), origin: "dot" };
  if (v === "user" || v === "dot") return { ...rest, origin: v };
  return rest;
}
