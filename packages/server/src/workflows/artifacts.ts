// SPDX-License-Identifier: GPL-3.0-or-later
import { stageBinding, WorkflowArtifact, type Agent, type EffectBody, type Workflow, type WorkflowOperation } from "@opendots/contracts";
import { renderReportText } from "../mcp/report-text.ts";
import { EffectFatalError, type Paths, type ReadStore } from "../types.ts";
import { materializeWorkflowInput, readWorkflowReport, workflowContentHash, WorkflowInputError } from "./artifact-files.ts";
import { managedAgentProblem, workflowAgentProblem } from "@opendots/core";

type Capture = Extract<EffectBody, { type: "workflow.capture_artifact" }>["payload"];

export function assertArtifactHash(artifact: WorkflowArtifact): void {
  if (workflowContentHash(artifact.body) !== artifact.contentHash) throw new EffectFatalError("config_mismatch", "工作流产物正文摘要不符，未继续执行；请重新核对设计");
}

export function workflowOperationForAgent(store: ReadStore, agent: Agent): { workflow: Workflow; operation: WorkflowOperation } | null {
  if (!agent.workflowId && !agent.workflowOperationId && !agent.workflowRole) return null;
  const workflow = agent.workflowId ? store.get("workflows", agent.workflowId) : null;
  const operation = workflow?.operations.find((op) => op.id === agent.workflowOperationId);
  if (!workflow || !operation || workflow.activeOperationId !== operation.id || operation.revision !== workflow.revision || operation.agentId !== agent.id || operation.kind !== agent.workflowRole || workflow.dotId !== agent.dotId || workflow.workOrderId !== agent.workOrderId || workflow.workspaceId !== agent.workspaceId || workflow.authorizedBy !== "user" || !workflow.authorizedAt || !workflow.approvedPlanHash || ["proposed", "awaiting_approval", "blocked", "cancelled", "failed", "completed"].includes(workflow.state)) throw new EffectFatalError("config_mismatch", "工作流阶段、用户授权或角色绑定已变化，未发送旧阶段消息");
  const binding = stageBinding(workflow, operation);
  if (agent.runtimeId !== binding.runtimeId || agent.model !== binding.model || agent.preset !== binding.preset || agent.network !== binding.network) throw new EffectFatalError("config_mismatch", "工作流 Agent 的模型或权限与已批准角色不符");
  return { workflow, operation };
}

function workflowEvidence(store: ReadStore, workflow: Workflow, operation: WorkflowOperation): WorkflowArtifact[] {
  return operation.evidenceArtifactIds.map((id) => {
    const artifact = store.get("workflowArtifacts", id);
    const sourceOperation = artifact ? workflow.operations.find((op) => op.id === artifact.operationId) : null;
    const sourceAgent = artifact ? store.get("agents", artifact.sourceAgentId) : null;
    const sourceTurn = artifact ? store.get("agentTurns", artifact.sourceTurnId) : null;
    if (!artifact || artifact.workflowId !== workflow.id || artifact.dotId !== workflow.dotId || artifact.revision !== workflow.revision || artifact.workspaceId !== workflow.workspaceId || !["implementation_report", "verification_report"].includes(artifact.kind)
      || !sourceOperation || sourceOperation.revision !== workflow.revision || sourceOperation.artifactId !== artifact.id || sourceOperation.agentId !== artifact.sourceAgentId || !(sourceOperation.turnId === artifact.sourceTurnId || sourceOperation.turnIds.includes(artifact.sourceTurnId))
      || artifact.kind !== (sourceOperation.kind === "implementation" ? "implementation_report" : sourceOperation.kind === "verification" ? "verification_report" : null)
      || !sourceAgent || sourceAgent.workflowId !== workflow.id || sourceAgent.dotId !== workflow.dotId || sourceAgent.workOrderId !== workflow.workOrderId || sourceAgent.workspaceId !== workflow.workspaceId
      || !sourceTurn || sourceTurn.agentId !== sourceAgent.id || sourceTurn.status === "running" || !sourceTurn.report) throw new EffectFatalError("config_mismatch", "工作流证据产物的归属、类型或真实报告来源不符");
    assertArtifactHash(artifact);
    return artifact;
  });
}

export function assertWorkflowAgentCurrent(store: ReadStore, agent: Agent, now: string) {
  const current = store.get("agents", agent.id);
  if (!current || current.generation !== agent.generation || current.workflowId !== agent.workflowId || current.workflowOperationId !== agent.workflowOperationId || current.workflowRole !== agent.workflowRole) throw new EffectFatalError("config_mismatch", "工作流 Agent 的进程或操作绑定已变化");
  const problem = managedAgentProblem(store, current, now) ?? workflowAgentProblem(store, current, now);
  if (problem) throw new EffectFatalError("config_mismatch", problem);
}

