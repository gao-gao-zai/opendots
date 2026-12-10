// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { WorkflowOperation } from "@opendots/contracts";
import { MemoryState, workflowPlanHash } from "@opendots/core";
import { resolvePaths } from "../runtime/basics.ts";
import { fx } from "../store/fixtures.ts";
import type { ReadStore } from "../types.ts";
import { captureWorkflowArtifact, workflowInputForAgent } from "./artifacts.ts";
import { workflowContentHash } from "./artifact-files.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "od-workflow-artifact-")); roots.push(root);
  const paths = resolvePaths(root, join(root, "key"));
  const state = new MemoryState(); const store = state as unknown as ReadStore;
  const design = fx.workflowArtifact();
  const operation = WorkflowOperation.parse({ id: "op_impl", revision: 1, kind: "implementation", status: "running", operationKey: "implement-once", agentId: "ag_impl", turnId: "turn_impl", designArtifactId: design.id, createdAt: design.createdAt, updatedAt: design.createdAt });
  const workflow = fx.workflow({ state: "implementing", authorizedAt: design.createdAt, authorizedBy: "user", approvedPlanHash: "approved", operations: [operation], activeOperationId: operation.id, designArtifactId: design.id });
  workflow.approvedPlanHash = workflowPlanHash(workflow);
  const agent = fx.agent({ id: "ag_impl", runtimeId: "rt:codex", model: "codex-test", preset: "workspace_write", network: false, workspaceId: workflow.workspaceId, dotId: workflow.dotId, workOrderId: workflow.workOrderId, workflowId: workflow.id, workflowOperationId: operation.id, workflowRole: "implementation", startCommit: "head-1" });
  state.applyEvent({ type: "workflow.updated", payload: workflow });
  state.applyEvent({ type: "workflow_artifact.recorded", payload: design });
  state.applyEvent({ type: "agent.updated", payload: agent });
  state.applyEvent({ type: "work_order.updated", payload: fx.workOrder({ id: workflow.workOrderId, executionPolicy: { mode: "ask_before_design_build", strategy: "workflow", workflowId: workflow.id, singleRuntimeId: null, singleModel: null, singleConfigHash: null } }) });
  return { root, paths, state, store, design, operation, workflow, agent };
}

