// SPDX-License-Identifier: GPL-3.0-or-later
import { ModelProfile, SkillPackage, Workflow, WorkflowArtifact, WorkflowOperation } from "@opendots/contracts";
const AT = "2026-11-22T12:00:00.000Z";

export function skillPackage(over: Partial<SkillPackage> = {}): SkillPackage {
  return SkillPackage.parse({ id: "skill:model-routing@1", skillId: "model-routing", version: "1", contentHash: "a".repeat(64), title: "模型选择", description: "按用户偏好与带来源的资料选择执行者", body: "# 模型选择\n先核对可用性。", resources: { "references/checklist.md": "保留未知项，不按品牌排名。" }, roles: ["chief", "specialist"], targetKinds: ["workspace", "host"], source: "builtin", enabled: true, createdAt: AT, updatedAt: AT, ...over });
}

export function modelProfile(over: Partial<ModelProfile> = {}): ModelProfile {
  return ModelProfile.parse({ id: "model:sol", name: "6.1 Sol", provider: "user-environment", modelIds: ["gpt-6.1-sol"], runtimeKinds: ["codex"], preferredRoles: ["implementation"], avoidRoles: [], requiresSupervision: false, claims: [
    { text: "用户选择的日常编码主力", sourceKind: "user_preference", sourceUrl: null, checkedAt: AT, confidence: "reported" },
    { text: "曾有提前停止的社区个案，不代表普遍行为", sourceKind: "community_observation", sourceUrl: "https://example.test/report", checkedAt: AT, confidence: "unverified" },
  ], price: null, enabled: true, userNotes: "保持我的主力模型", origin: "builtin", createdAt: AT, updatedAt: AT, ...over });
}

export function workflow(over: Partial<Workflow> = {}): Workflow {
  return Workflow.parse({ id: "wf_1", dotId: "dot_1", workOrderId: "wo_1", workspaceId: "ws_1", revision: 1, state: "awaiting_approval", plan: {
    title: "调查接口后实现", rationale: "需要确认现有接口和兼容约定。", design: { runtimeId: "rt:claude", model: "claude-sonnet-5-5", preset: "read_only", network: false }, implementation: { runtimeId: "rt:codex", model: "gpt-6.1-sol", preset: "workspace_write", network: false }, limits: { maxConsultations: 2, maxDesignTurns: 2, maxImplementationTurns: 5, budgetUsd: null }, changeScope: ["src/api/**"], baseCommit: "baseline123456" },
    approvalRequestId: "req_1", authorizedAt: null, authorizedBy: null, approvedPlanHash: null, designArtifactId: null, implementationAgentId: null, designerAgentId: null,
    consultationsUsed: 0, designTurnsUsed: 0, implementationTurnsUsed: 0, operations: [], activeOperationId: null, error: null, skillSnapshot: [skillPackage()], modelSnapshot: [modelProfile()], runtimeSnapshot: [
      { runtimeId: "rt:claude", accountId: "approved-claude-account", kind: "claude", configHash: "b".repeat(64) },
      { runtimeId: "rt:codex", accountId: "approved-codex-account", kind: "codex", configHash: "c".repeat(64) },
    ], createdAt: AT, updatedAt: AT, ...over });
}

export function workflowOperation(over: Partial<WorkflowOperation> = {}): WorkflowOperation {
  return WorkflowOperation.parse({ id: "wop_1", revision: 1, kind: "implementation", status: "completed", operationKey: "user-operation-1", agentId: "ag_1", turnId: "turn_1", createdAt: AT, updatedAt: AT, ...over });
}

export function workflowArtifact(over: Partial<WorkflowArtifact> = {}): WorkflowArtifact {
  return WorkflowArtifact.parse({ id: "wfa_1", workflowId: "wf_1", dotId: "dot_1", revision: 1, operationId: "wop_design", kind: "design", version: 1, workspaceId: "ws_1", baseCommit: "baseline123456", sourceAgentId: "ag_design", sourceTurnId: "turn_design", body: "## 接口设计\n\n- 保留旧接口。\n- 新增可选参数。\n\n| 验收 | 条件 |\n| --- | --- |\n| 兼容 | 旧调用通过 |", contentHash: "d".repeat(64), createdAt: AT, ...over });
}
