// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { fx } from "../store/fixtures.ts";
import { remoteGoalControl, remoteGoalMembers } from "./remote-goal.ts";

function fixture() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const orders = ["a", "b"].map(id => fx.workOrder({ id, status: "working", title: id,
    managed: { goalId: "goal:a", goalTitle: "完整目标", revision: 1, members: ["a", "b"], scope: { kind: "materials" },
      paused: false, history: [], dependsOn: id === "b" ? ["a"] : [], criteria: [{ id: "c1", title: "检查", status: "pending" }] } }));
  for (const order of orders) projector.upsert("workOrders", order);
  return { db, store, projector, first: orders[0]!, second: orders[1]! };
}

it("whole-goal controls never accept partial visibility, missing members, hidden siblings or external dependencies", () => {
  const { db, store, projector, first, second } = fixture();
  try {
    expect(remoteGoalMembers(store, first, () => true)?.map(o => o.id)).toEqual(["a", "b"]);
    expect(remoteGoalMembers(store, first, o => o.id !== "b")).toBeNull();
    for (const patch of [
      { members: ["a"] }, { members: ["b", "a"] }, { members: ["a", "missing"] },
      { members: ["a", "a"] }, { dependsOn: ["outside"] }, { dependsOn: ["a", "a"] },
      { dependsOn: ["b"] }, { supersededBy: "replacement" },
    ]) {
      projector.upsert("workOrders", { ...second, managed: { ...second.managed!, ...patch } });
      expect(remoteGoalMembers(store, first, () => true)).toBeNull();
    }
    projector.upsert("workOrders", second);
    projector.upsert("workOrders", { ...first, id: "hidden", title: "invisible", managed: { ...first.managed!, members: ["hidden"] } });
    expect(remoteGoalMembers(store, first, () => true)).toBeNull();
  } finally { db.close(); }
});

it("impact fingerprints change on in-flight facts without changing the revision vector", () => {
  const { db, store, projector, first } = fixture();
  try {
    const before = remoteGoalControl(store, first, () => true, () => true)!;
    const agent = fx.agent({ id: "ag", workOrderId: "a", brief: "must stay on the controller" });
    projector.upsert("agents", agent);
    const running = remoteGoalControl(store, first, () => true, () => true)!;
    expect(running.version).not.toBe(before.version);
    expect(running.revisions).toEqual(before.revisions);
    projector.upsert("agentTurns", fx.agentTurn({ agentId: agent.id, workOrderId: "a", status: "running" }));
    const withTurn = remoteGoalControl(store, first, () => true, () => true)!;
    expect(withTurn.version).not.toBe(running.version);
    expect(withTurn.revisions).toEqual(before.revisions);
    expect(JSON.stringify(withTurn.command("pause"))).not.toContain(agent.brief);
  } finally { db.close(); }
});

it("emergency pause includes terminal members and never needs resumable execution, while resume fails as a whole", () => {
  const { db, store, projector, first, second } = fixture();
  try {
    projector.upsert("workOrders", { ...second, status: "completed", managed: { ...second.managed!,
      criteria: second.managed!.criteria.map(c => ({ ...c, status: "passed" as const })) } });
    const stop = remoteGoalControl(store, first, () => true, () => false)!;
    expect(stop.actions).toEqual(["pause", "cancel"]);
    expect(stop.command("pause")?.payload.revisions).toHaveLength(2);
    for (const order of [first, second]) projector.upsert("workOrders", { ...order, managed: { ...order.managed!, paused: true } });
    expect(remoteGoalControl(store, first, () => true, o => o.id !== "b")!.actions).not.toContain("resume");
    expect(remoteGoalControl(store, first, () => true, () => true)!.actions).toContain("resume");
    projector.upsert("workOrders", { ...second, managed: { ...second.managed!, paused: true, blockedBy: "evidence revoked" } });
    expect(remoteGoalControl(store, first, () => true, () => true)!.command("resume")).toBeNull();
  } finally { db.close(); }
});
