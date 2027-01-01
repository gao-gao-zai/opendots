// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { GoalDeliverySummary } from "./GoalDeliverySummary.tsx";
it("S7 local analysis explains fees, offline uncertainty and the existing takeover path without a form", () => {
  const order = workOrder({ managed: { goalId: "g", goalTitle: "分析交付", revision: 1, scope: { kind: "materials" },
    members: ["wo_1"], dependsOn: [], paused: true, repairUsed: true, history: [],
    criteria: [{ id: "c", title: "回归", status: "failed", evidence: "private raw evidence" }] } });
  const html = ssr()(<GoalDeliverySummary orders={[order]} evidence={[]} disconnected />);
  expect(html).toContain("仅交付分析，修复未完成");
  expect(html).toContain("费用待核对");
  expect(html).toContain("主控是否继续处理未知");
  expect(html).toContain("复制已整理分析");
  expect(html).toContain("无需填写调查报告");
  expect(html).toContain("暂停本项不证明全部外部进程已停止");
  expect(html).not.toContain("private raw evidence");
  expect(html).not.toContain("<textarea");
});
