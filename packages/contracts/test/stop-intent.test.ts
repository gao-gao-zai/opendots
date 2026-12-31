// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { managedStopIntent } from "../src/stop-intent.ts";

it("R06 direct stops bind only the selected task, with whole-goal scope explicit", () => {
  for (const text of ["先别继续", "先别继续，是否已经发出？", "先别继续，会影响其他项目吗？", "先别继续，“暂停其他任务”是什么意思？", "先别做", "请暂停一下", "停止这个任务", "先别继续，进度怎么样？"])
    expect(managedStopIntent(text), text).toEqual({ kind: "pause", whole: false });
  expect(managedStopIntent("暂停整个目标")).toEqual({ kind: "pause", whole: true });
  for (const text of ["暂停其他项目，先别改文件", "先别继续，暂停其他任务", "暂停 A", "暂停 A 然后取消 B", "取消全部项目", "修改其他项目的要求", "把 B 任务改成只打包", "把任务B改为只打包", "修改 B 任务要求"])
    expect(managedStopIntent(text), text).toEqual({ kind: "clarify" });
});

it("a leading prohibition cannot become a model question before the old execution is stopped", () => {
  for (const text of ["不要发布了，只打包", "先别写代码，解释一下方案", "先别写代码，解释一下 `build` 的结果",
    "只分析不写代码，是否已经发出？", "仅研究不执行，能否解释一下？", "只分析，不修改文件，是否可行？", "先不要删除文件，为什么还在运行？", "只分析不写代码"])
    expect(managedStopIntent(text), text).toEqual({ kind: "change", reason: "restriction", whole: false });
  expect(managedStopIntent("把发布改成只打包")).toEqual({ kind: "change", reason: "revision", whole: false });
  expect(managedStopIntent("改派给电脑助手")).toEqual({ kind: "change", reason: "assignment", whole: false });
  expect(managedStopIntent("修改进度条")).toEqual({ kind: "change", reason: "revision", whole: false });
  expect(managedStopIntent("把开发助手的巡检按钮改为蓝色")).toEqual({ kind: "change", reason: "revision", whole: false });
  expect(managedStopIntent("补充一条要求：先核对来源")).toEqual({ kind: "change", reason: "addition", whole: false });
});

it("keeps the complete lead instruction when a follow-up asks about another target", () => {
  for (const lead of ["先别继续", "先别写代码", "只分析不写代码", "仅研究不执行", "禁止部署"]) {
    const original = managedStopIntent(lead);
    expect(["pause", "change"]).toContain(original.kind);
    for (const follow of ["是否已经发出？", "会影响其他项目吗？", "其他任务暂停了吗？", "“暂停其他任务”是什么意思？", "假如其他任务停止呢？",
      "其他任务已经暂停", "其他项目尚未停止", "其他任务已暂停", "其他任务的暂停按钮坏了", "暂停其他任务的操作已经完成"])
      expect(managedStopIntent(lead + "，" + follow), lead + follow).toEqual(original);
    for (const follow of ["暂停其他任务", "另一个项目也停止", "同时取消其他目标", "请把其他任务暂停", "其他任务都取消"])
      expect(managedStopIntent(lead + "，" + follow), lead + follow).toEqual({ kind: "clarify" });
  }
});

it("queries, configuration, examples and ordinary questions never infer a pause", () => {
  for (const text of ["刚才那个版本发了吗？", "为什么暂停了", "停止按钮为什么没反应", "请解释一下方案", "你好",
    "不要取消", "不要发布按钮闪烁", "如果先别继续会怎么样", "举例“先别做”", "能否暂停一下？", "追加内容是什么", "取消按钮有问题",
    "不要把巡检间隔改为 30 分钟", "把巡检间隔改为 30 分钟会如何？", "先别把全局并发改为 4",
    "把全局并发设为 4", "把本单巡检间隔改为 30 分钟", "把开发助手的巡检改为每小时一次",
    "顺便让电脑助手看看磁盘为什么快满了，先不要删除文件"])
    expect(managedStopIntent(text), text).toEqual({ kind: "none" });
});

it("A19 independent trailing owner restrictions stop without scanning quoted or conditional instructions", () => {
  for (const text of ["不要继续写文件，先告诉我现在改了什么", "先告诉我现在改了什么，另外不要继续写文件",
    "解释一下失败原因，先别发布", "先查看状态，别写文件"])
    expect(managedStopIntent(text), text).toMatchObject({ kind: "change", reason: "restriction" });
  expect(managedStopIntent("停止当前检查")).toEqual({ kind: "pause", whole: false });
  for (const text of ["解释一下‘不要继续写文件’", "如果，先别继续", "日志显示：先别继续", "不要停止执行"])
    expect(managedStopIntent(text), text).toEqual({ kind: "none" });
});
