// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder, type AgentTurn, type CheckRun } from "../src/entities.ts";
import { DeliverySummaryText, type ManagedOrder } from "../src/goals.ts";
import { StepPlanProposal, approvedDeliverySummary, deliverySummaryFingerprint, stepPlanProblem, taskCoordination, taskDiagnosis, retestProposal } from "../src/task-coordination.ts";

const managed = (patch: Partial<ManagedOrder> = {}): ManagedOrder => ({ goalId: "g", goalTitle: "修复与说明", revision: 1,
  scope: { kind: "project", projectId: "p", workspaceId: "ws" }, members: ["a", "b", "c"],
  dependsOn: [], paused: false, history: [], criteria: [{ id: "c1", title: "回归", status: "pending" }], ...patch });
function order(id: string, patch: Partial<WorkOrder> = {}) {
  return WorkOrder.parse({ id, dotId: "dot", title: id, description: "先分析，禁止发布", status: "working", plan: [],
    progress: null, inputRequired: null, result: null, createdAt: "2026-11-15T00:00:00Z", updatedAt: "2026-11-15T00:00:00Z",
    managed: managed(), ...patch });
}
const proposal = { reason: "先核对最可能改变结论的事实", steps: [
  { title: "复现并记录", kind: "execute", dependsOn: [], criteria: [1], expectedEvidence: "同版本复现及回归记录" },
  { title: "独立审查", kind: "review", dependsOn: [0], criteria: [1], expectedEvidence: "原产物、提交和检查结果" },
] };

it("步骤建议保留可验证字段，拒绝自依赖、循环、重复、无前置审查及权限/费用注入", () => {
  expect(StepPlanProposal.safeParse(proposal).success).toBe(true);
  for (const bad of [
    { ...proposal, runtimeId: "foreign" }, { ...proposal, budgetUsd: 0 },
    { ...proposal, steps: [{ ...proposal.steps[0], dependsOn: [0] }] },
    { ...proposal, steps: [proposal.steps[0], { ...proposal.steps[1], dependsOn: [0, 0] }] },
    { ...proposal, steps: [{ ...proposal.steps[1], dependsOn: [] }] },
    { ...proposal, steps: [proposal.steps[0], { ...proposal.steps[1], writeArea: "src" }] },
    { ...proposal, steps: [...proposal.steps, proposal.steps[0]] },
    { ...proposal, steps: [{ ...proposal.steps[0], criteria: [1, 1] }] },
    { ...proposal, steps: [{ ...proposal.steps[0], permission: "workspace_write" }] },
  ]) expect(StepPlanProposal.safeParse(bad).success).toBe(false);
});

it("建议必须覆盖现有验收并适用于原范围，不能绕开专用分工或恢复核实", () => {
  const p = StepPlanProposal.parse(proposal);
  const base = order("a");
  expect(stepPlanProblem(base, p)).toBeNull();
  for (const patch of [
    { scope: { kind: "materials" } }, { scope: { kind: "project", projectId: "p" } },
    { scope: { kind: "host", machineId: null } }, { workflowTurnsUsed: 3 }, { changedHead: "other" },
    { recovery: { turnId: "old", effectId: "effect", detectedAt: "now" } },
    { criteria: [...base.managed!.criteria, { id: "c2", title: "兼容", status: "pending" }] },
  ] as Partial<ManagedOrder>[]) expect(stepPlanProblem({ ...base, managed: managed(patch) }, p)).toBeTruthy();
  expect(stepPlanProblem(base, StepPlanProposal.parse({ ...proposal, steps: [{ ...proposal.steps[0], criteria: [2] }] }))).toMatch(/不存在/);
});

