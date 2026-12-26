// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, hash } from "node:crypto";
import { allRuntimes, fallbackCapabilities, goalBudgetProblem, goalCost, managedBinding, managedListReader, reachedUsd, unusableReason, workOrderCost, type Collection, type Entities } from "@opendots/core";
import { builtinHostTaskProblem, effectiveNetwork, runtimeDefaultModel, supportedLevels, type AgentRuntime, type Dot, type GoalScope, type ManagedAddress, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";

export const fingerprint = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export type Target = {
  id: string; label: string; dotId: string; scope: GoalScope;
  machine: string; ready: boolean; runtimes: { id: string; name: string }[];
};

type GoalTotals = Pick<ReturnType<typeof goalCost>, "totalUsd" | "reservedUsd" | "unresolved">;

// 选择金额前只判断是否还有可用预算，不向设备披露同一目标下其他任务的用量。
function previewBudget(store: ReadStore, order: WorkOrder, goals?: Map<string, GoalTotals>) {
  const limit = order.managed?.goalBudgetUsd;
  if (order.budget.reached || order.managed?.strictBudget) return false;
  if (!order.managed || (limit === undefined && order.budget.costUsd === null)) return true;
  const id = order.managed.goalId;
  let ledger = goals?.get(id);
  if (!ledger) {
    // 仍从完整历史核算。pending 是单张任务的明细，不能在同一目标的任务间复用。
    const { totalUsd, reservedUsd, unresolved } = goalCost(store, order);
    ledger = { totalUsd, reservedUsd, unresolved };
    goals?.set(id, ledger);
  }
  return !ledger.unresolved && (limit === undefined || !reachedUsd(ledger.totalUsd + ledger.reservedUsd, limit)) &&
    (order.budget.costUsd === null || !reachedUsd(workOrderCost(store, order.id), order.budget.costUsd));
}

// 生命周期仅限同步列表；提交和选择预留金额时重新核算。
export function listBudget(store: ReadStore) {
  const goals = new Map<string, GoalTotals>();
  return (order: WorkOrder) => previewBudget(store, order, goals);
}

export function dispatchBudgetAvailable(store: ReadStore, order: WorkOrder, reserveUsd?: number) {
  if (reserveUsd === undefined) return previewBudget(store, order);
  return !order.budget.reached && !goalBudgetProblem(store, order, reserveUsd);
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

type ListView = Pick<ReadStore, "get"> & { bind?: ReturnType<typeof managedListReader> };

// 同一来源可能出现在多条输入链、执行凭据或就绪检查里。只在本轮同步遍历
// 复用读到的事实（含缺失），仍逐边检查权限和证据。不得跨 await 或存进按钮。
export function listView(store: ListView, candidates?: readonly WorkOrder[]): ListView {
  const resources = new Map<Collection, Map<string, Entities[Collection] | null>>();
  if (candidates) resources.set("workOrders", new Map(candidates.map(w => [w.id, w])));
  function get<C extends Collection>(collection: C, id: string): Entities[C] | null {
    let rows = resources.get(collection);
    if (!rows) resources.set(collection, rows = new Map());
    if (!rows.has(id)) rows.set(id, store.get(collection, id));
    return rows.get(id) as Entities[C] | null;
  }
  return candidates ? { get, bind: managedListReader({ get }, nativeDigest) } : { get };
}

// 根单必须来自本轮刚完成的 find/get。
export function currentOrderView(store: ListView, order: WorkOrder): ListView {
  if (store.bind && store.get("workOrders", order.id) === order) return store;
  const get = ((collection, id) => collection === "workOrders" && id === order.id
    ? order : store.get(collection, id)) as ReadStore["get"];
  return { get };
}

const nativeDigest = (text: string) => hash("sha256", text, "hex");
export function listBinding(view: ListView, dot: Dot, address: ManagedAddress) {
  return view.bind ? view.bind(dot, address) : managedBinding(view, dot, address, nativeDigest);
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
