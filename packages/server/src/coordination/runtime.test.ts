// SPDX-License-Identifier: GPL-3.0-or-later
import { decide } from "@opendots/core";
import type { EventBody, StoredEvent } from "@opendots/contracts";
import { expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { CoordinationRuntime } from "./runtime.ts";

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const listeners = new Set<(event: StoredEvent) => void>(); let id = 0;
  const clock = { now: () => "2026-11-15T00:00:00.000Z", nowMs: () => Date.parse("2026-11-15T00:00:00.000Z") };
  const bus = new CommandBus({ db, store, decide, clock, ids: { newId: kind => kind + ++id } });
  const commit = (body: EventBody) => {
    const event = db.tx(() => {
      const event = appendEvent(db, { eventId: "seed-" + ++id, body, commandId: "seed", occurredAt: clock.now() });
      projector.apply(event); return event;
    });
    for (const listener of listeners) listener(event);
    return event;
  };
  const order = fx.workOrder({ id: "order", dotId: "worker", status: "working", managed: {
    goalId: "goal", goalTitle: "private-goal", revision: 1, scope: { kind: "materials" }, members: ["order"],
    dependsOn: [], paused: false, history: [], criteria: [{ id: "criterion", title: "private-criterion", status: "pending" }],
  } });
  commit({ type: "work_order.updated", payload: order });
  let errors = 0;
  const runtime = () => new CoordinationRuntime({ db, store, sink: bus, clock, enabled: () => true,
    feed: { subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; } }, onError: () => { errors++; } });
  const settle = async (worker: CoordinationRuntime) => {
    for (let i = 0; i < 200; i++) {
      await turn(); const state = worker.inspect();
      if (!state.bootstrapping && !state.pending && !state.running && state.sequence === store.lastSequence()) return;
    }
    throw Error("coordination did not yield or settle");
  };
  const receipts = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM command_receipts WHERE command_type='coordination.recheck'")!.n;
  return { db, store, projector, bus, commit, order, runtime, settle, receipts, errors: () => errors };
}

it("backfills one visible redacted owner reminder, consumes each fact once, and preserves read state across restart", async () => {
  const f = fixture(); let worker = f.runtime();
  try {
    worker.start(); await f.settle(worker);
    const note = f.store.find("notifications", {})[0]!;
    expect(note).toMatchObject({ kind: "goal_follow_up", status: "unread", workOrderId: "order" });
    expect(JSON.stringify(note)).not.toContain("private-");
    expect(f.receipts()).toBe(1);
    f.commit({ type: "work_order.updated", payload: f.order }); await f.settle(worker);
    expect(f.receipts()).toBe(1);
    f.commit({ type: "notification.updated", payload: { ...note, status: "read", readAt: note.createdAt } });
    await f.settle(worker); await worker.stop();
    worker = f.runtime(); worker.start(); await f.settle(worker);
    expect(f.receipts()).toBe(1);
    expect(f.store.find("notifications", {})[0]!.status).toBe("read");
    expect(f.store.find("deliveries", {})).toEqual([]);
    expect(f.store.find("agents", {})).toEqual([]);
    expect(f.errors()).toBe(0);
  } finally { await worker.stop(); f.db.close(); }
});

it("catches up an offline completion, closes the original reminder, and projection rebuild cannot dispatch or reopen it", async () => {
  const f = fixture(); let worker = f.runtime();
  try {
    worker.start(); await f.settle(worker); await worker.stop();
    f.commit({ type: "work_order.updated", payload: { ...f.order, status: "completed", managed: { ...f.order.managed!, criteria: [
      { id: "criterion", title: "private-criterion", status: "passed", source: "owner", reviewedAt: "2026-11-15", evidence: "private-proof" },
    ] } } });
    worker = f.runtime(); worker.start(); await f.settle(worker);
    expect(f.receipts()).toBe(2);
    expect(f.store.find("notifications", {})[0]!.status).toBe("read");
    await worker.stop(); rebuildProjections(f.db);
    worker = f.runtime(); worker.start(); await f.settle(worker);
    expect(f.receipts()).toBe(2);
    expect(f.store.find("notifications", {})[0]!.status).toBe("read");
    expect(f.store.find("agents", {})).toEqual([]);
    expect(f.db.all("SELECT * FROM effects")).toEqual([]);
  } finally { await worker.stop(); f.db.close(); }
});

it("rejects non-runtime rechecks and binds the internal receipt to its complete request", async () => {
  const f = fixture();
  try {
    const body = { type: "coordination.recheck" as const, payload: { workOrderId: "order", revision: 1, sourceSequence: 1 } };
    expect((await f.bus.submit({ commandId: "wrong-actor", actor: "user", issuedAt: "now", body })).status).toBe("rejected");
    const command = { commandId: "check", actor: "runtime" as const, issuedAt: "now", body };
    expect((await f.bus.submit(command)).status).toBe("accepted");
    expect(await f.bus.submit({ ...command, body: { ...body, payload: { ...body.payload, revision: 2 } } })).toMatchObject({ status: "rejected", code: "conflict", duplicate: true });
    expect(f.store.find("notifications", {})).toHaveLength(1);
  } finally { f.db.close(); }
});
