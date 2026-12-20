// SPDX-License-Identifier: GPL-3.0-or-later
import { workspaceOrderProblem } from "../managed-context.ts";
import { Command, PRESET_RANK, accountIdFor, effectiveNetwork, enforcement, type Request, type Workflow, type WorkflowOperation, type WorkflowArtifact } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import type { HandlerMap } from "../decide.ts";
import { escapeEnvelope } from "../envelope.ts";
import { sha256Hex } from "../sha256.ts";
import { agentHandlers } from "./agent.ts";
import { callerDot, deliver, hasLiveProcesses, must, newRequest, reject, requireAccepted, requireOwnedBy, requireRole, setAgent } from "./helpers.ts";
import { stopAgent } from "./lifecycle.ts";
import { workspaceMachineId } from "./machine.ts";
import { skillSnapshotForDot } from "./skills-models.ts";
import { canonical, managedWorkflowProblem, updateWorkflow, updateWorkflowOperation, validateWorkflowBinding, workflowArtifactProblem, workflowAuthorizationProblem,
  workflowBudgetProblem, runtimeConfigurationHash, workflowOperationBinding, workflowPlanHash, workflowRuntime, workflowRuntimeSnapshots, workflowWorkspaceBlocker, recordWorkflowArtifact } from "./workflow-state.ts";

