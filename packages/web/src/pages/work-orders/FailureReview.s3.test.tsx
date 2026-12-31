// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import type { AgentTurn } from "@opendots/contracts";
import { coordinationEvidence } from "@opendots/contracts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { CoordinationPanel } from "./CoordinationPanel.tsx";

const order = workOrder({ description: "禁止发布", managed: { goalId: "g", goalTitle: "失败接续", revision: 1,
  agentId: "ag", scope: { kind: "materials" }, members: ["wo_1"], dependsOn: [], paused: false,
  repairUsed: true, history: [], criteria: [{ id: "c", title: "检查", status: "failed" }] } });

it("S3 failure card exposes a no-report route to review fees, retain analysis and owner takeover", () => {
  const turns = [1, 2].map(ordinal => ({ id: "t" + ordinal, agentId: "ag", workOrderId: order.id, ordinal,
    status: "completed", report: { status: "failed", summary: "private original report" } })) as AgentTurn[];
  const evidence = coordinationEvidence(order, turns, []);
  const html = ssr()(<CoordinationPanel orders={[order]} evidence={evidence} disconnected={false} />);
  expect(html).toContain("一次返工已用或连续失败");
  expect(html).toContain("待对账");
  expect(html).toContain("新增执行轮次");
  expect(html).toContain("仅保留分析，由本人接管");
  expect(html).toContain("暂停本项，保留分析");
  expect(html).toContain("不会合并或发布");
  expect(html).toContain("原任务的执行记录、检查与费用核对");
  expect(html).not.toContain("private original report");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>生成带依据的最小接续预览/);
});

it("S3 disconnected failure cards cannot save revisions or take over from a stale snapshot", () => {
  const html = ssr()(<CoordinationPanel orders={[order]} disconnected />);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>仅保留分析，由本人接管/);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>生成带依据的最小接续预览/);
});