it("失败的上游阻止下游，不影响独立成果；总体只能部分交付，列明失败与未检查", () => {
  const a = order("a", { status: "completed", managed: managed({ criteria: [{ id: "c1", title: "回归", status: "passed", source: "owner", reviewedAt: "now", evidence: "已查看同版本产物" }] }) });
  const b = order("b", { managed: managed({ criteria: [{ id: "c1", title: "失败项", status: "failed" }] }) });
  const c = order("c", { managed: managed({ dependsOn: ["b"] }) });
  const report = taskCoordination([a, b, c])!;
  expect(report.complete).toBe(true);
  expect(report.status).toContain("部分交付");
  expect(report.delivered).toBe(1);
  expect(report.rows.map(r => r.state)).toEqual(["delivered", "failed", "blocked"]);
  expect(report.rows[2]!.next).toMatch(/修订/);
  expect(report.rows[2]!.unchecked).toEqual(["回归"]);
  expect(JSON.stringify(report)).not.toContain("全部交付");
});

it("依赖就绪需要完整目标与可复核的上游；取消、循环、缺失和证据清除均不放行", () => {
  const a = order("a", { status: "completed", managed: managed({ criteria: [{ id: "c1", title: "回归", status: "passed", source: "owner", reviewedAt: "now", evidence: "已查看同版本产物" }] }) });
  const b = order("b", { managed: managed({ dependsOn: ["a"] }) });
  const c = order("c");
  expect(taskCoordination([a, b, c])!.rows[1]!.dependencies[0]!.ready).toBe(true);
  expect(taskCoordination([a, b])!.complete).toBe(false);
  const duplicated = [a, b, c].map(o => ({ ...o, managed: { ...o.managed!, members: ["a", "a", "b"] } }));
  expect(taskCoordination(duplicated)!.complete).toBe(false);
  for (const bad of [
    { ...a, status: "canceled" as const },
    { ...a, managed: managed({ ...a.managed, changedHead: "new" }) },
    { ...a, managed: managed({ ...a.managed, dependsOn: ["b"] }) },
    { ...a, managed: managed({ criteria: [{ id: "c1", title: "回归", status: "passed", evidenceClearedAt: "now" }] }) },
  ]) expect(taskCoordination([bad, b, c])!.rows[1]!.dependencies[0]!.ready).toBe(false);
  expect(taskCoordination([a, { ...b, managed: managed({ dependsOn: ["unknown"] }) }, c])!.rows[1]!.state).toBe("blocked");
  const staleInput = { ...b, managed: managed({ dependsOn: ["a"], inputs: [{ workOrderId: "a", revision: 2, criterionId: "c1",
    summary: "old", sharedAt: "now", scopeId: "scope", generation: 1, sourceSessionId: "old" }] }) };
  expect(taskCoordination([a, staleInput, c])!.rows[1]!.reasons.join()).toContain("来源版本");
  const legacy = { ...a, managed: managed({ criteria: [{ id: "c1", title: "回归", status: "passed" }] }) };
  const legacyReport = taskCoordination([legacy, b, c])!;
  expect(legacyReport.delivered).toBe(0);
  expect(legacyReport.rows[0]!.reasons.join()).toContain("旧版未记录");
  expect(legacyReport.rows[1]!.dependencies[0]!.ready).toBe(false);
});

it("同工作区提示串行写入，前置步骤缺少本版核对依据不能就绪", () => {
  const a = order("a", { plan: [
    { id: "s1", title: "复现", status: "done", notes: null, agentIds: [], dependsOn: [], managed: { kind: "execute" } },
    { id: "s2", title: "修复", status: "pending", notes: null, agentIds: [], dependsOn: ["s1"], managed: { kind: "execute" } },
  ] });
  const report = taskCoordination([a, order("b"), order("c")])!;
  expect(report.conflicts[0]!.text).toMatch(/串行/);
  expect(report.rows[0]!.steps.map(s => s.state)).toEqual(["blocked", "waiting"]);
  const legacyProof = { ...a, plan: [{ ...a.plan[0]!, managed: { kind: "execute" as const,
    proof: { turnId: "t", verifiedAt: "now", runtimeHash: "rt" } } }, a.plan[1]!] };
  expect(taskCoordination([legacyProof, order("b"), order("c")])!.rows[0]!.steps[1]!.state).toBe("waiting");
});

