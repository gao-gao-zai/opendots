// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { coordinationEvidence, decodeStepDraft, taskInvestigation, type WorkOrder } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { managedTools } from "../config-changes/tools.ts";
import { withGoalTools } from "./goal-tools.ts";

const binding = { goalId: "goal", dotId: "dot_1", workOrderId: "wo_1", sessionId: "managed:one", scopeId: "scope", revision: 1, generation: 1 };
const dl = fx.delivery({ managed: binding, sessionId: binding.sessionId, userInputSource: "user", status: "delivered" });
const order = fx.workOrder({ status: "working", description: "禁止发布，禁止外发", managed: {
  goalId: "goal", goalTitle: "接续", revision: 1, scope: { kind: "project", projectId: "p", workspaceId: "ws_1" },
  members: ["wo_1"], agentId: "ag_1", history: [], dependsOn: [], paused: false,
  criteria: [{ id: "c1", title: "失败项", status: "failed" }, { id: "c2", title: "兼容性", status: "pending" }],
} });
const failed = fx.agentTurn({ id: "t2", ordinal: 2, workOrderId: order.id, status: "failed", completedAt: "2026-11-15T01:00:00Z" });
const previous = fx.agentTurn({ ...failed, id: "t1", ordinal: 1 });
const evidence = coordinationEvidence(order, [failed, previous], []);

it("C59：连续失败仍可经真实专业工具生成只读调查材料，不能转成追加执行草案", () => {
  const before = JSON.stringify(order);
  const tools = withGoalTools(managedTools(dl), dl, () => order, { evidence: () => evidence });
  const text = tools.invoke("goal_diagnose", {});
  expect(text).toContain("只读调查核对清单");
  expect(text).toContain("与上次失败相比新增了什么");
  expect(text).toContain("解除条件");
  expect(text).toContain("申请下一步（仅草稿）");
  expect(text).toContain("原验收项全部保留：1、2");
  expect(text).toContain("费用及剩余额度核对");
  expect(decodeStepDraft(tools.invoke("goal_retest", {}))).toBeNull();
  expect(decodeStepDraft(JSON.stringify(taskInvestigation(order, evidence)))).toBeNull();
  expect(JSON.stringify(order)).toBe(before);
});

it("C59：跨日重建保留阻塞、未知回执优先，费用未知不能当零；不取原报告正文", () => {
  const unknown = { ...evidence, turn: { ...failed, finishLost: true as const, failure: { kind: "other" as const, message: "private-message" } } };
  const get = (o: WorkOrder) => withGoalTools(managedTools(dl), dl, () => o, { evidence: () => unknown });
  const text = get(order).invoke("goal_continue", {});
  const reloaded = JSON.parse(JSON.stringify(order)) as WorkOrder;
  expect(get(reloaded).invoke("goal_continue", {})).toBe(text);
  expect(text).toContain("原动作是否已发生");
  expect(text).toContain("未知不能视作零费用");
  expect(text).toContain("重启或修改本工作表不能解除连续失败拦截");
  expect(text).not.toContain("private-message");
  expect(get(order).invoke("goal_diagnose", { workOrderId: "foreign" })).toContain("不符");
});

it("C59：改口、证据清除、预算与来源变化使旧工作表指纹失效；旧版正文不进入新清单", () => {
  const original = taskInvestigation(order, evidence)!;
  const changes: WorkOrder[] = [
    { ...order, description: "新增禁止部署" },
    { ...order, budget: { ...order.budget, costUsd: 2 } },
    { ...order, managed: { ...order.managed!, changedHead: "new-head" } },
    { ...order, managed: { ...order.managed!, criteria: order.managed!.criteria.map(c => ({ ...c, evidenceClearedAt: "now" })) } },
    { ...order, managed: { ...order.managed!, revision: 2, history: [{ revision: 1, changedAt: "now", description: "private-old-requirements", criteria: order.managed!.criteria }] } },
  ];
  for (const changed of changes) {
    const current = taskInvestigation(changed, evidence)!;
    expect(current.sourceFingerprint).not.toBe(original.sourceFingerprint);
    expect(current.text).not.toContain("private-old-requirements");
  }
  let current = order;
  const tools = withGoalTools(managedTools(dl), dl, () => current, { evidence: () => evidence });
  current = changes.at(-1)!;
  expect(tools.invoke("goal_diagnose", {})).toContain("不符");
});

it("C59：检查、环境及连续失败采用不同核对事实，材料不把环境阻塞误判为代码缺陷", () => {
  const queued = taskInvestigation(order, { ...evidence, queueReason: "cost_cap" })!;
  expect(queued.text).toContain("具体未满足的前置条件");
  expect(queued.text).toContain("额度恢复也不等于批准新增费用");
  const run = fx.checkRun({ status: "failed", turnId: failed.id, headCommit: "head" });
  const checked = taskInvestigation(order, { ...evidence, previousFailed: false,
    turn: { ...failed, status: "completed", checkpointCommit: "head", checkRunId: run.id }, run })!;
  expect(checked.text).toContain("失败检查是否检验了同一产物");
  expect(checked.text).not.toContain("与上次失败相比");
  expect(taskInvestigation({ ...order, status: "canceled" }, evidence)).toBeNull();
  expect(taskInvestigation(fx.workOrder(), undefined)).toBeNull();
});
