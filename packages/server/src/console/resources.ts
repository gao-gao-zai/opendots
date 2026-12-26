// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, hash } from "node:crypto";
import { allRuntimes, fallbackCapabilities, goalBudgetProblem, goalCost, managedBinding, reachedUsd, unusableReason, workOrderCost, type Collection, type Entities } from "@opendots/core";
import { builtinHostTaskProblem, effectiveNetwork, runtimeDefaultModel, supportedLevels, type AgentRuntime, type Dot, type GoalScope, type ManagedAddress, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

export const fingerprint = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export type Target = {
  id: string; label: string; dotId: string; scope: GoalScope;
  machine: string; ready: boolean; runtimes: { id: string; name: string }[];
};

// 选择金额前只判断是否还有可用预算，不向设备披露同一目标下其他任务的用量。
export function dispatchBudgetAvailable(store: ReadStore, order: WorkOrder, reserveUsd?: number) {
  const limit = order.managed?.goalBudgetUsd;
  if (order.budget.reached || order.managed?.strictBudget) return false;
  if (limit === undefined || reserveUsd !== undefined) return !goalBudgetProblem(store, order, reserveUsd);
  const ledger = goalCost(store, order);
  return !ledger.unresolved && !reachedUsd(ledger.totalUsd + ledger.reservedUsd, limit) &&
    (order.budget.costUsd === null || !reachedUsd(workOrderCost(store, order.id), order.budget.costUsd));
}

// 私用入口只提供可断网的执行器。已知停用、缺失、登录失败及不支持电脑任务的候选不能进入菜单。
export function privateRuntime(rt: AgentRuntime, scope: GoalScope, machineId: string | null, store: ReadStore) {
  if (scope.kind === "materials" || rt.machineId !== machineId || unusableReason(rt) ||
      !supportedLevels(rt).includes("read_only") || effectiveNetwork(rt, "read_only", false)) return false;
  if (rt.status.state !== "ready" && runtimeDefaultModel(rt, store.settings().codex.defaultModel) !== null) return false;
  if (machineId && rt.kind === "codex" && store.get("machines", machineId)?.facts?.sandbox?.state === "unavailable") return false;
  if (scope.kind !== "host") return true;
  return rt.kind === "builtin" ? !builtinHostTaskProblem(rt, "read_only", false) :
    !!(rt.status.capabilities ?? fallbackCapabilities(rt.kind)).execution?.hostReadOnly;
}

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
        runtimes: scope.kind === "materials" ? [] : runtimes.filter(rt => privateRuntime(rt, scope, machineId, store))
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

type ListView = Pick<ReadStore, "get">;

// 只在一次同步遍历中复用共享资源。不能存进按钮或跨 await 使用。
// 来源任务、执行记录与检查证据仍逐项读取。下一轮复核必须新建视图。
export function listView(store: ListView): ListView {
  const resources = new Map<string, Entities[Collection] | null>();
  function get<C extends Collection>(collection: C, id: string): Entities[C] | null {
    if (collection !== "dots" && collection !== "projects" && collection !== "workspaces" && collection !== "machines")
      return store.get(collection, id);
    const key = collection + ":" + id;
    if (!resources.has(key)) resources.set(key, store.get(collection, id));
    return resources.get(key) as Entities[C] | null;
  }
  return { get };
}

// 根单必须来自本轮刚完成的 find/get。
export function currentOrderView(store: ListView, order: WorkOrder): ListView {
  const get = ((collection, id) => collection === "workOrders" && id === order.id
    ? order : store.get(collection, id)) as ReadStore["get"];
  return { get };
}

const nativeDigest = (text: string) => hash("sha256", text, "hex");
export function listBinding(view: ListView, dot: Dot, address: ManagedAddress) {
  return managedBinding(view, dot, address, nativeDigest);
}

/** 每份快照重新索引获准目标，保持 inScope 的首次命中顺序。 */
export function listScope(view: ListView, targets: Target[]) {
  const byScope = new Map<string, Target>();
  const key = (dotId: string, scope: GoalScope) => dotId + ":" + fingerprint(scope);
  for (const target of targets) {
    const id = key(target.dotId, target.scope);
    if (!byScope.has(id)) byScope.set(id, target);
  }
  return (w: WorkOrder) => {
    const target = w.managed && byScope.get(key(w.dotId, w.managed.scope));
    const dot = target && view.get("dots", w.dotId);
    if (!dot || !w.managed || !listBinding(currentOrderView(view, w), dot,
      { workOrderId: w.id, revision: w.managed.revision })) return undefined;
    return target;
  };
}

export function inScope(store: Pick<ReadStore, "get">, targets: Target[], w: WorkOrder) {
  const dot = store.get("dots", w.dotId);
  const m = w.managed;
  if (!dot || !m || !managedBinding(store, dot, { workOrderId: w.id, revision: m.revision })) return undefined;
  return targets.find(t => t.dotId === w.dotId && fingerprint(t.scope) === fingerprint(m.scope));
}
