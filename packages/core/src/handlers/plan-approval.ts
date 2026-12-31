// SPDX-License-Identifier: GPL-3.0-or-later
import { supportsGoalExecution } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import { planTargetFingerprint } from "../plan-approval.ts";
import { goalHandlers } from "./goals.ts";
import { must, reject } from "./helpers.ts";

/** One owner-approved, local read-only action. All writes remain in the same Draft/command transaction. */
export const planApprovalHandlers: Pick<HandlerMap, "goal.approve_plan"> = {
  "goal.approve_plan"(d, cmd) {
    const p = cmd.body.payload;
    if (cmd.actor !== "user" || d.viaClient || cmd.commandId !== `cmd:plan:${p.planId}:${p.index}`)
      reject("forbidden", "计划批准只能由本人在主控核对后提交");
    if (!(p.expires > Date.parse(d.now))) reject("conflict", "计划已过期，请重新预览");
    const item = p.goal.items[0];
    if (p.goal.items.length !== 1 || !item || p.goal.followUp || p.goal.routing ||
        p.goal.origin?.transfer || p.goal.origin?.remotePlan || item.allowMerge || item.steps?.length ||
        item.dependsOn?.length || item.criterionRules?.length || item.expectedRemoteTarget)
      reject("forbidden", "首次计划批准仅支持本机固定工作区的一项只读检查");
    const targetFingerprint = planTargetFingerprint(d, item.scope);
    if (!targetFingerprint) reject("forbidden", "计划需要当前可用的本机项目和固定工作区");
    const rt = must(d, "agentRuntimes", p.dispatch.runtimeId, "执行器");
    if (rt.machineId !== null || !supportsGoalExecution(rt, false, "read_only"))
      reject("forbidden", "当前执行器无法强制只读、拒绝读取和断网，未派发");
    // The immutable decision and protected command receipt deduplicate this exact
    // plan/index across revisions and restart, without scanning all work orders.
    goalHandlers["goal.create"](d, { ...cmd, body: { type: "goal.create", payload: p.goal } });
    const result = d.result as { goalId: string; workOrderIds: string[] };
    const workOrderId = result.workOrderIds[0]!;
    const order = must(d, "workOrders", workOrderId, "任务单");
    const m = order.managed!;
    d.update("workOrders", workOrderId, { managed: { ...m, planApproval: {
      planId: p.planId, version: p.version, index: p.index, expires: p.expires,
      fingerprint: p.fingerprint, revision: m.revision, runtimeId: rt.id, targetFingerprint,
      runtimeVersion: { ...p.dispatch.runtimeVersion, loginGeneration: rt.status.loginGeneration ?? null },
    } } });
    // Dispatch performs the original acceptance, approval and budget checks. Do not simulate
    // a request response or bypass any real spawn/native approval that the original path needs.
    goalHandlers["work_order.dispatch"](d, { ...cmd, body: { type: "work_order.dispatch", payload: {
      ...p.dispatch, workOrderId, revision: m.revision, preset: "read_only",
    } } });
    const agentId = must(d, "workOrders", workOrderId, "任务单").managed?.agentId;
    if (!agentId) reject("invalid_state", "计划未能登记原执行动作");
    d.result = { goalId: result.goalId, workOrderIds: [workOrderId], agentId,
      planId: p.planId, index: p.index, version: p.version, fingerprint: p.fingerprint };
  },
};
