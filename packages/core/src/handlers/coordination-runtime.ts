// SPDX-License-Identifier: GPL-3.0-or-later
import type { HandlerMap } from "../decide.ts";
import { coordinationProjection } from "../task-duties.ts";
import { must, reject } from "./helpers.ts";

/** A wake-up is a local recheck, never an execution or model grant. Existing
 * transaction-edge notifications remain authoritative, including their read state. */
export const coordinationRuntimeHandlers: Pick<HandlerMap, "coordination.recheck"> = {
  "coordination.recheck"(d, cmd) {
    if (cmd.actor !== "runtime" || d.viaClient) reject("forbidden", "协调复查仅由平台处理");
    const p = cmd.body.payload;
    const order = must(d, "workOrders", p.workOrderId, "任务单");
    if (!order.managed || order.managed.supersededBy || order.managed.revision !== p.revision)
      reject("conflict", "复查版本已变化");
    const current = coordinationProjection(d, order);
    if (!current) reject("conflict", "目标目录尚不完整");
    const id = "ntf:goal-follow-up:" + encodeURIComponent(order.managed.goalId);
    const old = d.get("notifications", id);
    if (!current.result.duties.length) {
      if (!old || old.status === "read") reject("conflict", "当前没有新的接续决定");
      d.put("notifications", { ...old, status: "read", readAt: d.now });
    } else {
      // Replaying a wake-up must not reopen a notification the owner already read.
      if (old || !current.result.duties.some(duty => duty.state === "actionable"))
        reject("conflict", "当前无新增的接续决定");
      d.put("notifications", { id, kind: "goal_follow_up", status: "unread", dotId: null, agentId: null,
        workOrderId: current.root.id, title: "受管目标的接续条件有变化",
        body: "请在本机打开对应任务的协调面板，核对本版卡点、下一步及等待条件。未启动模型、派发或分享材料。",
        createdAt: d.now, readAt: null });
    }
    d.result = { workOrderId: current.root.id, revision: p.revision, sourceSequence: p.sourceSequence, checked: true };
  },
};
