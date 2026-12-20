// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { allRuntimes, managedBinding } from "@opendots/core";
import type { GoalScope, WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

export const fingerprint = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export type Target = {
  id: string; label: string; dotId: string; scope: GoalScope;
  machine: string; ready: boolean; runtimes: { id: string; name: string }[];
};

/** 目标编号绑定实际工作区、机器身份和授权代次。名称相同、重建、换机、重配均不能继承。 */
export function resources(store: ReadStore, now: string): Target[] {
  const out: Target[] = [];
  const runtimes = allRuntimes(store, now);
  for (const dot of store.find("dots", {})) {
    if (dot.archivedAt || dot.role === "chief") continue;
    const add = (scope: GoalScope, label: string, machineId: string | null, ref?: string, ready = true) => {
      const machine = machineId && store.get("machines", machineId);
      if (machineId !== null && (!machine || !machine.enabled || !machine.identity || !machine.hostKeys.length ||
          machine.pendingIdentity || machine.pendingHostKeys)) return;
      const host = machine ? machine.name + " (" + machine.id + ")" : "主控本机";
      const id = fingerprint([dot.id, dot.contextGeneration ?? 1, dot.permissionCeiling, dot.projectIds, dot.allowHostAgents,
        dot.hostMachineIds, scope, ref, machineId, machine && machine.identity, machine && machine.hostKeys]);
      out.push({
        id, label: dot.name + " · " + label + " · " + host, dotId: dot.id, scope,
        machine: machineId ?? "local", ready: ready && (!machine || (machine.link.state === "ready" && !machine.pendingCleanup)),
        runtimes: scope.kind === "materials" ? [] : runtimes.filter(rt => rt.enabled && rt.machineId === machineId)
          .map(({ id, name }) => ({ id, name })),
      });
    };
    add({ kind: "materials" }, "资料整理", null);
    for (const projectId of dot.projectIds) {
      const p = store.get("projects", projectId);
      if (!p) continue;
      for (const w of store.find("workspaces", { projectId })) {
        if (w.machineId !== p.machineId || w.kind === "merge_temp" || w.status === "removed" || w.status === "removing") continue;
        add({ kind: "project", projectId, workspaceId: w.id }, [p.name, projectId, w.shortName ?? w.branch, w.id].filter(Boolean).join(" · "),
          p.machineId, fingerprint([p.rootPath, w.path, w.branch, w.workOrderId]), w.status === "ready" && !w.workOrderId);
      }
    }
    if (dot.allowHostAgents) for (const id of [null, ...dot.hostMachineIds]) add({ kind: "host", machineId: id }, "电脑只读", id);
  }
  return out;
}

export function inScope(store: ReadStore, targets: Target[], w: WorkOrder) {
  const dot = store.get("dots", w.dotId);
  const m = w.managed;
  if (!dot || !m || !managedBinding(store, dot, { workOrderId: w.id, revision: m.revision })) return undefined;
  return targets.find(t => t.dotId === w.dotId && fingerprint(t.scope) === fingerprint(m.scope));
}
