// SPDX-License-Identifier: GPL-3.0-or-later
// 一批投递（m1-spec 3.2 第 3 步、3.3、3.4）：挑出要拼的投递，拼成一条消息，决定用什么角色。
import type { Delivery } from "@opendots/contracts";
import { batchIsPlatformOnly, renderBatch } from "@opendots/core";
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

function byArrival(a: Delivery, b: Delivery): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 从这个 Dot 的投递里挑出新的一批：pending 的和 held 的中间消息，去掉在途的，按到达顺序。
 * 去掉在途的之后一条 pending 都没有时返回 null（只有 held 的不拼，等别的投递来唤醒）。
 */
export function selectBatch(rows: readonly Delivery[], inFlight: ReadonlySet<string>): Delivery[] | null {
  const picked = rows.filter(
    (d) => !inFlight.has(d.id) && (d.status === "pending" || (d.status === "held" && d.kind === "interim")),
  );
  if (!picked.some((d) => d.status === "pending")) return null;
  return picked.sort(byArrival);
}

/** 只含平台通知、而且模型支持中途 system 消息时用 system，否则一律 user（3.4）。 */
export function batchRole(deliveries: readonly Delivery[], model: Model<any>): "user" | "system" {
  const compat = (model as { compat?: { supportsMidConvoSystemMessages?: boolean } }).compat;
  return batchIsPlatformOnly(deliveries) && compat?.supportsMidConvoSystemMessages === true ? "system" : "user";
}

/** 拼成一条 pi 消息。 */
export function buildBatchMessage(nonce: string, atMs: number, deliveries: readonly Delivery[], model: Model<any>): AgentMessage {
  const text = renderBatch(nonce, localTimeWithOffset(atMs), deliveries);
  if (batchRole(deliveries, model) === "system") return { role: "system", content: text, timestamp: atMs };
  return { role: "user", content: [{ type: "text", text }], timestamp: atMs };
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
