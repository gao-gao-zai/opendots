// SPDX-License-Identifier: GPL-3.0-or-later
import { AGENT_HOLDS_SLOT, INFO_TASK_ACTIVE, WORK_ORDER_OPEN } from "@opendots/contracts";
import type { StateView } from "./state.ts";

// Only expose locators and categories. Neither the legacy messages nor their
// possibly unscoped contents may enter a managed prompt or a remote response.
export function legacyWork(store: StateView, dotId: string) {
  const pending: { kind: string; id: string; label: string }[] = [];
  const managed = (id: string | null) => !!id && !!store.get("workOrders", id)?.managed;
  const managedAgent = (id: string | null) => !!id && managed(store.get("agents", id)?.workOrderId ?? null);
  for (const task of store.find("scheduledTasks", { dotId, status: "active" }))
    pending.push({ kind: "schedule", id: task.id, label: "仍在运行的定时任务" });
  for (const w of store.find("workOrders", { dotId, status: WORK_ORDER_OPEN }))
    if (!w.managed) pending.push({ kind: "order", id: w.id, label: "未结束的普通任务单" });
  for (const agent of store.find("agents", { dotId, status: [...AGENT_HOLDS_SLOT, "limited", "queued"] }))
    if (!managed(agent.workOrderId)) pending.push({ kind: agent.workOrderId ? "agent" : "standalone", id: agent.id, label: "普通会话的在途 Agent" });
  for (const task of store.find("infoTasks", { dotId, status: INFO_TASK_ACTIVE }))
    if (!managed(task.workOrderId)) pending.push({ kind: "info", id: task.id, label: "尚未完成的资料搜集" });
  for (const merge of store.find("merges", { dotId, status: ["queued", "preparing", "checking", "applying", "blocked"] }))
    if (!managed(merge.workOrderId)) pending.push({ kind: "merge", id: merge.id, label: "待收尾的合并" });
  for (const q of store.find("requests", { dotId, status: ["pending", "answered"] }))
    if (!managedAgent(q.agentId) && q.kind !== "schedule_request")
      pending.push({ kind: "request", id: q.id, label: "待处理的请求" });
  for (const msg of store.find("deliveries", { dotId, status: ["pending", "held"] }))
    if (!msg.managed && !managedAgent(msg.agentId) && (msg.kind === "user_message" || msg.kind === "user_reply" ||
        msg.kind === "agent_handover" || msg.kind === "scheduled_task" || msg.source === "dot"))
      pending.push({ kind: "message", id: msg.id, label: "尚未送达的普通消息" });
  return pending;
}
