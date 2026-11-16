// SPDX-License-Identifier: GPL-3.0-or-later
// 一批投递（m1-spec 3.2 第 3 步、3.3、3.4）：挑出要拼的投递，拼成一条消息，决定用什么角色。
import type { Delivery, DeliveryKind } from "@opendots/contracts";
import { localDate, renderBatch, type BatchExtra } from "@opendots/core";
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

// 本地日期 `YYYY-MM-DD` 和本地这一天的 UTC 时间范围：日花费按本地的"今天"算，core 的 cost.ts 和 schedule 用同一份，这里再导出。
export { localDate, localDayRange } from "@opendots/core";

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

/**
 * 只算"平台通知"的投递种类（m1-spec 3.4、m3-spec 6.3）：platform_notice，加上里程碑 3 的 memory_changed
 * （你改了它的记忆，平台写的一句话，只有编号和标题）。档案那条 user_profile 是 source=user 或 dot，不算。
 */
const PLATFORM_ONLY_KINDS: ReadonlySet<DeliveryKind> = new Set<DeliveryKind>(["platform_notice", "memory_changed"]);

/**
 * 一批里只有平台通知时，可以用 system 角色（m1-spec 3.4）。core 的 envelope.ts 里同名的旧版只认 platform_notice，
 * batchRole 改用这一份（m3-spec 6.3）。
 */
export function batchIsPlatformOnly(deliveries: readonly Delivery[]): boolean {
  return deliveries.length > 0 && deliveries.every((d) => d.source === "platform" && PLATFORM_ONLY_KINDS.has(d.kind));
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