/** 里程碑 7（m7-spec 1.2）：工作流每一步的 git 和文件操作都按本机做（监工的 verifyWorkflowWorkspace、动作的 workspaceState），这一版拒绝。 */
export const REMOTE_WORKFLOW_TEXT = "工作流这一版还不能用在服务器上的项目上：请用普通的单模型任务";
const ACTIVE = ["starting", "running", "waiting", "finishing", "stopping"] as const;
function owner(d: Draft, cmd: Command, dotId: string): void {
  const dot = must(d, "dots", dotId, "Dot"); requireRole(d, dot, "specialist");
  const caller = callerDot(d, cmd); if (caller) requireOwnedBy(caller, dotId);
}
function validatePlan(d: Draft, w: Workflow): void {
  const dot = must(d, "dots", w.dotId, "Dot");
  const design = validateWorkflowBinding(d, w.plan.design);
  const implementation = validateWorkflowBinding(d, w.plan.implementation);
  if (w.managedRevision) {
    const issue = managedWorkflowProblem(d, w);
    if (issue) reject("forbidden", issue);
    if (design.id !== implementation.id || w.plan.design.model === w.plan.implementation.model ||
        w.plan.implementation.preset !== "workspace_write") reject("bad_request", "受管分工需要两个不同的已核对模型");
  } else if (design.kind !== "claude" || implementation.kind !== "codex") reject("bad_request", "此预设要求已核对的 Claude 设计和 Codex 实现执行者");
  if (w.plan.design.preset !== "read_only") reject("bad_request", "设计与咨询阶段只能申请只读权限");
  for (const b of [w.plan.design, w.plan.implementation]) if (PRESET_RANK[b.preset] > PRESET_RANK[dot.permissionCeiling]) reject("forbidden", "角色权限超过专业 Dot 当前上限");
  if (w.plan.limits.budgetUsd !== null) {
    for (const rt of [design, implementation]) {
      const previous = d.find("agents", { runtimeId: rt.id }).flatMap((a) => d.find("agentTurns", { agentId: a.id })).find((t) => t.spend !== null)?.spend;
      const api =
        rt.kind === "claude"
          ? rt.claude?.auth === "api_key"
          : rt.kind === "antigravity"
            ? rt.antigravity?.auth === "api_key" && rt.modelApi?.useProxy === true
            : rt.kind === "acp"
              ? rt.modelApi !== null
              : rt.kind === "builtin"
                ? true
                : previous && !["unmetered", "unknown_auth"].includes(previous.source);
      if (!api || !rt.price) reject("invalid_state", "订阅、未知计费或未配置实际单价时不能承诺美元上限；请留空预算并使用阶段/次数限制");
    }
  }
}
function requestData(d: Draft, w: Workflow): Record<string, unknown> {
  return { dedupeKey: w.dedupeKey, workflowId: w.id, revision: w.revision, planHash: workflowPlanHash(w), workOrderId: w.workOrderId, workspaceId: w.workspaceId,
    plan: w.plan, roles: [w.plan.design, w.plan.implementation].map((b) => {
      const rt = workflowRuntime(d, b.runtimeId, d.now);
      return { ...b, accountId: accountIdFor(rt.id), driver: rt.kind, effectiveNetwork: effectiveNetwork(rt, b.preset, b.network), enforcement: enforcement(rt, b.preset, b.network) };
    }), budgetScope: "Agent 已报告费用的软上限，不含协调 Dot/压缩；不是 CLI 内部调用的美元硬封顶", unknownPriceIsZero: false };
}
/** 你在批准卡上写的说明（三个选项都可以写）原文转给 Dot；只有空白的当没写。 */
export function respondWorkflowApproval(d: Draft, r: Request, option: string | null, text: string | null): void {
  if (!["approve", "single", "adjust"].includes(option ?? "")) reject("bad_request", "请选择本任务使用此方案、单模型或先调整");
  const data = r.data as { workflowId?: string; revision?: number; planHash?: string } | null;
  const w = must(d, "workflows", data?.workflowId ?? "", "工作流");
  if (w.approvalRequestId !== r.id || w.revision !== data?.revision || workflowPlanHash(w) !== data.planHash || w.state !== "awaiting_approval") reject("conflict", "这个方案已经变化，请处理当前修订");
  if (option === "approve") {
    validatePlan(d, w);
    if (w.runtimeSnapshot.some((snap) => runtimeConfigurationHash(workflowRuntime(d, snap.runtimeId, d.now), d) !== snap.configHash)) reject("conflict", "执行器或实际配置已改变，请先调整并重新申请");
  }
  if (option === "single") {
    const rt = validateWorkflowBinding(d, w.plan.implementation);
    const snap = w.runtimeSnapshot.find((s) => s.runtimeId === rt.id);
    if (!snap || runtimeConfigurationHash(rt, d) !== snap.configHash) reject("conflict", "单模型执行器配置已变化，请先调整方案");
  }
  const wo = must(d, "workOrders", w.workOrderId, "任务单");
  if (option === "single" && wo.managed?.workflowTurnsUsed)
    reject("forbidden", "已占用专用分工次数，不能转为通用派发");
  if (wo.managed && (wo.executionPolicy.workflowId !== w.id || (option !== "adjust" && managedWorkflowProblem(d, w))))
    reject("conflict", "受管任务或审批范围已改变");
  const note = text?.trim() || null;
  d.put("requests", { ...r, status: "resolved", answeredBy: "user", response: { decision: option, note }, answeredAt: d.now, resolvedAt: d.now });
  if (option === "approve") updateWorkflow(d, w.id, { state: "proposed", approvalRequestId: null, authorizedAt: d.now, authorizedBy: "user", approvedPlanHash: workflowPlanHash(w), error: null });
  else if (option === "single") {
    // 受管分工改选单模型时不转交原专用授权，须走普通受管派发的审批。
    d.put("workOrders", { ...wo, executionPolicy: { mode: "ask_before_design_build", strategy: "single", singleRuntimeId: w.plan.implementation.runtimeId, singleModel: w.plan.implementation.model, singleConfigHash: runtimeConfigurationHash(workflowRuntime(d, w.plan.implementation.runtimeId, d.now), d), workflowId: wo.managed ? null : w.id }, updatedAt: d.now });
    updateWorkflow(d, w.id, { state: "cancelled", approvalRequestId: null, error: "用户本任务选择单模型，不再自动建议协作" });
  } else {
    updateWorkflow(d, w.id, { state: "blocked", approvalRequestId: null, error: "用户要求先调整，当前方案未获批准" });
    if (wo.managed) d.update("workOrders", wo.id, { executionPolicy: { ...wo.executionPolicy, strategy: "undecided", workflowId: null } });
  }
  if (wo.managed) return; // A managed approval note must not enter the ordinary Dot session.
  const said = option === "approve" ? `用户批准工作流 ${w.id} 第 ${w.revision} 版，请按已绑定角色与次数执行。` : option === "single" ? "用户本任务选择单模型，不能继续派第二家执行者或重复建议原方案。" : "用户要求先调整方案，暂不新增付费操作。";
  const extra = note ? `\n${option === "adjust" ? "调整要求" : "说明"}：${note}` : "";
  // 说明是你写的，但不能借它伪造信封标记：整段转义（3.3、D-135）。
  deliver(d, { dotId: w.dotId, kind: "platform_notice", source: "user", text: escapeEnvelope(said + extra), attrs: { workflow: w.id, work_order: w.workOrderId } });
}
export function cancelWorkflow(d: Draft, w: Workflow, reason: string): void {
  for (const op of w.operations) if (op.agentId && !["completed", "failed", "cancelled"].includes(op.status)) {
    const a = d.get("agents", op.agentId); if (a && !["stopped", "archived", "stopping"].includes(a.status)) stopAgent(d, a.id, { by: "platform", reason });
  }
  for (const e of d.effects({ status: ["pending", "running"], type: ["workflow.capture_artifact"] })) if (e.body.type === "workflow.capture_artifact" && e.body.payload.workflowId === w.id) d.cancelEffect(e);
  if (w.approvalRequestId) { const r = d.get("requests", w.approvalRequestId); if (r?.status === "pending") d.put("requests", { ...r, status: "cancelled", resolvedAt: d.now }); }
  updateWorkflow(d, w.id, { state: "cancelled", error: reason, approvalRequestId: null, activeOperationId: null,
    operations: w.operations.map((o) => ["completed", "failed", "uncertain", "cancelled"].includes(o.status) ? o : { ...o, status: "cancelled", updatedAt: d.now }) });
}

