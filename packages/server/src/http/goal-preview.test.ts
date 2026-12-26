// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { goalProposalAnswer, proposalQuestions } from "./goal-preview.ts";

const item = { title: "交付", description: "只读调查，不删除、不发布", criteria: ["有证据"], dependsOn: [], candidate: null };
describe("提案澄清绑定的兼容边界", () => {
  it("历史全局问题保持全局，旧端始终读得到所有逐项疑问", () => {
    const legacy = goalProposalAnswer.parse({ title: "目标", questions: ["预算上限？"], items: [item] });
    expect(proposalQuestions(legacy)).toEqual({ globalQuestions: ["预算上限？"], questions: ["预算上限？"] });
    const bound = goalProposalAnswer.parse({ title: "目标", questions: [], items: [item,
      { ...item, title: "修复", questions: ["改哪个项目？"] }, { ...item, title: "说明", dependsOn: [1] }] });
    expect(proposalQuestions(bound)).toEqual({ globalQuestions: [], questions: ["改哪个项目？"] });
    expect(bound.items[1]?.questions).toEqual(["改哪个项目？"]);
    expect(bound.items[2]?.dependsOn).toEqual([1]);
    expect(bound.items[0]?.description).toContain("不删除、不发布");
  });
  it("混合全局和局部问题去重但不丢绑定，拒绝对象形式和空问题", () => {
    const value = goalProposalAnswer.parse({ title: "目标", questions: ["预算？"], items: [
      { ...item, questions: ["预算？", "哪台电脑？"] }, { ...item, questions: ["哪台电脑？"] }] });
    expect(proposalQuestions(value)).toEqual({ globalQuestions: ["预算？"], questions: ["预算？", "哪台电脑？"] });
    for (const questions of [[""], [{ text: "哪个？", item: 0 }], Array(9).fill("问题")]) {
      expect(goalProposalAnswer.safeParse({ title: "目标", questions: [], items: [{ ...item, questions }] }).success).toBe(false);
    }
  });
});
