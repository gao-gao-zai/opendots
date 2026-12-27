// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { MemoryState } from "../src/memory.ts";
import { reconcileTaskDuties } from "../src/task-duties.ts";
import { legacyView } from "../src/visibility.ts";
const now = "2026-11-15T00:00:00.000Z";
function order() {
  return WorkOrder.parse({ id: "a", dotId: "worker", title: "private-title", description: "private-description", status: "working", plan: [],
    progress: null, inputRequired: null, result: null, createdAt: now, updatedAt: now,
    managed: { goalId: "g", goalTitle: "private-goal", revision: 1, scope: { kind: "materials" }, members: ["a"],
      dependsOn: [], paused: false, history: [], criteria: [{ id: "c1", title: "private-criterion", status: "pending" }] } });
}
const draft = (state: MemoryState) => new Draft(state, { now, newId: () => { throw new Error("No new IDs or effects needed"); } });
it("事务边沿只更新一个脱敏通知，重启、已读和等值写入不重复提醒或付费", () => {
  const state = new MemoryState();
  const original = order(); state.applyEvent({ type: "work_order.updated", payload: original });
  const d = draft(state);
  const paused = { ...original, managed: { ...original.managed!, paused: true } };
  d.put("workOrders", paused); reconcileTaskDuties(d);
  expect(d.output().effects).toEqual([]);
  const notes = d.output().events.filter(e => e.type === "notification.updated");
  expect(notes).toHaveLength(1);
  expect(JSON.stringify(notes)).not.toContain("private-");
  state.apply(d.output(), "change", now);
  expect(legacyView(state).find("notifications", {})).toEqual([]);
  const note = state.find("notifications", {})[0]!;
  state.applyEvent({ type: "notification.updated", payload: { ...note, status: "read", readAt: now } });
  // A new Draft simulates a fresh process; no in-memory dedupe state is required.
  const replay = draft(state); replay.put("workOrders", paused); reconcileTaskDuties(replay);
  expect(replay.output().events.filter(e => e.type === "notification.updated")).toEqual([]);
  const resumed = draft(state); resumed.put("workOrders", original); reconcileTaskDuties(resumed);
  state.apply(resumed.output(), "resume", now);
  expect(state.find("notifications", {})).toHaveLength(1);
  expect(state.find("notifications", {})[0]!.status).toBe("unread");
});
it("全部交付后关闭原通知，不生成新提醒、投递或模型请求", () => {
  const state = new MemoryState(), original = order();
  const created = draft(state); created.put("workOrders", original); reconcileTaskDuties(created); state.apply(created.output(), "create", now);
  const d = draft(state); d.put("workOrders", { ...original, status: "completed", managed: { ...original.managed!, criteria: [
    { id: "c1", title: "private-criterion", status: "passed", source: "owner", reviewedAt: now, evidence: "private-proof" },
  ] } }); reconcileTaskDuties(d); state.apply(d.output(), "complete", now);
  expect(state.find("notifications", {})[0]!.status).toBe("read");
  expect(state.find("deliveries", {})).toEqual([]); expect(d.output().effects).toEqual([]);
});