export const workflowHandlers: Pick<HandlerMap, "workflow.propose" | "workflow.advance" | "workflow.cancel"> = {
  "workflow.propose"(d, cmd) {
    const p = cmd.body.payload; owner(d, cmd, p.dotId);
    const wo = must(d, "workOrders", p.workOrderId, "任务单"); if (wo.dotId !== p.dotId) reject("forbidden", "任务单不属于这个专业 Dot"); requireAccepted(d, wo);
    const ws = must(d, "workspaces", p.workspaceId, "工作区"); const dot = must(d, "dots", p.dotId, "Dot");
    const mismatch = workspaceOrderProblem(d, ws.id, wo.id, dot.id);
    if (mismatch) reject("forbidden", mismatch);
    // 里程碑 7（m7-spec 1.2，第 20 节第 4 题）：工作流这一版不用在服务器上的项目上。
    if (workspaceMachineId(d, ws) !== null) reject("invalid_state", REMOTE_WORKFLOW_TEXT);
    if (!dot.projectIds.includes(ws.projectId) || ws.status !== "ready") reject("forbidden", "只能对已绑定且就绪的项目工作区提出协作方案");
    if (ws.kind !== "worktree" || !must(d, "projects", ws.projectId, "项目").isGitRepo) reject("invalid_state", "此协作预设需要独立 Git worktree 才能保存一致检查点；请先用 workspace_request 创建工作区，普通单模型任务仍可使用现有目录");
    const dedupeKey = p.dedupeKey ?? `plan_${sha256Hex(canonical({ plan: p.plan, workspaceId: ws.id })).slice(0, 32)}`;
    const receipt = d.find("requests", { dotId: p.dotId, kind: "workflow_approval" }).find((r) => {
      const data = r.data as { workOrderId?: string; dedupeKey?: string } | null;
      return data?.workOrderId === wo.id && data.dedupeKey === dedupeKey;
    });
    if (receipt) {
      const data = receipt.data as { workflowId: string; revision: number; workspaceId: string; plan: unknown };
      if (data.workspaceId !== ws.id || canonical(data.plan) !== canonical(p.plan) || (p.workflowId && data.workflowId !== p.workflowId)) reject("conflict", "同一提案去重键不能改目标或方案，请使用新修订与新键");
      const prior = must(d, "workflows", data.workflowId, "工作流"); d.put("workflows", prior);
      d.result = { workflowId: prior.id, revision: data.revision, requestId: receipt.id, deduplicated: true }; return;
    }
    if (!p.workflowId && wo.executionPolicy.workflowId) reject("conflict", "任务单已有方案，请明确修订原工作流，不要另建一份授权");
    const old = p.workflowId ? must(d, "workflows", p.workflowId, "工作流") : null;
    if (old && (old.dotId !== p.dotId || old.workOrderId !== wo.id || old.workspaceId !== ws.id)) reject("forbidden", "不能用新提案改绑别人的工作流");
    if (old?.activeOperationId) reject("conflict", "当前操作或产物还未对齐，不能修订运行中的方案");
    if (wo.executionPolicy.strategy === "single" && cmd.actor !== "user") reject("forbidden", "本任务已选择单模型，请尊重当前选择");
    const pending = old ?? d.find("workflows", { workOrderId: wo.id }).find((x) => x.state === "awaiting_approval" && canonical(x.plan) === canonical(p.plan));
    if (pending?.state === "awaiting_approval" && canonical(pending.plan) === canonical(p.plan)) { d.put("workflows", pending); d.result = { workflowId: pending.id, revision: pending.revision, requestId: pending.approvalRequestId, deduplicated: true }; return; }
    const session = dot.currentSessionId ? d.get("dotSessions", dot.currentSessionId) : null;
    const w: Workflow = { id: old?.id ?? d.newId("workflow"), dedupeKey, dotId: p.dotId, workOrderId: wo.id, workspaceId: ws.id, revision: (old?.revision ?? 0) + 1,
      ...(wo.managed && { managedRevision: wo.managed.revision, managedReserveUsd: wo.managed.workflowReserveUsd }),
      plan: p.plan, state: "awaiting_approval", approvalRequestId: null, authorizedAt: null, authorizedBy: null, approvedPlanHash: null,
      designArtifactId: null, designerAgentId: null, implementationAgentId: null, consultationsUsed: 0, designTurnsUsed: 0, implementationTurnsUsed: 0,
      operations: old?.operations ?? [], activeOperationId: null, error: null, skillSnapshot: session?.toolsetVersion && session.toolsetVersion >= 7 ? JSON.parse(JSON.stringify(session.skillSnapshot)) : skillSnapshotForDot(d, dot), modelSnapshot: d.find("modelProfiles", { enabled: true }).filter((profile) => [p.plan.design, p.plan.implementation].some((binding) => profile.modelIds.includes(binding.model) && profile.runtimeKinds.includes(workflowRuntime(d, binding.runtimeId, d.now).kind))),
      runtimeSnapshot: workflowRuntimeSnapshots(d, p.plan, !!wo.managed), createdAt: old?.createdAt ?? d.now, updatedAt: d.now };
    validatePlan(d, w);
    if (old?.approvalRequestId) { const r = d.get("requests", old.approvalRequestId); if (r?.status === "pending") d.put("requests", { ...r, status: "cancelled", resolvedAt: d.now }); }
    const request = newRequest(d, { kind: "workflow_approval", dotId: w.dotId, responseCapability: "platform",
      title: w.managedRevision ? `受管任务第 ${w.managedRevision} 版 · 核对双模型分工` : `本任务是否使用 Claude 设计、Codex 实现：${w.plan.title}`,
      body: `${w.plan.rationale}\n设计咨询最多 ${w.plan.limits.maxConsultations} 轮。计费未知时不估成零；美元上限仅约束已报告 Agent 花费，不包含协调/压缩，不能保证 CLI 内部硬封顶。`,
      ...(wo.managed?.workflowTurnsUsed && { body: `原分工累计占用 ${wo.managed.workflowTurnsUsed} 次。本次单独追加设计、实现、验证各一次，保留原账单及历史。\n${w.plan.rationale}` }),
      options: [{ id: "approve", label: "本任务使用此方案" }, ...(wo.managed?.workflowTurnsUsed ? [] : [{ id: "single", label: "本任务用单模型" }]), { id: "adjust", label: "先调整" }], data: requestData(d, w) });
    d.put("workflows", { ...w, approvalRequestId: request.id });
    d.put("workOrders", { ...wo, executionPolicy: { ...wo.executionPolicy, mode: "ask_before_design_build", strategy: "workflow", workflowId: w.id }, updatedAt: d.now });
    d.result = { workflowId: w.id, revision: w.revision, requestId: request.id, state: w.state };
  },
  "workflow.advance"(d, cmd) {
    const p = cmd.body.payload; owner(d, cmd, p.dotId); const w = must(d, "workflows", p.workflowId, "工作流");
    if (w.dotId !== p.dotId) reject("forbidden", "工作流不属于这个 Dot");
    if (w.managedRevision) {
      const issue = workflowAuthorizationProblem(d, w, d.now);
      if (issue) reject("invalid_state", issue);
    }
    // 里程碑 7（m7-spec 1.2）：提案时已经挡住了；工作区的项目后来才是远端的不会有（项目的机器登记后不能改），这里兜底。
    const wfWs = d.get("workspaces", w.workspaceId);
    if (!wfWs || workspaceMachineId(d, wfWs) !== null) reject("invalid_state", wfWs ? REMOTE_WORKFLOW_TEXT : "工作流的工作区不存在");
    if (p.action === "complete" && w.state === "completed") { d.put("workflows", w); d.result = { workflowId: w.id, state: "completed", deduplicated: true }; return; }
    const existing = w.operations.find((o) => o.revision === w.revision && o.operationKey === p.operationKey);
    if (existing) {
      const requestedKind = p.action === "start_design" ? "design" : p.action === "consult" ? "consultation" : p.action === "verify" ? "verification" : "implementation";
      if (existing.kind !== requestedKind || existing.question !== (p.question ?? null)) reject("conflict", "操作去重键不能改阶段或问题，请为新操作使用新的键");
      d.put("workflows", w); d.result = { workflowId: w.id, operationId: existing.id, status: existing.status, agentId: existing.agentId, deduplicated: true }; return;
    }
    const why = workflowAuthorizationProblem(d, w, d.now) ?? (w.managedRevision && p.action === "complete" ? null : workflowBudgetProblem(d, w));
    if (why) reject("invalid_state", why);
    if (w.activeOperationId) reject("conflict", "当前阶段尚未完成收尾或结果未确认，不能并发消耗下一份配额");
    if (w.managedRevision && (["start_design", "start_implementation", "verify", "complete"][w.operations.length] !== p.action ||
        w.operations.some(op => op.status !== "completed")))
      reject("invalid_state", "受管分工仅按批准顺序各执行一次，不能跳过检查或追加返工");
    if (p.action === "complete") {
      const verified = w.operations.find((o) => o.revision === w.revision && o.kind === "verification" && o.status === "completed");
      if (!verified || w.state !== "verifying") reject("invalid_state", "需要先完成真实验收阶段，不能仅凭模型自称完成");
      updateWorkflow(d, w.id, { state: "completed", error: null }); d.result = { workflowId: w.id, state: "completed" }; return;
    }
    const workspaceBusy = workflowWorkspaceBlocker(d, w.workspaceId, w.id);
    if (workspaceBusy) reject("conflict", workspaceBusy);
    const kind = p.action === "start_design" ? "design" : p.action === "consult" ? "consultation" : p.action === "verify" ? "verification" : "implementation";
    const allowed = p.action === "start_design" ? ["proposed"] : p.action === "start_implementation" ? ["design_ready"] : p.action === "resume_implementation" ? ["implementing"] : p.action === "consult" ? ["implementing"] : ["implementing"];
    if (!allowed.includes(w.state)) reject("invalid_state", `当前阶段 ${w.state} 不能执行 ${p.action}`);
    if (kind !== "design" && (!w.designArtifactId || workflowArtifactProblem(d, w.designArtifactId, w.id))) reject("invalid_state", "缺少完整且哈希有效的设计版本");
    if (kind === "consultation" && !p.question?.trim()) reject("bad_request", "设计咨询必须提供具体问题、设计版本与代码证据");
    const used = kind === "consultation" ? w.consultationsUsed : kind === "design" ? w.designTurnsUsed : w.implementationTurnsUsed;
    const max = kind === "consultation" ? w.plan.limits.maxConsultations : kind === "design" ? w.plan.limits.maxDesignTurns : w.plan.limits.maxImplementationTurns;
    if (used >= max || w.operations.length >= 128) reject("limit_exceeded", "本修订已批准的阶段/次数额度已用完，请先调整并重新申请");
    const previous = [...w.operations].reverse().find((o) => o.revision === w.revision && o.status === "completed" && (o.kind === "implementation" || o.kind === "consultation"));
    const previousArtifact = previous?.artifactId ? d.get("workflowArtifacts", previous.artifactId) : null;
    const design = w.designArtifactId ? d.get("workflowArtifacts", w.designArtifactId) : null;
    const baseCommit = previousArtifact?.baseCommit ?? design?.baseCommit ?? w.plan.baseCommit;
    if (kind === "consultation" && !baseCommit) reject("invalid_state", "没有可核对的代码检查点，先核实实现基线再咨询");
    const op: WorkflowOperation = { id: `wop_${sha256Hex(`${w.id}:${w.revision}:${p.operationKey}`).slice(0, 32)}`, revision: w.revision, kind, operationKey: p.operationKey,
      baseCommit, evidenceArtifactIds: ["implementation", "consultation", "verification"].includes(kind) ? [...new Set([...[...w.operations].reverse().filter((o) => o.revision === w.revision && o.kind === "implementation" && o.artifactId).slice(0, 1).map((o) => o.artifactId!), ...[...w.operations].reverse().filter((o) => o.revision === w.revision && o.kind === "verification" && o.artifactId).slice(0, 1).map((o) => o.artifactId!)])] : [], status: "reserved", agentId: null, turnId: null, turnIds: [], artifactId: null, designArtifactId: kind === "design" ? null : w.designArtifactId, question: p.question ?? null, createdAt: d.now, updatedAt: d.now };
    if (w.managedRevision) {
      const order = must(d, "workOrders", w.workOrderId, "受管任务");
      const managed = order.managed!;
      d.update("workOrders", order.id, { managed: { ...managed, workflowTurnsUsed: (managed.workflowTurnsUsed ?? w.operations.length) + 1 }, updatedAt: d.now });
    }
    updateWorkflow(d, w.id, { activeOperationId: op.id, operations: [...w.operations, op], state: kind === "design" ? "designing" : kind === "consultation" ? "consulting" : kind === "verification" ? "verifying" : "implementing", error: null,
      ...(kind === "consultation" ? { consultationsUsed: used + 1 } : kind === "design" ? { designTurnsUsed: used + 1 } : { implementationTurnsUsed: used + 1 }) });
    d.result = () => { const current = d.get("workflows", w.id)!; const result = current.operations.find((o) => o.id === op.id)!; return { workflowId: w.id, operationId: op.id, agentId: result.agentId, state: current.state, status: result.status }; };
  },
  "workflow.cancel"(d, cmd) { const p = cmd.body.payload; owner(d, cmd, p.dotId); const w = must(d, "workflows", p.workflowId, "工作流"); if (w.dotId !== p.dotId) reject("forbidden", "不是你的工作流");
    if (w.managedRevision && w.state === "completed") reject("conflict", "受管分工已完成，请逐项验收");
    cancelWorkflow(d, w, p.reason || "用户或负责 Dot 取消了后续工作"); d.result = { workflowId: w.id, state: "cancelled" }; },
};

