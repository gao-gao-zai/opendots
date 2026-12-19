// SPDX-License-Identifier: GPL-3.0-or-later
import type { Dot, ManagedAddress, ManagedBinding } from "@opendots/contracts";
import { sha256Hex } from "./sha256.ts";
import type { StateView } from "./state.ts";

export function managedBinding(view: Pick<StateView, "get">, dot: Dot, address: ManagedAddress): ManagedBinding | null {
  const order = view.get("workOrders", address.workOrderId);
  const managed = order?.managed;
  if (!order || !managed || order.dotId !== dot.id || dot.archivedAt || managed.revision !== address.revision) return null;
  const { scope, goalId } = managed;
  let machineId: string | null = null;
  if (scope.kind === "project") {
    const project = view.get("projects", scope.projectId);
    if (!project || !dot.projectIds.includes(project.id)) return null;
    if (scope.workspaceId && view.get("workspaces", scope.workspaceId)?.projectId !== project.id) return null;
    machineId = project.machineId;
  } else if (scope.kind === "host") {
    machineId = scope.machineId;
    if (!dot.allowHostAgents || (machineId !== null && !dot.hostMachineIds.includes(machineId))) return null;
  }
  const machine = machineId === null ? null : view.get("machines", machineId);
  if (machineId !== null && (!machine?.enabled || !machine.identity || machine.pendingIdentity || machine.pendingHostKeys)) return null;
  // 资料没有跨任务的资源身份。项目资料可跨同项目的工作区，工作会话不能。
  const resource = scope.kind === "materials" ? order.id : scope.kind === "project" ? scope.projectId : machineId;
  const scopeId = sha256Hex(JSON.stringify([scope.kind, resource, machineId, machine?.identity, machine?.hostKeys]));
  const generation = dot.contextGeneration ?? 1;
  const key = [dot.id, generation, goalId, order.id, managed.revision, scopeId, scope.kind === "project" ? scope.workspaceId : null];
  const sessionId = "managed:" + sha256Hex(JSON.stringify(key));
  if (address.sessionId !== undefined && address.sessionId !== sessionId) return null;
  return { dotId: dot.id, goalId, workOrderId: order.id, revision: managed.revision, scopeId, generation, sessionId };
}
