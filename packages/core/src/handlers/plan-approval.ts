// SPDX-License-Identifier: GPL-3.0-or-later
import { supportsGoalExecution } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import { planTargetFingerprint } from "../plan-approval.ts";
import { goalHandlers } from "./goals.ts";
import { must, reject } from "./helpers.ts";

/** One immutable owner decision. The draft either registers and queues every listed
 * check, or commits none. Queue admission is distinct from permission to start. */
export const planApprovalHandlers: Pick<HandlerMap, "goal.approve_plan"> = {
  "goal.approve_plan"(d, cmd) {
    const p = cmd.body.payload;
    if (cmd.actor !== "user" || d.viaClient || cmd.commandId !== `cmd:plan:${p.planId}:${p.index}`)
      reject("forbidden", "计划批准只能由本人在主控核对后提交");
    if (!(p.expires > Date.parse(d.now))) reject("conflict", "计划已过期，请重新预览");
    const pins = [p, ...(p.companions ?? [])];
    if (p.goal.items.length !== pins.length || p.goal.followUp || p.goal.routing ||
        p.goal.origin?.transfer || p.goal.origin?.remotePlan || p.goal.strictBudget ||
        (pins.length > 1 && !p.goal.origin))
      reject("forbidden", "请逐项核对本机只读检查及当前会话");
    const targets = p.goal.items.map((item, i) => {
      const pin = pins[i]!;
      const deps = item.dependsOn ?? [];
      const priorChecks = pin.priorChecks ?? [];
      if (priorChecks.some(check => check.index >= pin.index || pins.some(target => target.index === check.index)) ||
          new Set(priorChecks.map(check => check.index)).size !== priorChecks.length)
        reject("conflict", "跨批前置检查已变化，请从原计划重新核对");
      if (item.allowMerge || item.steps?.length || item.criterionRules?.length || item.expectedRemoteTarget ||
          (i && pin.index <= pins[i - 1]!.index) || deps.some(parent => parent >= i) || new Set(deps).size !== deps.length)
        reject("forbidden", "本次只批准列出的只读检查，前置项必须在同一批次且排在当前项之前");
      const targetFingerprint = planTargetFingerprint(d, item.scope);
      if (!targetFingerprint) reject("forbidden", "计划需要当前可用的本机项目和固定工作区");
      const rt = must(d, "agentRuntimes", pin.dispatch.runtimeId, "执行器");
      if (rt.machineId !== null || !supportsGoalExecution(rt, false, "read_only"))
        reject("forbidden", "执行器无法强制只读、拒绝读取和断网，未派发");
      return { targetFingerprint, rt };
    });
    goalHandlers["goal.create"](d, { ...cmd, body: { type: "goal.create", payload: p.goal } });
    const { goalId, workOrderIds } = d.result as { goalId: string; workOrderIds: string[] };
    const members = workOrderIds.map((workOrderId, i) => {
      const { dispatch, index, fingerprint, priorChecks } = pins[i]!;
      const { targetFingerprint, rt } = targets[i]!;
      const m = must(d, "workOrders", workOrderId, "任务单").managed!;
      d.update("workOrders", workOrderId, { managed: { ...m, planApproval: {
        ...(priorChecks && { priorChecks }), planId: p.planId, version: p.version, index, expires: p.expires,
        fingerprint, revision: m.revision, runtimeId: rt.id, targetFingerprint,
        runtimeVersion: { ...dispatch.runtimeVersion, loginGeneration: rt.status.loginGeneration ?? null },
      } } });
      goalHandlers["work_order.dispatch"](d, { ...cmd, body: { type: "work_order.dispatch", payload: {
        ...dispatch, workOrderId, revision: m.revision, preset: "read_only",
      } } });
      const agentId = must(d, "workOrders", workOrderId, "任务单").managed?.agentId;
      if (!agentId) reject("invalid_state", "计划未能登记原执行动作");
      return { planId: p.planId, index, version: p.version, fingerprint, workOrderIds: [workOrderId], agentId };
    });
    d.result = members.length === 1 ? { goalId, ...members[0]! } : { goalId, workOrderIds, members };
  },
};