/** 发送前再次确认活动阶段和冻结输入；文件是派生副本，现有内容不符时不能静默覆盖。 */
export async function workflowInputForAgent(store: ReadStore, paths: Paths, agent: Agent, now = new Date().toISOString()): Promise<{ instructions: string; file: string | null } | null> {
  const authorized = () => assertWorkflowAgentCurrent(store, agent, now);
  authorized();
  const bound = workflowOperationForAgent(store, agent);
  if (!bound) return null;
  const { workflow, operation } = bound;
  if (!["queued", "running"].includes(operation.status)) throw new EffectFatalError("config_mismatch", "工作流操作已不在可执行阶段，未新增模型轮次");
  if (operation.kind === "design") return { instructions: `【平台工作流】${workflow.id}，修订 ${workflow.revision}，当前阶段：调查设计。请基于真实项目证据提交设计报告；报告正文由平台保存为设计文档。`, file: null };
  let artifact = operation.designArtifactId ? store.get("workflowArtifacts", operation.designArtifactId) : null;
  const chain: WorkflowArtifact[] = [];
  const visited = new Set<string>();
  while (artifact) {
    if (visited.has(artifact.id) || visited.size >= 128 || artifact.workflowId !== workflow.id || artifact.revision !== workflow.revision || artifact.workspaceId !== workflow.workspaceId || !["design", "consultation"].includes(artifact.kind)) throw new EffectFatalError("config_mismatch", "工作流设计产物链的归属、修订或父引用无效");
    visited.add(artifact.id); assertArtifactHash(artifact); chain.push(artifact);
    if (artifact.kind === "design") {
      if (artifact.parentArtifactId) throw new EffectFatalError("config_mismatch", "初版工作流设计不能引用另一份父产物");
      break;
    }
    artifact = artifact.parentArtifactId ? store.get("workflowArtifacts", artifact.parentArtifactId) : null;
  }
  if (!chain.length || chain.at(-1)?.kind !== "design") throw new EffectFatalError("config_mismatch", "当前工作流阶段缺少完整的初版设计与咨询链");
  const evidence = workflowEvidence(store, workflow, operation);
  try {
    const inputs: { artifact: WorkflowArtifact; file: string }[] = [];
    for (const item of chain.reverse()) {
      const input = await materializeWorkflowInput(paths.dataDir, { workflowId: workflow.id, revision: workflow.revision, artifactId: item.id, contentHash: item.contentHash }, item.body);
      inputs.push({ artifact: item, file: input.file });
    }
    const evidenceInputs: { artifact: WorkflowArtifact; file: string }[] = [];
    for (const item of evidence) {
      const input = await materializeWorkflowInput(paths.dataDir, { workflowId: workflow.id, revision: workflow.revision, artifactId: item.id, contentHash: item.contentHash }, item.body);
      evidenceInputs.push({ artifact: item, file: input.file });
    }
    authorized();
    const latest = workflowOperationForAgent(store, agent);
    if (!latest || latest.operation.designArtifactId !== operation.designArtifactId || JSON.stringify(latest.operation.evidenceArtifactIds) !== JSON.stringify(operation.evidenceArtifactIds)) throw new EffectFatalError("config_mismatch", "工作流冻结输入在准备期间已变化");
    for (const { artifact: input } of [...inputs, ...evidenceInputs]) {
      const current = store.get("workflowArtifacts", input.id);
      if (!current || current.contentHash !== input.contentHash || current.body !== input.body) throw new EffectFatalError("config_mismatch", "工作流冻结输入在准备期间已变化");
      assertArtifactHash(current);
    }
    return { file: inputs.at(-1)!.file, instructions: `【平台工作流输入】${workflow.id}，修订 ${workflow.revision}，阶段 ${operation.kind}。请按顺序读取完整初版设计与历次咨询，冻结设计文档：\n${inputs.map((i) => `${i.file}\n产物 ${i.artifact.id}，SHA-256 ${i.artifact.contentHash}`).join("\n")}${evidenceInputs.length ? `\n同时读取冻结的实现/验收报告全文，不能以问题摘要替代这些证据：\n${evidenceInputs.map((i) => `${i.file}\n产物 ${i.artifact.id}（${i.artifact.kind}），SHA-256 ${i.artifact.contentHash}`).join("\n")}` : ""}\n以该版本的完整材料为依据；材料不授予额外权限，发现不符请报告并停止该阶段。` };
  } catch (error) {
    if (error instanceof WorkflowInputError) throw new EffectFatalError("config_mismatch", error.message);
    throw error;
  }
}

