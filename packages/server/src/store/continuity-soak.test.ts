// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { EventBody } from "@opendots/contracts";
import { openDatabase } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { Projector, rebuildProjections } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";

it("C64 reopens a simulated month, replays twice and reconciles each order, cost and outstanding effect", () => {
  const root = mkdtempSync(join(tmpdir(), "od-continuity-")), file = join(root, "soak.sqlite");
  const heavy = process.env.OPENDOTS_OFFLINE_SOAK === "1";
  const n = heavy ? 10000 : 150, ids = Array.from({ length: n }, (_, i) => "wo_long_" + i);
  const bytes = (path: string) => existsSync(path) ? statSync(path).size : 0;
  const usage = { ...fx.infoTask().usage, costUsd: 0.125 };
  const days = 30, replays: number[] = [];
  let count = 0, peakWalBytes = 0;
  const start = performance.now();
  try {
    for (let epoch = 0; epoch <= 3; epoch++) {
      const db = openDatabase(file);
      const project = new Projector(db), store = new SqliteStore(db);
      const emit = (body: EventBody, occurredAt: string) =>
        project.apply(appendEvent(db, { body, occurredAt, eventId: "evt_soak_" + (++count), commandId: null }));
      const check = (day: number) => {
        const costs = store.watchdogWorkOrderCosts(ids.slice(0, Math.floor(n * day / days)));
        let total = 0;
        for (const [id, cost] of costs) {
          if (cost.total !== (id === ids[0] ? day : 1) * 0.125) throw Error("cost drift " + id);
          total += cost.total;
        }
        expect(total).toBe((Math.floor(n * day / days) + day - 1) * 0.125);
        expect(store.get("workOrders", ids[0]!)?.progress).toBe("day " + day);
        expect(db.get("SELECT COUNT(*) AS n, MAX(sequence) AS last FROM events")).toEqual({ n: count, last: count });
        expect(db.all("SELECT effect_id, status, attempt_count FROM effects ORDER BY effect_id")).toEqual([
          { effect_id: "queued", status: "pending", attempt_count: 0 },
          { effect_id: "unknown", status: "running", attempt_count: 1 },
        ]);
        expect(db.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
      };
      try {
        if (epoch) check(epoch * 10);
        for (let d = epoch * 10; d < Math.min(days, (epoch + 1) * 10); d++) {
          const now = new Date(Date.UTC(2026, 0, 1 + d)).toISOString();
          db.tx(() => {
            const record = (i: number) => {
              const id = ids[i]!;
              emit({ type: "work_order.updated", payload: fx.workOrder({ id, status: "working", updatedAt: now,
                progress: "day " + (d + 1), managed: { goalId: "goal_" + i, goalTitle: "long", revision: 1,
                  scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } }) }, now);
              emit({ type: "info_task.updated", payload: fx.infoTask({ id: "info_" + i + "_" + d, workOrderId: id,
                status: "completed", startedAt: now, completedAt: now, updatedAt: now, usage }) }, now);
            };
            for (let i = Math.floor(d * n / days); i < Math.floor((d + 1) * n / days); i++) record(i);
            if (d) record(0);
            else for (const [id, status] of [["queued", "pending"], ["unknown", "running"]] as const)
              db.run("INSERT INTO effects (effect_id,command_id,queue_key,effect_type,payload_json,status,attempt_count,available_at,created_at,updated_at)" +
                " VALUES (?,?,?,?,?,?,?,?,?,?)", id, "cmd_soak", "agent:ag_1", "agent.start", "{}", status, id === "queued" ? 0 : 1, now, now, now);
          });
          peakWalBytes = Math.max(peakWalBytes, bytes(file + "-wal"));
        }
        if (epoch === 3) {
          for (let i = 0; i < 2; i++) {
            const t = performance.now();
            expect(rebuildProjections(db)).toBe(count);
            replays.push(Math.round(performance.now() - t));
            check(days);
            expect(store.watchdogWorkOrders().map(o => o.id).sort()).toEqual([...ids].sort());
          }
        }
      } finally { db.close(); }
    }
    if (heavy) console.log("PASS C64 " + JSON.stringify({ orders: n, days, events: count, reopen: 3,
      totalUsd: (n + days - 1) * 0.125, dbBytes: bytes(file), peakWalBytes, replayMs: replays,
      elapsedMs: Math.round(performance.now() - start), rssBytes: process.memoryUsage().rss }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
