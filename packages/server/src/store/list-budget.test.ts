// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it, vi } from "vitest";
import { dispatchBudgetAvailable, listBudget, listView } from "../console/resources.ts";
import { dependenciesReady, goalBudgetProblem } from "@opendots/core";
import { fx } from "./fixtures.ts";
import { listFixture } from "./list-testing.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) f.close();
});
function setup() {
  const f = listFixture({ orders: 0 });
  fixtures.push(f);
  return f;
}
function order(id: string, cap = 1, goalBudgetUsd?: number) {
  return fx.workOrder({ id, status: "working", budget: { costUsd: cap, warned: false, reached: false },
    managed: { goalId: "shared", goalTitle: "共享", goalBudgetUsd, revision: 1, scope: { kind: "materials" },
      criteria: [], dependsOn: [], paused: false, history: [] } });
}

it("shares goal totals only within one list and retains own caps and superseded cross-Dot history", () => {
  const { projector, store } = setup();
  const a = order("a", 1, 1), b = order("b", 0.25, 1), old = order("old", 1, 1);
  projector.upsert("workOrders", a);
  projector.upsert("workOrders", b);
  projector.upsert("workOrders", { ...old, dotId: "dot_2", managed: { ...old.managed!, supersededBy: a.id } });
  const charge = (id: string, amount: number) => projector.upsert("infoTasks",
    fx.infoTask({ id: "info_" + id, workOrderId: id, usage: { ...fx.infoTask().usage, costUsd: amount } }));
  charge("old", 0.5);
  charge("b", 0.25);
  const spy = vi.spyOn(store, "find");
  const preview = listBudget(store);
  expect(preview(a)).toBe(true);
  expect(preview(b)).toBe(false);
  expect(spy.mock.calls.filter(([c]) => c === "workOrders")).toHaveLength(1);
  expect(dispatchBudgetAvailable(store, a, 0.25)).toBe(true);
  expect(dispatchBudgetAvailable(store, a, 0.5)).toBe(false);
  charge("old", 0.75);
  expect(listBudget(store)(a)).toBe(false);
  expect(dispatchBudgetAvailable(store, a, 0.01)).toBe(false);
});

it("preserves unresolved cross-Dot cost checks even without a goal cap", () => {
  const { projector, store } = setup();
  const a = order("a"), b = { ...order("b"), dotId: "dot_2" };
  projector.upsert("workOrders", a);
  projector.upsert("workOrders", b);
  expect(listBudget(store)(a)).toBe(true);
  projector.upsert("agentTurns", fx.agentTurn({ workOrderId: b.id, dotId: b.dotId,
    status: "completed", completedAt: b.createdAt }));
  expect(goalBudgetProblem(store, a)).toContain("费用待核对");
  expect(listBudget(store)(a)).toBe(false);
  expect(dispatchBudgetAvailable(store, a)).toBe(false);
});

it("reads each shared ancestor once per traversal and reloads negative lookups", () => {
  const { projector, store } = setup();
  const parent = { ...order("p"), status: "completed" as const, managed: { ...order("p").managed!,
    criteria: [{ id: "c", title: "核对", status: "passed" as const }] } };
  const tail = { ...order("tail").managed!, dependsOn: ["p"] };
  const spy = vi.spyOn(store, "get");
  expect(dependenciesReady(listView(store), tail)).toBe(false);
  projector.upsert("workOrders", parent);
  spy.mockClear();
  const view = listView(store);
  expect(dependenciesReady(view, tail)).toBe(true);
  expect(dependenciesReady(view, tail)).toBe(true);
  expect(spy).toHaveBeenCalledTimes(1);
  projector.upsert("workOrders", { ...parent, managed: { ...parent.managed, paused: true, blockedBy: "p" } });
  expect(dependenciesReady(listView(store), tail)).toBe(false);
});

it("rejects an inconsistent candidate primary key before building a task list", async () => {
  const { db, projector, bot } = setup();
  projector.upsert("workOrders", order("a"));
  db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.id','b') WHERE work_order_id='a'");
  await expect(bot(["dot_1"]).run("/tasks")).rejects.toThrow("主键");
});
