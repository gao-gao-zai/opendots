// SPDX-License-Identifier: GPL-3.0-or-later
// 一批投递（m1-spec 3.2 第 3 步、3.3、3.4）：挑出要拼的投递，拼成一条消息，决定用什么角色。
import type { Delivery } from "@opendots/contracts";
import { batchIsPlatformOnly, renderBatch, type BatchExtra } from "@opendots/core";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 带时区的本地时间，比如 `2026-11-15T18:02:11+08:00`。 */
export function localTimeWithOffset(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${localDate(ms)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** 本地日期 `YYYY-MM-DD`（日花费按本地的"今天"算）。 */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * ms 所在的本地这一天，换成 UTC 的 ISO 时间范围 [from, to)：本地 0 点到次日本地 0 点（夏令时那天不一定是 24 小时）。
 * 时间戳都是 Clock.now() 写的 `toISOString()` 形式（UTC、毫秒精度、定长），按字符串比较和按时间比较一样，
 * 所以 `from ≤ t < to` 和 `localDate(Date.parse(t)) === localDate(ms)` 是同一个条件，查询能走 (…, started_at) 索引。
 */
export function localDayRange(ms: number): { from: string; to: string } {
  const d = new Date(ms);
  return {
    from: new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString(),
    to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).toISOString(),
  };
}

function byArrival(a: Delivery, b: Delivery): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 从这个 Dot 的投递里挑出新的一批：pending 的和所有 held 的，去掉在途的，按到达顺序。
 * held 的都随下一批送进去（m2-spec 第 12 节第 26 题，补充 D-29）：中间消息、名册变化、专业 Dot 恢复正常、
 * 总闸挡下的投递都是 held，不单独唤醒。去掉在途的之后一条 pending 都没有时返回 null（只有 held 的不拼，等别的投递来唤醒）。
 */
export function selectBatch(rows: readonly Delivery[], inFlight: ReadonlySet<string>): Delivery[] | null {
  const picked = rows.filter((d) => !inFlight.has(d.id) && (d.status === "pending" || d.status === "held"));
  if (!picked.some((d) => d.status === "pending")) return null;
  return picked.sort(byArrival);
}

/** 只含平台通知、而且模型支持中途 system 消息时用 system，否则一律 user（3.4）。 */
export function batchRole(deliveries: readonly Delivery[], model: Model<any>): "user" | "system" {
  const compat = (model as { compat?: { supportsMidConvoSystemMessages?: boolean } }).compat;
  return batchIsPlatformOnly(deliveries) && compat?.supportsMidConvoSystemMessages === true ? "system" : "user";
}

/** 拼成一条 pi 消息。`extras` 是平台附在末尾的状态更新或完整状态板（m2-spec 3.3），不影响用什么角色。 */
export function buildBatchMessage(
  nonce: string,
  atMs: number,
  deliveries: readonly Delivery[],
  model: Model<any>,
  extras: readonly BatchExtra[] = [],
): AgentMessage {
  const text = renderBatch(nonce, localTimeWithOffset(atMs), deliveries, extras);
  if (batchRole(deliveries, model) === "system") return { role: "system", content: text, timestamp: atMs };
  return { role: "user", content: [{ type: "text", text }], timestamp: atMs };
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
