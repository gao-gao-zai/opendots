// SPDX-License-Identifier: GPL-3.0-or-later
import { accountIdFor, CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, effectiveNetwork, enforcement, stageBinding, supportedLevels, WORK_ORDER_TERMINAL,
  type Agent, type AgentPreset, type AgentRuntime, type AgentTurn, type EffectBody, type Workflow, type WorkflowArtifact,
  type WorkflowBinding, type WorkflowOperation, type WorkflowPlan, type WorkflowRuntimeSnapshot, type WorkOrderExecutionPolicy } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { dependenciesReady, managedBinding } from "../managed-context.ts";
import { goalBudgetProblem } from "../goal-cost.ts";
import type { StateView } from "../state.ts";
import { sha256Hex } from "../sha256.ts";
import { skillPackageContentHash } from "../skill-catalog.ts";
import { must, reject } from "./helpers.ts";
import { builtinRuntime, fallbackCapabilities, unusableReason } from "./runtime-records.ts";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export function workflowRuntime(view: StateView, id: string, now: string): AgentRuntime {
  const rt = view.get("agentRuntimes", id) ?? builtinRuntime(id, now);
  if (!rt) reject("not_found", `外部智能体 ${id} 不存在`);
  return rt;
}
export function runtimeConfigurationHash(rt: AgentRuntime, view: Pick<StateView, "settings">): string {
  return sha256Hex(canonical({ id: rt.id, accountId: rt.accountId, kind: rt.kind, enabled: rt.enabled, defaultModel: rt.defaultModel,
    codexSettings: rt.kind === "codex" ? view.settings().codex : null, launch: rt.launch, modelApi: rt.modelApi, claude: rt.claude, ...(rt.builtin != null ? { builtin: rt.builtin } : {}), ...(rt.antigravity != null ? { antigravity: rt.antigravity } : {}), version: rt.status.version,
    capabilities: rt.status.capabilities ?? fallbackCapabilities(rt.kind), supportedLevels: supportedLevels(rt), permissionMappings: supportedLevels(rt).map((preset) => ({ preset, offline: { effectiveNetwork: effectiveNetwork(rt, preset, false), enforcement: enforcement(rt, preset, false) }, online: { effectiveNetwork: effectiveNetwork(rt, preset, true), enforcement: enforcement(rt, preset, true) } })), price: rt.price ?? null }));
}
export function validateWorkflowBinding(d: Draft, binding: WorkflowBinding): AgentRuntime {
  const rt = workflowRuntime(d, binding.runtimeId, d.now);
  const why = unusableReason(rt);
  if (why || rt.status.state !== "ready") reject("invalid_state", why ?? `「${rt.name}」尚未核对就绪，不能批准此工作流`);
  if (rt.accountId !== accountIdFor(rt.id)) reject("invalid_state", "执行器的账号引用不一致");
  if (!supportedLevels(rt).includes(binding.preset)) reject("invalid_state", `「${rt.name}」不支持请求的权限，不能静默降档或改选`);
  const explicit =
    rt.kind === "codex"
      ? d.settings().codex.defaultModel ?? rt.defaultModel
      : rt.kind === "builtin"
        ? rt.builtin?.model?.modelId ?? rt.defaultModel
        : rt.defaultModel;
  if (rt.status.models.length ? !rt.status.models.includes(binding.model) : explicit !== binding.model) reject("invalid_state", `未核对模型 ${binding.model} 在「${rt.name}」可用`);
  return rt;
}
export function workflowRuntimeSnapshots(d: Draft, plan: WorkflowPlan, managed = false): WorkflowRuntimeSnapshot[] {
  return [...new Set([plan.design.runtimeId, plan.implementation.runtimeId])].map((id) => {
    const rt = workflowRuntime(d, id, d.now);
    return { runtimeId: id, accountId: rt.accountId, kind: rt.kind, configHash: runtimeConfigurationHash(rt, d),
      ...(managed && rt.status.loginGeneration && { loginGeneration: rt.status.loginGeneration }) };
  }).sort((a, b) => a.runtimeId.localeCompare(b.runtimeId));
}
export function workflowPlanHash(w: Pick<Workflow, "plan" | "runtimeSnapshot" | "skillSnapshot" | "modelSnapshot" | "revision" | "workspaceId" | "workOrderId" | "dotId" | "managedRevision" | "managedReserveUsd">): string {
  return sha256Hex(canonical({ plan: w.plan, runtimeSnapshot: w.runtimeSnapshot, skillSnapshot: w.skillSnapshot, modelSnapshot: w.modelSnapshot,
    managedRevision: w.managedRevision, managedReserveUsd: w.managedReserveUsd,
    revision: w.revision, workspaceId: w.workspaceId, workOrderId: w.workOrderId, dotId: w.dotId }));
}
/** 阶段落库和后续重验核对同一份检查。只读验证必须核对实现阶段交付的提交和文件树。 */
function managedStageCheckPassed(view: StateView, w: Workflow, op: WorkflowOperation, turn: AgentTurn, artifact: WorkflowArtifact): boolean {
  if (!turn.checkRunId) return true;
  const run = view.get("checkRuns", turn.checkRunId);
  if (run?.status !== "passed" || run.kind !== "check" || run.agentId !== op.agentId ||
      run.turnId !== turn.id || turn.id !== op.turnId || turn.agentId !== op.agentId ||
      run.workspaceId !== w.workspaceId || !run.completedAt || !run.tree?.trim() ||
      !run.headCommit || run.headCommit !== artifact.baseCommit || !run.results.length ||
      run.results.some(r => r.status !== "passed" || r.exitCode !== 0)) return false;
  if (op.kind !== "verification") return true;
  const writer = w.operations.find(o => o.revision === op.revision && o.kind === "implementation");
  const delivered = writer?.artifactId ? view.get("workflowArtifacts", writer.artifactId) : null;
  if (!writer?.turnId || writer.status !== "completed" || !delivered || !op.evidenceArtifactIds.includes(delivered.id) ||
      delivered.kind !== "implementation_report" || delivered.baseCommit !== op.baseCommit ||
      run.headCommit !== delivered.baseCommit) return false;
  const source = view.get("agentTurns", writer.turnId);
  return !!source && (!source.checkRunId || view.get("checkRuns", source.checkRunId)?.tree === run.tree);
}

