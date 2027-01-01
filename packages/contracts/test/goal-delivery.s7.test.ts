// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder, type AgentTurn } from "../src/entities.ts";
import { goalDelivery } from "../src/goal-delivery.ts";
import { coordinationEvidence } from "../src/task-coordination.ts";
function order(id: string, patch: Partial<WorkOrder> = {}) {
  return WorkOrder.parse({ id, dotId: "dot", title: id, description: "禁止发布", status: "working", plan: [],
    progress: null, inputRequired: null, result: null, createdAt: "2026-11-15T00:00:00Z", updatedAt: "2026-11-15T00:00:00Z",
    managed: { goalId: "g", goalTitle: "混合交付", revision: 1, scope: { kind: "materials" }, members: [id], dependsOn: [],
      paused: false, history: [], criteria: [{ id: "c", title: "产物", status: "pending" }] }, ...patch });
}
const passed = { id: "c", title: "资料", status: "passed" as const, source: "owner" as const,
  reviewedAt: "2026-11-15T01:00:00Z", evidence: "private evidence body" };
it("A24 X03 retains independent accepted results beside failure, subjective judgment and cleared evidence", () => {
  const base = ["done", "failed", "subjective", "cleared"].map(id => order(id));
  const group = base.map(o => ({ ...o, managed: { ...o.managed!, members: base.map(o => o.id) } }));
  group[0] = { ...group[0]!, status: "completed", managed: { ...group[0]!.managed!, criteria: [passed] } };
  group[1] = { ...group[1]!, managed: { ...group[1]!.managed!, paused: true,
    criteria: [{ ...passed, status: "failed", title: "回归" }] } };
  group[3] = { ...group[3]!, status: "completed", managed: { ...group[3]!.managed!, criteria: [{ ...passed, evidenceClearedAt: "now" }] } };
  const report = goalDelivery(group)!;
  expect(report.delivered).toBe(1);
  expect(report.status).toContain("部分交付");
  expect(report.items[0]!.ownerAccepted).toEqual(["资料"]);
  expect(report.items[0]!.lastVerifiedAt).toBe(passed.reviewedAt);
  expect(report.items[1]!.analysisOnly).toBe(true);
  expect(report.items[2]!.humanDecision).toEqual(["产物"]);
  expect(report.items[3]!.unavailable).toEqual(["资料"]);
  expect(report.items[3]!.ownerAccepted).toEqual([]);
  expect(report.pendingCosts).toBe(4);
  expect(JSON.stringify(report)).not.toContain("private evidence body");
});
it("X04 only uses externally verified summaries and rejects even supplied text when evidence is cleared", () => {
  const initial = order("a"), source = { ...initial, managed: { ...initial.managed!, criteria: [passed] } };
  expect(goalDelivery([source])!.items[0]!.result).toBeUndefined();
  expect(goalDelivery([source], [], new Map([[source.id, "本人已批准的具体成果"]]))!.items[0]!.result).toContain("具体成果");
  const cleared = { ...source, managed: { ...source.managed!, criteria: [{ ...passed, evidenceClearedAt: "now" }] } };
  expect(goalDelivery([cleared], [], new Map([[source.id, "旧摘要"]]))!.items[0]!.result).toBeUndefined();
});
it("A14 A15 X09 repeated failures deliver prepared analysis without another action or required form", () => {
  const base = order("a"), source = { ...base, managed: { ...base.managed!, agentId: "ag", repairUsed: true as const,
    criteria: [{ ...passed, status: "failed" as const }] } };
  const turns = [1, 2].map(ordinal => ({ id: "t" + ordinal, agentId: "ag", workOrderId: source.id, ordinal,
    status: "completed", report: { status: "failed", summary: "private original report" } })) as AgentTurn[];
  const evidence = coordinationEvidence(source, turns, []), before = JSON.stringify(source);
  const item = goalDelivery([source], [evidence])!.items[0]!;
  expect(item.analysisOnly).toBe(true);
  expect(item.analysis).toContain("一次返工已用或连续失败");
  expect(item.analysis).toContain("本人可仅保留分析");
  expect(item.analysis).toContain("修复未完成");
  expect(item.cost.knownUsd).toBeNull();
  expect(item.cost.state).toBe("unknown");
  expect(item.analysis).not.toContain("private original report");
  expect(JSON.stringify(source)).toBe(before);
});
it("an incomplete goal produces no item advice", () => {
  const a = order("a"), report = goalDelivery([{ ...a, managed: { ...a.managed!, members: ["a", "missing"] } }])!;
  expect(report.complete).toBe(false);
  expect(report.items).toEqual([]);
});
