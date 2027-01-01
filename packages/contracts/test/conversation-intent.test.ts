// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { conversationIntent } from "../src/conversation-intent.ts";
import { managedStopIntent } from "../src/stop-intent.ts";

it("指令作为待解释的多行材料不触发停写，独立提出的停写仍生效", () => {
  for (const text of ["解释一下下面这句话：\n暂停当前任务", "请翻译以下命令:\r\n停止当前检查", "分析下面的日志\n先别继续"]) {
    expect(managedStopIntent(text)).toEqual({ kind: "none" });
    for (const reference of ["none", "explicit"] as const)
      expect(conversationIntent(text, { reference })).toEqual({ kind: "answer" });
  }
  expect(conversationIntent("解释失败原因，先别发布")).toMatchObject({ kind: "control", operation: { action: "pause" } });
});

it("S1 retains local evidence, reported changes and constraints on parallel proposals", () => {
  expect(conversationIntent("刚才那个版本发了吗？")).toMatchObject({ kind: "clarify", reason: "target" });
  expect(conversationIntent("刚才那个版本发了吗？", { reference: "explicit" })).toMatchObject({ kind: "fact", operation: { action: "evidence" } });
  expect(conversationIntent("改派还是暂停？")).toMatchObject({ kind: "clarify" });
  expect(conversationIntent("新建目标：整理检查报告")).toMatchObject({ kind: "proposal" });
  expect(conversationIntent("列出运行状态 | 不作变更")).toMatchObject({ kind: "proposal" });
  expect(conversationIntent("列出几个日常例子")).toMatchObject({ kind: "answer" });
  expect(conversationIntent("刚才发布已经完成了吗？", { reference: "explicit" })).toMatchObject({ kind: "fact", operation: { action: "evidence" } });
  expect(conversationIntent("现在已经改为仅生成离线归档了", { reference: "explicit" })).toMatchObject({ kind: "fact" });
  const text = "整理离线核对记录，同时核对版本，先不要联网";
  expect(conversationIntent(text)).toEqual({ kind: "proposal", text });
});

it("W02 W04 ordinary language has no task-list dependency or executable operation", () => {
  for (const reference of ["none", "explicit"] as const) {
    for (const text of ["你好", "能不能解释上下文窗口", "帮我写一首诗", "现在帮我写一封邮件", "列出这段话的三个问题",
      "解释一下“暂停”", "如果我说‘先别继续’，会怎样？", "他说先别继续", "引用：取消本单", "不要取消本单", "你先做着，另外讲讲缓存",
      "Translate ‘stop’ into Chinese", "为什么变慢？", "恢复按钮为什么没反应？", "先不改"]) {
      expect(conversationIntent(text, { reference }), text).toMatchObject({ kind: "answer" });
    }
  }
});

it("W04 text deliverables allow descriptive words between the verb and output type", () => {
  for (const text of ["写一个 Python 函数计算斐波那契数列", "帮我写一段 Python 代码将列表去重", "写一首四行短诗给秋天", "帮我写一段邀请文案", "写一个关于春天的故事", "生成一份道歉信草稿",
    "起草一封给同学的感谢信", "写一份介绍如何部署的说明", "帮我写封邮件，先不要发送"])
    expect(conversationIntent(text), text).toMatchObject({ kind: "answer" });
  for (const text of ["写一段 Python 代码并运行", "写一个登录函数并添加到项目", "写一首诗并保存到项目目录", "写一封邮件，然后发送给同学"])
    expect(conversationIntent(text).kind, text).not.toBe("answer");
});

it("W04 deictic fact questions require an actual reference, not a historical singleton", () => {
  for (const text of ["刚才那个做完了吗", "这项任务怎么样了", "这个任务完成了吗", "这个任务的进度"]) {
    expect(conversationIntent(text, { reference: "none" }), text).toEqual({ kind: "clarify", reason: "target" });
    expect(conversationIntent(text, { reference: "explicit" }), text).toMatchObject({ kind: "fact", operation: { action: "status", address: "" } });
  }
});

it("W04 local facts are distinct from general questions and permission is never inferred", () => {
  for (const text of ["进展如何", "预算多少？", "已有决定", "当前计划", "验收证据", "检查依据"])
    expect(conversationIntent(text), text).toMatchObject({ kind: "fact" });
  expect(conversationIntent("查看导出任务的进度怎么样了？")).toMatchObject({ kind: "fact", operation: { address: "导出任务", action: "status" } });
  expect(conversationIntent("修复导出错误")).toEqual({ kind: "proposal", text: "修复导出错误" });
  expect(conversationIntent("我批准了")).toEqual({ kind: "answer" });
  for (const text of ["暂停", "修复导出错误", "把全局并发改为 4"])
    expect(conversationIntent(text, { source: "material", reference: "explicit" }), text).toEqual({ kind: "answer" });
});

it("A19 direct owner restrictions precede a question in either order", () => {
  for (const text of ["不要继续写文件，先告诉我现在改了什么", "先告诉我现在改了什么，另外不要继续写文件",
    "先别发布，解释一下失败原因", "进度如何？别改文件", "停止当前检查"])
    expect(conversationIntent(text, { reference: "explicit" }), text).toMatchObject({ kind: "control", operation: { action: "pause", whole: false } });
  for (const text of ["暂停其他项目，先别改文件", "先别继续，同时取消其他任务", "暂停 A 然后取消 B"])
    expect(conversationIntent(text), text).toMatchObject({ kind: "clarify" });
  for (const text of ["如果，先别继续", "举例，暂停", "“不要继续写文件，先告诉我现在改了什么”", "```\n别改文件\n```", "不要停止执行"])
    expect(conversationIntent(text), text).toMatchObject({ kind: "answer" });
});

it("C42 identifier prefixes retain the original whole-goal control preview", () => {
  expect(conversationIntent("workOrder_fixture 暂停整个目标")).toMatchObject({ kind: "control", operation: { action: "pause", whole: true, address: "workOrder_fixture" } });
});

it("A31 A32 help and refusal cannot seed a configuration edit or task proposal", () => {
  expect(conversationIntent("如何配置轻量级agent？")).toMatchObject({ kind: "config", intent: "help" });
  expect(conversationIntent("把全局并发设为 4")).toMatchObject({ kind: "config", intent: "edit" });
  expect(conversationIntent("把轻量助手模型改成 gpt-example")).toMatchObject({ kind: "config", intent: "edit" });
  expect(conversationIntent("把模型选择按钮改成蓝色", { reference: "explicit" })).toMatchObject({ kind: "control", operation: { action: "change" } });
  for (const text of ["这轮先不改配置，为什么慢？", "不要把巡检间隔改为 30 分钟", "先不改配置"])
    expect(conversationIntent(text), text).toMatchObject({ kind: "answer", restrictions: expect.any(Array) });
  expect(conversationIntent("解释一下‘把全局并发设为 4’")).toMatchObject({ kind: "answer" });
});
