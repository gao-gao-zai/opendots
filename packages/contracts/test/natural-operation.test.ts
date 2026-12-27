// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { naturalExact, naturalCandidates, naturalIntent, naturalOperation } from "../src/natural-intent.ts";

it("C69 locates only visible IDs, short codes and titles without treating page order as context", () => {
  const rows = [{ id: "wo_one", code: "AABBCCDD", title: "导出任务" }, { id: "wo_two", code: "11223344", title: "导出任务复核" }];
  expect(naturalOperation("查看导出任务的进度怎么样了？")).toMatchObject({ action: "status", address: "导出任务" });
  expect(naturalCandidates(rows, "导出任务")).toEqual([rows[0]]);
  expect(naturalCandidates(rows, "导出")).toHaveLength(2);
  expect(naturalExact(rows[0]!, "导出")).toBe(false);
  expect(naturalCandidates(rows, "wo_missing")).toEqual([]);
  expect(naturalCandidates(rows, "aabbccdd")).toEqual([rows[0]]);
  expect(naturalCandidates([...rows, { id: "wo_three", code: "AABBCCDD", title: "另一任务" }], "AABBCCDD")).toHaveLength(2);
});

it("C70 resume/cancel/change are previews of the original task, never new work", () => {
  expect(naturalOperation("恢复导出任务")).toMatchObject({ action: "resume", address: "导出任务", whole: false });
  expect(naturalOperation("导出任务取消")).toMatchObject({ action: "cancel", address: "导出任务" });
  expect(naturalOperation("恢复整个目标")).toMatchObject({ action: "resume", address: "", whole: true });
  expect(naturalOperation("把导出任务改成只打包")).toMatchObject({ action: "change", address: "导出任务", reason: "revision" });
  expect(naturalOperation("把发布改成只打包")).toMatchObject({ action: "change", address: "", text: "把发布改成只打包" });
  expect(naturalOperation("补充一条要求：核对来源")).toMatchObject({ action: "change", reason: "addition" });
  expect(naturalIntent("修复导出", "new")).toEqual({ kind: "create" });
  expect(naturalOperation("修改登录按钮", "new")).toBeNull();
  expect(naturalOperation("修改登录按钮", "existing")).toMatchObject({ action: "change" });
});

it("C71 reports, quotes, uncertain or expanded scopes never become operations", () => {
  for (const text of ["他说暂停", "引用：取消本单", "‘恢复本单’是什么意思？", "如果暂停会怎样？", "恢复了吗？",
    "恢复其他任务", "取消全部项目", "不要取消本单", "暂停按钮", "导出任务已经暂停", "暂停后恢复", "恢复本单然后取消", "按上次那个恢复"]) {
    expect(naturalOperation(text), text).toBeNull();
  }
  expect(naturalOperation("先别继续，为什么还在运行？")).toMatchObject({ action: "pause", address: "", whole: false });
  expect(naturalOperation("先别改文件，解释一下方案")).toMatchObject({ action: "pause", reason: "restriction" });
  expect(naturalOperation("先别继续，同时取消其他任务")).toBeNull();
});

it("C71 status plus a standalone restriction stops; placeholders and third-party statements do not", () => {
  for (const text of ["进度如何？别改文件", "请查看当前任务状态？先别写代码"])
    expect(naturalOperation(text)).toMatchObject({ action: "pause", reason: "restriction" });
  for (const text of ["暂停 A", "暂停另一项任务", "改成刚才那个吧", "他说进度如何？别改文件", "如果停写？别改文件", "其他项目进度如何？别改文件"])
    expect(naturalOperation(text), text).toBeNull();
});

it("C69 named controls keep UI terms inside a complete task title without widening mixed commands", () => {
  for (const entry of ["new", "existing"] as const) {
    for (const title of ["导出流程修复任务", "更新状态图标任务", "修复恢复按钮任务", "目标列表修复任务"]) {
      expect(naturalOperation("暂停" + title, entry)).toMatchObject({ action: "pause", address: title, whole: false });
      expect(naturalOperation("恢复" + title, entry)).toMatchObject({ action: "resume", address: title, whole: false });
    }
    for (const raw of ["暂停后恢复任务", "暂停按钮", "恢复整个目标的任务", "暂停全部流程任务", "不要暂停导出流程修复任务",
      "暂停导出流程任务，然后取消", "如果暂停导出流程任务会怎样？", "引用：恢复导出流程任务"]) {
      expect(naturalOperation(raw, entry), raw).toBeNull();
    }
  }
});