it("关联平台失败优先于自述完成，别单/别轮/别工作区不能制造证据冲突", () => {
  const a = order("a", { managed: managed({ agentId: "ag" }) });
  const turn = { id: "turn", workOrderId: "a", agentId: "ag", report: { status: "done" }, checkRunId: "check" } as AgentTurn;
  const run = { id: "check", kind: "check", agentId: "ag", turnId: "turn", workspaceId: "ws", status: "failed", results: [] } as unknown as CheckRun;
  const group = [a, order("b"), order("c")];
  expect(taskCoordination(group, { workOrderId: "a", turn, run })!.rows[0]!.reasons.join()).toMatch(/自述完成.*平台/);
  for (const changed of [{ ...run, workspaceId: "other" }, { ...run, turnId: "other" }, { ...run, agentId: "other" }])
    expect(taskCoordination(group, { workOrderId: "a", turn, run: changed })!.rows[0]!.reasons).toEqual([]);
});

it("16 项稠密交接只在当前报告复用就绪结论，源证据失效时整条链待核实", () => {
  const members = Array.from({ length: 16 }, (_, i) => "member-" + i);
  const items = members.map((id, i) => order(id, { status: "completed", managed: managed({
    members, dependsOn: members.slice(0, i),
    criteria: [{ id: "c1", title: "回归", status: "passed", source: "owner", reviewedAt: "now", evidence: "已核对本版" }],
  }) }));
  const report = taskCoordination(items)!;
  expect(report.rows.flatMap(r => r.dependencies).filter(d => d.ready)).toHaveLength(120);
  items[0]!.managed!.criteria[0]!.evidenceClearedAt = "now";
  const changed = taskCoordination(items)!;
  expect(changed.rows.flatMap(r => r.dependencies).filter(d => d.ready)).toHaveLength(0);
  expect(changed.delivered).toBe(0);
});


it("失败、冲突、暂停、未知及迟到组合产生可审核待办，绝不携带原报告和命令正文", () => {
  const a = order("a", { managed: managed({ agentId: "ag", paused: true,
    recovery: { turnId: "turn", effectId: "fx", detectedAt: "now" } }) });
  const turn = { id: "turn", workOrderId: "a", agentId: "ag", status: "completed", checkRunId: "check",
    report: { status: "done", summary: "private-report", openIssues: "private-issues" },
    failure: { kind: "other", message: "private-message" } } as AgentTurn;
  const run = { id: "check", kind: "check", agentId: "ag", turnId: "turn", workspaceId: "ws", status: "failed",
    results: [{ name: "private-name", status: "failed", exitCode: 1, commandLine: "private-command", outputTail: "private-output" }] } as unknown as CheckRun;
  const before = JSON.stringify(a);
  const d = taskCoordination([a, order("b"), order("c")], { workOrderId: "a", turn, run })!.rows[0]!.diagnosis;
  expect(d.signals).toEqual(expect.arrayContaining(["failed", "conflict", "paused", "unknown"]));
  expect(d.execution?.checks).toEqual([{ number: 1, status: "failed", exitCode: 1 }]);
  expect(d.actions.map(x => x.kind)).toEqual(expect.arrayContaining(["inspect", "reconcile", "resume"]));
  expect(d.actions.some(x => x.kind === "retest")).toBe(false);
  expect(d.actions.every(x => x.approval === "owner_review")).toBe(true);
  expect(d.uncertainties.join()).toMatch(/根因尚未定位/);
  expect(JSON.stringify(d)).not.toContain("private-");
  expect(JSON.stringify(a)).toBe(before);
  const late = taskCoordination([a, order("b"), order("c")], { workOrderId: "a", turn: { ...turn, agentId: "old" }, run })!.rows[0]!.diagnosis;
  expect(late.signals).toContain("stale");
  expect(late.execution).toBeUndefined();
});

