// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { CoordinationPanel } from "./CoordinationPanel.tsx";
import { InvestigationContinuation } from "./InvestigationContinuation.tsx";

const order = workOrder({ description: "原禁止事项不变", managed: { goalId: "g", goalTitle: "调查", revision: 1,
  members: ["wo_1"], scope: { kind: "materials" }, dependsOn: [], paused: false, history: [],
  criteria: [{ id: "c", title: "原验收", status: "failed" }] } });

it("C76 actual coordination panel wires fact/evidence confirmation to explicit continuation preview and owner save", () => {
  const html = ssr()(<CoordinationPanel orders={[order]} disconnected={false} />);
  for (const part of ["只读调查清单", "本人核实的新事实及排除的解释", "依据编号、位置及核对结果", "拟申请的最小接续动作",
    "原限制继续有效", "未知费用未视作零", "生成带依据的最小接续预览", "确认保存接续修订", "保存新版本，另行确认执行",
    "不会自动恢复、派发、重试或计费"]) expect(html).toContain(part);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>生成带依据的最小接续预览/);
  expect(html).not.toContain("接续修订预览 · 第 2 版");
  expect(html.indexOf("失败事实、修订草案与新增费用")).toBeLessThan(html.indexOf("只读调查清单与下一步申请材料"));
  expect(html).toContain("平台已整理本版事实和最小动作建议");
  expect(html).toContain("原验收项 1");
  expect(html).toContain("仅保留分析，由本人接管");
  expect(html).toContain("不会把修复标为完成");
});

it("C76 disconnected facts cannot generate or save a continuation and settled goals expose no new continuation action", () => {
  const html = ssr()(<InvestigationContinuation order={order} disconnected />);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>生成带依据的最小接续预览/);
  const completed = { ...order, status: "completed" as const };
  expect(ssr()(<InvestigationContinuation order={completed} disconnected={false} />)).toBe("");
});
