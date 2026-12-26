// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { decodeStepDraft } from "@opendots/contracts";
import { managedTools } from "../config-changes/tools.ts";
import { fx } from "../store/fixtures.ts";
import { withGoalTools } from "./goal-tools.ts";

const binding = { goalId: "goal", dotId: "dot_1", workOrderId: "wo_1", sessionId: "managed:one", scopeId: "a", revision: 1, generation: 1 };
const dl = fx.delivery({ managed: binding, sessionId: binding.sessionId, userInputSource: "user", status: "delivered" });
const order = fx.workOrder({ status: "working", plan: [
  { id: "s1", title: "复现", managed: { kind: "execute" }, status: "in_progress", agentIds: ["a"], dependsOn: [], notes: null },
], managed: {
  goalId: binding.goalId, goalTitle: "核对交付", revision: 1, scope: { kind: "project", projectId: "one" },
  agentId: "a", history: [], dependsOn: [], paused: false, criteria: [
    { id: "c1", title: "回归", status: "pending" },
    { id: "c2", title: "兼容", status: "passed", checkRunId: "check_1", source: "check" },
    { id: "c3", title: "已清除", status: "pending", evidenceClearedAt: "now", evidence: "private-erased" },
  ],
} });

it("主控专业 Dot 能查本版目标和证据，只能建议变更并提交待验草稿", () => {
  const before = JSON.stringify(order);
  const { invoke, tools } = withGoalTools(managedTools(dl), dl, () => order);
  expect(tools.map(t => t.name)).toEqual(["read_guide", "goal_current", "goal_evidence", "goal_diagnose", "goal_propose", "step_submit"]);
  expect(invoke("goal_current", {})).toContain("核对交付");
  expect(invoke("goal_evidence", {})).toContain("check_1");
  expect(invoke("goal_evidence", {})).not.toContain("private-erased");
  expect(invoke("goal_propose", { proposal: "仅生成草稿", reason: "用户改口" })).toContain("变更草稿");
  expect(invoke("step_submit", { criterion: 1, summary: "复现记录" })).toContain("复现 → 回归");
  for (const args of [{ criterion: 1, summary: "通过", status: "passed" }, { criterion: 2, summary: "通过" },
    { criterion: 3, summary: "通过" }, { criterion: 1, summary: "通过", turnId: "forged" }]) {
    expect(invoke("step_submit", args)).toContain("不符");
  }
  expect(invoke("goal_current", { workOrderId: "wo_2" })).toContain("不符");
  expect(JSON.stringify(order)).toBe(before);
});

it("拒绝远程、旧会话、其他任务、跨版和执行中途发生的撤权或改派", () => {
  for (const input of [fx.delivery(), { ...dl, sessionId: "other" }, { ...dl, managed: { ...binding, audience: "other" } }]) {
    expect(withGoalTools(managedTools(input), input, () => order).tools.map(t => t.name)).toEqual(["read_guide"]);
  }
  let current = order;
  const { invoke } = withGoalTools(managedTools(dl), dl, () => current);
  for (current of [{ ...order, id: "other" }, { ...order, dotId: "new" }, { ...order, managed: { ...order.managed!, revision: 2 } },
    { ...order, managed: { ...order.managed!, paused: true } }]) expect(invoke("goal_evidence", {})).toContain("不符");
  current = { ...order, managed: { ...order.managed!, agentId: "new" } };
  expect(invoke("step_submit", { criterion: 1, summary: "复现记录" })).toContain("不符");
});

it("结构化步骤建议只覆盖本单原验收，拒绝越界字段、循环、无资格范围及运行中的替换", () => {
  const planned = fx.workOrder({ ...order, plan: [], managed: { ...order.managed!,
    scope: { kind: "project", projectId: "one", workspaceId: "fixed" },
    criteria: [{ id: "c1", title: "复现与回归", status: "pending" }], agentId: undefined } });
  let current = planned;
  const { tools, invoke } = withGoalTools(managedTools(dl), dl, () => current);
  const proposal = { reason: "先复现再修复，保留禁止发布", steps: [
    { title: "复现与修复", kind: "execute", dependsOn: [], criteria: [1], expectedEvidence: "失败复现及同版本回归", writeArea: "仅许可的项目文件" },
    { title: "独立审查", kind: "review", dependsOn: [0], criteria: [1], expectedEvidence: "原始产物与独立核对" },
  ] };
  expect(tools.map(t => t.name)).toContain("step_plan");
  const before = JSON.stringify(planned);
  expect(decodeStepDraft(invoke("step_plan", proposal))).toMatchObject({ kind: "opendots.step-plan.v1", ...binding, proposal });
  expect(JSON.stringify(planned)).toBe(before);
  for (const bad of [{ ...proposal, model: "paid" }, { ...proposal, steps: [{ ...proposal.steps[0], dependsOn: [0] }] },
    { ...proposal, steps: [{ ...proposal.steps[0], criteria: [2] }] }, { ...proposal, budgetUsd: 20 }])
    expect(decodeStepDraft(invoke("step_plan", bad))).toBeNull();
  current = { ...planned, plan: order.plan };
  expect(decodeStepDraft(invoke("step_plan", proposal))).toBeNull();
  current = { ...planned, managed: { ...planned.managed!, revision: 2 } };
  expect(decodeStepDraft(invoke("step_plan", proposal))).toBeNull();
  for (const m of [{ ...planned.managed!, scope: { kind: "materials" as const } }, { ...planned.managed!, workflowTurnsUsed: 3 }]) {
    const restricted = withGoalTools(managedTools(dl), dl, () => ({ ...planned, managed: m }));
    expect(restricted.tools.map(t => t.name)).not.toContain("step_plan");
  }
});


it("专业 Dot 用当前失败生成有来源的重验修订草案；诊断拒绝跨单参数并保留未知原因", () => {
  const failed = fx.workOrder({ ...order, plan: [], managed: { ...order.managed!, agentId: undefined,
    scope: { kind: "project", projectId: "one", workspaceId: "fixed" },
    criteria: [{ id: "c1", title: "回归", status: "failed", evidence: "private-source" }] } });
  let current = failed;
  const tools = withGoalTools(managedTools(dl), dl, () => current);
  const before = JSON.stringify(current);
  expect(JSON.parse(tools.invoke("goal_diagnose", {})).actions.map((a: { kind: string }) => a.kind)).toContain("retest");
  expect(tools.invoke("goal_diagnose", {})).not.toContain("private-source");
  expect(tools.invoke("goal_diagnose", { workOrderId: "other" })).toContain("不符");
  expect(decodeStepDraft(tools.invoke("goal_retest", {}))).toMatchObject({ ...binding,
    proposal: { steps: [{ title: "核对原产物、版本与失败范围" }, { title: "按失败事实最小修正并重验" }, { kind: "review" }] } });
  expect(JSON.stringify(current)).toBe(before);
  current = { ...failed, managed: { ...failed.managed!, revision: 2 } };
  expect(decodeStepDraft(tools.invoke("goal_retest", {}))).toBeNull();
});
