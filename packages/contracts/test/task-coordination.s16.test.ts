// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder, type AgentTurn, type CheckRun } from "../src/entities.ts";
import { type ManagedOrder } from "../src/goals.ts";
import { coordinationEvidence, deliverySummaryFingerprint, taskContinuation, taskCoordination, taskDiagnosis,
  taskDuties, taskSourceFingerprint } from "../src/task-coordination.ts";

const head = "a".repeat(40);
const members = ["source", "dependent", "independent"];
const managed = (patch: Partial<ManagedOrder> = {}): ManagedOrder => ({ goalId: "goal", goalTitle: "实现、复核与说明",
  revision: 1, scope: { kind: "project", projectId: "project", workspaceId: "workspace" }, members,
  dependsOn: [], paused: false, history: [], criteria: [
    { id: "criterion", title: "核对同版本产物", status: "passed", source: "owner", reviewedAt: "now", evidence: "private-owner-evidence" },
  ], ...patch });
function order(id: string, patch: Partial<WorkOrder> = {}) {
  return WorkOrder.parse({ id, dotId: "specialist", title: id, description: "仅内部核对，禁止发布和外发", status: "completed",
    plan: [], progress: null, inputRequired: null, result: null, createdAt: "2026-12-27T00:00:00Z",
    updatedAt: "2026-12-27T00:00:00Z", managed: managed(), ...patch });
}
function fixture() {
  const proof = (turnId: string, checkRunId?: string) => ({ revision: 1, turnId, checkRunId,
    proofHead: head, runtimeHash: "runtime", verifiedAt: "now" });
  const source = order("source", { managed: managed({ agentId: "reviewer", verifiedHead: head }), plan: [
    { id: "write", title: "实现", status: "done", agentIds: ["writer"], dependsOn: [], notes: null,
      managed: { kind: "execute", proof: proof("write-turn") } },
    { id: "review", title: "独立复核", status: "done", agentIds: ["reviewer"], dependsOn: ["write"], notes: null,
      managed: { kind: "review", proof: proof("review-turn", "review-check") } },
  ] });
  const dependent = order("dependent", { status: "working", managed: managed({ dependsOn: [source.id], criteria: [
    { id: "dependent-criterion", title: "等待最小交接", status: "pending" },
  ] }) });
  const independent = order("independent");
  const turns = [
    { id: "write-turn", agentId: "writer", workOrderId: source.id, ordinal: 0, status: "completed",
      checkpointCommit: head, report: { status: "done", summary: "private-writer-report" } },
    { id: "review-turn", agentId: "reviewer", workOrderId: source.id, ordinal: 0, status: "completed",
      checkpointUnchangedHead: head, checkRunId: "review-check", report: { status: "done", summary: "private-review-report" } },
  ] as unknown as AgentTurn[];
  const run = { id: "review-check", kind: "check", turnId: "review-turn", agentId: "reviewer", workspaceId: "workspace",
    status: "passed", headCommit: head, tree: "b".repeat(40), results: [] } as unknown as CheckRun;
  return { orders: [source, dependent, independent], turns, run };
}

it("S16 先实现再复核：缺轮次、缺必需检查和在途检查均不能用旧通过记录交付或放行依赖", () => {
  const f = fixture(), source = f.orders[0]!;
  const missingTurn = coordinationEvidence(source, f.turns.slice(0, 1), []);
  const missingCheck = coordinationEvidence(source, f.turns, []);
  const runningCheck = coordinationEvidence(source, f.turns, [{ ...f.run, status: "running" }]);
  const runningTurn = coordinationEvidence(source, [f.turns[0]!, { ...f.turns[1]!, status: "running" }], [f.run]);
  const before = JSON.stringify(f);
  for (const evidence of [undefined, missingTurn, missingCheck, runningCheck, runningTurn]) {
    const report = taskCoordination(f.orders, evidence)!;
    expect(report.delivered).toBe(1);
    expect(report.rows.map(r => r.state)).toEqual(["blocked", "waiting", "delivered"]);
    expect(report.rows[0]!.reasons.join()).toContain("尚未核实");
    expect(report.rows[0]!.next).toContain("不要重发");
    expect(report.rows[1]!.dependencies[0]!.ready).toBe(false);
    expect(report.status).toContain("部分交付");
    const diagnosis = report.rows[0]!.diagnosis;
    expect(diagnosis.signals).toContain("unknown");
    expect(diagnosis.signals).not.toContain("review");
    expect(diagnosis.actions.map(a => a.kind)).toContain("reconcile");
    expect(diagnosis.actions.some(a => a.kind === "handoff" || a.kind === "retest")).toBe(false);
    expect(taskContinuation(source, evidence).needsReconciliation).toBe(true);
    expect(deliverySummaryFingerprint(source, evidence)).toBeNull();
    expect(taskDuties(f.orders, evidence).duties.find(d => d.workOrderId === source.id)?.kind).toBe("reconcile");
    expect(JSON.stringify(report)).not.toContain("private-");
  }
  expect(JSON.stringify(f)).toBe(before);
});

