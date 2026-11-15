// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单和计划（2.3、design.md 6.4）。
import { WORK_ORDER_TERMINAL, type PlanStep, type WorkOrder } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import type { CommandPayload } from "@opendots/contracts";
import { checkDotCommand, must, reject } from "./helpers.ts";
import { archiveWorkOrderAgents } from "./lifecycle.ts";

type H = Pick<HandlerMap, "work_order.open" | "work_order.update" | "work_order.cancel" | "plan.update">;

function toSteps(d: Draft, input: CommandPayload<"plan.update">["steps"], prev: PlanStep[] = []): PlanStep[] {
  const byId = new Map(prev.map((s) => [s.id, s]));
  return input.map((s) => {
    const old = s.id ? byId.get(s.id) : undefined;
    return {
      id: s.id ?? d.newId("planStep"),
      title: s.title,
      status: s.status ?? old?.status ?? "pending",
      dependsOn: s.dependsOn ?? old?.dependsOn ?? [],
      agentIds: s.agentIds ?? old?.agentIds ?? [],
      notes: s.notes ?? old?.notes ?? null,
    };
  });
}

function ownWorkOrder(d: Draft, dotId: string, workOrderId: string): WorkOrder {
  const wo = must(d, "workOrders", workOrderId, "任务单");
  if (wo.dotId !== dotId) reject("forbidden", "这张任务单不属于你");
  return wo;
}

export const workOrderHandlers: H = {
  "work_order.open"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    checkDotCommand(d, cmd, dot);
    const id = d.newId("workOrder");
    d.put("workOrders", {
      id,
      dotId: dot.id,
      origin: "user",
      title: p.title,
      description: p.description,
      status: "working",
      plan: toSteps(d, p.plan),
      progress: null,
      inputRequired: null,
      result: null,
      createdAt: d.now,
      updatedAt: d.now,
    });
    d.result = { workOrderId: id, status: "working" };
  },

  "work_order.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    checkDotCommand(d, cmd, dot);
    const wo = ownWorkOrder(d, dot.id, p.workOrderId);
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    const patch: Partial<WorkOrder> = {};
    if (p.progress !== undefined) patch.progress = p.progress;
    if (p.inputRequired !== undefined) patch.inputRequired = p.inputRequired;
    if (p.result !== undefined) patch.result = p.result;
    if (p.status) {
      if (p.status === "input_required" && !(p.inputRequired ?? wo.inputRequired)) reject("bad_request", "要求补充信息时请写明需要什么（inputRequired）");
      if (["completed", "partially_completed", "failed"].includes(p.status) && !(p.result ?? wo.result)) reject("bad_request", "交回结果时请带上 result");
      patch.status = p.status;
      if (p.status === "working") patch.inputRequired = p.inputRequired ?? null;
    }
    const next = d.update("workOrders", wo.id, patch);
    if (WORK_ORDER_TERMINAL.includes(next.status)) archiveWorkOrderAgents(d, next.id);
    d.result = { workOrderId: wo.id, status: next.status };
  },

  "work_order.cancel"(d, cmd) {
    const p = cmd.body.payload;
    const wo = must(d, "workOrders", p.workOrderId, "任务单");
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    d.update("workOrders", wo.id, { status: "canceled", result: p.reason ? `已取消：${p.reason}` : "已取消" });
    archiveWorkOrderAgents(d, wo.id);
    d.result = { workOrderId: wo.id, status: "canceled" };
  },

  "plan.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    checkDotCommand(d, cmd, dot);
    const wo = ownWorkOrder(d, dot.id, p.workOrderId);
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    const steps = toSteps(d, p.steps, wo.plan);
    const ids = new Set(steps.map((s) => s.id));
    for (const s of steps) for (const dep of s.dependsOn) if (!ids.has(dep)) reject("bad_request", `步骤 ${s.title} 依赖的 ${dep} 不存在`);
    d.update("workOrders", wo.id, { plan: steps });
    d.result = { workOrderId: wo.id, steps: steps.map((s) => ({ id: s.id, title: s.title, status: s.status })) };
  },
};
