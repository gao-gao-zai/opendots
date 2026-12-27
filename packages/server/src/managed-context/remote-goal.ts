// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { AGENT_HOLDS_SLOT, goalReport, WORK_ORDER_TERMINAL, type CommandOf, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

type Store = Pick<ReadStore, "get" | "find">;
export type RemoteGoalAction = "pause" | "resume" | "cancel";
type Impact = { agents: number; stopping: boolean; processes: number; merges: number; applying: boolean; unsettled: boolean };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// A partial membership list is never a preview of a whole-goal operation.
export function remoteGoalMembers(store: Store, w: WorkOrder,
    visible: (order: WorkOrder) => boolean): WorkOrder[] | null {
  const m = w.managed, ids = m?.members;
  if (!m || m.supersededBy || !ids?.includes(w.id) || new Set(ids).size !== ids.length) return null;
  const current = store.find("workOrders", { "managed.goalId": m.goalId }).filter(o => !o.managed?.supersededBy);
  if (current.length !== ids.length || current.some(o => !ids.includes(o.id))) return null;
  const orders: WorkOrder[] = [];
  for (const id of ids) {
    const order = store.get("workOrders", id), managed = order?.managed;
    if (!order || !managed || managed.goalId !== m.goalId || managed.supersededBy ||
        !managed.members || managed.members.length !== ids.length || managed.members.some((key, i) => key !== ids[i]) ||
        new Set(managed.dependsOn).size !== managed.dependsOn.length ||
        managed.dependsOn.some(key => !ids.includes(key)) || !visible(order)) return null;
    orders.push(order);
  }
  const checked = new Set<string>(), visiting = new Set<string>();
  const dependencyTree = (id: string): boolean => {
    if (checked.has(id)) return true;
    if (visiting.has(id)) return false;
    visiting.add(id);
    if (!orders.find(o => o.id === id)!.managed!.dependsOn.every(dependencyTree)) return false;
    visiting.delete(id); checked.add(id);
    return true;
  };
  return ids.every(dependencyTree) && goalReport(orders) ? orders : null;
}

/** The digest is server-only. It includes execution facts that do not increment a task revision. */
export function remoteGoalControl(store: ReadStore, w: WorkOrder, visible: (order: WorkOrder) => boolean,
    resumable: (order: WorkOrder) => boolean) {
  const orders = remoteGoalMembers(store, w, visible);
  if (!orders) return null;
  const impact = new Map<string, Impact>();
  const version = hash(orders.map(o => {
    const scope = o.managed!.scope;
    const agents = store.find("agents", { workOrderId: o.id });
    const execution = agents.map(a => ({ agent: a, processes: store.find("processes", { agentId: a.id }),
      requests: store.find("requests", { agentId: a.id, status: "pending" }) }));
    const merges = store.find("merges", { workOrderId: o.id });
    const pendingMerges = merges.filter(m => m.approval && !m.revokedAt && ["queued", "preparing", "checking", "applying"].includes(m.status));
    const unsettled = (a: typeof agents[number]) => ["queued", "limited"].includes(a.status) || AGENT_HOLDS_SLOT.includes(a.status);
    impact.set(o.id, { agents: agents.filter(unsettled).length, stopping: agents.some(a => a.status === "stopping"),
      processes: execution.flatMap(e => e.processes).filter(p => p.status === "running").length,
      merges: pendingMerges.length, applying: merges.some(m => m.status === "applying"),
      unsettled: execution.some(e => unsettled(e.agent) || !e.agent.sessionLoaded && e.processes.some(p => p.status === "running")) });
    const machineId = scope.kind === "host" ? scope.machineId : scope.kind === "project" ? store.get("projects", scope.projectId)?.machineId : null;
    return [o, store.get("dots", o.dotId),
      scope.kind === "project" && [store.get("projects", scope.projectId), scope.workspaceId && store.get("workspaces", scope.workspaceId)],
      machineId && store.get("machines", machineId), execution,
      store.find("agentTurns", { workOrderId: o.id }), merges, store.find("workflows", { workOrderId: o.id })];
  }));
  const active = orders.filter(o => !WORK_ORDER_TERMINAL.includes(o.status));
  const actions: RemoteGoalAction[] = [];
  if (active.some(o => !o.managed!.paused)) actions.push("pause");
  if (active.some(o => o.managed!.paused) && ![...impact.values()].some(i => i.applying) &&
      active.every(o => !o.managed!.blockedBy && !o.managed!.changedHead && !impact.get(o.id)!.unsettled &&
      (!o.managed!.recovery || !!o.managed!.recovery.confirmedAt) && resumable(o) &&
      o.managed!.dependsOn.every(id => !["failed", "rejected", "canceled"].includes(orders.find(x => x.id === id)!.status)))) actions.push("resume");
  if (active.length) actions.push("cancel");
  const revisions = orders.map(o => ({ workOrderId: o.id, revision: o.managed!.revision }));
  return { orders, revisions, actions, version, impact,
    command(action: RemoteGoalAction): CommandOf<"goal.control"> | null {
      return actions.includes(action) ? { type: "goal.control", payload: { goalId: w.managed!.goalId, action, revisions } } : null;
    } };
}
