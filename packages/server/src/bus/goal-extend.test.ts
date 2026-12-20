// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { decide } from "@opendots/core";
import type { Command } from "@opendots/contracts";
import { CommandBus } from "./command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

it("T26 同一次转交确认在重放与重建后返回同一回执，换参数或主体拒绝", async () => {
  const db = openDatabase(":memory:");
  try {
    const store = new SqliteStore(db);
    const projector = new Projector(db);
    const source = fx.dot({ currentSessionId: null });
    const chief = fx.dot({ id: "dot_chief", name: "总管", currentSessionId: null, role: "chief" });
    const pc = fx.dot({ id: "dot_pc", name: "电脑", currentSessionId: null, allowHostAgents: true });
    for (const dot of [source, chief, pc]) projector.upsert("dots", dot);
    const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
    let n = 0;
    const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + ++n } });
    const item = { title: "整理", description: "整理摘要", criteria: ["有来源"], dotId: source.id, scope: { kind: "materials" as const } };
    const origin = { dotId: source.id, sessionId: null };
    const created = await bus.submit({ commandId: "create", actor: "user", issuedAt: clock.now(),
      body: { type: "goal.create", payload: { origin, title: "整理", items: [item] } } });
    if (created.status !== "accepted") throw new Error(JSON.stringify(created));
    const { goalId, workOrderIds: [id] } = created.result as { goalId: string; workOrderIds: [string] };
    const payload = { goalId, revisions: [{ workOrderId: id, revision: 1 }], conversation: origin,
      consent: { chiefId: chief.id, generation: 1, confirmed: true as const },
      ownerGeneration: 1, dependsOn: [], item: { ...item, dotId: pc.id, scope: { kind: "host" as const, machineId: null } } };
    const request: Command = { commandId: "extend-once", actor: "user", issuedAt: clock.now(), body: { type: "goal.extend", payload } };
    const first = await bus.submit(request);
    expect(first.status).toBe("accepted");
    if (first.status !== "accepted") return;
    expect(await bus.submit(request)).toMatchObject({ status: "accepted", result: first.result, duplicate: true });
    expect(await bus.submit({ ...request, actor: "dot" })).toMatchObject({ status: "rejected", code: "conflict" });
    expect(await bus.submit({ ...request, body: { type: "goal.extend", payload: { ...payload, dependsOn: [id] } } }))
      .toMatchObject({ status: "rejected", code: "conflict" });
    rebuildProjections(db);
    expect(store.find("workOrders", {})).toHaveLength(2);
    expect(store.get("workOrders", id)?.managed?.coordination?.consents).toHaveLength(1);
    expect(await bus.submit(request)).toMatchObject({ status: "accepted", result: first.result, duplicate: true });
  } finally { db.close(); }
});
