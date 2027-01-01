// SPDX-License-Identifier: GPL-3.0-or-later
import { recoveryEvidenceProblem } from "../recovery-evidence.ts";
import { investigationRevisionProblem } from "../investigation-review.ts";
import { controlSourceEvidence } from "./source-evidence.ts";
import { controlDeliverySummary, stepSourceFingerprint, summarySourceEvidence } from "./delivery-summary.ts";
import { protectedBranch, revokeMerges } from "../managed-merge.ts";
import { cancelAtRevision, creationCoordination } from "./goal-coordination.ts";
import { validatePlan } from "./plan.ts";
import { authorizeRepair } from "../managed-repair.ts";
import { goalBudgetProblem, unresolvedCost } from "../goal-cost.ts";
import { legacyWork } from "../legacy-work.ts";
import { approvedPlanAgentProblem } from "../plan-approval.ts";
import { acceptance, rememberVersion, revokeInput, shareInput } from "./managed-delivery.ts";
import { dependenciesReady, executionHead, executionProofCurrent, managedBinding, managedDispatchBrief, remoteTarget, workspaceOrderProblem } from "../managed-context.ts";
import {
  AGENT_HOLDS_SLOT, Command, PRESET_RANK, WORK_ORDER_TERMINAL, goalCandidateProblem, previewGoalRouting, runtimeDefaultModel, satisfied, taskInvestigation,
  type CommandOf, type CriterionRule, type ManagedStep, type PlanStep,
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
import { newExecutionPolicy, runtimeConfigurationHash, workflowAuthorizationProblem, workflowRuntime } from "./workflow-state.ts";
import { cancelWorkflow, workflowHandlers } from "./workflow.ts";

type H = Pick<HandlerMap, "goal.create" | "goal.control" | "work_order.review" | "work_order.control" | "work_order.dispatch" | "work_order.reassign">;

export function accessProblem(d: StateView, dotId: string, scope: GoalScope): string | null {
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

export function pinRemote(d: StateView, scope: GoalScope, expected?: string) {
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

// A successor is authorised against the original member vector, not a newer
// successful check that happens to occupy the same position after takeover.
function approvedDependencyProblem(d: StateView, target: ManagedOrder): string | null {
  const pending = [target];
  const seen = new Set<string>();
  for (const m of pending) {
    if (!dependenciesReady(d, m)) return "前置结果尚未验收或依据已失效";
    const prior = new Map((m.planApproval?.priorChecks ?? []).map(ref => [ref.workOrderId, ref]));
    for (const id of [...m.dependsOn, ...prior.keys()]) {
      const order = d.get("workOrders", id);
      const parent = order?.managed;
      const earlier = prior.get(id);
      if (!parent?.planApproval || parent.planApproval.planId !== target.planApproval?.planId ||
          parent.planApproval.revision !== parent.revision || parent.paused || parent.supersededBy ||
          parent.blockedBy || parent.changedHead || order?.status !== "completed" ||
          !parent.criteria.length || !parent.criteria.every(satisfied))
        return "前置交付已变更，请重新核对办理范围";
      if (earlier) {
        if (earlier.revision !== parent.revision || earlier.agentId !== parent.agentId ||
            earlier.index !== parent.planApproval.index || earlier.version !== parent.planApproval.version)
          return "已批准的前置结果不再对应原检查";
      } else {
        const pin = m.accepted?.dependencies.find(ref => ref.workOrderId === id);
        if (!pin || parent.planApproval.version !== m.planApproval?.version || parent.revision !== pin.revision ||
            parent.criteria.length !== pin.criterionIds.length || parent.criteria.some((c, i) => c.id !== pin.criterionIds[i]))
          return "前置交付已变更，请重新核对办理范围";
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const agent = parent.agentId ? d.get("agents", parent.agentId) : null;
      if (seen.size > 63 || !order || !agent || !parent.executionSessionId ||
          dispatchSession(d, order, parent) !== parent.executionSessionId ||
          (parent.recovery && !parent.recovery.confirmedAt) ||
          parent.criteria.some(c => !executionProofCurrent(d, id, agent, c)) ||
          d.find("agentTurns", { workOrderId: id }).some(unresolvedCost))
        return "前置交付的执行、费用或依据仍需核实";
      pending.push(parent);
    }
  }
  return null;
}

// Recheck the current grant at dequeue as well as on explicit dispatch.
export function managedAgentProblem(d: StateView, a: Agent, now: string): string | null {
  const mismatch = workspaceOrderProblem(d, a.workspaceId, a.workOrderId, a.dotId);
  if (mismatch) return mismatch;
  const wo = a.workOrderId ? d.get("workOrders", a.workOrderId) : null;
  const m = wo?.managed;
  if (!wo || !m) return null;
  if (m.recovery && !m.recovery.confirmedAt) return "上次执行结果待本人核实";
  const planProblem = approvedPlanAgentProblem(d, a, now);
  if (planProblem) return planProblem;
  if (m.planApproval && (m.dependsOn.length || m.planApproval.priorChecks?.length)) {
    const problem = approvedDependencyProblem(d, m);
    if (problem) return problem;
  }
  if (m.changedHead) return "工作区提交已变化，请重新核对任务";
  if (wo.plan.length) {
    const step = wo.plan.find(s => s.agentIds.includes(a.id));
    if (!step?.managed || step.status !== "in_progress" || (step.managed.kind === "review" && a.preset !== "read_only") ||
        !step.dependsOn.every(id => wo.plan.some(s => s.id === id && s.status === "done" && s.managed?.proof)))
      return "当前执行步骤或前置检查已失效";
    for (const prior of wo.plan) {
      if (prior.status !== "done") continue;
      const proof = prior.managed?.proof;
      const agent = prior.agentIds[0] && d.get("agents", prior.agentIds[0]);
      const rt = agent && (d.get("agentRuntimes", agent.runtimeId) ?? builtinRuntime(agent.runtimeId, now));
      if (!proof || proof.revision !== m.revision || !agent || !executionProofCurrent(d, wo.id, agent, proof))
        return "前置步骤的执行或检查依据已变化，请修订后重新核对";
      if (!rt || runtimeConfigurationHash(rt, d) !== proof.runtimeHash)
        return "前置执行器或账号已变化，请核对后修订";
    }
  }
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
  if (request.responseCapability === "message" && (request.turnId !== a.currentTurnId ||
      !a.sessionLoaded || a.status !== "running" || a.capabilities.turns.steering === "none"))
    return "原轮次无法接收回答，请修订任务后重新确认";
  if (!m.executionSessionId || dispatchSession(d, order, m) !== m.executionSessionId ||
      (m.recovery && !m.recovery.confirmedAt) || m.agentId !== a.id || m.paused || m.blockedBy || order.status !== "working") return "原执行授权已失效";
  return dependenciesReady(d, m) ? null : "前置交付尚未通过验收或验收依据已清除";
}

// Only the owner endpoints below may launch managed work. Do not allow an older
// tool, even one owned by the same Dot, to attach work or certify completion.
export function guardManagedCommand(d: Draft, cmd: Command): void {
  const { type, payload } = cmd.body;
  if (["goal.create", "goal.control", "work_order.review", "work_order.control", "work_order.dispatch", "work_order.reassign", "work_order.merge", "work_order.reconcile_cost"].includes(type)) return;
  const p = payload as Record<string, unknown>;
  const request = typeof p.requestId === "string" ? d.get("requests", p.requestId) : null;
  const workflowId = typeof p.workflowId === "string" ? p.workflowId :
    request?.kind === "workflow_approval" ? (request.data as { workflowId?: string } | null)?.workflowId : undefined;
  if (workflowId && d.get("workflows", workflowId)?.managedRevision &&
      ["workflow.advance", "workflow.cancel", "request.respond"].includes(type) &&
      (cmd.actor !== "user" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId)))
    reject("forbidden", "受管分工只能由本人在主控核对和推进");
  if (cmd.body.type === "branch.merge") {
    const source = cmd.body.payload;
    const target = source.targetBranch ?? d.get("projects", source.projectId)?.defaultBranch ?? "";
    if (protectedBranch(d, source.projectId, source.sourceBranch, target)) reject("forbidden", "受管工作区只能从任务详情单独批准合并");
  }
  if (typeof p.workOrderId === "string" && d.get("workOrders", p.workOrderId)?.managed &&
    !(cmd.actor === "user" && !d.viaClient && type === "work_order.set_budget")) {
    if (cmd.actor !== "runtime" || ["agent.spawn", "branch.merge", "workflow.propose", "work_order.cancel"].includes(type))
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
  if (type === "request.respond" && /^cmd:(?:bot|console):/.test(cmd.commandId) && payload.optionId === "approve" &&
      d.get("requests", payload.requestId)?.kind === "spawn_approval") {
    const originPermits = [...(order.managed.originPermits ?? []), cmd.commandId];
    if (originPermits.length > 2 || !d.permitCurrent(cmd.commandId, order.dotId)) reject("forbidden", "审批端已失效");
    d.update("workOrders", order.id, { managed: { ...order.managed, originPermits } });
  }
}

export function criteriaFor(titles: string[], revision: number, rules?: CriterionRule[]): ManagedOrder["criteria"] {
  if (new Set(titles).size !== titles.length) reject("bad_request", "验收项不能重复");
  if (rules && titles.length !== rules.length) reject("bad_request", "每项验收需对应一条规则");
  return titles.map((title, i) => ({ id: `r${revision}-c${i + 1}`, title, status: "pending", rule: rules?.[i] }));
}

export function executionPlan(steps: ManagedStep[] | undefined, scope: GoalScope): PlanStep[] {
  if (!steps?.length) return [];
  if (scope.kind === "materials" || (scope.kind === "project" && !scope.workspaceId))
    reject("bad_request", "执行步骤需要固定工作区或电脑");
  const plan: PlanStep[] = steps.map((s, i) => ({
    id: "s" + (i + 1), title: s.title, status: "pending", notes: null, agentIds: [],
    dependsOn: [...new Set(s.dependsOn)].map(j => "s" + (j + 1)), managed: { kind: s.kind },
  }));
  validatePlan(plan);
  for (const step of plan) {
    if (step.managed?.kind === "review" && (!step.dependsOn.length || scope.kind !== "project"))
      reject("bad_request", "独立审查需要固定工作区和前置产物");
  }
  return plan;
}

function requireHandover(d: Draft, dotId: string, coordinated: boolean) {
  // An independent registration doesn't take over a conversation or its material.
  // Reassignments always hand off existing work, even for a previously detached goal.
  if (legacyWork(d, dotId).some(row => coordinated || (row.kind !== "order" && row.kind !== "standalone")))
    reject("conflict", "负责人仍有普通会话工作待收尾，请在主控核对后再交办受管任务");
}

export function putGoalItem(d: Draft, item: CommandOf<"goal.create">["payload"]["items"][number], id: string,
  group: Pick<ManagedOrder, "goalId" | "goalTitle" | "members" | "coordination" | "previousGoal" | "goalBudgetUsd" | "strictBudget">,
  dependsOn: string[]) {
  const dot = must(d, "dots", item.dotId, "Dot");
  requireRole(d, dot, "specialist");
  const problem = accessProblem(d, dot.id, item.scope);
  if (problem) reject("forbidden", problem);
  if (!["idle", "running"].includes(dot.status) || dot.rotating || dot.compacting)
    reject("conflict", "负责人已暂停或会话尚未就绪，请重新核对");
  requireHandover(d, dot.id, !!group.coordination);
  const managed: ManagedOrder = {
    ...group, ...pinRemote(d, item.scope, item.expectedRemoteTarget), allowMerge: item.allowMerge,
    revision: 1, paused: false, history: [], scope: item.scope, dependsOn,
    criteria: criteriaFor(item.criteria, 1, item.criterionRules),
  };
  d.put("workOrders", newWorkOrderRecord({
    id, dotId: item.dotId, title: checkTitle(item.title, "任务单"), description: item.description,
    status: "working", plan: executionPlan(item.steps, item.scope), origin: "user", createdAt: d.now, updatedAt: d.now,
    managed, acceptanceCriteria: item.criteria.join("\n"), executionPolicy: newExecutionPolicy(d, item.dotId),
    budget: { costUsd: item.budgetUsd ?? null, warned: false, reached: false },
  }));
}

// A work order's owner and scope are immutable. Reassignment issues another ID.
// Resolve late stop requests against that exact ID inside the command transaction.
// Never follow a handover, expand the selected group, or refresh any other action.
function stopRevision(d: Draft, cmd: Command, id: string, revision: number) {
  if (cmd.actor !== "user" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId)) return revision;
  const m = d.get("workOrders", id)?.managed;
  if (!m || m.supersededBy || !m.members?.includes(id) || revision < 1 || revision >= m.revision) return revision;
  return m.revision;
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

function ready(d: Draft, wo: WorkOrder, m: ManagedOrder, reserveOnly = false) {
  if (m.recovery && !m.recovery.confirmedAt) reject("conflict", "请在主控核对未确认的原轮次");
  if (m.blockedBy) reject("invalid_state", m.blockedBy);
  if (m.paused || wo.status !== "working" || d.get("dots", wo.dotId)?.status === "paused") reject("invalid_state", "任务或负责人已暂停");
  if (!reserveOnly && !dependenciesReady(d, m)) reject("invalid_state", "前置交付尚未通过验收或验收依据已清除");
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
  if (!m.runtimeHash || m.runtimeHash !== runtimeConfigurationHash(workflowRuntime(d, a.runtimeId, d.now), d) ||
      m.originPermits?.some(key => !d.permitCurrent(key, wo.dotId)))
    reject("forbidden", "执行器账号、配置或批准来源已变化，请重新核对");
  const turn = d.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  if (turn?.finishLost) reject("invalid_state", "平台收尾未完成，请核对原工作区并修订任务");
  if (a.workOrderId !== wo.id || a.dotId !== wo.dotId || !turn || turn.workOrderId !== wo.id ||
      turn.status !== "completed" || turn.report?.status !== "done" ||
      turn.scope?.outOfScope.length || turn.checkpointError) reject("invalid_state", "当前执行尚无成功报告或存在越界、检查点异常");
  const proofHead = executionHead(a, turn);
  if (m.verifiedHead && wo.plan.some(s => s.status === "in_progress" && s.agentIds[0] === a.id) &&
      a.startCommit !== m.verifiedHead)
    reject("conflict", "无法核实本步骤的启动提交与上一步产物一致，请修订后重新核对");
  const proof = { turnId: turn.id, proofHead, checkpointCommit: turn.checkpointCommit ?? undefined };
  if (turn.checkRunId) {
    const check = d.get("checkRuns", turn.checkRunId);
    if (check?.kind !== "check" || check.status !== "passed" || check.turnId !== turn.id || check.agentId !== a.id || check.workspaceId !== a.workspaceId ||
        !check.completedAt || !check.results.length || check.results.some(r => r.status !== "passed"))
      reject("invalid_state", "本次平台检查未通过，不能以人工结论覆盖");
    if ((check.headCommit && check.headCommit !== proofHead) ||
        (a.workspaceId && d.get("workspaces", a.workspaceId)?.kind === "worktree" &&
          !turn.checkpointCommit && !turn.checkpointUnchangedHead) ||
        (m.scope.kind === "project" && d.get("projects", m.scope.projectId)?.isGitRepo && (!proofHead || !check.tree)))
      reject("conflict", "无法将检查树绑定到本轮工作区提交，请重新核对");
    return { ...proof, checkRunId: check.id, checkTree: check.tree ?? undefined };
  }
  return { ...proof, checkRunId: undefined, checkTree: undefined };
}

function verifyStep(d: Draft, wo: WorkOrder, m: ManagedOrder, step: PlanStep) {
  const old = step.managed?.proof;
  const agentId = step.agentIds[0];
  if (!agentId || !old || step.status !== "done") reject("invalid_state", "请先核对前置步骤和平台检查");
  const latest = verifyAttempt(d, wo, { ...m, agentId, runtimeHash: old.runtimeHash });
  if (!latest || old.revision !== m.revision || old.proofHead !== latest.proofHead ||
      latest.turnId !== old.turnId || latest.checkRunId !== old.checkRunId ||
      latest.checkpointCommit !== old.checkpointCommit || latest.checkTree !== old.checkTree)
    reject("conflict", "步骤对应的执行记录或平台检查已变化，需修订后复核");
}

function finalProof(d: Draft, wo: WorkOrder, m: ManagedOrder) {
  if (m.workflowTurnsUsed && wo.executionPolicy.strategy !== "workflow")
    reject("invalid_state", "原分工占用过专用次数，请单独申请本版分工后验收");
  for (const step of wo.plan) verifyStep(d, wo, m, step);
  if (wo.executionPolicy.strategy === "workflow") {
    const workflow = must(d, "workflows", wo.executionPolicy.workflowId ?? "", "工作流");
    if (workflow.state !== "completed" || workflow.workOrderId !== wo.id ||
        workflow.operations.length !== 3 || workflow.operations.at(-1)?.agentId !== m.agentId ||
        workflowAuthorizationProblem(d, workflow, d.now))
      reject("invalid_state", "请先完成本版已批准的设计、实现和验证，再逐项核对");
  }
  const artifact = wo.plan.find(s => m.artifactAgentId && s.agentIds[0] === m.artifactAgentId);
  return verifyAttempt(d, wo, m.artifactAgentId ? {
    ...m, agentId: m.artifactAgentId, runtimeHash: artifact?.managed?.proof?.runtimeHash ?? m.runtimeHash,
  } : m);
}

function requireNamedCheck(d: Draft, m: ManagedOrder, proof: ReturnType<typeof finalProof>, name?: string) {
  if (name) {
    const run = proof?.checkRunId && d.get("checkRuns", proof.checkRunId);
    const matches = run ? run.results.filter(r => r.name === name) : [];
    const hit = matches.length === 1 && matches[0];
    const config = hit && hit.commandConfigId && d.get("commandConfigs", hit.commandConfigId);
    if (!hit || hit.exitCode !== 0 || !config || config.kind !== "check" || config.status !== "approved" ||
        m.scope.kind !== "project" || config.projectId !== m.scope.projectId ||
        config.commandLine !== hit.commandLine || config.name !== name || !proof?.checkTree)
      reject("invalid_state", "缺少当前文件树上与该验收项匹配且仍获准的平台检查 · " + name);
  }
}

export const goalHandlers: H = {
  "goal.create"(d, cmd) {
    const { items, title, routing, followUp } = cmd.body.payload;
    let previousGoal: ManagedOrder["previousGoal"];
    if (followUp) {
      if (cmd.actor !== "user" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId))
        reject("forbidden", "仅本人主控可关联已结束目标");
      const first = followUp.revisions[0]!;
      const members = d.get("workOrders", first.workOrderId)?.managed?.members;
      if (!members?.length || members.length !== followUp.revisions.length || members.some(id => {
        const order = d.get("workOrders", id);
        const m = order?.managed;
        return !order || !m || !WORK_ORDER_TERMINAL.includes(order.status) || m.supersededBy ||
          m.goalId !== followUp.goalId || JSON.stringify(m.members) !== JSON.stringify(members) ||
          !followUp.revisions.some(r => r.workOrderId === id && r.revision === m.revision);
      })) reject("conflict", "请核对原目标是否全部结束和版本是否一致");
      previousGoal = { goalId: followUp.goalId, workOrderId: members[0]! };
    }
    if (routing) {
      if (cmd.actor !== "user" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId))
        reject("forbidden", "离线选人预演仅供本人在主控核对");
      const scope = items[0]?.scope;
      const project = scope?.kind === "project" && d.get("projects", scope.projectId);
      const workspace = scope?.kind === "project" && scope.workspaceId && d.get("workspaces", scope.workspaceId);
      const current = previewGoalRouting({
        dots: d.find("dots", {}), projects: project ? [project] : [],
        workspaces: workspace ? [workspace] : [], runtimes: d.find("agentRuntimes", {}),
        codexDefaultModel: d.settings().codex.defaultModel,
      }, cmd.body.payload, { enabled: true, intent: "read_only", source: "owner" });
      if (current.routing?.fingerprint !== routing.fingerprint)
        reject("conflict", "只读预演不再适用，负责人、范围或执行资格已变化，请重新核对");
    }
    const coordination = creationCoordination(d, cmd.body.payload, cmd);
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
      putGoalItem(d, item, workOrderIds[i]!, {
        goalId, goalTitle, members: workOrderIds, coordination, ...(previousGoal && { previousGoal }),
        goalBudgetUsd: cmd.body.payload.budgetUsd, strictBudget: cmd.body.payload.strictBudget,
      }, [...new Set(item.dependsOn)].map(j => workOrderIds[j]!));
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
    // The local owner UI retains its existing recovery and partial-resume path.
    // Remote confirmations cover exactly the displayed whole goal, atomically.
    if (/^cmd:(bot|console):/.test(cmd.commandId)) {
      if (cmd.actor !== "user" || d.viaClient || new Set(ids).size !== ids.length)
        reject("forbidden", "整目标控制须由获准的本人端确认");
      const current = d.find("workOrders", { "managed.goalId": goalId }).filter(o => !o.managed?.supersededBy);
      if (current.length !== ids.length || current.some(o => !ids.includes(o.id)))
        reject("conflict", "目标成员已变化，请重新核对");
      for (const order of current) {
        const m = order.managed!;
        if (!m.members || m.members.length !== ids.length || m.members.some((key, i) => key !== ids[i]) ||
            m.dependsOn.some(key => !ids.includes(key)) || m.revision !== revisionById.get(order.id))
          reject("conflict", "目标成员、依赖或版本已变化，请重新核对");
        if (action === "resume" && !WORK_ORDER_TERMINAL.includes(order.status) &&
            (m.blockedBy || m.changedHead || m.recovery && !m.recovery.confirmedAt ||
              m.dependsOn.some(key => ["failed", "rejected", "canceled"].includes(current.find(o => o.id === key)!.status))))
          reject("conflict", "目标中存在不可恢复的成员，请在主控核对");
      }
    }
    const changed = [];
    for (const workOrderId of ids) {
      const wo = must(d, "workOrders", workOrderId, "任务单");
      const m = wo.managed;
      const requested = revisionById.get(workOrderId);
      if (!m || m.supersededBy || m.goalId !== goalId || requested === undefined ||
          m.revision !== (action === "pause" ? stopRevision(d, cmd, workOrderId, requested) : requested))
        reject("conflict", "任务版本已改变，请刷新");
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
    if (m.recovery && !m.recovery.confirmedAt) reject("conflict", "改派前请先核对原轮次");
    const prior = wo.executionPolicy.workflowId ? must(d, "workflows", wo.executionPolicy.workflowId, "原分工") : null;
    const workflowTurnsUsed = m.workflowTurnsUsed ?? (prior?.operations.length || undefined);
    if (workflowTurnsUsed) {
      const ws = item.scope.kind === "project" && item.scope.workspaceId ? d.get("workspaces", item.scope.workspaceId) : null;
      if (item.steps?.length || !ws || ws.kind !== "worktree" || ws.machineId !== null)
        reject("conflict", "已执行的分工改派后仍需专用审批，请选择本机独立工作树并留空通用步骤");
    }
    if (!m.paused || !m.members?.includes(wo.id) || m.supersededBy) reject("conflict", "请先暂停当前任务并等待停止");
    requireSettled(d, wo);
    if (wo.dotId === item.dotId) reject("bad_request", "同一负责人请使用修订");
    const dot = must(d, "dots", item.dotId, "Dot");
    requireRole(d, dot, "specialist");
    const problem = accessProblem(d, dot.id, item.scope) ??
      goalCandidateProblem(dot, item.scope, d.find("agentRuntimes", {}), "manual");
    if (problem) reject("forbidden", problem);
    requireHandover(d, dot.id, true);
    const id = d.newId("workOrder");
    const replace = (prior: string) => prior === wo.id ? id : prior;
    const members = m.members.map(replace);
    // A direct owner who hands off their last item no longer coordinates the
    // plan. Preserve both the original conversation and any chief handoff.
    const coordination = m.coordination?.coordinatorId === wo.dotId &&
      !m.members.some(key => key !== wo.id && d.get("workOrders", key)?.dotId === wo.dotId)
      ? { ...m.coordination, coordinatorId: dot.id } : m.coordination;
    const siblings = m.members.filter(key => key !== wo.id).map(key => {
      const order = must(d, "workOrders", key, "关联任务单");
      if (!order.managed || order.managed.goalId !== m.goalId || order.managed.supersededBy)
        reject("conflict", "目标的交付项已变化");
      return order;
    });
    // Invalidate the complete dependent chain. A new ID or revision for B also
    // invalidates C's prior approval, even when C does not directly name A.
    const affectedIds = new Set([wo.id]);
    for (let changed = true; changed;) {
      changed = false;
      for (const other of siblings) if (!affectedIds.has(other.id) &&
          other.managed!.dependsOn.some(key => affectedIds.has(key))) {
        affectedIds.add(other.id);
        changed = true;
      }
    }
    // An agent ID may be only a reservation. Accept it only with affirmative
    // evidence that neither a turn nor an external attempt has ever started.
    // Pausing such a reservation archives it, so status alone cannot prove this.
    for (const other of siblings.filter(order => affectedIds.has(order.id))) {
      const prev = other.managed!;
      const agents = d.find("agents", { workOrderId: other.id });
      if (WORK_ORDER_TERMINAL.includes(other.status) || prev.criteria.some(c => c.status !== "pending") ||
          prev.recovery || prev.artifactAgentId || prev.verifiedHead || prev.changedHead ||
          prev.workflowTurnsUsed || other.executionPolicy.workflowId ||
          (prev.agentId && !agents.some(a => a.id === prev.agentId)) ||
          other.plan.some(step => step.status === "done" || step.managed?.proof) ||
          d.count("agentTurns", { workOrderId: other.id }) || agents.some(a =>
            a.dotId !== other.dotId || !["queued", "stopped", "archived"].includes(a.status) ||
            a.generation !== 0 || a.turnCount !== 0 || a.currentTurnId || a.briefSent ||
            a.sessionLoaded || a.nativeThreadId || a.nativeThreadPending || a.hostEnvironment ||
            a.finishing || a.stopping || d.count("agentTurns", { agentId: a.id }) ||
            d.count("processes", { agentId: a.id }) || d.count("checkRuns", { agentId: a.id }) ||
            d.effects({ queueKey: "agent:" + a.id,
              status: ["pending", "running", "succeeded", "failed", "cancelled"] }).some(effect =>
              effect.attemptCount !== 0 || !["pending", "cancelled"].includes(effect.status) ||
              effect.body.type === "checkpoint.commit" || effect.body.type === "agent.environment.clean")))
        reject("conflict", "依赖方已经开始执行或无法证明尚未发出，请先核对原轮次");
    }
    for (const sibling of m.members) {
      if (sibling === wo.id) continue;
      const other = must(d, "workOrders", sibling, "关联任务单");
      const prev = other.managed;
      if (!prev || prev.goalId !== m.goalId || prev.supersededBy) reject("conflict", "目标的交付项已变化");
      const affected = affectedIds.has(sibling);
      if (affected) archiveWorkOrderAgents(d, sibling, { reason: "前置项改派，旧排队授权已撤销", silentImmediateStop: true });
      d.update("workOrders", sibling, { updatedAt: d.now,
        ...(affected && { acceptedAt: null, plan: other.plan.map(step => ({ ...step,
          status: "pending" as const, agentIds: [], notes: null,
          managed: step.managed ? { kind: step.managed.kind } : undefined })) }),
        managed: { ...prev, members, coordination,
        ...(affected && { accepted: undefined, inputs: [], agentId: undefined, runtimeHash: undefined,
          executionSessionId: undefined, originPermits: undefined, planApproval: undefined,
          repair: prev.repair?.state === "used" ? prev.repair : undefined,
          history: rememberVersion(other, prev, d.now, "前置项改派，撤销未发出的旧批准与排队") }),
        criteria: affected ? criteriaFor(prev.criteria.map(c => c.title), prev.revision + 1, prev.criteria.map(c => c.rule ?? {})) : prev.criteria,
        revision: affected ? prev.revision + 1 : prev.revision, dependsOn: prev.dependsOn.map(replace) } });
    }
    d.update("workOrders", wo.id, { status: "canceled", canceledBy: "user", closedAt: d.now, updatedAt: d.now,
      managed: { ...m, supersededBy: id, ...(m.inputs?.length && {
        history: rememberVersion(wo, m, d.now, "改派后停止共享"), inputs: [],
      }) }, result: "用户改派，原单已停止" });
    // Never copy old messages, role memory, reports, budget, evidence or drafts across owners.
    d.put("workOrders", newWorkOrderRecord({
      id, dotId: dot.id, title: checkTitle(item.title, "任务单"), description: item.description,
      status: "working", plan: executionPlan(item.steps, item.scope), origin: "user", createdAt: d.now, updatedAt: d.now,
      managed: { ...pinRemote(d, item.scope, item.expectedRemoteTarget), goalBudgetUsd: m.goalBudgetUsd, strictBudget: m.strictBudget, allowMerge: item.allowMerge,
        goalId: m.goalId, goalTitle: m.goalTitle, previousGoal: m.previousGoal, members, replaces: wo.id, revision: 1, coordination, workflowTurnsUsed, repairUsed: m.repairUsed,
        paused: false, history: [], scope: item.scope, criteria: criteriaFor(item.criteria, 1, item.criterionRules), dependsOn: m.dependsOn },
      acceptanceCriteria: item.criteria.join("\n"), executionPolicy: newExecutionPolicy(d, dot.id),
      budget: { costUsd: item.budgetUsd ?? null, warned: false, reached: false },
    }));
    d.result = { goalId: m.goalId, workOrderId: id };
  },

  "work_order.review"(d, cmd) {
    const p = cmd.body.payload;
    const { wo, m } = active(d, p.workOrderId, p.revision);
    if (wo.executionPolicy.strategy === "workflow" && (d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId)))
      reject("forbidden", "请在主控核对专用分工的原登录和验收依据");
    ready(d, wo, m);
    requireSettled(d, wo);
    const criterion = m.criteria.find(c => c.id === p.criterionId);
    if (!criterion) reject("bad_request", "验收项不存在");
    if (criterion.status !== "pending") reject("conflict", "已记录验收，请先修订再重新验收");
    if (p.status === "na" && !criterion.rule?.applicableWhen) reject("forbidden", "必需项不能跳过，请修订要求并保留旧版记录");
    const checkName = p.status === "passed" ? criterion.rule?.checkName : undefined;
    const proof = p.status === "passed" || p.status === "na" ? finalProof(d, wo, m) : undefined;
    requireNamedCheck(d, m, proof, checkName);
    const criteria = m.criteria.map(c => c.id !== p.criterionId ? c : {
      ...c, ...proof, status: p.status, source: checkName ? "check" as const : "owner" as const, evidence: p.evidence, reviewedAt: d.now,
    });
    const done = criteria.every(satisfied);
    if (done) for (const c of criteria) {
      if (c.id === p.criterionId) continue;
      if (c.status === "passed") requireNamedCheck(d, m, proof, c.rule?.checkName);
      if (proof?.turnId !== c.turnId || proof?.checkRunId !== c.checkRunId ||
          proof?.proofHead !== c.proofHead || proof?.checkpointCommit !== c.checkpointCommit || proof?.checkTree !== c.checkTree)
        reject("conflict", "此前验收的依据已变化，请修订后重新核对");
    }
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
    if (p.action === "clear_evidence" || p.action === "expire_evidence") return controlSourceEvidence(d, cmd, p);
    if (p.action === "approve_summary" || p.action === "revoke_summary") return controlDeliverySummary(d, cmd, p);
    if (p.action === "cancel") return cancelAtRevision(d, cmd, p);
    if (p.action === "cancel_merge") {
      const order = must(d, "workOrders", p.workOrderId, "任务单");
      if (d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId) || order.managed?.revision !== p.revision ||
          !revokeMerges(d, order.id, p.mergeId)) reject("conflict", "合并已结束或任务版本已变化");
      d.result = { mergeId: p.mergeId, revoked: true };
      return;
    }
    if (p.action === "revoke") return revokeInput(d, p);
    if (p.action === "record_recovery_wait") {
      const wo = must(d, "workOrders", p.workOrderId, "任务单");
      const m = wo.managed;
      const a = m?.agentId && d.get("agents", m.agentId);
      if (cmd.actor !== "runtime" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId) ||
          !m || m.revision !== p.revision || !a || a.currentTurnId !== p.turnId ||
          wo.status !== "working" || m.paused || m.recovery && !m.recovery.confirmedAt ||
          !d.effects({ effectId: p.effectId, status: ["running"] }).some(e =>
            "agentId" in e.body.payload && e.body.payload.agentId === a.id &&
            ("turnId" in e.body.payload ? e.body.payload.turnId === p.turnId :
              e.body.type === "agent.ensure_session" && e.body.payload.turn?.turnId === p.turnId)))
        reject("conflict", "原受管尝试已停止或改变，不能继续等待");
      if (p.wait && (p.wait.turnId !== p.turnId || p.wait.effectId !== p.effectId ||
          p.wait.nextAttemptAt < d.now || p.wait.nextAttemptAt > p.wait.expiresAt ||
          Date.parse(p.wait.expiresAt) - Date.parse(d.now) > 60_000))
        reject("bad_request", "等待时间超出本次有界尝试");
      d.update("workOrders", wo.id, { managed: { ...m, retryWait: p.wait ?? undefined }, updatedAt: d.now });
      return;
    }
    const requested = p.action === "pause" ? stopRevision(d, cmd, p.workOrderId, p.revision) : p.revision;
    const { wo, m } = active(d, p.workOrderId, requested, p.action === "pause" || p.action === "confirm_recovery");
    if (p.action === "revise" && p.expectedSourceFingerprint &&
        p.expectedSourceFingerprint !== stepSourceFingerprint(d, wo))
      reject("conflict", "建议依据在本版本内已变化，请重新核对来源和草案");
    if (p.action === "revise" && p.expectedInvestigationFingerprint) {
      if (cmd.actor !== "user" || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId))
        reject("forbidden", "调查接续草案只能由本人在本机核对并修订");
      if (p.expectedInvestigationFingerprint !== taskInvestigation(wo, summarySourceEvidence(d, wo))?.sourceFingerprint)
        reject("conflict", "调查依据、费用或执行策略已变化，请重新核对新事实与草案");
      const problem = investigationRevisionProblem(wo, summarySourceEvidence(d, wo), p);
      if (problem) reject("conflict", problem);
    }
    if (p.action === "confirm_recovery") {
      const turn = must(d, "agentTurns", p.turnId, "原轮次");
      const recovery = m.recovery;
      if (d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId) || !recovery || recovery.confirmedAt ||
          recovery.turnId !== turn.id || recovery.effectId !== p.effectId || turn.agentId !== m.agentId ||
          turn.workOrderId !== wo.id ||
          (turn.spend?.seq ?? null) !== p.expectedSeq || !p.checked)
        reject("conflict", "请在主控核对原轮次和最新账单后再确认");
      const conclusion = p.conclusion;
      if (!conclusion && (recovery.generation !== undefined || recovery.conclusion || turn.recoveryNative?.conflict))
        reject("conflict", "请逐类选择核实结论；待核实或冲突不能以旧确认关闭");
      if (conclusion) {
        const problem = recoveryEvidenceProblem(turn, recovery, conclusion,
          d.get("agents", turn.agentId)?.preset !== "read_only");
        if (problem) reject("conflict", problem);
        if (conclusion.outcome === "unknown") {
          if (!conclusion.nextCheckAt || conclusion.nextCheckAt <= d.now)
            reject("bad_request", "下次核实时间必须在将来");
          d.update("workOrders", wo.id, { managed: { ...m, recovery: { ...recovery, conclusion, reviewedAt: d.now } }, updatedAt: d.now });
          d.result = { workOrderId: wo.id, turnId: turn.id, confirmed: false };
          return;
        }
      }
      // Legacy callers retain all original cost, process and checkpoint gates.
      if (turn.status === "running" || unresolvedCost(turn)) reject("conflict", "原轮次或费用尚未收尾");
      requireSettled(d, wo);
      if (d.effects({ effectId: recovery.effectId, status: ["pending", "running"] }).length ||
          d.count("processes", { agentId: turn.agentId, status: "running" }) ||
          d.effects({ queueKey: "agent:" + turn.agentId, status: ["pending", "running"], type: ["checkpoint.commit"] }).length)
        reject("conflict", "原执行器或检查点尚未收尾");
      d.update("workOrders", wo.id, { managed: { ...m, recovery: { ...recovery, ...(conclusion && { conclusion }), reviewedAt: d.now, confirmedAt: d.now } }, updatedAt: d.now });
      d.result = { workOrderId: wo.id, turnId: turn.id, confirmed: true };
      return;
    }
    if (m.recovery && !m.recovery.confirmedAt && p.action !== "pause")
      reject("conflict", "原执行结果待核实，请在主控先核对原轮次");
    if (p.action === "workflow") {
      ready(d, wo, m);
      requireSettled(d, wo);
      if (p.priorWorkflowTurns !== m.workflowTurnsUsed)
        reject("conflict", "请核对原分工已占用的次数后，明确申请本版追加额度");
      if (d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId) || wo.plan.length || m.agentId ||
          wo.executionPolicy.workflowId || wo.executionPolicy.strategy !== "undecided" ||
          m.scope.kind !== "project" || !m.scope.workspaceId || m.criteria.some(c => c.status !== "pending"))
        reject("forbidden", "仅限主控上尚未派发、未绑定步骤的本机工作树任务");
      const budget = goalBudgetProblem(d, wo, p.reserveUsd);
      if (budget || wo.budget.reached) reject("limit_exceeded", budget ?? "本单预算已用完");
      const accepted = acceptance(d, wo, m, "dispatch");
      const executionSessionId = dispatchSession(d, wo, m);
      const rationale = wo.description + "\n\n逐项验收要求\n" + wo.acceptanceCriteria;
      if (rationale.length > 4000) reject("bad_request", "工作流要求与验收清单合计超过 4000 字，请先精简");
      if (!executionSessionId) reject("forbidden", "无法核对该任务的执行授权");
      d.update("workOrders", wo.id, { managed: { ...m, accepted, executionSessionId, workflowReserveUsd: p.reserveUsd },
        acceptedAt: accepted.at, updatedAt: d.now });
      return workflowHandlers["workflow.propose"](d, { ...cmd, body: { type: "workflow.propose", payload: {
        workOrderId: wo.id, dotId: wo.dotId, workspaceId: m.scope.workspaceId, dedupeKey: d.newId("workflow"),
        plan: { title: wo.title, rationale, changeScope: [], baseCommit: null,
          design: { runtimeId: p.runtimeId, model: p.designModel, preset: "read_only", network: false },
          implementation: { runtimeId: p.runtimeId, model: p.implementationModel, preset: "workspace_write", network: false },
          limits: { maxConsultations: 0, maxDesignTurns: 1, maxImplementationTurns: 2, budgetUsd: null } },
      } } });
    }
    if (p.action === "confirm_step") {
      ready(d, wo, m);
      requireSettled(d, wo);
      const step = wo.plan.find(s => s.id === p.stepId);
      const turn = must(d, "agentTurns", p.turnId, "步骤执行轮次");
      if (!step?.managed || step.status !== "in_progress" || !m.agentId || !m.runtimeHash ||
          step.agentIds[0] !== m.agentId || turn.agentId !== m.agentId || turn.workOrderId !== wo.id)
        reject("conflict", "步骤或本轮执行已改变，请刷新");
      if (!p.failure) for (const prior of wo.plan) if (prior.status === "done") verifyStep(d, wo, m, prior);
      const result = p.failure ? undefined : verifyAttempt(d, wo, m);
      if (!p.failure && result?.turnId !== turn.id) reject("conflict", "核对的轮次已过期");
      const writer = d.get("agents", m.agentId)?.preset === "workspace_write";
      const proof = result && { ...result, writer, revision: m.revision, runtimeHash: m.runtimeHash, verifiedAt: d.now };
      const plan = wo.plan.map((s): PlanStep => s.id !== p.stepId ? s : {
        ...s, status: proof ? "done" : "blocked", notes: p.failure ?? null,
        managed: { kind: step.managed!.kind, proof },
      });
      d.update("workOrders", wo.id, { plan, updatedAt: d.now,
        ...(proof && { managed: { ...m, verifiedHead: proof.proofHead ?? m.verifiedHead,
          ...(writer && { artifactAgentId: m.agentId }) } }) });
      archiveWorkOrderAgents(d, wo.id, { reason: "已核对执行步骤", silentImmediateStop: true });
      d.result = { stepId: p.stepId, passed: !!proof };
      return;
    }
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
    if (next.repair?.state !== "used") delete next.repair;
    const workflow = wo.executionPolicy.workflowId && d.get("workflows", wo.executionPolicy.workflowId);
    if (p.action === "revise" && p.reuseWorkflowId) {
      if (!workflow || workflow.id !== p.reuseWorkflowId || workflow.state !== "completed" || p.retireWorkflowId ||
          p.description !== wo.description || p.steps?.length || wo.plan.length || m.history.length >= 50 ||
          !m.accepted || !m.agentId || !m.artifactAgentId || d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId))
        reject("conflict", "只能在主控核对同一目标已完成的分工并修订验收清单");
      ready(d, wo, m);
      requireSettled(d, wo);
      acceptance(d, wo, m, "review");
      const proof = finalProof(d, wo, m);
      const verified = workflow.operations.at(-1);
      if (!proof?.proofHead || !verified?.artifactId || d.get("workflowArtifacts", verified.artifactId)?.baseCommit !== proof.proofHead ||
          workflow.operations[1]?.turnId !== proof.turnId)
        reject("invalid_state", "原分工产物待核实，不能沿用");
      const rules = p.criterionRules ?? p.criteria.map(title => m.criteria.find(c => c.title === title)?.rule ?? {});
      const removed = m.criteria.filter(c => !p.criteria.includes(c.title)).map(c => c.title);
      const reason = "仅修订验收清单，沿用原分工产物，逐项重验" + (removed.length ? " · 已移出 " + removed.join("、") : "");
      next = { ...next, reuseWorkflowId: workflow.id, criteria: criteriaFor(p.criteria, revision, rules),
        history: rememberVersion(wo, m, d.now, reason), accepted: { ...m.accepted, revision, at: d.now, via: "review" } };
      d.update("workOrders", wo.id, { managed: next, acceptedAt: d.now, updatedAt: d.now, acceptanceCriteria: p.criteria.join("\n") });
      const executionSessionId = dispatchSession(d, wo, next);
      if (!executionSessionId) reject("forbidden", "原分工授权待核实，无法沿用");
      d.update("workOrders", wo.id, { managed: { ...next, executionSessionId } });
      d.result = { workOrderId: wo.id, revision, reusedWorkflowId: workflow.id };
      return;
    }
    if (p.action === "revise" && ((p.retireWorkflowId && (!workflow || p.retireWorkflowId !== workflow.id)) ||
        (workflow && workflow.operations.length && p.retireWorkflowId !== workflow.id)))
      reject("conflict", "请明确核对即将停止使用的分工，原操作次数和费用将保留");
    if (workflow && (p.action === "pause" || p.action === "revise")) {
      if (workflow.operations.length) next.workflowTurnsUsed ??= workflow.operations.length;
      if (!["completed", "cancelled"].includes(workflow.state)) cancelWorkflow(d, workflow, "任务暂停或修订，原分工已停止");
    }
    if (p.action === "revise") {
      if (next.workflowTurnsUsed && p.steps?.length) reject("conflict", "需重新申请双模型分工，不能改为通用步骤");
      requireSettled(d, wo);
      if (m.history.length >= 50) reject("invalid_state", "修订过多，请新建任务");
      archiveWorkOrderAgents(d, wo.id, { reason: "已修订任务", silentImmediateStop: true });
      const rules = p.criterionRules ?? p.criteria.map(title => m.criteria.find(c => c.title === title)?.rule ?? {});
      const removed = m.criteria.filter(c => c.status === "pending" && !p.criteria.includes(c.title));
      const reason = removed.length ? "要求修订，以下原要求未检查且已移出本版 · " + removed.map(c => c.title).join("、") : "要求修订";
      next = { ...next, criteria: criteriaFor(p.criteria, revision, rules), history: rememberVersion(wo, m, d.now, reason) };
      delete next.accepted;
      delete next.inputs;
      delete next.blockedBy;
      delete next.changedHead;
      delete next.verifiedHead;
      delete next.agentId;
      delete next.artifactAgentId;
      delete next.workflowReserveUsd;
      delete next.reuseWorkflowId;
      delete next.runtimeHash;
      delete next.executionSessionId;
      delete next.originPermits;
      delete next.planApproval;
    } else {
      const paused = p.action === "pause";
      if (!paused && m.blockedBy) reject("invalid_state", m.blockedBy);
      if (!m.agentId && m.criteria.every(c => c.status === "pending")) {
        delete next.accepted;
        next.criteria = criteriaFor(m.criteria.map(c => c.title), revision, m.criteria.map(c => c.rule ?? {}));
      }
      if (m.paused === paused) reject("conflict", "任务状态已改变");
      if (paused) archiveWorkOrderAgents(d, wo.id, { reason: "用户暂停受管任务", silentImmediateStop: true });
      else requireSettled(d, wo);
      next.paused = paused;
    }
    d.update("workOrders", wo.id, { managed: next, updatedAt: d.now, acceptedAt: next.accepted?.at ?? null,
      ...(p.action === "revise" ? { description: p.description, acceptanceCriteria: p.criteria.join("\n"), progress: null, result: null,
        plan: executionPlan(p.steps, m.scope), ...(workflow && { executionPolicy: newExecutionPolicy(d, wo.dotId) }) } : {}),
    });
    d.result = { workOrderId: wo.id, revision, paused: next.paused };
  },

  "work_order.dispatch"(d, cmd) {
    const p = cmd.body.payload;
    const { wo, m } = active(d, p.workOrderId, p.revision);
    // In the original approval transaction only, reserve a queued slot for an
    // explicitly approved successor. The scheduler and native call still require
    // the exact predecessor revisions and their current evidence.
    const pin = m.planApproval;
    const reserveOnly = !!pin && !m.accepted && !m.agentId && !!m.dependsOn.length &&
      cmd.actor === "user" && !d.viaClient && cmd.commandId.startsWith("cmd:plan:" + pin.planId + ":") &&
      m.dependsOn.every(id => {
        const parent = d.get("workOrders", id)?.managed;
        return parent?.goalId === m.goalId && parent.planApproval?.planId === pin.planId &&
          parent.planApproval.version === pin.version && !!parent.agentId;
      });
    ready(d, wo, m, reserveOnly);
    requireSettled(d, wo);
    const step = wo.plan.find(s => s.id === p.stepId);
    if (wo.executionPolicy.strategy === "workflow" || m.workflowTurnsUsed) reject("forbidden", "本单已绑定工作流，不能改用通用派发");
    if (wo.plan.length || p.stepId) {
      if (!step?.managed || step.status !== "pending" || wo.plan.some(s => s.status === "in_progress") || m.changedHead)
        reject("conflict", "请先核对当前步骤，再选择未派发的步骤");
      if (!step.dependsOn.every(id => wo.plan.some(s => s.id === id && s.status === "done")))
        reject("invalid_state", "请先核对前置步骤和平台检查");
      for (const prior of wo.plan) if (prior.status === "done") verifyStep(d, wo, m, prior);
      if (step.managed.kind === "review" && p.preset !== "read_only") reject("forbidden", "独立审查只能使用只读权限");
      if (p.preset !== "read_only" && wo.plan.some(s => s.managed?.kind === "review" && s.status === "done"))
        reject("forbidden", "审查后写入将使审查失效，请修订后再执行");
    } else if (m.agentId) reject("conflict", "本版已派发，请先修订");
    if (m.criteria.some(c => c.status !== "pending" && !(step && c.status === "failed" && c.source === "check")))
      reject("conflict", "本版已验收，请先修订");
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
    const executionSessionId = dispatchSession(d, wo, m);
    if (!executionSessionId) reject("forbidden", "无法验证当前机器身份或资源绑定");
    const originPermits = /^cmd:(bot|console):/.test(cmd.commandId) ? [cmd.commandId] : undefined;
    // 私聊和私网已在提交事务时校验原卡对应的执行器与设置。电脑任务、关闭分工的项目
    // 不经过单模型策略的默认值解析，也要把同一模型写进 Agent。
    let expectedDefault = p.runtimeVersion?.defaultModel;
    if (expectedDefault !== undefined || (originPermits && p.model === undefined)) {
      const rt = workflowRuntime(d, p.runtimeId, d.now);
      const current = runtimeDefaultModel(rt, d.settings().codex.defaultModel);
      if (p.model !== undefined || (expectedDefault !== undefined && current !== expectedDefault))
        reject("conflict", "默认模型已变化或与指定模型冲突，请重新核对");
      // 旧入口未指定模型且没有配置默认值时，保留原有驱动选择和就绪检查。
      if (expectedDefault === undefined && current !== null) expectedDefault = current;
    }
    const start = Command.parse({ ...cmd, body: { type: "agent.spawn", payload: {
      dotId: wo.dotId, workOrderId: wo.id, target, title: wo.title, preset: p.preset, runtimeId: p.runtimeId,
      model: p.model ?? expectedDefault ?? null, network: false, brief: managedDispatchBrief(wo, step),
    } } });
    if (start.body.type !== "agent.spawn") throw new Error("invalid dispatch");
    if (p.requireApproval && (d.viaClient || /^cmd:(?:bot|console):/.test(cmd.commandId) ||
        m.scope.kind !== "project" || !m.scope.workspaceId ||
        (machineId != null && (!m.remoteTarget || m.remoteTarget !== remoteTarget(d, m.scope))) ||
        !["read_only", "workspace_write"].includes(p.preset) || p.repair ||
        !wo.budget.costUsd || wo.budget.costUsd > 10000 || m.strictBudget)) {
      reject("forbidden", "待办派发仅限有单项预算、固定工作区及已核对执行身份的项目原申请，不接受返工授权");
    }
    d.requireOwnerApproval = !!p.requireApproval;
    agentHandlers["agent.spawn"](d, { ...start, body: start.body });
    d.requireOwnerApproval = false;
    const a = d.find("agents", { workOrderId: wo.id }).find(candidate => candidate.status === "queued");
    if (!a || a.runtimeId !== p.runtimeId || a.preset !== p.preset || a.effectiveNetwork || a.network)
      reject("forbidden", "执行器实际权限、网络或身份与本次授权不符");
    if (p.reserveUsd) d.update("agents", a.id, { managedReserveUsd: p.reserveUsd });
    const rt = workflowRuntime(d, a.runtimeId, d.now);
    if (expectedDefault !== undefined && (rt.status.state !== "ready" || a.model !== expectedDefault))
      reject("conflict", "执行器或默认模型不再可用，请重新核对");
    if (p.model && (rt.status.state !== "ready" || !rt.status.models.includes(p.model) || a.model !== p.model))
      reject("invalid_state", "未核实指定模型当前可用，不会改用其他模型");
    if (p.runtimeVersion && (rt.accountId !== p.runtimeVersion.accountId || rt.updatedAt !== p.runtimeVersion.updatedAt))
      reject("conflict", "执行器或账号已变化，请重新确认");
    const runtimeHash = runtimeConfigurationHash(rt, d);
    if (originPermits && !d.permitCurrent(cmd.commandId, wo.dotId)) reject("forbidden", "远程操作端授权已失效");
    const repair = p.repair ? authorizeRepair(d, wo, m, a, p.repair, cmd.commandId) : m.repair;
    const plan = wo.plan.map((s): PlanStep => s === step ? { ...s, status: "in_progress", agentIds: [a.id] } : s);
    d.update("workOrders", wo.id, { plan, managed: { ...m, repair, accepted, agentId: a.id, runtimeHash, executionSessionId, originPermits }, acceptedAt: accepted.at, updatedAt: d.now });
  },
};
