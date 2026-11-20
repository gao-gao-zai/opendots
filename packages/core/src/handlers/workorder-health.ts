// SPDX-License-Identifier: GPL-3.0-or-later
// 专业 Dot 出异常、恢复正常时告诉下单的总 Dot（m2-spec 3.5，第 12 节第 9 题、场景 65）。A 块的文件。
// 只在手上有总 Dot 下发、还没结束的单时投；从正常进入异常投 pending（会唤醒总 Dot），你手动暂停、恢复正常投 held（不唤醒）；
// 在异常状态之间转换不再投。
import { WORK_ORDER_TERMINAL, type Dot, type WorkOrder } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { deliver, oneLine, roleOf } from "./helpers.ts";

export type DotHealth = "ok" | "paused" | "error" | "context_full";

/** idle、running 算正常；其余三种是异常（状态板里的 health 也是这样分的，m2-spec 3.3）。 */
export function healthOf(dot: Pick<Dot, "status">): DotHealth {
  return dot.status === "idle" || dot.status === "running" ? "ok" : dot.status;
}

const PAUSE_REASON: Record<NonNullable<Dot["pauseReason"]>, string> = {
  user: "用户手动暂停了它",
  runaway_tool_calls: "一批里的工具调用次数超过上限，平台自动暂停了它（失控保护）",
  runaway_model_requests: "一批里的模型请求次数超过上限，平台自动暂停了它（失控保护）",
  daily_cost: "今天的花费达到上限，平台自动暂停了它",
  // 里程碑 5（m5-spec 6.5、2.14、2.15）
  monthly_cost: "这个月的花费达到上限，平台自动暂停了它",
  total_cost: "平台总的花费达到上限，平台自动暂停了它",
  account_limit: "它的大脑额度用完了，平台暂停了它，到点自动恢复",
  builtin_tool: "它的大脑调了自带的工具，平台暂停了它",
  // 里程碑 6（m6-spec 4.7）：全局暂停。要不要告诉总 Dot 由 C 块定（platform.pause 里调不调 noteDotHealthChange）。
  platform: "用户暂停了所有工作，继续以后自动恢复",
};

/** results.ts 里新开会话失败时 errorMessage 的开头。 */
export const ROTATE_FAILED_PREFIX = "新开会话失败";

/** 异常的说明只写平台的话，不引用模型供应商返回的错误原文（m2-spec 3.5"来源标注"，第 12 节第 32 题）。 */
function healthText(dot: Dot): string {
  switch (healthOf(dot)) {
    case "paused":
      return `暂停：${PAUSE_REASON[dot.pauseReason ?? "user"]}`;
    case "error":
      // 新开会话失败（results.ts 写的"新开会话失败：…"）和模型调用失败分开说；只看平台写的开头，不引用后面的原文。
      return dot.errorMessage?.startsWith(ROTATE_FAILED_PREFIX) ? "出错：新开会话失败，等用户处理" : "出错：模型调用失败，等用户在对话页点重试";
    case "context_full":
      return "上下文满了：等用户给它新开会话";
    default:
      return "正常";
  }
}

/** 这个专业 Dot 手上、某个总 Dot 下发的没结束的单，按下单的总 Dot 分组。 */
function openChiefOrders(d: Draft, dotId: string): Map<string, WorkOrder[]> {
  const by = new Map<string, WorkOrder[]>();
  for (const wo of d.find("workOrders", { dotId, origin: "dot" }, { orderBy: "createdAt" })) {
    if (WORK_ORDER_TERMINAL.includes(wo.status) || !wo.issuerDotId) continue;
    const list = by.get(wo.issuerDotId) ?? [];
    list.push(wo);
    by.set(wo.issuerDotId, list);
  }
  return by;
}

/**
 * Dot 的状态变了之后调：before 是改之前的快照，after 是改之后的。不是专业 Dot、健康状况没变、在异常之间转换，都不投。
 * dot.ts 里改 Dot 状态的地方都调了；results.ts 里"新开会话失败"转 error 的那一处由 C 块接上。
 */
export function noteDotHealthChange(d: Draft, before: Dot, after: Dot): void {
  if (roleOf(after) !== "specialist") return;
  const was = healthOf(before);
  const now = healthOf(after);
  if (was === now || (was !== "ok" && now !== "ok")) return;
  const groups = openChiefOrders(d, after.id);
  for (const [chiefId, orders] of groups) {
    if (!d.get("dots", chiefId)) continue;
    const list = orders.map((wo) => `- ${wo.id}「${oneLine(wo.title, 120)}」[${wo.status}]`).join("\n");
    const name = `专业 Dot「${oneLine(after.name, 60)}」（${after.id}）`;
    const recovered = now === "ok";
    const manual = now === "paused" && after.pauseReason === "user";
    const text = recovered
      ? `${name}恢复正常了，会接着处理你下发的这些单：\n${list}`
      : `${name}现在${healthText(after)}。它手上有你下发、还没结束的单，恢复之前不会处理：\n${list}\n需要的话，可以取消后改派给别的专业 Dot（work_order_cancel，再 work_order_create 并引用原单）。`;
    deliver(d, {
      dotId: chiefId,
      kind: "platform_notice",
      source: "platform",
      text,
      attrs: { dot: after.id, work_orders: orders.map((wo) => wo.id).join(",") },
      held: recovered || manual,
    });
  }
}