export function managedWorkflowProblem(view: StateView, w: Workflow): string | null {
  const wo = view.get("workOrders", w.workOrderId);
  if (!wo?.managed && !w.managedRevision) return null;
  const m = wo?.managed;
  const dot = view.get("dots", w.dotId);
  // 仅改验收清单时可重新核对已完成的同一产物，原审批绝不能授权新付费阶段。
  const recheck = w.state === "completed" && m?.reuseWorkflowId === w.id && !!w.managedRevision &&
    w.managedRevision < m.revision && m.history.some(h => h.revision === w.managedRevision &&
      h.description === wo?.description && h.agentId === m.agentId);
  if (!wo || !m || !dot || wo.dotId !== dot.id || dot.status === "paused" || wo.status !== "working" ||
      wo.plan.length ||
      m.paused || m.changedHead || m.blockedBy || m.supersededBy || (m.revision !== w.managedRevision && !recheck) ||
      (w.state !== "completed" && m.criteria.some(c => c.status === "failed")) ||
      m.accepted?.revision !== m.revision || m.scope.kind !== "project" || m.scope.workspaceId !== w.workspaceId ||
      !m.executionSessionId || managedBinding(view, dot, { workOrderId: wo.id, revision: m.revision })?.sessionId !== m.executionSessionId ||
      !dependenciesReady(view, m)) return "受管任务、授权或前置证据已变化，不能使用原分工";
  for (const binding of [w.plan.design, w.plan.implementation]) {
    const rt = view.get("agentRuntimes", binding.runtimeId);
    if (rt?.status.state !== "ready" || !rt.status.models.includes(binding.model) || rt.machineId !== null ||
        rt.kind !== "codex" || binding.network || effectiveNetwork(rt, binding.preset, false))
      return "指定模型或离线执行权限已不可用";
    const generation = w.runtimeSnapshot.find(s => s.runtimeId === binding.runtimeId)?.loginGeneration;
    if (!generation || generation !== rt.status.loginGeneration)
      return "无法核对原 Codex 登录主体，请重新检测执行器并申请专用审批";
  }
  for (const [i, op] of w.operations.entries()) {
    if (op.kind !== ["design", "implementation", "verification"][i] || op.revision !== w.revision)
      return "阶段顺序或修订不匹配";
    if (op.id === w.activeOperationId && op.status !== "completed") continue;
    const turn = op.turnId ? view.get("agentTurns", op.turnId) : null;
    const artifact = op.artifactId ? view.get("workflowArtifacts", op.artifactId) : null;
    const agent = op.agentId ? view.get("agents", op.agentId) : null;
    const expected = stageBinding(w, op);
    if (op.status !== "completed" || !turn || !agent || !artifact || !artifact.baseCommit ||
        workflowArtifactProblem(view, artifact.id, w.id) || artifact.sourceTurnId !== turn.id ||
        artifact.operationId !== op.id || artifact.sourceAgentId !== agent.id || agent.workflowId !== w.id ||
        agent.workflowOperationId !== op.id || agent.workOrderId !== wo.id || agent.workspaceId !== w.workspaceId ||
        agent.preset !== expected.preset || agent.model !== expected.model || agent.runtimeId !== expected.runtimeId ||
        turn.workOrderId !== wo.id || turn.agentId !== agent.id || turn.status !== "completed" ||
        turn.report?.status !== "done" || turn.finishLost || turn.scope?.outOfScope.length || turn.checkpointError ||
        (op.kind === "verification" && artifact.baseCommit !== op.baseCommit))
      return "本版工作流阶段未通过或原始依据不一致，不能跳过或追加重试";
    if (!managedStageCheckPassed(view, w, op, turn, artifact)) return "工作流阶段检查未通过或与当前产物不匹配";
  }
  return null;
}
export function workflowAuthorizationProblem(view: StateView, w: Workflow, now: string): string | null {
  if (w.authorizedBy !== "user" || !w.authorizedAt || w.approvedPlanHash !== workflowPlanHash(w)) return "当前工作流修订尚未获用户批准，或批准内容已改变";
  if (w.skillSnapshot.some((p) => skillPackageContentHash(p) !== p.contentHash)) return "绑定的 Skill 内容校验失败，请重新核对并申请新修订";
  for (const snap of w.runtimeSnapshot) {
    const rt = view.get("agentRuntimes", snap.runtimeId) ?? builtinRuntime(snap.runtimeId, now);
    if (!rt || runtimeConfigurationHash(rt, view) !== snap.configHash || rt.accountId !== snap.accountId || rt.kind !== snap.kind) return "执行器、账号或权限配置已改变，请重新申请此方案";
    if (unusableReason(rt)) return unusableReason(rt);
  }
  const wo = view.get("workOrders", w.workOrderId);
  if (!wo || WORK_ORDER_TERMINAL.includes(wo.status)) return "任务单已经结束，不能再新增付费操作";
  if (wo.executionPolicy.strategy !== "workflow" || wo.executionPolicy.workflowId !== w.id) return "任务单已绑定其他方案，旧工作流授权不再生效";
  return managedWorkflowProblem(view, w);
}
export function updateWorkflow(d: Draft, id: string, patch: Partial<Workflow>): Workflow {
  return d.put("workflows", { ...must(d, "workflows", id, "工作流"), ...patch, updatedAt: d.now });
}
export function updateWorkflowOperation(d: Draft, id: string, opId: string, patch: Partial<WorkflowOperation>, extra: Partial<Workflow> = {}): Workflow {
  const w = must(d, "workflows", id, "工作流");
  return updateWorkflow(d, id, { ...extra, operations: w.operations.map((op) => op.id === opId ? { ...op, ...patch, updatedAt: d.now } : op) });
}
export function newExecutionPolicy(d: Draft, dotId: string, basedOnWorkOrderId?: string | null): WorkOrderExecutionPolicy {
  const dot = must(d, "dots", dotId, "Dot");
  const inherited = basedOnWorkOrderId ? d.get("workOrders", basedOnWorkOrderId)?.executionPolicy : null;
  if (inherited?.mode === "ask_before_design_build") return { ...inherited, workflowId: null };
  return { mode: dot.workflowPolicy, strategy: "undecided", singleRuntimeId: null, singleModel: null, workflowId: null, singleConfigHash: null };
}
export function workflowBudgetProblem(view: StateView, w: Workflow): string | null {
  if (w.managedRevision) {
    const order = view.get("workOrders", w.workOrderId);
    const active = w.operations.find(op => op.id === w.activeOperationId);
    if (!order?.managed || order.budget.reached) return "受管任务的预算已用完或授权已失效";
    if (!active || active.status === "reserved") {
      const problem = goalBudgetProblem(view, order, w.managedReserveUsd);
      if (problem) return problem;
    }
  }
  if (w.plan.limits.budgetUsd === null) return null;
  let sum = 0;
  for (const id of new Set(w.operations.map((o) => o.agentId).filter((id): id is string => !!id))) {
    for (const turn of view.find("agentTurns", { agentId: id })) {
      if (!w.operations.some((o) => o.turnIds.includes(turn.id))) continue;
      if (turn.spend?.costUsd === null || (!turn.spend && turn.status !== "running")) return "已执行阶段的美元花费未知，不能按零继续新增付费操作";
      if (turn.spend && ["unmetered", "unknown_auth"].includes(turn.spend.source)) return "阶段采用订阅或未知计费，无法按美元上限继续";
      sum += turn.spend?.costUsd ?? 0;
    }
  }
  return sum >= w.plan.limits.budgetUsd ? "已报告 Agent 费用达到工作流软上限" : null;
}
export function workflowOperationBinding(w: Workflow, op: WorkflowOperation): WorkflowBinding {
  return stageBinding(w, op);
}
export function workflowArtifactProblem(view: StateView, id: string, workflowId: string): string | null {
  const workflow = view.get("workflows", workflowId);
  const seen = new Set<string>();
  let cur: string | null = id;
  for (let depth = 0; cur && depth < 64; depth++) {
    if (seen.has(cur)) return "设计产物引用出现循环";
    seen.add(cur);
    const a: WorkflowArtifact | null = view.get("workflowArtifacts", cur);
    if (!a || a.workflowId !== workflowId || (workflow && (a.revision !== workflow.revision || a.workspaceId !== workflow.workspaceId)) || sha256Hex(a.body) !== a.contentHash) return "设计产物缺失或哈希不符，已停止派发";
    cur = a.parentArtifactId;
  }
  return cur ? "设计产物引用链过长" : null;
}
export function workflowAgentProblem(view: StateView, a: Agent, now: string): string | null {
  const wo = a.workOrderId ? view.get("workOrders", a.workOrderId) : null;
  if (!a.workflowId) {
    if (a.executionKind === "workspace" && wo?.executionPolicy.mode === "ask_before_design_build") {
      const p = wo.executionPolicy;
      const own = view.get("agentRuntimes", a.runtimeId) ?? builtinRuntime(a.runtimeId, now);
      const rt = own ? singleExecutor(view, own, now) : null;
      if (p.strategy !== "single" || (rt?.id ?? a.runtimeId) !== p.singleRuntimeId || a.model !== p.singleModel) return "任务执行策略尚未绑定，或执行者与单模型授权不同";
      if (!rt || !p.singleConfigHash || runtimeConfigurationHash(rt, view) !== p.singleConfigHash) return "绑定的单模型执行器配置已改变，请用户核对或重新选择";
    }
    return null;
  }
  const w = view.get("workflows", a.workflowId);
  const op = w?.operations.find((o) => o.id === a.workflowOperationId);
  if (!w || !op || w.revision !== op.revision || w.activeOperationId !== op.id || op.agentId !== a.id || op.kind !== a.workflowRole) return "工作流操作绑定不符或已经过期";
  const why = workflowAuthorizationProblem(view, w, now) ?? workflowBudgetProblem(view, w);
  if (why) return why;
  if (["cancelled", "failed", "completed", "blocked", "awaiting_approval"].includes(w.state) || !["queued", "running"].includes(op.status)) return "当前阶段不能开启新的付费轮次，请先核对工作流状态";
  if (op.turnIds.length && ["queued", "idle", "completed", "failed", "stopped", "interrupted", "limited"].includes(a.status)) return "此操作的模型轮次已使用，续跑须先预留新的已授权操作";
  const binding = workflowOperationBinding(w, op);
  if (a.runtimeId !== binding.runtimeId || a.model !== binding.model || a.preset !== binding.preset || a.network !== binding.network) return "Agent 与批准的角色/模型/权限不一致";
  const rt = view.get("agentRuntimes", a.runtimeId) ?? builtinRuntime(a.runtimeId, now);
  if (!rt || a.effectiveNetwork !== effectiveNetwork(rt, binding.preset, binding.network)) return "角色实际联网权限与批准内容不一致";
  for (const id of op.evidenceArtifactIds) {
    const e = view.get("workflowArtifacts", id);
    if (!e || !["implementation_report", "verification_report"].includes(e.kind)) return "阶段证据来源不符";
    const why = workflowArtifactProblem(view, id, w.id); if (why) return why;
  }
  if (op.kind !== "design") return op.designArtifactId ? workflowArtifactProblem(view, op.designArtifactId, w.id) : "没有绑定完整设计版本";
  return null;
}
/**
 * 单模型授权认的执行者（m7-spec 8.1、1.2）：服务器上的"Codex@<机器>""Claude@<机器>"算本机内置的 Codex、Claude。
 * 远端条目每台机器一份，服务器上的项目又用不了工作流、批不了新方案；按本机内置条目绑定、核对配置，
 * 一张任务单在本机和服务器上派同种执行者才对得上。
 */
