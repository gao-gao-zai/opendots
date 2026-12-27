// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { goalFollowUp, goalIntent, scopedIntent } from "./goalIntent.ts";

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

it("C54 scoped explanations use isolated Q&A while status, pause and configuration keep their routes", () => {
  for (const text of ["请解释一下方案", "为什么会失败？", "如何修复这个错误？", "怎么解决这次失败？"]) {
    for (const entry of ["new", "existing"] as const) {
      const intent = goalIntent(text, entry);
      expect(intent.action, text).toBe("query");
      expect(scopedIntent(intent, text).action, text).toBe("chat");
    }
    expect(goalFollowUp(text).stop, text).toBeNull();
  }
  for (const text of ["进度如何？", "刚才那个版本发了吗？", "修复怎么样了？", "先别写代码，解释一下方案",
    "为什么失败？然后发布新版", "如果暂停会怎样？", "分项提议：本单巡检改为 30 分钟；全局并发改为 4"]) {
    const { intent } = goalFollowUp(text);
    expect(scopedIntent(intent, text), text).toEqual(intent);
  }
});
