// SPDX-License-Identifier: GPL-3.0-or-later
import { Children, createElement, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { GoalCoordinationAdoption, type GoalCoordinationAnswer, type GoalCoordinationRequest } from "@opendots/contracts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { CoordinationDraft, CoordinationRevision, RetainedCoordinationDraft, coordinationRevision, remainingCoordinationText } from "./CoordinationDraft.tsx";
import { GoalTransfer } from "./GoalTransfer.tsx";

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

const additions = [
  { title: "已采用的第一项", description: "第一项要求", criteria: ["第一项验收"] },
  { title: "核对日期", description: "保留原出处\n逐条核对日期", criteria: ["注明时间", "列出例外"] },
  { title: "补充风险说明", description: "<script>不可执行的纯文本</script>", criteria: ["仅供本人核对"] },
];
const extension: GoalCoordinationAnswer = { result: "协调回答不应进入带回文本", basis: "a".repeat(64),
  draft: { kind: "extend", additions } };

function transfers(node: ReactNode): { done: (id: string) => void }[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<{ children?: ReactNode; done: (id: string) => void }>(child)) return [];
    return child.type === GoalTransfer ? [child.props] : transfers(child.props.children);
  });
}

it("C57 采用一项后，实际转交成功回调带回全部其余原建议，不携带原回执或扩充授权", () => {
  const done = vi.fn();
  const tree = CoordinationDraft({ answer: extension, source, orders: [order, child],
    d: { dots: [], projects: [], machines: [], runtimes: [], workspaces: [] }, done });
  const candidates = transfers(tree);
  expect(candidates).toHaveLength(3);
  candidates[0]!.done("new-order");
  const [message, id, text] = done.mock.calls[0]!;
  expect(message).toContain("协调追加已登记");
  expect(id).toBe("new-order");
  for (const item of additions.slice(1)) {
    for (const value of [item.title, item.description, ...item.criteria]) expect(text).toContain(value);
  }
  for (const value of [additions[0]!.title, source.commandId, source.origin.sessionId, extension.basis, extension.result,
    "confirmed", "reserveUsd", "runtimeId"]) expect(text).not.toContain(value);
  expect(extension.draft).toEqual({ kind: "extend", additions });
});

it("C57 采用中间项仍保留前后建议；仅一项或修订时沿用正常完成路径", () => {
  const text = remainingCoordinationText(extension, 1)!;
  expect(text).toContain(additions[0]!.title);
  expect(text).toContain(additions[2]!.title);
  expect(text).not.toContain(additions[1]!.title);
  expect(remainingCoordinationText({ ...extension, draft: { kind: "extend", additions: [additions[0]!] } }, 0)).toBeUndefined();
  expect(remainingCoordinationText({ ...extension, draft: undefined }, 0)).toBeUndefined();
  expect(remainingCoordinationText({ ...extension, draft: { kind: "revise", workOrderId: "a", revision: 1,
    proposal: "核对", reason: "要求更新" } }, 0)).toBeUndefined();
});

it("C57 保留面板只提供可复制文本，说明窗口生命周期、原建议边界与重新协调要求", () => {
  const text = remainingCoordinationText(extension, 0)!;
  const html = ssr()(createElement(RetainedCoordinationDraft, { text }));
  for (const value of ["尚未采用的协调建议", "复制其余协调建议", "原协调回执不可再用于采用其余建议",
    "保留各项最近编辑的标题、要求和验收清单", "重新协调并逐项批准", "可能再次计费", "关闭、刷新或切换会话后清除",
    "核对日期", "列出例外"]) expect(html).toContain(value);
  expect(html).toMatch(/<textarea[^>]*\breadonly\b/i);
  expect(html).toContain("&lt;script&gt;");
  for (const value of ["<script>", "<button", "<form", "<a ", source.commandId, extension.basis]) expect(html).not.toContain(value);
});

it("C57 最大批次保留全部十五项原建议及多行验收内容", () => {
  const many = Array.from({ length: 16 }, (_, i) => ({ title: `建议 ${i}`, description: `要求 ${i}`,
    criteria: [`验收 ${i} A`, `验收 ${i} B`] }));
  const text = remainingCoordinationText({ ...extension, draft: { kind: "extend", additions: many } }, 7)!;
  for (const [index, item] of many.entries()) {
    if (index === 7) { expect(text).not.toContain(item.title + "\n"); continue; }
    for (const value of [item.title, item.description, ...item.criteria]) expect(text).toContain(value);
  }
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

it("C57 保留未采用项的最新编辑文本，不带入已采用项或执行参数", () => {
  const latest = { title: "修订草案", description: "只核对本地", criteria: ["保留原始依据"], owner: "private-owner" };
  const text = remainingCoordinationText(extension, 0, new Map([[1, latest]]))!;
  for (const part of [latest.title, latest.description, ...latest.criteria, additions[2]!.title]) expect(text).toContain(part);
  for (const part of [latest.owner, additions[0]!.title, additions[1]!.description]) expect(text).not.toContain(part);
});
