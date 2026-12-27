// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { goalFollowUp, goalIntent } from "./goalIntent.ts";

it("C54 C55 controller follow-ups share read-only report/question routing", () => {
  for (const entry of ["new", "existing"] as const) {
    for (const text of ["请解释一下方案", "刚才那个版本发了吗？", "现在已经改成只打包了", "修改按钮已经完成"]) {
      expect(goalIntent(text, entry), text).toEqual({ action: "query" });
      expect(goalFollowUp(text).stop, text).toBeNull();
    }
  }
  for (const text of ["他说先别继续", "引用：把发布改成只打包", "不要修改要求", "如果暂停会怎样？"]) {
    expect(goalFollowUp(text).stop, text).toBeNull();
  }
  expect(goalFollowUp("把发布改成只打包")).toMatchObject({ intent: { action: "revise" }, stop: { kind: "change" } });
  expect(goalFollowUp("先别继续，是否已经发出？")).toMatchObject({ intent: { action: "pause" }, stop: { kind: "pause" } });
});

it("C65 batch configuration text keeps the explicit configuration route without pausing", () => {
  for (const text of ["分项提议：本单巡检改为 30 分钟；全局并发改为 4", "分项提议：未知字段改为 4"]) {
    expect(goalIntent(text)).toEqual({ action: "config" });
    expect(goalFollowUp(text)).toMatchObject({ intent: { action: "config" }, stop: null });
  }
});

it("C56 parallel work may share a draft but mixed control or sequential demands require clarification", () => {
  expect(goalIntent("修复导出，同时整理说明", "new").action).toBe("create");
  expect(goalIntent("修复导出，同时暂停任务", "new").action).toBe("clarify");
  expect(goalIntent("修复导出然后发布", "new").action).toBe("clarify");
});
