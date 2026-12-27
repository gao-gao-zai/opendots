// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { goalFollowUp, goalIntent } from "./goalIntent.ts";

it("C69 C70 controller named operations share the conservative local parser", () => {
  expect(goalIntent("恢复导出任务")).toEqual({ action: "resume", whole: false });
  expect(goalIntent("取消导出任务")).toEqual({ action: "cancel", whole: false });
  expect(goalFollowUp("暂停导出任务")).toMatchObject({ intent: { action: "pause", whole: false }, stop: { kind: "pause", whole: false } });
  expect(goalFollowUp("把导出任务改成只打包")).toMatchObject({ intent: { action: "revise" }, stop: { kind: "change", reason: "revision" } });
  expect(goalFollowUp("先别改文件，解释一下方案")).toMatchObject({ intent: { action: "revise" }, stop: { kind: "change", reason: "restriction" } });
});

it("C71 controller retains quote/report/negation protection and explicit emergency stop", () => {
  for (const text of ["引用：取消本单", "不要取消本单", "如果恢复会怎样？", "恢复其他任务"]) {
    const result = goalFollowUp(text);
    expect(result.stop, text).toBeNull();
    expect(["clarify", "query", "chat"]).toContain(result.intent.action);
  }
  expect(goalFollowUp("先别继续，为什么还在运行？")).toMatchObject({ intent: { action: "pause" }, stop: { kind: "pause" } });
});

it("C71 C78 negated configuration edits stay local in both new and selected task composers", () => {
  for (const raw of ["不要把全局并发改为 8", "不要把全局并发改成 9", "先别把本单巡检改为 45 分钟"]) {
    const expected = { action: "clarify", message: expect.stringContaining("本条未发送") };
    expect(goalIntent(raw, "new"), raw).toEqual(expected);
    expect(goalIntent(raw, "existing"), raw).toEqual(expected);
    expect(goalFollowUp(raw), raw).toEqual({ intent: expected, stop: null });
  }
  expect(goalFollowUp("把全局并发改为 8").intent.action).toBe("config");
  expect(goalFollowUp("刚才巡检配置改动生效了吗？").intent.action).toBe("config");
});
