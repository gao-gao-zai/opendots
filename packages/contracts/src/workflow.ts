// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { AgentPreset, RuntimeKind } from "./enums.ts";
import { ModelProfile, SkillPackage, WorkflowPolicy } from "./skills.ts";

export const WorkOrderExecutionPolicy = z.object({
  mode: WorkflowPolicy.default("off"), strategy: z.enum(["undecided", "single", "workflow"]).default("undecided"),
  singleConfigHash:z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null), singleRuntimeId: z.string().nullable().default(null), singleModel: z.string().nullable().default(null), workflowId: z.string().nullable().default(null),
});
export type WorkOrderExecutionPolicy = z.infer<typeof WorkOrderExecutionPolicy>;
export const WorkflowBinding = z.object({
  runtimeId: z.string().min(1), model: z.string().min(1), preset: AgentPreset.default("read_only"), network: z.boolean().default(false),
});
export type WorkflowBinding = z.infer<typeof WorkflowBinding>;
export const WorkflowPlan = z.object({
  title: z.string().min(1).max(200), rationale: z.string().min(1).max(4000),
  design: WorkflowBinding, implementation: WorkflowBinding,
  limits: z.object({
    maxConsultations: z.number().int().min(0).max(10).default(2),
    maxImplementationTurns: z.number().int().min(1).max(50).default(5), maxDesignTurns: z.number().int().min(1).max(10).default(2),
    budgetUsd: z.number().positive().nullable().default(null),
  }),
  changeScope: z.array(z.string()).default([]), baseCommit: z.string().nullable().default(null),
});
export type WorkflowPlan = z.infer<typeof WorkflowPlan>;
export const WorkflowState = z.enum(["proposed", "awaiting_approval", "designing", "design_ready", "implementing", "consulting", "verifying", "completed", "blocked", "cancelled", "failed"]);
export type WorkflowState = z.infer<typeof WorkflowState>;
export const WorkflowOperation = z.object({
  id: z.string(), revision: z.number().int().positive(), kind: z.enum(["design", "implementation", "consultation", "verification"]),
  status: z.enum(["reserved", "queued", "running", "awaiting_result", "completed", "failed", "uncertain", "cancelled"]),
  operationKey: z.string().min(1).max(200), baseCommit:z.string().nullable().default(null), agentId: z.string().nullable(), turnId: z.string().nullable(), turnIds: z.array(z.string()).default([]),
  artifactId: z.string().nullable().default(null), evidenceArtifactIds:z.array(z.string()).max(32).default([]), designArtifactId: z.string().nullable().default(null), question: z.string().nullable().default(null),
  createdAt: z.string(), updatedAt: z.string(),
});
export type WorkflowOperation = z.infer<typeof WorkflowOperation>;
export const WorkflowRuntimeSnapshot = z.object({ runtimeId:z.string(), accountId:z.string(), kind:RuntimeKind, configHash:z.string().regex(/^[a-f0-9]{64}$/), loginGeneration:z.uuid().optional() });
export type WorkflowRuntimeSnapshot = z.infer<typeof WorkflowRuntimeSnapshot>;
export const Workflow = z.object({
  managedRevision: z.int().positive().optional(), managedReserveUsd: z.number().positive().optional(),
  id: z.string(), dedupeKey:z.string().max(200).nullable().default(null), dotId: z.string(), workOrderId: z.string(), workspaceId: z.string(), revision: z.number().int().positive(),
  state: WorkflowState, plan: WorkflowPlan,
  approvalRequestId: z.string().nullable(), authorizedAt: z.string().nullable(), authorizedBy: z.literal("user").nullable(),
  approvedPlanHash: z.string().nullable(), designArtifactId: z.string().nullable(), implementationAgentId: z.string().nullable(), designerAgentId: z.string().nullable(),
  consultationsUsed: z.number().int().nonnegative(), designTurnsUsed: z.number().int().nonnegative(), implementationTurnsUsed: z.number().int().nonnegative(),
  operations: z.array(WorkflowOperation).max(128), activeOperationId: z.string().nullable(), error: z.string().nullable(),
  skillSnapshot: z.array(SkillPackage).default([]), modelSnapshot: z.array(ModelProfile).default([]),
  runtimeSnapshot: z.array(WorkflowRuntimeSnapshot).default([]),
  createdAt: z.string(), updatedAt: z.string(),
});
export type Workflow = z.infer<typeof Workflow>;
export function stageBinding(w: Workflow, op: WorkflowOperation): WorkflowBinding {
  if (op.kind === "design" || op.kind === "consultation") return w.plan.design;
  if (w.managedRevision && op.kind === "verification") return { ...w.plan.implementation, preset: "read_only" };
  return w.plan.implementation;
}
export const WorkflowArtifactKind = z.enum(["design", "consultation", "implementation_report", "verification_report"]);
export type WorkflowArtifactKind = z.infer<typeof WorkflowArtifactKind>;
export const WorkflowArtifact = z.object({
  id: z.string(), workflowId: z.string(), dotId: z.string(), revision: z.number().int().positive(), operationId: z.string(),
  parentArtifactId:z.string().nullable().default(null),
  kind: WorkflowArtifactKind, version: z.number().int().positive(), workspaceId: z.string(), baseCommit: z.string().nullable(),
  sourceAgentId: z.string(), sourceTurnId: z.string(), body: z.string().min(1).max(200_000), contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string(),
});
export type WorkflowArtifact = z.infer<typeof WorkflowArtifact>;
export const WorkflowAdvanceAction = z.enum(["start_design", "start_implementation", "consult", "resume_implementation", "verify", "complete"]);
export const WorkflowProposeInput = z.object({ dotId: z.string(), workOrderId: z.string(), workspaceId: z.string(), plan: WorkflowPlan, workflowId: z.string().optional(), dedupeKey: z.string().max(200).optional() });
export const WorkflowAdvanceInput = z.object({ dotId: z.string(), workflowId: z.string(), action: WorkflowAdvanceAction, operationKey: z.string().min(1).max(200), question: z.string().max(8000).optional() });
export const WorkflowCancelInput = z.object({ dotId: z.string(), workflowId: z.string(), reason: z.string().optional() });