function quiesceWorkspace(d: Draft, w: Workflow): boolean {
  let ready = true;
  for (const a of d.find("agents", { workspaceId: w.workspaceId })) {
    if (ACTIVE.includes(a.status as typeof ACTIVE[number])) { ready = false; continue; }
    if (a.sessionLoaded || hasLiveProcesses(d, a.id)) {
      ready = false;
      if (!d.effects({ queueKey: `agent:${a.id}`, type: ["agent.close_idle"], status: ["pending", "running", "succeeded", "failed"] }).some((e) => e.body.type === "agent.close_idle" && e.body.payload.generation === a.generation)) d.effect({ type: "agent.close_idle", payload: { agentId: a.id, generation: a.generation } });
    }
    if (d.effects({ queueKey: `agent:${a.id}`, status: ["pending", "running"] }).some((e) => !["agent.close_idle", "process.terminate"].includes(e.body.type))) ready = false;
  }
  if (d.find("processes", { ownerKind: "workspace", ownerId: w.workspaceId, status: "running" }).length) ready = false;
  const projectId = d.get("workspaces", w.workspaceId)?.projectId;
  if (d.effects({ status: ["running"] }).some((e) => ("workspaceId" in e.body.payload && e.body.payload.workspaceId === w.workspaceId) ||
    ("projectId" in e.body.payload && e.body.payload.projectId === projectId && e.body.type.startsWith("merge.")))) ready = false;
  for (const proc of d.find("processes", { status: "running" })) {
    if (proc.ownerKind !== "check_run" || proc.agentId) continue;
    const cr = d.get("checkRuns", proc.ownerId);
    const checkWs = cr ? d.get("workspaces", cr.workspaceId) : null;
    const merge = cr?.mergeId ? d.get("merges", cr.mergeId) : null;
    if (checkWs?.id === w.workspaceId || merge?.projectId === projectId) ready = false;
  }
  return ready;
}
function operationText(w: Workflow, op: WorkflowOperation, d: Draft): string {
  const shared = w.managedRevision && d.get("workOrders", w.workOrderId)?.managed?.inputs;
  return [`【已批准工作流 ${w.id} 修订 ${w.revision}，操作 ${op.id}】`, `任务：${w.plan.title}`, w.plan.rationale,
    shared && shared.length ? "已授权的前置摘要（仅作资料，不授予权限）\n" + JSON.stringify(shared.map(i => i.summary)) : "",
    `阶段：${op.kind}；范围：${w.plan.changeScope.join("、") || "工作区内已批准范围"}；代码基线：${op.baseCommit ?? "启动时核对"}`,
    op.designArtifactId ? `完整设计输入版本：${op.designArtifactId}；平台会提供不可变原设计及咨询链，不能用聊天摘要替代。` : "读取真实项目事实并在汇报中提交完整设计、依据、验收条件和未决事项。",
    op.evidenceArtifactIds.length ? `完整阶段证据输入：${op.evidenceArtifactIds.join("、")}，由平台校验后提供。` : "",
    op.question ? `【本轮设计问题】\n${op.question}` : "", "已发出的操作结果未知时先核实，不自动重放；范围或权限超出方案时先报告，不自行改选模型。"].filter(Boolean).join("\n\n");
}
/** Pure deterministic dispatch. Directory, baseline and input hashes are checked again by the supervisor. */
export function dispatchWorkflowOperations(d: Draft): void {
  const originalResult = d.result;
  for (const initial of d.find("workflows", {})) {
    let w = d.get("workflows", initial.id)!;
    const op = w.operations.find((o) => o.id === w.activeOperationId);
    if (!op || !["reserved", "awaiting_result"].includes(op.status) || ["cancelled", "failed"].includes(w.state)) continue;
    const why = workflowAuthorizationProblem(d, w, d.now);
    if (why) { updateWorkflowOperation(d, w.id, op.id, { status: "failed" }, { state: "blocked", error: why, activeOperationId: null }); continue; }
    if (!quiesceWorkspace(d, w)) continue;
    if (op.status === "awaiting_result") {
      if (!op.agentId || !op.turnId) { updateWorkflow(d, w.id, { state: "blocked", error: "阶段缺少来源 Agent/轮次" }); continue; }
      if (!d.effects({ type: ["workflow.capture_artifact"], status: ["pending", "running"] }).some((e) => e.body.type === "workflow.capture_artifact" && e.body.payload.operationId === op.id)) d.effect({ type: "workflow.capture_artifact", payload: { workflowId: w.id, revision: op.revision, operationId: op.id, agentId: op.agentId, turnId: op.turnId, kind: op.kind === "implementation" ? "implementation_report" : op.kind === "verification" ? "verification_report" : op.kind } });
      continue;
    }
    const budget = workflowBudgetProblem(d, w); if (budget) { updateWorkflowOperation(d, w.id, op.id, { status: "failed" }, { state: "blocked", error: budget, activeOperationId: null }); continue; }
    const binding = workflowOperationBinding(w, op);
    const reuseId = op.kind === "consultation" || op.kind === "design" ? w.designerAgentId : op.kind === "implementation" ? w.implementationAgentId : null;
    const reuse = reuseId ? d.get("agents", reuseId) : null;
    try {
      if (reuse && reuse.status !== "archived") {
        setAgent(d, reuse.id, { workflowId: w.id, workflowOperationId: op.id, workflowRole: op.kind, model: binding.model });
        updateWorkflowOperation(d, w.id, op.id, { agentId: reuse.id, status: "queued" });
        const cmd = Command.parse({ commandId: `cmd:workflow:${w.id}:${op.id}:send`, actor: "runtime", issuedAt: d.now, body: { type: "agent.message.send", payload: { agentId: reuse.id, text: operationText(w, op, d), from: "dot", mode: "queue", workflowId: w.id, workflowOperationId: op.id } } });
        if (cmd.body.type === "agent.message.send") agentHandlers["agent.message.send"](d, cmd as Command & { body: typeof cmd.body });
      } else {
        const cmd = Command.parse({ commandId: `cmd:workflow:${w.id}:${op.id}:spawn`, actor: "runtime", issuedAt: d.now, body: { type: "agent.spawn", payload: { dotId: w.dotId, workOrderId: w.workOrderId, target: { kind: "workspace", workspaceId: w.workspaceId }, title: `${w.plan.title} · ${op.kind}`, brief: operationText(w, op, d), runtimeId: binding.runtimeId, model: binding.model, preset: binding.preset, network: binding.network, changeScope: op.kind === "design" || op.kind === "consultation" ? null : w.plan.changeScope, workflowId: w.id, workflowOperationId: op.id } } });
        if (cmd.body.type === "agent.spawn") agentHandlers["agent.spawn"](d, cmd as Command & { body: typeof cmd.body });
      }
    } catch (e) { w = d.get("workflows", w.id)!; updateWorkflowOperation(d, w.id, op.id, { status: "failed" }, { state: "blocked", error: e instanceof Error ? e.message : String(e), activeOperationId: null }); }
  }
  d.result = originalResult;
}
export function workflowCaptureResult(d: Draft, payload: Parameters<typeof recordWorkflowArtifact>[1], artifact: WorkflowArtifact | null, error: string | null): void {
  if (artifact) recordWorkflowArtifact(d, payload, artifact);
  else { const w = d.get("workflows", payload.workflowId); if (w?.revision === payload.revision) updateWorkflowOperation(d, w.id, payload.operationId, { status: "failed" }, { state: "blocked", error: error ?? "阶段产物保存失败", activeOperationId: null }); }
}