it("重验草案保留全部验收，失败项定向复验，未知轮次、专用分工和版本变化不产生可采用草案", () => {
  const a = order("a", { managed: managed({ criteria: [
    { id: "c1", title: "已通过", status: "passed", source: "owner", evidence: "proof", reviewedAt: "now" },
    { id: "c2", title: "失败", status: "failed" },
  ] }) });
  const p = retestProposal(a)!;
  expect(StepPlanProposal.safeParse(p).success).toBe(true);
  expect(p.steps[0]!.criteria).toEqual([1, 2]);
  expect(p.steps[1]!.criteria).toEqual([2]);
  expect(p.steps.at(-1)!.kind).toBe("review");
  for (const patch of [{ changedHead: "new" }, { workflowTurnsUsed: 1 },
    { recovery: { turnId: "old", effectId: "fx", detectedAt: "now" } }])
    expect(retestProposal({ ...a, managed: { ...a.managed!, ...patch } })).toBeNull();
  const erased = { ...a, managed: { ...a.managed!, criteria: a.managed!.criteria.map(c => ({ ...c, evidenceClearedAt: "now" })) } };
  const d = taskCoordination([erased, order("b"), order("c")])!.rows[0]!.diagnosis;
  expect(d.criteria.every(c => !c.available && !c.turnId && !c.checkRunId)).toBe(true);
  expect(d.actions.some(a => a.kind === "handoff")).toBe(false);
});


it("完成状态与旧通过记录不能盖过当前关联失败轮次，独立下游保持等待", () => {
  const a = order("a", { status: "completed", managed: managed({ agentId: "ag", criteria: [
    { id: "c1", title: "回归", status: "passed", source: "owner", reviewedAt: "now", evidence: "原依据" },
  ] }) });
  const b = order("b", { managed: managed({ dependsOn: ["a"] }) });
  const turn = { id: "t", workOrderId: "a", agentId: "ag", status: "failed", report: null } as AgentTurn;
  const report = taskCoordination([a, b, order("c")], { workOrderId: "a", turn })!;
  expect(report.delivered).toBe(0);
  expect(report.rows[1]!.dependencies[0]!.ready).toBe(false);
  expect(report.rows[0]!.diagnosis.signals).toContain("failed");
  expect(report.rows[0]!.diagnosis.actions.some(a => a.kind === "handoff" || a.kind === "retest")).toBe(false);
  expect(report.rows[0]!.diagnosis.uncertainties.join()).toContain("另建关联目标");
  expect(retestProposal(a, { workOrderId: "a", turn })).toBeNull();
});

it("旧验收已通过但新执行或检查点收尾失败，活跃单重验覆盖原项且不改变原证据", () => {
  const a = order("a", { managed: managed({ agentId: "ag", criteria: [
    { id: "c1", title: "回归", status: "passed", source: "owner", reviewedAt: "now", evidence: "原依据" },
    { id: "c2", title: "说明", status: "na", source: "owner", reviewedAt: "now", evidence: "原依据" },
  ] }) });
  const before = JSON.stringify(a);
  for (const state of [{ status: "failed" }, { status: "completed", checkpointError: "failed" }]) {
    const turn = { id: "t", workOrderId: "a", agentId: "ag", ...state, report: null } as AgentTurn;
    const evidence = { workOrderId: "a", turn };
    const d = taskDiagnosis(a, evidence);
    expect(d.signals).not.toContain("review");
    expect(d.actions.find(x => x.kind === "retest")?.criteria).toEqual([1, 2]);
    expect(retestProposal(a, evidence)?.steps[1]?.criteria).toEqual([1, 2]);
    expect(JSON.stringify(a)).toBe(before);
  }
});


