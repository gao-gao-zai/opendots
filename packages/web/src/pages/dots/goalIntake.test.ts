// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { goalIntent, goalVersion, samePauseTarget, statusAnswer } from "./goalIntent.ts";

const order = workOrder({ id: "a", managed: { members: ["a"], goalId: "g", goalTitle: "交付", revision: 1,
  paused: false, history: [], dependsOn: [], scope: { kind: "materials" },
  criteria: [{ id: "c", title: "打包", source: "check", reviewedAt: "now", checkRunId: "check1", status: "passed" }],
} });

it("同一修订的验收进度会作废旧协调汇总，保留同一对象的暂停能力", () => {
  const version = goalVersion([order]);
  const next = { ...order, managed: { ...order.managed!, criteria: [{ id: "c", title: "打包", status: "pending" as const }] } };
  expect(goalVersion([next])).not.toEqual(version);
  expect(samePauseTarget(version, [next])).toBe(true);
});

it("T20 只清除前置摘要或脱敏标题也要隐藏原协调结果，同一任务仍能暂停", () => {
  const input = { workOrderId: "prev", revision: 1, criterionId: "a", sharedAt: "then",
    scopeId: "scope", generation: 1, sourceSessionId: "source", summary: "前置内容" };
  const before = { ...order, title: "交付原题", managed: { ...order.managed!, inputs: [input] } };
  const version = goalVersion([before]);
  expect(version).not.toContain(input.summary);
  for (const next of [{ ...before, title: "已脱敏" }, { ...before, managed: { ...before.managed, inputs: [
    { ...input, summary: "已清除", summaryClearedAt: "now" },
  ] } }]) {
    expect(goalVersion([next])).not.toBe(version);
    expect(samePauseTarget(version, [next])).toBe(true);
  }
});

it("T02 自由输入和指定任务均直接查现有记录，打包与发布分开，撤销的旧证据不采信", () => {
  for (const entry of ["new", "existing"] as const) {
    for (const text of ["刚才那个版本发了吗？", "进度怎么样了", "部署了没", "上线了吗？", "任务做到哪了"]) {
      expect(goalIntent(text, entry)).toEqual({ action: "query" });
    }
  }
  const question = "刚才那个版本发了吗？";
  expect(statusAnswer([order], question)).toMatch(/打包.+未查到发布证据/);
  expect(statusAnswer([{ ...order, managed: { ...order.managed!, changedHead: "abc" } }], question)).not.toContain("打包");
});

it("T03 明确的执行请求进入受管预览，保留原始禁止事项，不把引文变成操作", () => {
  for (const text of ["请帮我修复导出错误，先不要发布", "修改 A 的按钮", "帮我整理这份资料", "查明磁盘占用"]) {
    expect(goalIntent(text, "new")).toEqual({ action: "create", text });
  }
  expect(goalIntent("修改 A 的按钮", "existing").action).toBe("revise");
  expect(goalIntent("修改“暂停”按钮", "new").action).toBe("clarify");
  expect(goalIntent("你好", "new").action).toBe("chat");
});

it("交付物里的状态、进度与真实进度查询分开，疑问、引文、混合指令不创建任务", () => {
  for (const text of ["修复状态栏闪烁", "添加进度条", "更新进度显示", "请帮我修复订单状态错误"]) {
    expect(goalIntent(text, "new")).toEqual({ action: "create", text });
  }
  for (const text of ["发布进度", "查看任务状态", "发布了吗？", "发布了没有", "打包了没", "进展怎么样了？", "发布状态如何？"]) {
    expect(goalIntent(text, "new").action).toBe("query");
  }
  for (const text of ["修复状态栏闪烁？", "添加“进度条”", "引用“添加进度条”", "进度怎么样，然后部署",
    "查看状态，同时取消", "修复状态栏然后发布", "修复进度条，发布了吗？"]) {
    expect(goalIntent(text, "new").action).toBe("clarify");
  }
});

it("T20 旧暂停预览只允许同一目标的现有成员，改派和追加均使确认失效", () => {
  const before = goalVersion([order]);
  const next = { ...order, managed: { ...order.managed!, revision: 2 } };
  expect(samePauseTarget(before, [next])).toBe(true);
  expect(samePauseTarget(before, [{ ...next, dotId: "reassigned" }])).toBe(false);
  expect(samePauseTarget(before, [{ ...next, managed: { ...next.managed, members: ["a", "b"] } }])).toBe(false);
  expect(samePauseTarget(before, [next, { ...next, id: "b" }])).toBe(false);
});
