// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder, type AgentTurn } from "../src/entities.ts";
import { coordinationEvidence, investigationContinuation, retestProposal, taskContinuation, taskInvestigation } from "../src/task-coordination.ts";

const order = WorkOrder.parse({ id: "a", dotId: "worker", title: "核查", description: "只在原目录核查，禁止删除、联网、发布",
  status: "working", progress: null, inputRequired: null, result: null, createdAt: "now", updatedAt: "now",
  plan: [{ id: "s1", title: "核对原记录", status: "blocked", dependsOn: [], agentIds: [], notes: null, managed: { kind: "execute" } }],
  managed: { goalId: "g", goalTitle: "原目标", revision: 1, members: ["a"], dependsOn: [], paused: false, history: [],
    scope: { kind: "project", projectId: "p", workspaceId: "ws" },
    criteria: [{ id: "c", title: "回归有依据", status: "failed", rule: { checkName: "regression" } }],
    coordination: { origin: { dotId: "chief", sessionId: "session" }, coordinatorId: "chief", consents: [] } } });
const facts = (o = order, evidence?: Parameters<typeof taskInvestigation>[1]) => ({
  sourceFingerprint: taskInvestigation(o, evidence)!.sourceFingerprint, fact: "失败来自旧检查夹具，已对照新产物排除实现错误",
  evidence: "check-42 第 3 项；本人与产物 tree-42 对照", action: "仅修正该夹具并申请原检查复验",
  unknowns: "仍待独立复核；没有新增执行或费用授权", confirmed: true, constraintsReviewed: true, costsReviewed: true,
});

it("C76 confirmed evidence creates a minimal review draft preserving every restriction, criterion rule and original step", () => {
  const before = JSON.stringify(order), draft = investigationContinuation(order, undefined, facts())!;
  expect(draft.description).toContain(order.description);
  for (const part of [facts().fact, facts().evidence, facts().action, facts().unknowns, "未批准执行或新增费用", "禁止事项", "另行确认"])
    expect(draft.description).toContain(part);
  expect(draft.criteria).toEqual(["回归有依据"]);
  expect(draft.criterionRules).toEqual([{ checkName: "regression" }]);
  expect(draft.steps).toEqual([{ title: "核对原记录", kind: "execute", dependsOn: [] }]);
  expect(JSON.stringify(order)).toBe(before);
  for (const key of ["confirmed", "basis", "commandId", "reserveUsd", "runtimeId", "approvedAt"]) expect(draft).not.toHaveProperty(key);
});

it("C76 no facts, no evidence, unreviewed constraints/costs and added authority cannot generate a draft", () => {
  for (const patch of [{ fact: " " }, { evidence: "" }, { action: "" }, { unknowns: "" }, { confirmed: false },
    { constraintsReviewed: false }, { costsReviewed: false }, { runtimeId: "executor" }, { reserveUsd: 5 }, { approved: true }])
    expect(investigationContinuation(order, undefined, { ...facts(), ...patch })).toBeNull();
});

it("C76 changed requirements, budget, strategy, source and cleared evidence invalidate the original facts", () => {
  const variants: WorkOrder[] = [
    { ...order, description: "仅打包，禁止发布" }, { ...order, budget: { ...order.budget, costUsd: 8 } },
    { ...order, executionPolicy: { ...order.executionPolicy, strategy: "workflow" } },
    { ...order, managed: { ...order.managed!, coordination: { ...order.managed!.coordination!, coordinatorId: "other" } } },
    { ...order, managed: { ...order.managed!, criteria: [{ ...order.managed!.criteria[0]!, evidenceClearedAt: "later" }] } },
    { ...order, managed: { ...order.managed!, members: ["a", "b"] } },
    { ...order, managed: { ...order.managed!, revision: 2 } },
  ];
  for (const changed of variants) expect(investigationContinuation(changed, undefined, facts())).toBeNull();
  expect(taskInvestigation(order)!.sourceFingerprint).toBe(taskInvestigation(order, { workOrderId: order.id })!.sourceFingerprint);
});

it("C76 confirmed new facts produce revision material after repeated failures without reviving retest permission", () => {
  const repeated = { ...order, managed: { ...order.managed!, agentId: "ag" } };
  const turns = [1, 2].map(ordinal => ({ id: "t" + ordinal, ordinal, agentId: "ag", workOrderId: order.id,
    status: "completed", report: { status: "failed", summary: "private failure report" } })) as AgentTurn[];
  const evidence = coordinationEvidence(repeated, turns, []);
  expect(taskContinuation(repeated, evidence).stopAttempts).toBe(true);
  expect(investigationContinuation(repeated, evidence, facts(repeated, evidence))).not.toBeNull();
  expect(taskContinuation(repeated, evidence).stopAttempts).toBe(true);
  expect(retestProposal(repeated, evidence)).toBeNull();
  expect(investigationContinuation(repeated, evidence, facts(repeated, evidence))!.description).not.toContain("private failure report");
});

it("C76 text assertions cannot settle unknown execution, stale artifacts, active steps or dedicated workflow", () => {
  for (const changed of [
    { ...order, managed: { ...order.managed!, recovery: { turnId: "lost", effectId: "original", detectedAt: "now" } } },
    { ...order, managed: { ...order.managed!, changedHead: "new-head" } },
    { ...order, plan: [{ ...order.plan[0]!, status: "in_progress" as const }] },
    { ...order, managed: { ...order.managed!, workflowTurnsUsed: 3 } },
  ]) expect(investigationContinuation(changed, undefined, facts(changed))).toBeNull();
});