export function singleExecutor(view: Pick<StateView, "get">, rt: AgentRuntime, now: string): AgentRuntime {
  if (!rt.machineId) return rt;
  const id = rt.kind === "claude" ? CLAUDE_RUNTIME_ID : CODEX_RUNTIME_ID;
  return view.get("agentRuntimes", id) ?? builtinRuntime(id, now)!;
}
export function managedSpawn(d: Draft, p: { dotId: string; workOrderId: string | null; workflowId?: string; workflowOperationId?: string; preset: AgentPreset; network: boolean; model: string | null; changeScope?: string[] | null; allowSharedWrite?: boolean; reasoningEffort?: string | null }, workspaceId: string | null, rt: AgentRuntime, internalWorkflowDispatch = false): { model: string | null; workflowId: string | null; workflowOperationId: string | null; workflowRole: Agent["workflowRole"]; approvalCovered: boolean; existingAgentId?: string } {
  const empty = { model: p.model, workflowId: null, workflowOperationId: null, workflowRole: null, approvalCovered: false };
  const dot = must(d, "dots", p.dotId, "Dot");
  if (workspaceId === null && !p.workflowId && !p.workflowOperationId) return empty;
  if (!p.workOrderId) {
    if (p.workflowId || p.workflowOperationId) reject("bad_request", "工作流操作必须归属任务单");
    if (workspaceId && dot.workflowPolicy === "ask_before_design_build") reject("invalid_state", "请先登记受管任务单，再按单模型默认或工作流授权派发");
    return empty;
  }
  const wo = must(d, "workOrders", p.workOrderId, "任务单");
  if (p.workflowId || p.workflowOperationId) {
    if (!p.workflowId || !p.workflowOperationId) reject("bad_request", "workflowId 与 workflowOperationId 必须同时提供");
    const w = must(d, "workflows", p.workflowId, "工作流");
    const op = w.operations.find((o) => o.id === p.workflowOperationId);
    if (!op || op.revision !== w.revision || w.activeOperationId !== op.id || w.dotId !== p.dotId || w.workOrderId !== wo.id || w.workspaceId !== workspaceId) reject("forbidden", "工作流操作与任务/工作区不匹配");
    const why = workflowAuthorizationProblem(d, w, d.now) ?? workflowBudgetProblem(d, w);
    if (why) reject("invalid_state", why);
    const b = workflowOperationBinding(w, op);
    if (b.runtimeId !== rt.id || p.model !== b.model || p.preset !== b.preset || p.network !== b.network) reject("forbidden", "派发请求与已批准角色不匹配");
    if (op.kind !== "design") {
      const problem = op.designArtifactId ? workflowArtifactProblem(d, op.designArtifactId, w.id) : "缺少设计版本";
      if (problem) reject("invalid_state", problem);
    }
    for (const id of op.evidenceArtifactIds) { const why = workflowArtifactProblem(d, id, w.id); if (why) reject("invalid_state", why); }
    const expectedScope = op.kind === "design" || op.kind === "consultation" ? [] : w.plan.changeScope;
    if (p.allowSharedWrite || p.reasoningEffort || canonical(p.changeScope ?? []) !== canonical(expectedScope)) reject("forbidden", "派发的改动范围、共享写入或推理设置不在已批准角色内");
    if (op.agentId) return { ...empty, existingAgentId: op.agentId };
    if (!internalWorkflowDispatch) reject("forbidden", "工作流新建角色只能由已排空基线的内部调度器执行，请使用 workflow_advance");
    if (op.status !== "reserved") reject("invalid_state", "此操作已经派发或结果未确认，不能重放");
    return { model: b.model, workflowId: w.id, workflowOperationId: op.id, workflowRole: op.kind, approvalCovered: true };
  }
  const policy = wo.executionPolicy;
  if (policy.mode === "off") return empty;
  if (policy.strategy === "workflow") reject("forbidden", "此任务已绑定协作方案，不能省略工作流操作绕过授权");
  const defaultModel =
    rt.kind === "codex"
      ? d.settings().codex.defaultModel ?? rt.defaultModel
      : rt.kind === "builtin"
        ? rt.builtin?.model?.modelId ?? rt.defaultModel
        : rt.defaultModel;
  const desired = p.model ?? defaultModel;
  // 服务器上的 Codex、Claude 和本机内置的同种条目算同一个执行者（singleExecutor）；服务器上的项目用不了工作流（m7-spec 1.2），提示里不叫它去申请方案。
  const exec = singleExecutor(d, rt, d.now);
  const remote = rt.machineId ? "（服务器上的项目用不了协作方案，换不了执行者：请用这个任务已定的执行者和模型，或者另开一张任务单）" : "";
  if (policy.strategy === "single") {
    if (policy.singleRuntimeId !== exec.id || policy.singleModel !== desired) reject("forbidden", remote ? `这个任务已绑定另一单模型执行者${remote}` : "这个任务已绑定另一单模型执行者，切换前需用户批准新方案");
    if (!policy.singleConfigHash || policy.singleConfigHash !== runtimeConfigurationHash(exec, d)) reject("invalid_state", "单模型配置已漂移，请用户重新核对");
  } else {
    if (exec.id !== d.settings().agents.defaultRuntime || desired !== defaultModel) reject("forbidden", remote ? "不是用户配置的单模型默认执行者（服务器上的项目用不了协作方案：不指定执行者和模型，用默认的）" : "不是用户配置的单模型默认执行者，请先申请方案");
    d.put("workOrders", { ...wo, executionPolicy: { ...policy, strategy: "single", singleRuntimeId: exec.id, singleModel: desired, singleConfigHash: runtimeConfigurationHash(exec, d) }, updatedAt: d.now });
  }
  let approvalCovered = false;
  const singleAgreement = policy.workflowId ? d.get("workflows", policy.workflowId) : null;
  if (!wo.managed && singleAgreement && singleAgreement.workOrderId === wo.id && singleAgreement.dotId === p.dotId) {
    const b = singleAgreement.plan.implementation;
    const request = d.find("requests", { dotId: p.dotId, kind: "workflow_approval", status: "resolved" }).find((r) => {
      const data = r.data as { workflowId?: string; revision?: number; planHash?: string } | null;
      const response = r.response as { decision?: string } | null;
      return r.answeredBy === "user" && response?.decision === "single" && data?.workflowId === singleAgreement.id && data.revision === singleAgreement.revision && data.planHash === workflowPlanHash(singleAgreement);
    });
    approvalCovered = !!request && b.runtimeId === rt.id && b.model === desired && b.preset === p.preset && b.network === p.network && canonical(p.changeScope ?? []) === canonical(singleAgreement.plan.changeScope) && !p.allowSharedWrite && !p.reasoningEffort &&
      singleAgreement.runtimeSnapshot.some((snap) => snap.runtimeId === rt.id && snap.configHash === runtimeConfigurationHash(rt, d));
  }
  return { ...empty, model: desired, approvalCovered };
}
export function bindWorkflowAgent(d: Draft, a: Agent): void {
  if (!a.workflowId || !a.workflowOperationId) return;
  const w = must(d, "workflows", a.workflowId, "工作流");
  if (w.managedRevision) {
    const wo = must(d, "workOrders", w.workOrderId, "受管任务");
    if (!wo.managed || wo.managed.revision !== w.managedRevision) reject("conflict", "工单版本已变化");
    const runtimeHash = runtimeConfigurationHash(workflowRuntime(d, a.runtimeId, d.now), d);
    if (w.managedReserveUsd) d.update("agents", a.id, { managedReserveUsd: w.managedReserveUsd });
    d.update("workOrders", wo.id, { updatedAt: d.now, managed: { ...wo.managed, agentId: a.id, runtimeHash,
      ...(a.workflowRole === "implementation" && { artifactAgentId: a.id }) } });
  }
  updateWorkflowOperation(d, w.id, a.workflowOperationId, { agentId: a.id, status: "queued" }, a.workflowRole === "design" ? { designerAgentId: a.id } : a.workflowRole === "implementation" ? { implementationAgentId: a.id } : {});
}
export function allowWorkflowMessage(d: Draft, a: Agent, p: { workflowId?: string; workflowOperationId?: string; mode: string }): void {
  if ((p.workflowId && p.workflowId !== a.workflowId) || (p.workflowOperationId && p.workflowOperationId !== a.workflowOperationId)) reject("forbidden", "消息的工作流操作不匹配");
  const why = workflowAgentProblem(d, a, d.now);
  if (why) reject("invalid_state", why);
  if (!a.workflowId) return;
  const w = must(d, "workflows", a.workflowId, "工作流");
  const op = w.operations.find((o) => o.id === a.workflowOperationId)!;
  if (op.turnIds.length > 0 && !(p.mode === "steer" && a.status === "running" && op.status === "running")) reject("invalid_state", "新的付费轮次须先用 workflow_advance 预留操作与配额，不能直接重发");
}
export function workflowTurnStarted(d: Draft, a: Agent, turn: AgentTurn): void {
  if (!a.workflowId || !a.workflowOperationId) return;
  const w = must(d, "workflows", a.workflowId, "工作流");
  const op = w.operations.find((o) => o.id === a.workflowOperationId);
  if (!op || op.turnIds.includes(turn.id)) return;
  if (op.turnIds.length) reject("limit_exceeded", "每个工作流操作只允许一个模型轮次，不能自动重放或额外追问");
  updateWorkflowOperation(d, w.id, op.id, { status: "running", turnId: turn.id, turnIds: [...op.turnIds, turn.id] });
}
export function workflowTurnFinished(d: Draft, a: Agent, turn: AgentTurn, normal: boolean): void {
  if (!a.workflowId || !a.workflowOperationId) return;
  const w = d.get("workflows", a.workflowId);
  const op = w?.operations.find((o) => o.id === a.workflowOperationId);
  if (!w || !op || op.revision !== w.revision || w.activeOperationId !== op.id || !["running", "queued"].includes(op.status)) return;
  if (normal && turn.report) updateWorkflowOperation(d, w.id, op.id, { status: "awaiting_result", turnId: turn.id }, { error: null });
  else updateWorkflowOperation(d, w.id, op.id, { status: "uncertain" }, { state: "blocked", error: "阶段结果未确认；已发出的操作可能已执行，请先核实，不自动重放" });
}
export function recordWorkflowArtifact(d: Draft, payload: { workflowId: string; revision: number; operationId: string; agentId: string; turnId: string; kind: WorkflowArtifact["kind"] }, artifact: WorkflowArtifact): void {
  const w = must(d, "workflows", payload.workflowId, "工作流");
  const op = w.operations.find((o) => o.id === payload.operationId);
  if (!op || op.revision !== payload.revision || w.revision !== payload.revision || op.status !== "awaiting_result") return;
  if (artifact.workflowId !== w.id || artifact.dotId !== w.dotId || artifact.operationId !== op.id || artifact.revision !== op.revision || artifact.sourceAgentId !== op.agentId || artifact.sourceTurnId !== payload.turnId || artifact.workspaceId !== w.workspaceId || artifact.kind !== payload.kind || artifact.parentArtifactId !== op.designArtifactId || sha256Hex(artifact.body) !== artifact.contentHash) {
    updateWorkflowOperation(d, w.id, op.id, { status: "failed" }, { state: "blocked", error: "阶段产物来源、版本或内容校验失败", activeOperationId: null }); return;
  }
  const existing = d.get("workflowArtifacts", artifact.id);
  if (existing && canonical(existing) !== canonical(artifact)) { updateWorkflow(d, w.id, { state: "blocked", error: "不可变产物编号冲突" }); return; }
  if (!existing) d.put("workflowArtifacts", artifact);
  const turn = d.get("agentTurns", artifact.sourceTurnId);
  const good = turn?.report?.status === "done" && turn.status === "completed" &&
    (w.managedRevision ? managedStageCheckPassed(d, w, op, turn, artifact)
      : !turn.checkRunId || d.get("checkRuns", turn.checkRunId)?.status === "passed");
  // 受管阶段的付费配额在启动前核对。已执行完的产物仍需落库，允许末次验证刚好耗完预算。
  const restriction = workflowAuthorizationProblem(d, w, d.now) ?? (w.managedRevision ? null : workflowBudgetProblem(d, w)) ??
    (!artifact.baseCommit ? "阶段缺少可核对的代码检查点" : null) ??
    (w.managedRevision && (!good || turn?.finishLost || turn?.checkpointError || turn?.scope?.outOfScope.length)
      ? "此阶段未通过，已停止后续分工，不会追加付费轮次" : null);
  const nextState = op.kind === "design" ? (good ? "design_ready" : "proposed") : op.kind === "verification" && good ? "verifying" : "implementing";
  updateWorkflowOperation(d, w.id, op.id, { status: good ? "completed" : "failed", artifactId: artifact.id }, {
    state: restriction ? "blocked" : nextState, activeOperationId: null, error: restriction ?? (good ? null : "已保存未完成/失败报告；可在剩余已批准额度内显式继续，不能当作成功"),
    ...(good && ["design", "consultation"].includes(op.kind) ? { designArtifactId: artifact.id } : {}),
  });
}
export function workflowWorkspaceBlocker(view: StateView, workspaceId: string, exceptWorkflowId?: string | null): string | null {
  const w = view.find("workflows", { workspaceId }).find((w) => w.id !== exceptWorkflowId && !!w.activeOperationId && !["cancelled", "completed", "failed", "awaiting_approval"].includes(w.state));
  return w ? `工作流 ${w.id} 正在占用此阶段的代码基线` : null;
}
export function workflowEffectBlockers(view: StateView, body: EffectBody): string[] {
  const id = "agentId" in body.payload && typeof body.payload.agentId === "string" ? body.payload.agentId : null;
  const own = id ? view.get("agents", id)?.workflowId : null;
  // Reserving a future stage prevents new model work, but does not hold the
  // baseline yet. Existing owners must finish checkpoint/check/merge drain.
  const holders = view.find("workflows", {}).filter((w) => {
    const op = w.operations.find((o) => o.id === w.activeOperationId);
    return w.id !== own && op && !(op.status === "reserved" && op.agentId === null) && !["cancelled", "completed", "failed", "awaiting_approval"].includes(w.state);
  });
  if ("workspaceId" in body.payload && typeof body.payload.workspaceId === "string") {
    const workspaceId = body.payload.workspaceId;
    return holders.filter((w) => w.workspaceId === workspaceId).map((w) => `workflow:${w.id}`);
  }
  if (body.type.startsWith("merge.") || body.type === "conflict_check.execute") {
    const projectId = "projectId" in body.payload ? body.payload.projectId : null;
    return holders.filter((w) => view.get("workspaces", w.workspaceId)?.projectId === projectId).map((w) => `workflow:${w.id}`);
  }
  return [];
}
