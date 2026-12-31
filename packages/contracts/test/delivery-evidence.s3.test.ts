// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder } from "../src/entities.ts";
import { evidenceCleared, goalReport, goalSummary, satisfied } from "../src/goals.ts";
import { evidenceAvailability, evidenceControlFingerprint, historyResultAnswer, minimumDeliveryDraft } from "../src/delivery-evidence.ts";
import { deliverySummaryFingerprint, taskCoordination } from "../src/task-coordination.ts";

function order() {
  return WorkOrder.parse({ id: "a", dotId: "source", title: "核对资料", description: "private-description", status: "completed", plan: [], progress: null, inputRequired: null,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", result: "private-result", managed: {
      goalId: "g", goalTitle: "资料", revision: 1, scope: { kind: "materials" }, members: ["a"], dependsOn: [], paused: false, history: [],
      criteria: [{ id: "c1", title: "资料完整", status: "passed", source: "owner", reviewedAt: "now", evidence: "private-evidence" }],
    } });
}
it("A22：来源结构化起草不复制报告或证据正文；保留失败、未检和限制，不虚报全部完成", () => {
  const o = order();
  o.managed!.criteria.push({ id: "c2", title: "主观质量", status: "pending" }, { id: "c3", title: "回归", status: "failed", source: "check", reviewedAt: "now", evidence: "private-failure" });
  const draft = minimumDeliveryDraft(o)!;
  expect(draft).toContain("资料完整：通过");
  expect(draft).toContain("主观质量：待核对");
  expect(draft).toContain("回归：未通过");
  expect(draft).not.toMatch(/private-|已记录本版验收/);
  o.managed!.criteria[0]!.title = "C:/private/report.txt";
  expect(minimumDeliveryDraft(o)).toContain("第 1 项验收");
  expect(minimumDeliveryDraft(o)).not.toContain("C:/private");
});
it.each(["evidenceClearedAt", "evidenceExpiredAt"] as const)("A24：%s 失效同时改变单项、整体、依赖和摘要，原判定留档", field => {
  const o = order(), c = o.managed!.criteria[0]!;
  const before = evidenceControlFingerprint(o, c.id);
  c[field] = "later";
  expect(c.status).toBe("passed");
  expect(satisfied(c)).toBe(false);
  expect(evidenceCleared(o.managed!, () => undefined)).toBe(true);
  expect(goalSummary([o])).toMatchObject({ completed: 0, status: "blocked" });
  expect(goalReport([o])!.rows[0]!.status).toContain("当前无法复核");
  expect(taskCoordination([o])!.delivered).toBe(0);
  expect(minimumDeliveryDraft(o)).toBeUndefined();
  expect(deliverySummaryFingerprint(o)).toBeNull();
  expect(evidenceControlFingerprint(o, c.id)).not.toBe(before);
  expect(evidenceAvailability(c)).toContain("无法复核");
});
it("A24：历史只读追问保留未知费用和失效说明，不恢复正文或执行许可", () => {
  const o = order(); o.managed!.criteria[0]!.evidenceExpiredAt = "now";
  expect(historyResultAnswer(o, "证据为何失效")).toMatch(/过期/);
  expect(historyResultAnswer(o, "证据为何失效")).not.toMatch(/private-evidence|private-description|private-result/);
  expect(historyResultAnswer(o, "费用结清了吗")).toContain("没有可核对的费用汇总");
  expect(historyResultAnswer(o, "费用", { totalUsd: 2, reservedUsd: 1, unresolved: 1, unmetered: 1 })).toContain("待对账 1 轮");
  expect(historyResultAnswer(o, "重新执行并发布")).toContain("不会恢复、派发");
  expect(o.status).toBe("completed");
});
