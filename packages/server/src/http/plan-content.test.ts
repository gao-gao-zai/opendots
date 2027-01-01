// SPDX-License-Identifier: GPL-3.0-or-later
import { conversationIntent } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { hardLimit, instructions, planContent } from "./plan-content.ts";

describe("S2 explicit selection and read-only planning", () => {
  it.each(["请只读检查项目 A 的导出错误", "按刚才第二个方案办，先别发布", "按照上面第二种方案处理"])("routes %s only as a proposal", text => {
    expect(conversationIntent(text, { reference: "explicit", entry: "new" }).kind).toBe("proposal");
    expect(conversationIntent(text, { source: "material" }).kind).toBe("answer");
  });
  it("separates a consecutive pair of checks without treating a mixed operation as an inspection", () => {
    const text = "检查 A 项目导出错误，然后核对文档";
    expect(conversationIntent(text, { entry: "new" }).kind).toBe("proposal");
    expect(planContent(text).items.map(i => i.dependsOn ?? [])).toEqual([[], [0]]);
    expect(conversationIntent(text, { source: "material" }).kind).toBe("answer");
    expect(conversationIntent("检查 A 项目导出错误，然后发布", { entry: "new" }).kind).toBe("clarify");
    expect(conversationIntent("检查 A 项目导出错误，然后核对文档可以吗？", { entry: "new" }).kind).not.toBe("proposal");
  });
  it("never turns a question or a stop instruction into an approval or proposal", () => {
    for (const text of ["只读检查有什么用？", "如何配置轻量级agent?", "请只读检查 A，另外不要继续写文件", "按刚才第二个方案办，暂停当前任务"])
      expect(conversationIntent(text, { reference: "explicit" }).kind).not.toBe("proposal");
  });
  it.each(["方案一：上传所有记录\n方案二：检查项目 A 的本地日志\n方案三：发布",
    "1. 上传所有记录\n2. 检查项目 A 的本地日志\n3. 发布",
    "**方案一**：上传所有记录\n**方案二**：检查项目 A 的本地日志\n**方案三**：发布"])("carries only the chosen option and restrictions", answer => {
    const plan = planContent("按刚才第二个方案办，先别发布", { question: "给我三个方案，不要写文件", answer });
    expect(plan.decisions).toHaveLength(1);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]?.description).toBe("检查项目 A 的本地日志");
    expect(plan.restrictions).toEqual(["先别发布", "不要写文件"]);
    expect(plan.items[0]?.runtimeId).toBeNull();
    const prompt = instructions({ ...plan.items[0]!, description: "改过的描述" }, plan.restrictions);
    expect(prompt).toContain("先别发布");
    expect(prompt).not.toContain("上传所有记录");
  });
  it("only the owner can select a numbered option for an advisory draft", () => {
    const current = { question: "就按第一个方案开始，先给我草稿", answer: "1. 模型本轮的新回答" };
    const previous = { question: "比较两个方法", answer: "1. 检查日志，不要读取私人目录\n2. 另一个选择，禁止查看项目目录" };
    const plan = planContent("核对日志格式", undefined, [current, previous]);
    expect(plan.items.map(item => item.description)).toEqual(["核对日志格式"]);
    expect(plan.restrictions).toEqual(["不要读取私人目录"]);
    expect(plan.decisions).toEqual(["第一个方案 · 检查日志，不要读取私人目录"]);
    expect(() => planContent("核对日志格式", undefined, [current])).toThrow();
    expect(() => planContent("核对日志格式", undefined, [current, previous, previous])).toThrow();
    expect(() => planContent("按第一个方案检查", undefined, [{ ...current, question: "继续" }, previous])).toThrow();
  });

  it("asks for a quotation instead of guessing from history or accepting repeated numbers", () => {
    expect(() => planContent("按第二个方案办")).toThrow();
    for (const answer of ["没有编号", "1. A\n2. B\n2. C"]) {
      expect(() => planContent("按第二个方案办", { question: "先讨论", answer })).toThrow();
    }
  });
  it("does not truncate outstanding items at the legacy batch size", () => {
    const plan = planContent(Array.from({ length: 21 }, (_, i) => (i + 1) + ". 检查第 " + (i + 1) + " 个结果").join("\n") + "\n不要改文件");
    expect(plan.items).toHaveLength(21);
    expect(plan.items[20]?.title).toBe("检查第 21 个结果");
    expect(plan.restrictions).toEqual(["不要改文件"]);
  });
  it.each(["最多 1 美元", "本轮不能花钱", "预算上限为 2 美元", "不能产生费用", "花费限额为 0 元", "费用控制在 2 美元以内",
    "请严格控制预算", "不要扣费", "不能超过 $1", "预算为3美元", "hard cap $1"])("retains hard limit %s", text => {
    expect(hardLimit(text)).toBe(true);
  });
  it("a positive reservation is not a guarantee", () => {
    const text = "请只读检查项目 A，预留 1.50 美元";
    expect(planContent(text).items[0]?.budgetUsd).toBe(1.5);
    expect(hardLimit(text)).toBe(false);
  });
});

it("keeps scope restrictions with a leading qualifier when taking a numbered answer", () => {
  const plan = planContent("按刚才第二个方案办，操作前不要启动服务", {
    question: "项目 A 有哪些排查方案，检查时不要读取 secrets 目录",
    answer: "方案一：检查项目 A 的测试目录\n方案二：检查项目 A 的日志目录",
  });
  expect(plan.restrictions).toEqual(["操作前不要启动服务", "检查时不要读取 secrets 目录"]);
  const brief = instructions({ ...plan.items[0]!, description: "新的描述" }, plan.restrictions);
  expect(brief).toContain("检查时不要读取 secrets 目录");
  expect(brief).not.toContain("测试目录");
});