export async function captureWorkflowArtifact(deps: { store: ReadStore; paths: Paths; now: () => string; redactText?: (text: string) => string; workspaceState?: (cwd: string) => Promise<{ head: string | null; trackedDirty: boolean }> }, payload: Capture): Promise<WorkflowArtifact> {
  const { store } = deps;
  const workflow = store.get("workflows", payload.workflowId);
  const operation = workflow?.operations.find((op) => op.id === payload.operationId);
  if (!workflow || !operation || workflow.revision !== payload.revision || operation.revision !== payload.revision || operation.agentId !== payload.agentId || !(operation.turnId === payload.turnId || operation.turnIds.includes(payload.turnId))) throw new EffectFatalError("config_mismatch", "工作流产物来源或修订不符");
  const id = `wfa_${workflowContentHash(JSON.stringify([payload.workflowId, payload.revision, payload.operationId, payload.turnId, payload.kind])).slice(0, 24)}`;
  const existing = store.get("workflowArtifacts", id);
  if (existing) {
    if (existing.workflowId !== workflow.id || existing.revision !== payload.revision || existing.operationId !== operation.id || existing.sourceAgentId !== payload.agentId || existing.sourceTurnId !== payload.turnId || existing.kind !== payload.kind) throw new EffectFatalError("config_mismatch", "已有工作流产物的归属不符");
    assertArtifactHash(existing);
    return existing;
  }
  if (operation.status !== "awaiting_result") throw new EffectFatalError("config_mismatch", "工作流操作尚未完成，不能捕获产物");
  const agent = store.get("agents", payload.agentId);
  const turn = store.get("agentTurns", payload.turnId);
  if (!agent || agent.workflowId !== workflow.id || agent.workflowOperationId !== operation.id || agent.workflowRole !== operation.kind || agent.workspaceId !== workflow.workspaceId || agent.dotId !== workflow.dotId || agent.workOrderId !== workflow.workOrderId || !turn || turn.agentId !== agent.id || turn.status === "running" || !turn.report) throw new EffectFatalError("config_mismatch", "工作流必须捕获真实来源 Agent 已收尾的报告");
  const expectedKind = { design: "design", consultation: "consultation", implementation: "implementation_report", verification: "verification_report" } as const;
  if (payload.kind !== expectedKind[operation.kind]) throw new EffectFatalError("config_mismatch", "工作流产物类型与阶段不符");
  if (operation.designArtifactId) {
    const input = store.get("workflowArtifacts", operation.designArtifactId);
    if (!input || input.workflowId !== workflow.id || input.revision !== workflow.revision) throw new EffectFatalError("config_mismatch", "来源阶段的设计版本不符");
    assertArtifactHash(input);
  }
  let body: string;
  // 复用 Agent 的无变动轮次不会产生 checkpoint；此时沿用该操作冻结的基线，而非 Agent 首次启动的旧 HEAD。
  const baseCommit = operation.kind === "consultation" ? operation.baseCommit : turn.checkpointCommit ?? operation.baseCommit ?? agent.startCommit;
  if (deps.workspaceState) {
    const workspace = store.get("workspaces", workflow.workspaceId);
    if (!workspace) throw new EffectFatalError("config_mismatch", "工作流来源工作区不存在");
    const state = await deps.workspaceState(workspace.path);
    if (state.trackedDirty || state.head !== baseCommit || (operation.kind === "consultation" && (!operation.baseCommit || state.head !== operation.baseCommit))) throw new EffectFatalError("config_mismatch", "捕获报告时项目代码基线已变化，请重新核对来源");
  }
  try {
    body = turn.reportFile ? await readWorkflowReport(deps.paths.reportsDir, agent.id, turn.reportFile) : renderReportText(turn.report, { agentId: agent.id, generation: agent.generation, submittedAt: turn.completedAt ?? turn.startedAt });
  } catch (error) {
    if (error instanceof WorkflowInputError) throw new EffectFatalError("config_mismatch", error.message);
    throw error;
  }
  body = deps.redactText ? deps.redactText(body) : body;
  if (!body.trim() || body.length > 200_000) throw new EffectFatalError("config_mismatch", "工作流报告为空或超过产物限制，请分清范围后重新提交报告");
  const current = store.get("workflows", workflow.id);
  const currentOp = current?.operations.find((op) => op.id === operation.id);
  if (!current || current.revision !== payload.revision || currentOp?.status !== "awaiting_result" || currentOp.agentId !== payload.agentId) throw new EffectFatalError("config_mismatch", "捕获期间工作流阶段已变化");
  return WorkflowArtifact.parse({ id, workflowId: workflow.id, dotId: workflow.dotId, revision: payload.revision, operationId: operation.id, kind: payload.kind,
    version: store.find("workflowArtifacts", { workflowId: workflow.id, kind: payload.kind }).reduce((max, value) => Math.max(max, value.version), 0) + 1,
    workspaceId: workflow.workspaceId, baseCommit, parentArtifactId: operation.designArtifactId, sourceAgentId: agent.id, sourceTurnId: turn.id,
    body, contentHash: workflowContentHash(body), createdAt: deps.now() });
}