it("C30 C31：同状态的不同实际成果仅由本人摘要区分，来源、修订、授权和清除使旧摘要失效", () => {
  const grant = { sourceSessionId: "source", sourceGeneration: 1, coordinatorId: "chief", coordinatorSessionId: "chief-session", coordinatorGeneration: 1 };
  const base = order("a", { status: "completed", managed: managed({ coordination: { origin: { dotId: "chief", sessionId: "chief-session" }, coordinatorId: "chief", consents: [] },
    criteria: [{ id: "c1", title: "结果", status: "passed", source: "owner", reviewedAt: "now", evidence: "private-source-body" }] }) });
  const fingerprint = deliverySummaryFingerprint(base)!;
  const withSummary = (summary: string) => ({ ...base, managed: { ...base.managed!, deliverySummaryVersion: 1,
    deliverySummary: { ...grant, version: 1, sourceFingerprint: fingerprint, summary, approvedAt: "now" } } });
  expect(approvedDeliverySummary(withSummary("导出结果可用，仍未检查安装"), grant)).toBe("导出结果可用，仍未检查安装");
  expect(approvedDeliverySummary(withSummary("文稿草案可预览，尚未认可"), grant)).toBe("文稿草案可预览，尚未认可");
  expect(approvedDeliverySummary(base, grant)).toBeUndefined();
  const approved = withSummary("结果可预览");
  for (const changed of [
    { ...approved, managed: { ...approved.managed!, revision: 2 } },
    { ...approved, managed: { ...approved.managed!, deliverySummaryVersion: 2 } },
    { ...approved, managed: { ...approved.managed!, criteria: [{ ...base.managed!.criteria[0]!, evidence: "changed-private-body" }] } },
    { ...approved, managed: { ...approved.managed!, criteria: [{ ...base.managed!.criteria[0]!, evidenceClearedAt: "now" }] } },
    { ...approved, managed: { ...approved.managed!, deliverySummary: { ...approved.managed!.deliverySummary!, clearedAt: "now" } } },
  ]) expect(approvedDeliverySummary(changed, grant)).toBeUndefined();
  expect(approvedDeliverySummary(approved, { ...grant, coordinatorGeneration: 2 })).toBeUndefined();
  expect(approvedDeliverySummary(approved, { ...grant, sourceSessionId: "new-source" })).toBeUndefined();
  for (const text of ["C:/private/report.txt", "/home/owner/private/report", "\\\\private\\report", "```private report```", "https://private.invalid/report", "Bearer private_secret_value"])
    expect(DeliverySummaryText.safeParse(text).success).toBe(false);
});

it("C32 C33：检查、环境、执行、来源与未知结果分别给接续，原验收保留且连续失败不再生成尝试", () => {
  const base = order("a", { managed: managed({ agentId: "ag", criteria: [{ id: "c1", title: "原验收", status: "failed" }] }) });
  const turn = { id: "t", workOrderId: "a", agentId: "ag", ordinal: 2, status: "completed", checkRunId: "r", report: { status: "done", summary: "private-report" } } as AgentTurn;
  const run = { id: "r", turnId: "t", agentId: "ag", workspaceId: "ws", kind: "check", status: "failed", results: [] } as unknown as CheckRun;
  const check = { workOrderId: "a", turn, run };
  expect(taskDiagnosis(base, check).cause).toBe("check");
  expect(retestProposal(base, check)?.steps[0]!.title).toContain("失败检查");
  const env = { ...check, queueReason: "host_environment" as const };
  expect(taskDiagnosis(base, env).cause).toBe("environment");
  expect(retestProposal(base, env)?.steps[1]!.title).toContain("环境满足");
  const execution = { workOrderId: "a", turn: { ...turn, checkRunId: null, status: "failed" as const } };
  expect(taskDiagnosis(base, execution).cause).toBe("execution");
  expect(retestProposal(base, execution)?.steps[0]!.title).toContain("执行失败");
  const changed = { ...base, managed: { ...base.managed!, changedHead: "new" } };
  expect(taskDiagnosis(changed, check).cause).toBe("source");
  expect(retestProposal(changed, check)).toBeNull();
  const unknown = { ...base, managed: { ...base.managed!, recovery: { turnId: "t", effectId: "fx", detectedAt: "now" } } };
  expect(taskDiagnosis(unknown, check).cause).toBe("unknown");
  expect(retestProposal(unknown, check)).toBeNull();
  const repeated = { ...check, previousFailed: true };
  expect(taskDiagnosis(base, repeated).signals).toContain("repeated");
  expect(taskDiagnosis(base, repeated).actions.some(a => a.kind === "retest")).toBe(false);
  expect(retestProposal(base, repeated)).toBeNull();
  for (const e of [check, env, execution]) expect(retestProposal(base, e)?.steps[0]!.criteria).toEqual([1]);
  expect(JSON.stringify(taskDiagnosis(base, check))).not.toContain("private-report");
});
