// SPDX-License-Identifier: GPL-3.0-or-later
// Test-only. Dependencies come from the same checkout as the database being
// rehearsed. Never instantiate application handlers, transports or a live agent.
import assert from "node:assert/strict";
import { decide } from "@opendots/core";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { EffectExecutor } from "./executor.ts";
import { SqliteEffectStore } from "./store.ts";

const current = { decide, CommandBus, openDatabase, SqliteStore, EffectExecutor, SqliteEffectStore };

export async function rehearseRestart(file: string, runtime = current, expectCharge = false) {
  const observed: string[] = [];
  let serial = 0;
  for (const pass of [1, 2]) {
    const db = runtime.openDatabase(file);
    try {
      const store = new runtime.SqliteStore(db);
      const effects = new runtime.SqliteEffectStore(db.raw);
      const now = "2026-11-16T00:00:0" + pass + ".000Z";
      const clock = { now: () => now, nowMs: () => Date.parse(now) };
      const bus = new runtime.CommandBus({ db, store, decide: runtime.decide, clock,
        ids: { newId: kind => "rehearsal_" + kind + "_" + ++serial } });
      // An independent pending wake proves the recovery worker really drained.
      // Insert only on this disposable copy, before the first reconciliation.
      if (pass === 1) effects.insert({ effectId: "safe_wake", commandId: "cmd_3",
        queueKey: "dot:dot_1", body: { type: "dot.wake", payload: { dotId: "dot_1" } },
        availableAt: now, createdAt: now });
      const command = { commandId: "rehearsal_reconcile_" + pass, actor: "runtime" as const, issuedAt: now,
        body: { type: "runtime.reconcile" as const, payload: { startedAt: now, cleanedProcessIds: [], firstStart: false } } };
      const response = await bus.submit(command);
      assert.equal(response.status, "accepted", JSON.stringify(response));
      // Never requeue a process-bound attempt before platform reconciliation.
      for (const id of ["unknown", "queued"]) assert.equal(effects.get(id)?.status, "cancelled");
      const executor = new runtime.EffectExecutor({ effects, sink: bus, clock, maxAttempts: () => 1,
        handlers: {
          "agent.start": async record => { observed.push(record.effectId); throw new Error("unexpected dispatch"); },
          "dot.wake": async record => { observed.push(record.effectId); return {}; },
        } });
      try {
        await executor.recoverOnStart();
        executor.start();
        await executor.drain();
        await bus.idle();
      } finally { await executor.stop(); }
      for (const [id, status, attempts] of [
        ["queued", "cancelled", 0], ["unknown", "cancelled", 1],
        ["sent", "succeeded", 1], ["safe_wake", "succeeded", 1],
      ] as const) {
        const effect = effects.get(id);
        assert.equal(effect?.status, status, id);
        assert.equal(effect.attemptCount, attempts, id);
      }
      assert.equal(observed.filter(id => id === "safe_wake").length, 1);
      assert(!observed.some(id => ["queued", "sent", "unknown"].includes(id)));
      assert.equal(db.get("PRAGMA integrity_check")?.integrity_check, "ok");
      if (expectCharge) assert.deepEqual(store.find("dotTurns", {}).map(turn => turn.costUsd), [0.25]);
    } finally { db.close(); }
  }
  return observed;
}
