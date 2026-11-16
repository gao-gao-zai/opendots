// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单和计划（2.3、design.md 6.4）。
import { WORK_ORDER_TERMINAL, type WorkOrder } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { upcastEntity } from "../memory.ts";
import { stepAgentWarning } from "../patrol.ts";
import { callerDot, clip, deliver, must, reject, requireAccepted, requireRole } from "./helpers.ts";
import { archiveWorkOrderAgents, type WorkOrderAgentOutcome } from "./lifecycle.ts";
import { mergeSteps, remindReadySteps, validatePlan } from "./plan.ts";

type H = Pick<HandlerMap, "work_order.open" | "work_order.update" | "work_order.cancel" | "plan.update" | "work_order.create">;

/** 新任务单的快照：没给的里程碑 2 字段取 contracts 的默认值（m2-spec 2.2）。work_order.open 和 work_order.create（A 块）共用。 */
export function newWorkOrderRecord(
  f: Pick<WorkOrder, "id" | "dotId" | "title" | "description" | "status" | "plan" | "createdAt" | "updatedAt"> & Partial<WorkOrder>,
): WorkOrder {
  return upcastEntity("workOrders", { origin: "user", progress: null, inputRequired: null, result: null, ...f } as WorkOrder);
}

function ownWorkOrder(d: Draft, dotId: string, workOrderId: string): WorkOrder {
  const wo = must(d, "workOrders", workOrderId, "任务单");
  if (wo.dotId !== dotId) reject("forbidden", "这张任务单不属于你");
  return wo;
}

/** 名下每个 Agent 的去向，写进取消通知。 */
function outcomeLine(o: WorkOrderAgentOutcome): string {
  const head = `- ${o.agent.id}「${clip(o.agent.title, 120)}」：`;
  if (o.outcome === "stopping") return `${head}正在停止，停下后归档；停下时另有一条"Agent 已停止"。`;
  const stoppedNow = o.before === "queued" || o.before === "limited";
  const lines = [`${head}${stoppedNow ? "还没在跑，已停止并归档" : "已归档"}。`];
  if (o.dropped.length > 0) lines.push(`  这些消息没有发出去：\n${o.dropped.map((m) => `  - ${clip(m.text, 500)}`).join("\n")}`);
  return lines.join("\n");
}

/** 你取消任务单时告诉 Dot（2.3）：任务单已经结束，名下的 Agent 各自怎样了。 */
function cancelNotice(wo: WorkOrder, reason: string, outcomes: readonly WorkOrderAgentOutcome[]): string {
  const parts = [
    `用户取消了任务单「${clip(wo.title, 120)}」（${wo.id}）${reason ? `，原因：${clip(reason, 500)}` : ""}。`,
    "这张任务单已经结束：不用再交回结果，也不要再为它派 Agent 或更新计划。",
  ];
  if (outcomes.length === 0) parts.push("它名下没有还在用的 Agent。");
  else parts.push(`它名下的 Agent：\n${outcomes.map(outcomeLine).join("\n")}`);
  return parts.join("\n");
}

export const workOrderHandlers: H = {
  "work_order.open"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    // 把交接过来的 Agent 挂到新单上（m2-spec 6.3）由 A 块实现。
    if (p.adoptAgentIds.length > 0) reject("bad_request", "未实现：adoptAgentIds");
    const id = d.newId("workOrder");
    const plan = mergeSteps(d, p.plan);
    validatePlan(plan);
    d.put(
      "workOrders",
      newWorkOrderRecord({
        id,
        dotId: dot.id,
        origin: "user",
        title: p.title,
        description: p.description,
        status: "working",
        plan,
        createdAt: d.now,
        updatedAt: d.now,
      }),
    );
    d.result = { workOrderId: id, status: "working" };
  },

  "work_order.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const wo = ownWorkOrder(d, dot.id, p.workOrderId);
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    // 总 Dot 下发的单的完整状态机（接受、拒绝、受阻、待决策问题、引用、转交报告，m2-spec 2.4、3.2）由 A 块实现。
    if (p.status === "rejected") reject("bad_request", "未实现：拒绝任务单");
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
    // 照 agent.stop 的写法（m2-spec 3.2）：Dot 只能以自己的身份取消。
    if (cmd.actor === "dot" && p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份取消任务单");
    // 下单的总 Dot 取消（by=dot）由 A 块实现。
    if (p.by === "dot") reject("bad_request", "未实现：总 Dot 取消任务单");
    const wo = must(d, "workOrders", p.workOrderId, "任务单");
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    const next = d.update("workOrders", wo.id, { status: "canceled", result: p.reason ? `已取消：${p.reason}` : "已取消" });
    // 当场停下的 Agent 不另投"Agent 已停止"，没发出去的消息并进这条通知；还在跑的停下后照常投（4.5）。
    const outcomes = archiveWorkOrderAgents(d, wo.id, { reason: "用户取消了任务单", silentImmediateStop: true });
    deliver(d, {
      dotId: wo.dotId,
      kind: "platform_notice",
      source: "platform",
      text: cancelNotice(next, p.reason, outcomes),
      attrs: { work_order: wo.id },
    });
    d.result = { workOrderId: wo.id, status: "canceled" };
  },

  "plan.update"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const wo = ownWorkOrder(d, dot.id, p.workOrderId);
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    requireAccepted(d, wo);
    const steps = mergeSteps(d, p.steps, wo.plan);
    validatePlan(steps);
    const next = d.update("workOrders", wo.id, { plan: steps });
    remindReadySteps(d, next, wo.plan, steps);
    // 同一步派了太多 Agent 的提醒（m2-spec 5.4，C 块）：逐步问一遍，有提醒才加 warnings，没有时结果和 M1 一样。
    const warnings = steps.map((st) => stepAgentWarning(d, next, st.id)).filter((w): w is string => w !== null);
    d.result = {
      workOrderId: wo.id,
      steps: steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  },

  // ---- 里程碑 2：A 块填（m2-spec 2.4、3.2） ----

  "work_order.create"() {
    reject("bad_request", "未实现");
  },
};
