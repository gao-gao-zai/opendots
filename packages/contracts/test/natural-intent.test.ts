// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { naturalIntent } from "../src/natural-intent.ts";

it("C54 C55 plain follow-ups and reports never infer a task or revision", () => {
  for (const entry of ["new", "existing"] as const) {
    for (const text of ["请解释一下方案", "刚才那个版本发了吗？", "现在已经改成只打包了", "修改按钮已经完成", "修复为什么这么慢？"]) {
      expect(naturalIntent(text, entry), text).toEqual({ kind: "query" });
    }
    for (const text of ["他说先别继续", "引用：把发布改成只打包", "不要修改要求", "如果暂停会怎样？", "改派还是暂停？"]) {
      expect(["query", "clarify", "chat"]).toContain(naturalIntent(text, entry).kind);
    }
  }
});

it("C54 explicit changes and leading emergency stops retain their selected-task meaning", () => {
  expect(naturalIntent("把发布改成只打包")).toMatchObject({ kind: "change", reason: "revision" });
  expect(naturalIntent("补充一条要求：先核对来源")).toMatchObject({ kind: "change", reason: "addition" });
  for (const text of ["先别继续，是否已经发出？", "先别继续，其他任务已经暂停"]) {
    expect(naturalIntent(text)).toEqual({ kind: "pause", whole: false });
  }
  expect(naturalIntent("先别写代码，解释一下方案")).toMatchObject({ kind: "change", reason: "restriction" });
});

it("C56 new intake preserves explicit multi-item requirements and the criteria form", () => {
  for (const text of ["请帮我修复导出错误，并整理一份离线检查报告，先不要发布", "核对分页 | 末项不得截断", "末次进度 | 检查已完成", "预算 1 检查本地项目 | 只列出检查步骤"]) {
    expect(naturalIntent(text, "new"), text).toEqual({ kind: "create" });
  }
  expect(naturalIntent("修复状态栏然后发布", "new")).toEqual({ kind: "clarify" });
  expect(naturalIntent("修改一下验收要求", "new")).toMatchObject({ kind: "change", reason: "revision" });
});

it("W02 text-only deliverables and polite questions remain conversation input", () => {
  for (const text of ["帮我写一首诗", "现在帮我写一封邮件", "列出这段话的三个问题", "介绍一下缓存"])
    expect(naturalIntent(text, "new"), text).toEqual({ kind: "chat" });
  expect(naturalIntent("能不能解释上下文窗口", "new")).toEqual({ kind: "query" });
});

it("给项目加功能只生成提案，引用、说明和疑问不当成交办", () => {
  for (const text of ["帮我给项目加一个登录页", "请为网站新增导出功能", "给网页添加按钮"])
    expect(naturalIntent(text, "new").kind, text).toBe("create");
  for (const text of ["如何给项目加一个登录页？", "例如给网页添加按钮", "给项目加一个登录页是什么意思？", "给项目加一个登录页，然后发布", "给我加油"])
    expect(naturalIntent(text, "new").kind, text).not.toBe("create");
});
