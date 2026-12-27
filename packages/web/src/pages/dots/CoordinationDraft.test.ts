// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { expect, it } from "vitest";
import { GoalCoordinationAdoption, type GoalCoordinationRequest } from "@opendots/contracts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { CoordinationDraft, CoordinationRevision, coordinationRevision } from "./CoordinationDraft.tsx";

const source: GoalCoordinationRequest = { commandId: "00000000-0000-4000-8000-000000000001", goalId: "g",
  origin: { dotId: "chief", sessionId: "session" }, generation: 1, prompt: "补充日期核对",
  revisions: [{ workOrderId: "a", revision: 1 }, { workOrderId: "b", revision: 1 }] };
const order = workOrder({ id: "a", description: "只读，不删除、不发布", managed: {
  goalId: "g", goalTitle: "目标", revision: 1, members: ["a", "b"], scope: { kind: "materials" },
  dependsOn: [], paused: false, history: [], criteria: [{ id: "c", title: "保留出处", status: "pending", rule: { checkName: "来源检查" } }],
} });
const child = workOrder({ ...order, id: "b", title: "受影响说明", managed: { ...order.managed!, dependsOn: ["a"] } });
it("C57 UI 修订草案保留原禁止事项和规则，显示可编辑字段、前后版本与受影响下游，渲染不提交", () => {
  const draft = coordinationRevision(order, "补充日期");
  expect(draft.description).toContain(order.description);
  expect(draft.criteria).toBe("保留出处");
  expect(draft.plan.criterionRules).toEqual([{ checkName: "来源检查" }]);
  const html = ssr()(createElement(CoordinationRevision, { wo: order, orders: [order, child],
    proposal: "补充日期", reason: "资料可能过旧", source, basis: "a".repeat(64),
    done: () => { throw Error("render must not adopt"); } }));
  for (const text of ["协调修订后的要求", "协调修订后的验收清单", "核对协调改动", "确认采用并保存新版本",
    "原要求 · 第 1 版", "采用后 · 第 2 版", "受影响说明", "不会自动重派、恢复或批准费用", order.description]) expect(html).toContain(text);
});
it("C57 UI 对象或版本变化时拒绝载入，采用协议拒绝执行器和费用字段", () => {
  const html = ssr()(createElement(CoordinationDraft, { answer: { result: "建议", basis: "a".repeat(64),
    draft: { kind: "revise", workOrderId: order.id, revision: 2, proposal: "调整", reason: "变更" } },
    source, orders: [order, child], d: { dots: [], projects: [], machines: [], runtimes: [], workspaces: [] }, done: () => {} }));
  expect(html).toContain("原修订对象或版本已变化");
  const payload = { workOrderId: "a", revision: 1, description: "编辑后的要求", criteria: ["核对"] };
  const request = { commandId: source.commandId, request: source, basis: "a".repeat(64), confirmed: true,
    change: { kind: "revise", payload } };
  expect(GoalCoordinationAdoption.safeParse(request).success).toBe(true);
  for (const extra of [{ runtimeId: "executor" }, { reserveUsd: 100 }, { allowMerge: true }])
    expect(GoalCoordinationAdoption.safeParse({ ...request, change: { kind: "revise", payload: { ...payload, ...extra } } }).success).toBe(false);
});
