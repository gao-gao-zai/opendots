// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder, type AgentTurn } from "@opendots/contracts";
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

it("C47 C48：平台连续失败更新同一职责提醒，跨日重建不恢复尝试或重复通知", () => {
  const state = new MemoryState();
  const original = order();
  const active = { ...original, managed: { ...original.managed!, agentId: "ag", criteria: [
    { id: "c1", title: "private-criterion", status: "failed" as const },
  ] } };
  state.applyEvent({ type: "work_order.updated", payload: active });
  const first = { id: "first", agentId: "ag", workOrderId: active.id, ordinal: 0, status: "failed",
    report: null, startedAt: now, completedAt: now } as AgentTurn;
  state.applyEvent({ type: "agent_turn.updated", payload: first });
  const second = draft(state);
  second.put("agentTurns", { ...first, id: "second", ordinal: 1 }); reconcileTaskDuties(second);
  expect(second.output().events.filter(e => e.type === "notification.updated")).toHaveLength(1);
  expect(second.output().effects).toEqual([]);
  state.apply(second.output(), "second-failure", now);
  for (const date of ["2026-11-16T00:00:00Z", "2026-11-18T00:00:00Z", "2026-11-21T00:00:00Z"]) {
    const reload = new Draft(state, { now: date, newId: () => { throw new Error("No effects expected"); } });
    reload.put("workOrders", active); reconcileTaskDuties(reload);
    expect(reload.output().events.filter(e => e.type === "notification.updated")).toEqual([]);
    expect(reload.output().effects).toEqual([]);
  }
  expect(state.find("notifications", {})).toHaveLength(1);
  expect(JSON.stringify(state.find("notifications", {}))).not.toContain("private-");
  expect(state.find("deliveries", {})).toEqual([]);
});