describe("真实报告和冻结工作流输入", () => {
  it("实现阶段可读完整初版和历次咨询，DB正文/hash不符时拒绝继续", async () => {
    const t = await setup();
    const consultation = fx.workflowArtifact({ id: "wfa_consult", kind: "consultation", parentArtifactId: t.design.id, body: "新增接口建议。", operationId: "op_consult", version: 2 });
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: consultation });
    t.workflow.operations[0]!.designArtifactId = consultation.id;
    t.workflow.approvedPlanHash = workflowPlanHash(t.workflow);
    t.state.applyEvent({ type: "workflow.updated", payload: t.workflow });
    const input = await workflowInputForAgent(t.store, t.paths, t.agent);
    expect(input?.instructions).toContain(t.design.contentHash);
    expect(input?.instructions).toContain(consultation.contentHash);
    const files = [...input!.instructions.matchAll(/([^\n]+[\\/]design\.md)/g)].map((m) => m[1]!);
    expect(files).toHaveLength(2);
    expect(await readFile(files[0]!, "utf8")).toBe(t.design.body);
    expect(await readFile(files[1]!, "utf8")).toBe(consultation.body);
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: { ...t.design, body: "after purge" } });
    await expect(workflowInputForAgent(t.store, t.paths, t.agent)).rejects.toThrow("哈希不符");
  });

  it("拒绝缺父、循环、跨工作流/修订输入及已结束操作", async () => {
    const t = await setup();
    const loop = fx.workflowArtifact({ id: "loop", kind: "consultation", parentArtifactId: "loop" });
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: loop });
    t.workflow.operations[0]!.designArtifactId = loop.id;
    t.state.applyEvent({ type: "workflow.updated", payload: t.workflow });
    await expect(workflowInputForAgent(t.store, t.paths, t.agent)).rejects.toThrow("循环");
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: { ...loop, parentArtifactId: "absent" } });
    await expect(workflowInputForAgent(t.store, t.paths, t.agent)).rejects.toThrow("缺失");
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: { ...loop, parentArtifactId: null, revision: 2 } });
    await expect(workflowInputForAgent(t.store, t.paths, t.agent)).rejects.toThrow(/产物链|产物缺失或哈希不符/);
    t.workflow.operations[0]!.status = "awaiting_result";
    t.state.applyEvent({ type: "workflow.updated", payload: t.workflow });
    await expect(workflowInputForAgent(t.store, t.paths, t.agent)).rejects.toThrow("当前阶段不能开启新的付费轮次");
  });

  it("咨询输入附冻结的完整实现与验收报告，拒绝跨修订、伪造来源和正文摘要不符的证据", async () => {
    const t = await setup();
    const evidence = ["implementation", "verification"].map((kind) => {
      const sourceAgent = fx.agent({ id: `ag_prior_${kind}`, workspaceId: t.workflow.workspaceId, dotId: t.workflow.dotId, workOrderId: t.workflow.workOrderId, workflowId: t.workflow.id });
      const sourceTurn = fx.agentTurn({ id: `turn_prior_${kind}`, agentId: sourceAgent.id, status: "completed", report: { status: "done", summary: "报告摘要", changes: "", openIssues: "", decisionsNeeded: "" } });
      const sourceOperation = WorkflowOperation.parse({ ...t.operation, id: `op_prior_${kind}`, kind, status: "completed", agentId: sourceAgent.id, turnId: sourceTurn.id, turnIds: [sourceTurn.id], artifactId: `wfa_prior_${kind}` });
      const artifact = fx.workflowArtifact({ id: `wfa_prior_${kind}`, operationId: sourceOperation.id, kind: kind === "implementation" ? "implementation_report" : "verification_report", sourceAgentId: sourceAgent.id, sourceTurnId: sourceTurn.id, body: `# ${kind}\n${"完整证据。".repeat(2000)}报告尾部` });
      t.state.applyEvent({ type: "agent.updated", payload: sourceAgent });
      t.state.applyEvent({ type: "agent_turn.updated", payload: sourceTurn });
      t.state.applyEvent({ type: "workflow_artifact.recorded", payload: artifact });
      return { sourceOperation, artifact };
    });
    const operation = WorkflowOperation.parse({ ...t.operation, kind: "consultation", evidenceArtifactIds: evidence.map((item) => item.artifact.id) });
    const workflow = { ...t.workflow, state: "consulting" as const, operations: [...evidence.map((item) => item.sourceOperation), operation], plan: { ...t.workflow.plan, design: { ...t.workflow.plan.implementation, preset: "read_only" as const } } };
    workflow.approvedPlanHash = workflowPlanHash(workflow);
    const agent = { ...t.agent, workflowRole: "consultation" as const, preset: "read_only" as const };
    t.state.applyEvent({ type: "workflow.updated", payload: workflow });
    t.state.applyEvent({ type: "agent.updated", payload: agent });
    const input = await workflowInputForAgent(t.store, t.paths, agent);
    expect(input?.instructions).toContain("不能以问题摘要替代这些证据");
    const files = [...input!.instructions.matchAll(/([^\n]+[\\/]design\.md)/g)].map((m) => m[1]!);
    expect(files).toHaveLength(3);
    for (const [index, item] of evidence.entries()) {
      expect(await readFile(files[index + 1]!, "utf8")).toBe(item.artifact.body);
      expect(input!.instructions).toContain(item.artifact.contentHash);
    }
    const first = evidence[0]!.artifact;
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: { ...first, revision: 2 } });
    await expect(workflowInputForAgent(t.store, t.paths, agent)).rejects.toThrow();
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: { ...first, sourceTurnId: "unrelated-turn" } });
    await expect(workflowInputForAgent(t.store, t.paths, agent)).rejects.toThrow();
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: { ...first, body: "after purge" } });
    await expect(workflowInputForAgent(t.store, t.paths, agent)).rejects.toThrow();
  });

  it("捕获真实长报告全文并脱敏，重复结果复用原id/version；拒绝伪造来源与不一致基线", async () => {
    const t = await setup();
    const operation = WorkflowOperation.parse({ ...t.operation, id: "op_design", kind: "design", status: "awaiting_result", turnId: "turn_design", turnIds: ["turn_design"], agentId: "ag_design", designArtifactId: null });
    const workflow = { ...t.workflow, state: "designing" as const, operations: [operation], activeOperationId: operation.id };
    const agent = fx.agent({ id: "ag_design", dotId: workflow.dotId, workOrderId: workflow.workOrderId, workflowId: workflow.id, workflowOperationId: operation.id, workflowRole: "design", startCommit: "head-1" });
    const dir = join(t.paths.reportsDir, agent.id); await mkdir(dir, { recursive: true });
    const file = join(dir, "g1-report.md"); const body = "# 真实设计\n" + "完整段落。".repeat(2000) + " secret-token 最后的接口约定";
    await writeFile(file, body);
    const turn = fx.agentTurn({ id: "turn_design", agentId: agent.id, status: "completed", checkpointCommit: "head-1", report: { status: "done", summary: "截短摘要", changes: "", openIssues: "", decisionsNeeded: "" }, reportFile: file });
    t.state.applyEvent({ type: "workflow.updated", payload: workflow });
    t.state.applyEvent({ type: "agent.updated", payload: agent });
    t.state.applyEvent({ type: "agent_turn.updated", payload: turn });
    t.state.applyEvent({ type: "workspace.updated", payload: fx.workspace() });
    const payload = { workflowId: workflow.id, revision: 1, operationId: operation.id, agentId: agent.id, turnId: turn.id, kind: "design" as const };
    const deps = { store: t.store, paths: t.paths, now: () => turn.startedAt, redactText: (text: string) => text.replaceAll("secret-token", "[redacted]"), workspaceState: async () => ({ head: "head-1", trackedDirty: false }) };
    await expect(captureWorkflowArtifact({ ...deps, workspaceState: async () => ({ head: "new-head", trackedDirty: false }) }, payload)).rejects.toThrow("项目代码基线已变化");
    const artifact = await captureWorkflowArtifact(deps, payload);
    expect(artifact.body).toContain("最后的接口约定");
    expect(artifact.body).toHaveLength(body.replaceAll("secret-token", "[redacted]").length);
    expect(artifact.body).not.toContain("secret-token");
    expect(artifact.contentHash).toBe(workflowContentHash(artifact.body));
    t.state.applyEvent({ type: "workflow_artifact.recorded", payload: artifact });
    expect(await captureWorkflowArtifact(deps, payload)).toEqual(artifact);
    await expect(captureWorkflowArtifact(deps, { ...payload, turnId: "other-turn" })).rejects.toThrow("来源或修订不符");
    await expect(captureWorkflowArtifact({ ...deps, workspaceState: async () => ({ head: "new-head", trackedDirty: false }) }, { ...payload, kind: "consultation" })).rejects.toThrow("产物类型");
  });

  it("报告文件不能指向别的Agent或任意用户文件", async () => {
    const t = await setup();
    t.workflow.operations[0]!.status = "awaiting_result";
    t.state.applyEvent({ type: "workflow.updated", payload: t.workflow });
    const file = join(t.root, "user.md"); await writeFile(file, "private");
    t.state.applyEvent({ type: "agent_turn.updated", payload: fx.agentTurn({ id: "turn_impl", agentId: t.agent.id, status: "completed", report: { status: "done", summary: "report", changes: "", openIssues: "", decisionsNeeded: "" }, reportFile: file }) });
    await expect(captureWorkflowArtifact({ store: t.store, paths: t.paths, now: () => t.agent.createdAt }, { workflowId: t.workflow.id, revision: 1, operationId: t.operation.id, agentId: t.agent.id, turnId: "turn_impl", kind: "implementation_report" })).rejects.toThrow("报告路径不属于来源");
    expect(await readFile(file, "utf8")).toBe("private");
  });

  it("复用实现Agent的无变动新轮次沿用当前操作基线，仍拒绝HEAD变化和未提交修改", async () => {
    const t = await setup();
    const first = WorkflowOperation.parse({ ...t.operation, status: "completed", turnIds: ["turn_impl"] });
    const resumed = WorkflowOperation.parse({ ...t.operation, id: "op_impl_resume", operationKey: "implement-again", status: "awaiting_result", turnId: "turn_resume", turnIds: ["turn_resume"], baseCommit: "head-2" });
    const workflow = { ...t.workflow, operations: [first, resumed], activeOperationId: resumed.id };
    const agent = { ...t.agent, workflowOperationId: resumed.id };
    t.state.applyEvent({ type: "workflow.updated", payload: workflow });
    t.state.applyEvent({ type: "agent.updated", payload: agent });
    t.state.applyEvent({ type: "workspace.updated", payload: fx.workspace() });
    t.state.applyEvent({ type: "agent_turn.updated", payload: fx.agentTurn({ id: "turn_impl", agentId: agent.id, status: "completed", checkpointCommit: "head-2" }) });
    t.state.applyEvent({ type: "agent_turn.updated", payload: fx.agentTurn({ id: "turn_resume", agentId: agent.id, status: "completed", checkpointCommit: null, report: { status: "done", summary: "已核对，无需进一步修改", changes: "", openIssues: "", decisionsNeeded: "" } }) });
    const payload = { workflowId: workflow.id, revision: 1, operationId: resumed.id, agentId: agent.id, turnId: "turn_resume", kind: "implementation_report" as const };
    const deps = { store: t.store, paths: t.paths, now: () => agent.updatedAt, workspaceState: async () => ({ head: "head-2", trackedDirty: false }) };
    await expect(captureWorkflowArtifact({ ...deps, workspaceState: async () => ({ head: "head-3", trackedDirty: false }) }, payload)).rejects.toThrow("项目代码基线已变化");
    await expect(captureWorkflowArtifact({ ...deps, workspaceState: async () => ({ head: "head-2", trackedDirty: true }) }, payload)).rejects.toThrow("项目代码基线已变化");
    const artifact = await captureWorkflowArtifact(deps, payload);
    expect(artifact.baseCommit).toBe("head-2");
    expect(artifact.sourceTurnId).toBe("turn_resume");
    expect(artifact.body).toContain("已核对，无需进一步修改");
  });
});
