// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { WorkOrder, type AgentSpend, type AgentTurn } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { MemoryState } from "../src/memory.ts";
import { coordinationProjection, reconcileTaskDuties } from "../src/task-duties.ts";
const now = "2026-11-15T00:00:00.000Z";
function fixture() {
  const state = new MemoryState();
  const order = WorkOrder.parse({ id: "a", dotId: "worker", title: "private-title", description: "禁止发布", status: "working", plan: [],
    progress: null, inputRequired: null, result: null, createdAt: now, updatedAt: now,
    managed: { goalId: "g", goalTitle: "private-goal", revision: 1, scope: { kind: "materials" }, members: ["a"],
      agentId: "ag", dependsOn: [], paused: false, history: [], repairUsed: true,
      criteria: [{ id: "c1", title: "private-criterion", status: "failed" }] } });
  const spend: AgentSpend = { seq: 1, requests: 1, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0,
    cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "private-model", costUsd: null, source: "agent_reported", priceRef: null, complete: false };
  const turn = { id: "t", agentId: "ag", workOrderId: order.id, ordinal: 0, status: "failed", report: null,
    startedAt: now, completedAt: now, spend } as AgentTurn;
  state.applyEvent({ type: "work_order.updated", payload: order });
  state.applyEvent({ type: "agent_turn.updated", payload: turn });
  state.applyEvent({ type: "notification.updated", payload: { id: "ntf:goal-follow-up:g", kind: "goal_follow_up", status: "read",
    dotId: null, agentId: null, workOrderId: order.id, title: "已核对", body: "原失败待办", createdAt: now, readAt: now } });
  const change = (next: AgentTurn, date = now) => {
    const d = new Draft(state, { now: date, newId: () => { throw new Error("No effects or allocated IDs expected"); } });
    d.put("agentTurns", next); reconcileTaskDuties(d); return d;
  };
  return { state, order, turn, spend, change };
}
it("R05 settled original fees reopen one existing follow-up even when the specialist duty text is unchanged", () => {
  const { state, order, turn, spend, change } = fixture();
  const before = coordinationProjection(state, order)!;
  const next = { ...turn, spend: { ...spend, seq: 2, costUsd: 0.25, complete: true } };
  const d = change(next), after = coordinationProjection(d, order)!;
  expect(after.result.duties).toEqual(before.result.duties);
  expect(after.key).not.toBe(before.key);
  const notices = d.output().events.filter(e => e.type === "notification.updated");
  expect(notices).toHaveLength(1);
  expect(notices[0]!.payload).toMatchObject({ id: "ntf:goal-follow-up:g", status: "unread", title: "原轮次费用核实条件有变化" });
  expect(JSON.stringify(notices)).not.toMatch(/private-|0\.25/);
  expect(d.output().effects).toEqual([]);
  expect(d.output().events.some(e => e.type === "delivery.updated")).toBe(false);
  state.apply(d.output(), "bill-complete", now);
  expect(state.get("workOrders", order.id)).toEqual(order);
  expect(state.find("deliveries", {})).toEqual([]);
});
it("R05 token/sequence progress, repeated settlement and reopening on another day do not nag or execute", () => {
  const { state, turn, spend, change } = fixture();
  const partial = change({ ...turn, spend: { ...spend, seq: 2, outputTokens: 30, costUsd: 0.1 } });
  expect(partial.output().events.filter(e => e.type === "notification.updated")).toEqual([]);
  const complete = { ...turn, spend: { ...spend, seq: 3, costUsd: 0.25, complete: true } };
  const settled = change(complete); state.apply(settled.output(), "settled", now);
  const notification = state.find("notifications", {})[0]!;
  state.applyEvent({ type: "notification.updated", payload: { ...notification, status: "read", readAt: now } });
  for (const date of [now, "2026-11-16T00:00:00.000Z"]) {
    const replay = change({ ...complete, spend: { ...complete.spend, seq: 4, outputTokens: 40 } }, date);
    expect(replay.output().events.filter(e => e.type === "notification.updated")).toEqual([]);
    expect(replay.output().effects).toEqual([]);
  }
  expect(state.find("notifications", {})).toHaveLength(1);
});
it("R05 lost pricing completeness prompts recheck while unmetered and partially priced bills never appear ready", () => {
  const { state, turn, spend, change } = fixture();
  const complete = { ...turn, spend: { ...spend, seq: 2, costUsd: 0.25, complete: true } };
  state.apply(change(complete).output(), "complete", now);
  const lost = change({ ...complete, spend: { ...complete.spend, seq: 3, unpricedModels: ["private-model"] } });
  expect(lost.output().events.filter(e => e.type === "notification.updated")).toHaveLength(1);
  expect(coordinationProjection(lost, state.get("workOrders", "a")!)!.costReadiness[0]!.recorded).toBe(false);
  const unmetered = change({ ...complete, spend: { ...complete.spend, seq: 4, source: "unmetered" } });
  expect(coordinationProjection(unmetered, state.get("workOrders", "a")!)!.costReadiness[0]!.recorded).toBe(false);
});
