// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder, type AgentTurn } from "../src/entities.ts";
import { coordinationEvidence, investigationContinuation } from "../src/task-coordination.ts";
import { createFailureDraft, failureDraftCurrent, failureFactsProblem, failureRevisionDraft,
  investigationRevisionProblem, taskFailureReview, FAILURE_DRAFT_TTL_MS } from "../src/task-failure-review.ts";

const order = WorkOrder.parse({ id: "a", dotId: "worker", title: "核查", description: "只在原目录核查，禁止删除、联网、发布",
  status: "working", plan: [], progress: null, inputRequired: null, result: null, createdAt: "now", updatedAt: "now",
  managed: { goalId: "g", goalTitle: "原目标", revision: 1, members: ["a"], dependsOn: [], paused: false, history: [],
    scope: { kind: "materials" }, criteria: [{ id: "c", title: "回归有依据", status: "failed" }] } });
const supplied = { fact: "已对照本版产物确认旧夹具版本不匹配", evidence: "case-12 与本版 tree-42 的核对记录",
  action: "只修正该夹具并申请原检查复验", unknowns: "新增执行尚未批准" };

it("S3 prepares failure facts, revision impact and new cost without a model or owner-written report", () => {
  const before = JSON.stringify(order), review = taskFailureReview(order)!;
  expect(review.fields.fact).toContain("失败 1");
  expect(review.fields.evidence).toContain("原验收项 1");
  expect(review.fields.action).toContain("保留原限制");
  expect(review.additionalCost).toContain("新增执行轮次");
  const material = { ...createFailureDraft(review, 100), ...supplied };
  expect(failureRevisionDraft(order, undefined, material, false, true, true, 101)).toBeNull();
  const draft = failureRevisionDraft(order, undefined, material, true, true, true, 101)!;
  expect(draft.description).toContain(order.description);
  expect(draft.criteria).toEqual(["回归有依据"]);
  expect(investigationRevisionProblem(order, undefined, draft)).toBeNull();
  expect(JSON.stringify(order)).toBe(before);
  expect(draft).not.toHaveProperty("runtimeId");
  expect(draft).not.toHaveProperty("reserveUsd");
  for (const status of ["failed", "partially_completed", "completed", "canceled", "rejected"] as const)
    expect(taskFailureReview({ ...order, status })).toBeNull();
});

it("S3 expires a local draft and never reuses it for another order, version, budget or repair state", () => {
  const review = taskFailureReview(order)!, draft = createFailureDraft(review, 100);
  expect(failureDraftCurrent(draft, review, 101)).toBe(true);
  expect(failureDraftCurrent(draft, review, 100 + FAILURE_DRAFT_TTL_MS)).toBe(false);
  for (const changed of [
    { ...order, id: "other" }, { ...order, description: "禁止改文件" },
    { ...order, budget: { ...order.budget, costUsd: 2 } },
    { ...order, managed: { ...order.managed!, revision: 2 } },
    { ...order, managed: { ...order.managed!, repairUsed: true as const } },
  ]) expect(failureDraftCurrent(draft, taskFailureReview(changed)!, 101)).toBe(false);
});

it("S3 repeated failure cannot use empty statements, automatic seeds or old facts to reopen work", () => {
  const repeated = { ...order, managed: { ...order.managed!, agentId: "ag" } };
  const turns = [1, 2].map(ordinal => ({ id: "t" + ordinal, ordinal, agentId: "ag", workOrderId: order.id,
    status: "completed", report: { status: "failed", summary: "private report, never copy" },
    spend: { seq: 1, costUsd: 0.2, source: "token_estimate", complete: true } })) as AgentTurn[];
  const evidence = coordinationEvidence(repeated, turns, []), review = taskFailureReview(repeated, evidence)!;
  expect(review.repeated).toBe(true);
  expect(JSON.stringify(review)).not.toContain("private report, never copy");
  for (const text of [" ", "无新增证据", "没有新事实", "待填写", "同上"])
    expect(failureFactsProblem(repeated, review, text, text)).toBeTruthy();
  expect(failureFactsProblem(repeated, review, review.fields.fact, review.fields.evidence)).toBeTruthy();
  expect(failureFactsProblem(repeated, review, supplied.fact, supplied.evidence)).toBeNull();
  const material = { ...createFailureDraft(review, 100), ...supplied };
  const draft = failureRevisionDraft(repeated, evidence, material, true, true, true, 101)!;
  expect(investigationRevisionProblem(repeated, evidence, draft)).toBeNull();
  const changed = { ...repeated, managed: { ...repeated.managed!, history: [{ revision: 1,
    description: supplied.fact + supplied.evidence, criteria: [], changedAt: "before" }] } };
  expect(failureFactsProblem(changed, taskFailureReview(changed, evidence)!, supplied.fact, supplied.evidence)).toBeTruthy();
});

it("S3 missing or late fees remain unknown; new evidence or a cleared source invalidates the draft", () => {
  const active = { ...order, managed: { ...order.managed!, agentId: "ag" } };
  const turn = { id: "t1", agentId: "ag", workOrderId: order.id, ordinal: 1, status: "completed",
    report: { status: "failed", summary: "private" } } as AgentTurn;
  const evidence = coordinationEvidence(active, [turn], []), review = taskFailureReview(active, evidence)!;
  expect(review.costsUnknown).toBe(true);
  expect(review.costRows[0]).toMatchObject({ knownUsd: null, complete: false });
  const material = { ...createFailureDraft(review, 100), ...supplied };
  expect(failureRevisionDraft(active, evidence, material, true, true, true, 101)).toBeNull();
  const paid = coordinationEvidence(active, [{ ...turn, spend: { seq: 1, costUsd: 0.2, complete: true, source: "token_estimate" } } as AgentTurn], []);
  expect(failureDraftCurrent(material, taskFailureReview(active, paid)!, 101)).toBe(false);
  const cleared = { ...active, managed: { ...active.managed!, criteria: [{ ...active.managed!.criteria[0]!, evidenceClearedAt: "later" }] } };
  expect(failureDraftCurrent(material, taskFailureReview(cleared, evidence)!, 101)).toBe(false);
});

it("S3 validates legacy investigation bodies inside the transaction while leaving plain owner revisions unchanged", () => {
  const review = taskFailureReview(order)!;
  const draft = investigationContinuation(order, undefined, { sourceFingerprint: review.sourceFingerprint, ...supplied,
    confirmed: true, constraintsReviewed: true, costsReviewed: true })!;
  expect(investigationRevisionProblem(order, undefined, draft)).toBeNull();
  for (const bad of [
    { ...draft, description: "无" },
    { ...draft, description: draft.description.replace(supplied.fact, "无新增证据") },
    { ...draft, description: draft.description.replace(supplied.evidence, "   ") },
    { ...draft, criteria: ["删除原验收"] }, { ...draft, steps: [{ title: "越界" }] },
    { ...draft, expectedInvestigationFingerprint: "0".repeat(64) },
  ]) expect(investigationRevisionProblem(order, undefined, bad)).toBeTruthy();
  expect(investigationRevisionProblem(order, undefined, { description: "本人明确改变要求", criteria: ["新验收"] })).toBeNull();
});
