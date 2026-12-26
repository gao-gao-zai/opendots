// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { dot } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { blankItem, clarificationStamp, globalProposalQuestions, needsClarification, partitionGoalItems,
  proposalItems, selectedGoalItems, type Directory, type ItemDraft, type SuggestedGoal } from "./goalDraft.ts";
import { continuationPreview } from "./goalContinuation.ts";

const scope = { kind: "materials" as const };
function draft(title: string, dependsOn: number[] = [], questions: string[] = []): ItemDraft {
  return { ...blankItem("dot_1", scope), title, description: "只读调查；不得删除、发布或外发", criteria: "有来源", dependsOn, questions };
}
describe("局部澄清和同目标接续", () => {
  it("一个歧义仅阻塞本项和依赖后代，独立分支完整保留原边", () => {
    const items = [draft("磁盘盘点"), draft("修复 A", [], ["哪个 A？"]), draft("修复说明", [1]), draft("复核盘点", [0])];
    const p = partitionGoalItems(items, () => true);
    expect(p).toEqual({ ready: [0, 3], deferred: [1, 2] });
    const selected = selectedGoalItems(items, p.ready);
    expect(selected.map(x => x.dependsOn)).toEqual([[], [0]]);
    expect(selected[1]?.description).toBe(items[3]?.description);
    expect(items[3]?.dependsOn).toEqual([0]);
    expect(partitionGoalItems(items, () => true, true).ready).toEqual([]);
    expect(partitionGoalItems(items, x => x.title !== "磁盘盘点").ready).toEqual([]);
  });
  it("澄清只对核对过的本项有效，换范围、改要求或依赖后必须重新确认", () => {
    const original = draft("修复", [], ["哪个项目？"]);
    const clarified = { ...original, clarifiedFor: clarificationStamp(original) };
    expect(needsClarification(clarified)).toBe(false);
    for (const changed of [{ description: "新要求" }, { scope: { kind: "host" as const, machineId: null } }, { dependsOn: [0] }]) {
      expect(needsClarification({ ...clarified, ...changed })).toBe(true);
    }
    const items = [draft("独立"), clarified, draft("后续", [1])];
    expect(partitionGoalItems(items, () => true).ready).toEqual([0, 1, 2]);
    expect(partitionGoalItems(items, () => true, false, { 0: "old" }).ready).toEqual([1, 2]);
    expect(partitionGoalItems([draft("非法", [1]), draft("后项")], () => true).ready).toEqual([1]);
  });
  it("历史问题保守全局阻塞，升级提案保留局部绑定和禁止项且不能暗选范围", () => {
    const suggestion: SuggestedGoal = { title: "目标", questions: ["哪个 A？"], items: [
      { title: "修复", description: "不得发布", criteria: ["测试"], dependsOn: [], scope, dotId: "dot_1", questions: ["哪个 A？"] }] };
    expect(globalProposalQuestions(suggestion)).toEqual(["哪个 A？"]);
    expect(globalProposalQuestions({ ...suggestion, globalQuestions: [] })).toEqual([]);
    const item = proposalItems(suggestion, "", null)[0]!;
    expect(item).toMatchObject({ scope: null, dotId: "", description: "不得发布", questions: ["哪个 A？"] });
    expect(needsClarification(item)).toBe(true);
  });
  const owner = dot({ id: "dot_1", currentSessionId: null });
  const chief = dot({ id: "chief", role: "chief", currentSessionId: null });
  const directory: Directory = { dots: [owner, chief], projects: [], machines: [], runtimes: [], workspaces: [] };
  const managed = { goalId: "goal", goalTitle: "原目标", revision: 2, members: ["old"], scope,
    criteria: [{ id: "c1", title: "检查", status: "pending" as const }], paused: false, dependsOn: [], history: [],
    goalBudgetUsd: 3, strictBudget: true,
    coordination: { origin: { dotId: chief.id, sessionId: null }, coordinatorId: chief.id, consents: [] } };
  const order = workOrder({ id: "old", dotId: owner.id, managed });
  it("后续必须映射原依赖到已建单，使用完整版本向量，并禁止再次追加已建项", () => {
    const items = [draft("先办"), draft("接续", [0])];
    const next = continuationPreview(directory, "goal", items, { 0: "old" }, [order], 1);
    expect(next).toMatchObject({ goalId: "goal", dependsOn: ["old"], revisions: [{ workOrderId: "old", revision: 2 }],
      item: { description: items[1]?.description }, consent: { chiefId: chief.id, confirmed: true } });
    expect(next?.item).not.toHaveProperty("budgetUsd"); // append inherits the original shared budget in core
    expect(continuationPreview(directory, "goal", items, { 0: "old", 1: "new" }, [order], 1)).toBeNull();
    expect(continuationPreview(directory, "goal", items, {}, [order], 1)).toBeNull();
    expect(continuationPreview(directory, "goal", items, { 0: "old" }, [], 1)).toBeNull();
    expect(continuationPreview(directory, "other", items, { 0: "old" }, [order], 1)).toBeNull();
    expect(continuationPreview(directory, "goal", items, { 0: "old" }, [order], 1, true)).toBeNull();
  });
  it("暂停、失败前置、缺成员、旧关联和未解局部问题均不自动续办或另起目标", () => {
    const items = [draft("先办"), draft("接续", [0])];
    for (const changed of [
      { ...order, managed: { ...managed, paused: true } },
      { ...order, status: "failed" as const },
      { ...order, managed: { ...managed, members: ["old", "missing"] } },
      { ...order, managed: { ...managed, coordination: undefined } },
    ]) expect(continuationPreview(directory, "goal", items, { 0: "old" }, [changed], 1)).toBeNull();
    expect(continuationPreview(directory, "goal", [items[0]!, draft("接续", [0], ["哪个？"])], { 0: "old" }, [order], 1)).toBeNull();
  });
});
