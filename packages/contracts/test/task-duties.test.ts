// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder } from "../src/entities.ts";
import { taskDuties } from "../src/task-coordination.ts";

function order(id: string, dependsOn: string[] = []) {
  return WorkOrder.parse({ id, dotId: "worker", title: id, description: "禁止发布", status: "working", plan: [],
    progress: null, inputRequired: null, result: null, createdAt: "2026-11-15T00:00:00Z", updatedAt: "2026-11-15T00:00:00Z",
    managed: { goalId: "g", goalTitle: "目标", revision: 1, scope: { kind: "materials" }, members: ["a", "b", "c"],
      dependsOn, paused: false, history: [], criteria: [{ id: "c1", title: "原验收", status: "pending" }] } });
}
it("跨轮重算上游完成、失败、清除与独立分支，稳定职责编号不代表执行许可", () => {
  const a = order("a"), b = order("b", ["a"]), c = order("c");
  const initial = taskDuties([a, b, c]);
  expect(initial.duties.find(d => d.workOrderId === "b")).toMatchObject({ kind: "wait", sourceIds: ["a"] });
  const failed = { ...a, managed: { ...a.managed!, criteria: [{ id: "c1", title: "原验收", status: "failed" as const }] } };
  const blocked = taskDuties([failed, b, c]);
  expect(blocked.duties.find(d => d.workOrderId === "a")?.kind).toBe("diagnose");
  expect(blocked.duties.find(d => d.workOrderId === "b")?.kind).toBe("wait");
  expect(blocked.duties.find(d => d.workOrderId === "c")).toEqual(initial.duties.find(d => d.workOrderId === "c"));
  const delivered = { ...a, status: "completed" as const, managed: { ...a.managed!, criteria: [
    { id: "c1", title: "原验收", status: "passed" as const, source: "owner" as const, reviewedAt: "now", evidence: "private-report" },
  ] } };
  const ready = taskDuties([delivered, b, c]);
  expect(ready.duties.find(d => d.workOrderId === "b")).toMatchObject({ kind: "handoff", approval: "owner_review" });
  expect(JSON.stringify(ready)).not.toContain("private-report");
  expect(taskDuties(JSON.parse(JSON.stringify([delivered, b, c])))).toEqual(ready);
  delivered.managed.criteria[0] = { ...delivered.managed.criteria[0]!, evidenceClearedAt: "now" } as typeof delivered.managed.criteria[number];
  expect(taskDuties([delivered, b, c]).duties.find(d => d.workOrderId === "b")?.kind).toBe("wait");
  expect(taskDuties([a, b])).toMatchObject({ complete: false, duties: [] });
});
