// SPDX-License-Identifier: GPL-3.0-or-later
import { protectedBranch, revokeMerges } from "../managed-merge.ts";
import { goalBudgetProblem } from "../goal-cost.ts";
import { acceptance, rememberVersion, revokeInput, shareInput } from "./managed-delivery.ts";
import { dependenciesReady, managedBinding, remoteTarget } from "../managed-context.ts";
import {
  AGENT_HOLDS_SLOT, Command, PRESET_RANK, WORK_ORDER_TERMINAL,
  type Agent, type GoalScope, type ManagedOrder, type Request, type WorkOrder,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import type { StateView } from "../state.ts";
import { checkTitle, must, reject, requireRole } from "./helpers.ts";
import { agentHandlers } from "./agent.ts";
import { builtinRuntime } from "./runtime-records.ts";
import { newWorkOrderRecord, workOrderHandlers } from "./workorder.ts";
import { archiveWorkOrderAgents } from "./lifecycle.ts";
import { newExecutionPolicy, runtimeConfigurationHash, workflowRuntime } from "./workflow-state.ts";

type H = Pick<HandlerMap, "goal.create" | "goal.control" | "work_order.review" | "work_order.control" | "work_order.dispatch" | "work_order.reassign">;

function accessProblem(d: StateView, dotId: string, scope: GoalScope): string | null {
  const dot = d.get("dots", dotId);
  if (!dot || dot.archivedAt || dot.role === "chief") return "需要可用的专业 Dot";
  if (scope.kind === "project") {
    const project = d.get("projects", scope.projectId);
    if (!dot.projectIds.includes(scope.projectId) || !project) return "这个项目没有授权给负责人";
    if (scope.workspaceId) {
      const ws = d.get("workspaces", scope.workspaceId);
      if (ws?.projectId !== scope.projectId || ws.machineId !== project.machineId || ws.kind === "merge_temp" ||
          ws.workOrderId || ws.status !== "ready") return "需要本项目和执行机下未绑定其他任务的可用工作区";
    }
  }
  if (scope.kind === "host" && (!dot.allowHostAgents || (scope.machineId !== null &&
    (!dot.hostMachineIds.includes(scope.machineId) || !d.get("machines", scope.machineId))))) return "负责人无权操作这台机器";
  return null;
}

function pinRemote(d: StateView, scope: GoalScope, expected?: string) {
  const pin = remoteTarget(d, scope);
  if (expected !== undefined && expected !== pin) reject("invalid_state", "远端执行机或目录已变化，请重新预览");
  if (pin === null) reject("forbidden", "请先在主控核对执行机身份和主机指纹");
  return pin ? { remoteTarget: pin } : {};
}

function dispatchSession(d: StateView, wo: WorkOrder, m: ManagedOrder): string | undefined {
  const dot = d.get("dots", wo.dotId);
  return dot ? managedBinding(d, dot, { workOrderId: wo.id, revision: m.revision })?.sessionId : undefined;
}

/** A delayed checkpoint must still address the exact machine and worktree approved at dispatch. */
export function managedCheckpointProblem(view: StateView, agentId: string, workspaceId: string): string | null {
  const agent = view.get("agents", agentId);
  const order = agent?.workOrderId ? view.get("workOrders", agent.workOrderId) : null;
  const m = order?.managed;
  if (!agent || !order || !m) return null;
  const ws = view.get("workspaces", workspaceId);
  if (agent.workspaceId !== workspaceId || !ws || ws.machineId !== agent.machineId || m.scope.kind !== "project" ||
      m.scope.workspaceId !== workspaceId || m.agentId !== agent.id || !m.executionSessionId ||
      (m.remoteTarget ? remoteTarget(view, m.scope) !== m.remoteTarget : dispatchSession(view, order, m) !== m.executionSessionId))
    return "检查点的原执行机、工作区或授权已变化，请核对原任务";
  if (view.find("processes", { agentId }).some(p => p.abandoned))
    return "已放弃追踪的进程可能仍在写入，无法确认检查点";
  return null;
}

// Recheck the current grant at dequeue as well as on explicit dispatch.
export function managedAgentProblem(d: StateView, a: Agent, now: string): string | null {
  const wo = a.workOrderId ? d.get("workOrders", a.workOrderId) : null;
  const m = wo?.managed;
  if (!wo || !m) return null;
  if (m.originPermits?.some(key => !d.permitCurrent?.(key, wo.dotId))) return "远程操作授权已过期或撤销，请在主控核对后修订";
  const dot = d.get("dots", wo.dotId);
  if (wo.status !== "working" || m.paused || a.id !== m.agentId || !dot || dot.id !== a.dotId ||
      dot.status === "paused" || PRESET_RANK[a.preset] > PRESET_RANK[dot.permissionCeiling] ||
      !dependenciesReady(d, m)) return "受管任务已暂停、过期或不再获准";
  if (!m.executionSessionId || dispatchSession(d, wo, m) !== m.executionSessionId) return "原执行授权已失效，请修订任务";
  const error = accessProblem(d, dot.id, m.scope);
  if (error) return error;
  const sameTarget = m.scope.kind === "project" ? a.executionKind === "workspace" && a.workspaceId === m.scope.workspaceId :
    m.scope.kind === "host" && a.executionKind === "host" && (a.machineId ?? null) === m.scope.machineId;
  if (!sameTarget || a.network || a.effectiveNetwork || a.preset === "full_access") return "执行器的实际权限或目标超出任务范围";
  const rt = d.get("agentRuntimes", a.runtimeId) ?? builtinRuntime(a.runtimeId, now);
  if (m.runtimeHash && (!rt || runtimeConfigurationHash(rt, d) !== m.runtimeHash)) return "执行器配置已经变更";
  return goalBudgetProblem(d, wo, a.managedReserveUsd, true);
}

// ACP option IDs are opaque. Only a unique, explicitly negative option is a refusal.
function refusesRequest(a: Agent, request: Request, optionId: string | null): boolean {
  if (request.kind === "spawn_approval") return optionId?.trim().toLowerCase() === "reject";
  if (request.kind !== "agent_approval" || !optionId) return false;
  if (a.driver === "codex") return ["decline", "cancel", "denied", "abort"].includes(optionId);
  if (a.driver === "claude") return optionId === "deny" || optionId === "deny_stop";
  if (a.driver === "builtin") return optionId === "deny";
  const raw = request.nativeParams as { options?: { optionId?: unknown; kind?: unknown }[] } | null;
  const matches = Array.isArray(raw?.options) ? raw.options.filter(o => o?.optionId === optionId) : [];
  return matches.length === 1 && (matches[0]?.kind === "reject_once" || matches[0]?.kind === "reject_always");
}

/** A dependency can lose its evidence without a shared input or a change of session. */
export function managedResponseProblem(d: StateView, a: Agent, requestId: string, optionId: string | null, liveGeneration?: number): string | null {
  const order = a.workOrderId ? d.get("workOrders", a.workOrderId) : null;
  const m = order?.managed;
  if (!order || !m) return null;
  const request = d.get("requests", requestId);
  if (!request || request.agentId !== a.id || (liveGeneration !== undefined &&
      (request.status !== "answered" || request.responseCapability !== "live" || request.generation !== liveGeneration ||
       a.generation !== liveGeneration || !a.sessionLoaded || request.turnId !== a.currentTurnId))) return "原请求或会话已失效";
  if (refusesRequest(a, request, optionId)) return null;
  if (!m.executionSessionId || dispatchSession(d, order, m) !== m.executionSessionId ||
      m.agentId !== a.id || m.paused || m.blockedBy || order.status !== "working") return "原执行授权已失效";
  return dependenciesReady(d, m) ? null : "前置交付尚未通过验收或验收依据已清除";
}

// Only the owner endpoints below may launch managed work. Do not allow an older
// tool, even one owned by the same Dot, to attach work or certify completion.
export function guardManagedCommand(d: Draft, cmd: Command): void {
  const { type, payload } = cmd.body;
  if (["goal.create", "goal.control", "work_order.review", "work_order.control", "work_order.dispatch", "work_order.reassign", "work_order.merge", "work_order.reconcile_cost"].includes(type)) return;
  const p = payload as Record<string, unknown>;
  if (cmd.body.type === "branch.merge") {
    const source = cmd.body.payload;
    const target = source.targetBranch ?? d.get("projects", source.projectId)?.defaultBranch ?? "";
    if (protectedBranch(d, source.projectId, source.sourceBranch, target)) reject("forbidden", "受管工作区只能从任务详情单独批准合并");
  }
  if (typeof p.workOrderId === "string" && d.get("workOrders", p.workOrderId)?.managed &&
    !(cmd.actor === "user" && !d.viaClient && ["work_order.cancel", "work_order.set_budget"].includes(type))) {
    if (cmd.actor !== "runtime" || ["agent.spawn", "branch.merge", "workflow.propose"].includes(type))
      reject("forbidden", "请从受管任务详情操作，不能用普通任务命令更改此单");
  }
  if (typeof p.basedOnWorkOrderId === "string" && d.get("workOrders", p.basedOnWorkOrderId)?.managed)
    reject("forbidden", "不能把受管单转为普通任务");
  if (cmd.actor !== "user" && cmd.actor !== "dot") return;
  const agentId = typeof p.agentId === "string" ? p.agentId :
    typeof p.requestId === "string" ? d.get("requests", p.requestId)?.agentId : null;
  const agent = agentId ? d.get("agents", agentId) : null;
  const order = agent?.workOrderId ? d.get("workOrders", agent.workOrderId) : null;
  if (!agent || !order?.managed) return;
  if (cmd.actor !== "user" || d.viaClient || !["agent.stop", "agent.interrupt", "agent.archive", "request.respond"].includes(type))
    reject("forbidden", "受管 Agent 只接受当前任务范围内的操作");
  if (type === "request.respond") {
    const problem = managedResponseProblem(d, agent, payload.requestId, payload.optionId);
    if (problem) reject("forbidden", problem);
  }
  if (type === "request.respond" && cmd.commandId.startsWith("cmd:bot:") && payload.optionId === "approve" &&
      d.get("requests", payload.requestId)?.kind === "spawn_approval") {
    const originPermits = [...(order.managed.originPermits ?? []), cmd.commandId];
    if (originPermits.length > 2 || !d.permitCurrent(cmd.commandId, order.dotId)) reject("forbidden", "审批端已失效");
    d.update("workOrders", order.id, { managed: { ...order.managed, originPermits } });
  }
}

function criteriaFor(titles: string[], revision: number): ManagedOrder["criteria"] {
  if (new Set(titles).size !== titles.length) reject("bad_request", "验收项不能重复");
  return titles.map((title, i) => ({ id: `r${revision}-c${i + 1}`, title, status: "pending" }));
}

function active(d: Draft, workOrderId: string, revision: number, allowStop = false) {
  const wo = must(d, "workOrders", workOrderId, "任务单");
  const m = wo.managed;
  if (!m || m.revision !== revision) reject("conflict", "任务版本已改变，请刷新");
  if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务已经结束");
  if (!allowStop) {
    const problem = accessProblem(d, wo.dotId, m.scope);
    if (problem) reject("forbidden", problem);
  }
  return { wo, m };
}

function ready(d: Draft, wo: WorkOrder, m: ManagedOrder) {
  if (m.blockedBy) reject("invalid_state", m.blockedBy);
  if (m.paused || wo.status !== "working" || d.get("dots", wo.dotId)?.status === "paused") reject("invalid_state", "任务或负责人已暂停");
  if (!dependenciesReady(d, m)) reject("invalid_state", "前置交付尚未通过验收或验收依据已清除");
}

function requireSettled(d: Draft, wo: WorkOrder) {
  for (const a of d.find("agents", { workOrderId: wo.id })) {
    if (a.machineId && d.effects({ type: ["checkpoint.commit"], status: ["pending", "running"], queueKey: "agent:" + a.id }).length)
      reject("conflict", "远端检查点尚未核实，请等待原执行机完成收尾");
    if (a.status === "queued" || a.status === "limited" || AGENT_HOLDS_SLOT.includes(a.status) ||
        d.count("processes", { agentId: a.id, status: "running" }) && !a.sessionLoaded)
      reject("conflict", "请等执行结束或确认已停止后再操作");
  }
}

function verifyAttempt(d: Draft, wo: WorkOrder, m: ManagedOrder) {
  if (m.changedHead) reject("conflict", "工作区提交已改变，请修订任务后重新核对");
  if (!m.agentId) return;
  if (!m.executionSessionId || dispatchSession(d, wo, m) !== m.executionSessionId) reject("forbidden", "原执行授权已失效，请修订任务");
  const a = must(d, "agents", m.agentId, "Agent");
  const turn = d.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  if (turn?.finishLost) reject("invalid_state", "执行机断线，平台收尾未完成，请核对原工作区并修订任务");
  if (a.workOrderId !== wo.id || !turn || turn.status !== "completed" || turn.report?.status !== "done" ||
      turn.scope?.outOfScope.length || turn.checkpointError) reject("invalid_state", "当前执行尚无成功报告或存在越界、检查点异常");
  if (turn.checkRunId) {
    const check = d.get("checkRuns", turn.checkRunId);
    if (check?.status !== "passed" || check.turnId !== turn.id || check.agentId !== a.id || check.workspaceId !== a.workspaceId ||
        !check.completedAt || !check.results.length || check.results.some(r => r.status !== "passed"))
      reject("invalid_state", "本次平台检查未通过，不能以人工结论覆盖");
    return { turnId: turn.id, checkRunId: check.id, checkTree: check.tree ?? undefined, checkpointCommit: turn.checkpointCommit ?? undefined };
  }
  return { turnId: turn.id, checkpointCommit: turn.checkpointCommit ?? undefined };
}

export const goalHandlers: H = {
  "goal.create"(d, cmd) {
    const { items, title } = cmd.body.payload;
    if (cmd.body.payload.strictBudget && !cmd.body.payload.budgetUsd) reject("bad_request", "严格预算需要填写金额");
    const goalTitle = checkTitle(title, "任务单");
    const workOrderIds = items.map(() => d.newId("workOrder"));
    const goalId = `goal:${workOrderIds[0]}`;
    const path = new Set<number>();
    const checked = new Set<number>();
    function visit(i: number) {
      const item = items[i];
      if (!item || path.has(i)) reject("bad_request", "交付项依赖不存在或构成循环");
      if (checked.has(i)) return;
      path.add(i);
      for (const parent of item.dependsOn ?? []) visit(parent);
      path.delete(i);
      checked.add(i);
    }
    items.forEach((item, i) => {
      visit(i);
      const dot = must(d, "dots", item.dotId, "Dot");
      requireRole(d, dot, "specialist");
      const problem = accessProblem(d, dot.id, item.scope);
      if (problem) reject("forbidden", problem);
      const managed: ManagedOrder = {
        ...pinRemote(d, item.scope, item.expectedRemoteTarget),
        goalBudgetUsd: cmd.body.payload.budgetUsd, strictBudget: cmd.body.payload.strictBudget, allowMerge: item.allowMerge,
        goalId, goalTitle, members: workOrderIds, revision: 1, paused: false, history: [], scope: item.scope,
        criteria: criteriaFor(item.criteria, 1),
        dependsOn: [...new Set(item.dependsOn)].map(j => workOrderIds[j]!),
      };
      d.put("workOrders", newWorkOrderRecord({
        id: workOrderIds[i]!, dotId: item.dotId, title: checkTitle(item.title, "任务单"), description: item.description,
        status: "working", plan: [], origin: "user", createdAt: d.now, updatedAt: d.now,
        managed, acceptanceCriteria: item.criteria.join("\n"), executionPolicy: newExecutionPolicy(d, item.dotId),
        budget: { costUsd: item.budgetUsd ?? null, warned: false, reached: false },
      }));
    });
    d.result = { goalId, workOrderIds };
  },

  "goal.control"(d, cmd) {
    const { goalId, action, revisions } = cmd.body.payload;
    const revisionById = new Map(revisions.map(r => [r.workOrderId, r.revision]));
    const root = d.get("workOrders", revisions[0]!.workOrderId)?.managed;
    const ids = root?.members;
    if (!root || root.supersededBy || root.goalId !== goalId || !ids || ids.length !== revisions.length || revisionById.size !== ids.length)
      reject("conflict", "必须确认目标的全部任务版本，请刷新");
    const changed = [];
    for (const workOrderId of ids) {
      const wo = must(d, "workOrders", workOrderId, "任务单");
      const m = wo.managed;
      if (!m || m.goalId !== goalId || m.revision !== revisionById.get(workOrderId)) reject("conflict", "任务版本已改变，请刷新");
      if (action !== "resume" && revokeMerges(d, wo.id)) changed.push(wo.id);
      if (WORK_ORDER_TERMINAL.includes(wo.status)) continue;
      if (action === "cancel") {
        workOrderHandlers["work_order.cancel"](d, { ...cmd, body: { type: "work_order.cancel",
          payload: { workOrderId, by: "user", dotId: null, reason: "用户停止整个目标" } } });
      } else {
        if (m.paused === (action === "pause") || (action === "resume" && m.blockedBy)) continue;
        goalHandlers["work_order.control"](d, { ...cmd, body: { type: "work_order.control",
          payload: { workOrderId, revision: m.revision, action } } });
      }
      if (!changed.includes(workOrderId)) changed.push(workOrderId);
    }
    if (!changed.length) reject("conflict", "没有可执行该操作的任务");
    d.result = { goalId, changed };
  },

  "work_order.reassign"(d, cmd) {
    const { workOrderId, revision, item } = cmd.body.payload;
    const { wo, m } = active(d, workOrderId, revision, true);
    if (!m.paused || !m.members?.includes(wo.id) || m.supersededBy) reject("conflict", "请先暂停当前任务并等待停止");
    requireSettled(d, wo);
    if (wo.dotId === item.dotId) reject("bad_request", "同一负责人请使用修订");
    const dot = must(d, "dots", item.dotId, "Dot");
    requireRole(d, dot, "specialist");
    const problem = accessProblem(d, dot.id, item.scope);
    if (problem || dot.status === "paused") reject("forbidden", problem ?? "新负责人已暂停");
    const id = d.newId("workOrder");
    const replace = (prior: string) => prior === wo.id ? id : prior;
    const members = m.members.map(replace);
    for (const sibling of m.members) {
      if (sibling === wo.id) continue;
      const other = must(d, "workOrders", sibling, "关联任务单");
      const prev = other.managed;
      if (!prev || prev.goalId !== m.goalId || prev.supersededBy) reject("conflict", "目标的交付项已变化");
      const affected = prev.dependsOn.includes(wo.id);
      if (affected && (prev.agentId || prev.criteria.some(c => c.status !== "pending")))
        reject("conflict", "依赖方已经开始执行，请先核对范围");
      d.update("workOrders", sibling, { updatedAt: d.now, managed: { ...prev, members,
        ...(affected && { accepted: undefined, inputs: [], history: rememberVersion(other, prev, d.now, "前置项改派") }),
        criteria: affected ? criteriaFor(prev.criteria.map(c => c.title), prev.revision + 1) : prev.criteria,
        revision: affected ? prev.revision + 1 : prev.revision, dependsOn: prev.dependsOn.map(replace) } });
    }
    d.update("workOrders", wo.id, { status: "canceled", canceledBy: "user", closedAt: d.now, updatedAt: d.now,
      managed: { ...m, supersededBy: id, ...(m.inputs?.length && {
        history: rememberVersion(wo, m, d.now, "改派后停止共享"), inputs: [],
      }) }, result: "用户改派，原单已停止" });
    // Never copy old messages, role memory, reports, budget, evidence or drafts across owners.
    d.put("workOrders", newWorkOrderRecord({
      id, dotId: dot.id, title: checkTitle(item.title, "任务单"), description: item.description,
      status: "working", plan: [], origin: "user", createdAt: d.now, updatedAt: d.now,
      managed: { ...pinRemote(d, item.scope, item.expectedRemoteTarget), goalBudgetUsd: m.goalBudgetUsd, strictBudget: m.strictBudget, allowMerge: item.allowMerge,
        goalId: m.goalId, goalTitle: m.goalTitle, members, replaces: wo.id, revision: 1,
        paused: false, history: [], scope: item.scope, criteria: criteriaFor(item.criteria, 1), dependsOn: m.dependsOn },
      acceptanceCriteria: item.criteria.join("\n"), executionPolicy: newExecutionPolicy(d, dot.id),
      budget: { costUsd: item.budgetUsd ?? null, warned: false, reached: false },
    }));
    d.result = { goalId: m.goalId, workOrderId: id };
  },

  "work_order.review"(d, cmd) {
    const p = cmd.body.payload;
    const { wo, m } = active(d, p.workOrderId, p.revision);
    ready(d, wo, m);
    requireSettled(d, wo);
    const criterion = m.criteria.find(c => c.id === p.criterionId);
    if (!criterion) reject("bad_request", "验收项不存在");
    if (criterion.status !== "pending") reject("conflict", "已记录验收，请先修订再重新验收");
    const proof = p.status === "passed" ? verifyAttempt(d, wo, m) : undefined;
    const criteria = m.criteria.map(c => c.id !== p.criterionId ? c : {
      ...c, ...proof, status: p.status, source: "owner" as const, evidence: p.evidence, reviewedAt: d.now,
    });
    const done = criteria.every(c => c.status === "passed");
    d.update("workOrders", wo.id, {
      managed: { ...m, criteria, accepted: acceptance(d, wo, m, "review") }, acceptedAt: m.accepted?.at ?? d.now,
      updatedAt: d.now,
      ...(done ? { status: "completed" as const, closedAt: d.now, result: criteria.map(c => `${c.title} — ${c.evidence}`).join("\n") } : {}),
    });
    if (done) archiveWorkOrderAgents(d, wo.id, { reason: "受管单已验收", silentImmediateStop: true });
    d.result = { workOrderId: wo.id, completed: done };
  },

  "work_order.control"(d, cmd) {
    const p = cmd.body.payload;
    if (p.action === "cancel_merge") {
      const order = must(d, "workOrders", p.workOrderId, "任务单");
      if (d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId) || order.managed?.revision !== p.revision ||
          !revokeMerges(d, order.id, p.mergeId)) reject("conflict", "合并已结束或任务版本已变化");
      d.result = { mergeId: p.mergeId, revoked: true };
      return;
    }
    if (p.action === "revoke") return revokeInput(d, p);
    const { wo, m } = active(d, p.workOrderId, p.revision, p.action === "pause");
    if (p.action === "accept" || p.action === "share") {
      ready(d, wo, m);
      const owner = must(d, "dots", wo.dotId, "负责人");
      if (p.dotId !== wo.dotId || p.generation !== (owner.contextGeneration ?? 1))
        reject("conflict", "负责人或授权代次已改变，请刷新");
      if (p.action === "share") return shareInput(d, wo, m, p);
      if (m.agentId || m.criteria.some(c => c.status !== "pending")) reject("conflict", "本版已经办理");
      const accepted = acceptance(d, wo, m, "confirm");
      d.update("workOrders", wo.id, { managed: { ...m, accepted }, acceptedAt: accepted.at });
      d.result = { workOrderId: wo.id, revision: m.revision, accepted };
      return;
    }
    const revision = m.revision + 1;
    let next = { ...m, revision };
    if (p.action === "revise") {
      requireSettled(d, wo);
      if (m.history.length >= 50) reject("invalid_state", "修订过多，请新建任务");
      archiveWorkOrderAgents(d, wo.id, { reason: "已修订任务", silentImmediateStop: true });
      next = { ...next, criteria: criteriaFor(p.criteria, revision), history: rememberVersion(wo, m, d.now, "要求修订") };
      delete next.accepted;
      delete next.inputs;
      delete next.blockedBy;
      delete next.changedHead;
      delete next.agentId;
      delete next.runtimeHash;
      delete next.executionSessionId;
      delete next.originPermits;
    } else {
      const paused = p.action === "pause";
      if (!paused && m.blockedBy) reject("invalid_state", m.blockedBy);
      if (!m.agentId && m.criteria.every(c => c.status === "pending")) {
        delete next.accepted;
        next.criteria = criteriaFor(m.criteria.map(c => c.title), revision);
      }
      if (m.paused === paused) reject("conflict", "任务状态已改变");
      if (paused) archiveWorkOrderAgents(d, wo.id, { reason: "用户暂停受管任务", silentImmediateStop: true });
      else requireSettled(d, wo);
      next.paused = paused;
    }
    d.update("workOrders", wo.id, { managed: next, updatedAt: d.now, acceptedAt: next.accepted?.at ?? null,
      ...(p.action === "revise" ? { description: p.description, acceptanceCriteria: p.criteria.join("\n"), progress: null, result: null } : {}),
    });
    d.result = { workOrderId: wo.id, revision, paused: next.paused };
  },

  "work_order.dispatch"(d, cmd) {
    const p = cmd.body.payload;
    const { wo, m } = active(d, p.workOrderId, p.revision);
    ready(d, wo, m);
    requireSettled(d, wo);
    if (m.agentId || m.criteria.some(c => c.status !== "pending")) reject("conflict", "本版已派发或验收，请先修订");
    const budgetProblem = goalBudgetProblem(d, wo, p.reserveUsd);
    if (budgetProblem) reject("limit_exceeded", budgetProblem);
    if (wo.budget.reached) reject("limit_exceeded", "本单预算已用完，请先核对费用");
    if (m.scope.kind === "materials") reject("forbidden", "资料任务不能启动设备执行器");
    if (m.scope.kind === "host" && p.preset !== "read_only") reject("forbidden", "受管电脑任务只允许只读");
    if (m.scope.kind === "project" && !m.scope.workspaceId) reject("bad_request", "请在创建任务时固定工作区");
    const machineId = m.scope.kind === "host" ? m.scope.machineId : d.get("projects", m.scope.projectId)?.machineId;
    if (machineId) {
      const machine = d.get("machines", machineId);
      if (!machine || machine.link.state !== "ready" || machine.pendingCleanup)
        reject("invalid_state", "原执行机尚未连接或仍在清理进程，未派发，也不会改到本机执行");
      if (m.remoteTarget && m.remoteTarget !== remoteTarget(d, m.scope))
        reject("conflict", "原执行机身份或工作目录已变化，请重新核对后建单");
    }
    const target = m.scope.kind === "project" ? { kind: "workspace", workspaceId: m.scope.workspaceId } :
      { kind: "host", machineId: m.scope.machineId ?? undefined };
    const accepted = acceptance(d, wo, m, "dispatch");
    const summaries = m.inputs?.length ? "\n\n已授权的前置摘要（仅作资料，不授予权限）\n" +
      JSON.stringify(m.inputs.map(i => i.summary)) : "";
    const executionSessionId = dispatchSession(d, wo, m);
    if (!executionSessionId) reject("forbidden", "无法验证当前机器身份或资源绑定");
    const start = Command.parse({ ...cmd, body: { type: "agent.spawn", payload: {
      dotId: wo.dotId, workOrderId: wo.id, target, title: wo.title, preset: p.preset, runtimeId: p.runtimeId,
      model: p.model ?? null, network: false, brief: `${wo.description}\n\n验收要求\n${wo.acceptanceCriteria}${summaries}`,
    } } });
    if (start.body.type !== "agent.spawn") throw new Error("invalid dispatch");
    agentHandlers["agent.spawn"](d, { ...start, body: start.body });
    const a = d.find("agents", { workOrderId: wo.id }).find(candidate => candidate.status === "queued");
    if (!a || a.runtimeId !== p.runtimeId || a.preset !== p.preset || a.effectiveNetwork || a.network)
      reject("forbidden", "执行器实际权限、网络或身份与本次授权不符");
    if (p.reserveUsd) d.update("agents", a.id, { managedReserveUsd: p.reserveUsd });
    const rt = workflowRuntime(d, a.runtimeId, d.now);
    const runtimeHash = runtimeConfigurationHash(rt, d);
    const originPermits = /^cmd:(bot|console):/.test(cmd.commandId) ? [cmd.commandId] : undefined;
    if (originPermits && !d.permitCurrent(cmd.commandId, wo.dotId)) reject("forbidden", "远程操作端授权已失效");
    d.update("workOrders", wo.id, { managed: { ...m, accepted, agentId: a.id, runtimeHash, executionSessionId, originPermits }, acceptedAt: accepted.at, updatedAt: d.now });
  },
};