it("S16 断线重建→原检查完成→迟到失败：按当前原轮次重算，独立成果保留且读取幂等", () => {
  const f = fixture(), source = f.orders[0]!;
  const missing = coordinationEvidence(source, f.turns, []);
  const originalSource = taskSourceFingerprint(source, missing);
  for (const day of [27, 28, 29]) {
    const restored = JSON.parse(JSON.stringify(f)) as ReturnType<typeof fixture>;
    restored.orders[0]!.updatedAt = `2026-12-${day}T00:00:00Z`;
    const read = (run?: CheckRun) => {
      const evidence = coordinationEvidence(restored.orders[0]!, restored.turns, run ? [run] : []);
      return { evidence, report: taskCoordination(restored.orders, evidence)! };
    };
    const before = JSON.stringify(restored);
    const unresolved = read();
    expect(unresolved.report.delivered).toBe(1);
    expect(taskSourceFingerprint(restored.orders[0]!, unresolved.evidence)).toBe(originalSource);
    const passed = read(restored.run);
    expect(passed.report.delivered).toBe(2);
    expect(passed.report.rows[1]!.dependencies[0]!.ready).toBe(true);
    expect(passed.report.rows[1]!.state).toBe("ready");
    expect(taskSourceFingerprint(restored.orders[0]!, passed.evidence)).not.toBe(originalSource);
    expect(taskContinuation(restored.orders[0]!, passed.evidence).needsReconciliation).toBe(false);
    expect(read(restored.run).report).toEqual(passed.report);
    const failed = read({ ...restored.run, status: "failed" });
    expect(failed.report.delivered).toBe(1);
    expect(failed.report.rows[1]!.dependencies[0]!.ready).toBe(false);
    expect(failed.report.rows[0]!.diagnosis.signals).toEqual(expect.arrayContaining(["failed", "conflict"]));
    expect(failed.report.rows[2]!.state).toBe("delivered");
    expect(JSON.stringify(restored)).toBe(before);
  }
});

it("S16 错检查保持来源过期，在途工作保持运行中，合法无平台检查的轮次仍可验收交付", () => {
  const f = fixture(), source = f.orders[0]!, evidence = coordinationEvidence(source, f.turns, [f.run]);
  const foreign = { ...evidence, run: { ...f.run, workspaceId: "foreign-workspace" } };
  expect(taskDiagnosis(source, foreign).cause).toBe("source");
  expect(taskDiagnosis(source, foreign).signals).not.toContain("unknown");
  expect(taskDiagnosis(source, foreign).signals).not.toContain("review");
  expect(taskCoordination(f.orders, foreign)!.rows[1]!.dependencies[0]!.ready).toBe(false);
  const working = { ...source, status: "working" as const };
  const active = coordinationEvidence(working, f.turns, [{ ...f.run, status: "running" }]);
  expect(taskCoordination([working, ...f.orders.slice(1)], active)!.rows[0]!.state).toBe("running");
  expect(taskDiagnosis(working, active).signals).not.toContain("review");
  expect(taskDiagnosis(working, active).signals).not.toContain("unknown");
  const noCheck = { ...source, plan: source.plan.map(s => s.id === "review" ? {
    ...s, managed: { ...s.managed!, proof: { ...s.managed!.proof!, checkRunId: undefined } },
  } : s) };
  const withoutCheck = coordinationEvidence(noCheck, [f.turns[0]!, { ...f.turns[1]!, checkRunId: null }], []);
  expect(taskCoordination([noCheck, ...f.orders.slice(1)], withoutCheck)!.delivered).toBe(2);
  expect(taskDiagnosis(noCheck, withoutCheck).signals).not.toContain("unknown");
});
