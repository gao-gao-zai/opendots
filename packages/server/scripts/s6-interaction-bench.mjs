// SPDX-License-Identifier: GPL-3.0-or-later
// Offline Hono calls, fake model, no sockets. Run this file unchanged in both checkouts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { decide } from "@opendots/core";
import { Hono } from "hono";
import { CommandBus } from "../src/bus/command-bus.ts";
import { shortCode } from "../src/console/order-summary.ts";
import { createFaux } from "../src/dot/testing/faux.ts";
import { ExperienceService } from "../src/experience/service.ts";
import { sessionHashOf } from "../src/http/auth.ts";
import { registerDialogue } from "../src/http/dialogue.ts";
import { GoalReceipts } from "../src/http/goal-receipts.ts";
import { FairQueue } from "../src/runtime/fair-queue.ts";
import { fx } from "../src/store/fixtures.ts";
import { listFixture } from "../src/store/list-testing.ts";
import { SqliteWebSessionStore } from "../src/store/web-sessions.ts";

const count = Number(process.argv[2] ?? 100);
const mode = process.argv[3] ?? "idle";
assert(Number.isInteger(count) && count >= 1 && count <= 1000);
assert(["idle", "writer"].includes(mode));
const root = mkdtempSync(join(tmpdir(), "od-s6-interact-"));
const clock = { now: () => "2026-12-01T00:00:00.000Z", nowMs: () => Date.parse("2026-12-01T00:00:00.000Z") };
const ms = start => +(performance.now() - start).toFixed(3);

async function scenario(orders) {
  const f = listFixture({ orders, file: join(root, orders + ".db"), bodyBytes: 4096 });
  const { db, projector, store } = f;
  const queue = new FairQueue(), experiences = new ExperienceService({ db, store, clock, redact: text => text });
  let serial = 0, started = null, calls = 0, writes = 0, writing = true;
  const bus = new CommandBus({ db, store, decide, clock, ids: { newId: kind => kind + ++serial } });
  const { faux, streamSimple } = createFaux();
  const app = new Hono(), token = randomUUID(), sessions = new SqliteWebSessionStore(db);
  const dot = fx.dot({ id: "bench_dot", projectIds: orders ? ["project-A"] : [] });
  const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
  const url = "http://localhost/api/v1/dots/" + dot.id + "/dialogue";
  const headers = { cookie: "od_session=" + token, "content-type": "application/json" };
  const facts = () => app.request(url + "?" + new URLSearchParams(scope), { headers });
  const runWriter = async () => {
    while (writing && mode === "writer") {
      await tick();
      if (!writing) break;
      const key = orders ? "wo_000001" : null;
      db.tx(() => {
        if (key) projector.upsert("workOrders", { ...store.get("workOrders", key), progress: "local-" + writes });
        else projector.upsert("agentTurns", fx.agentTurn({ id: "interleaved", agentId: "unrelated", ordinal: writes + 1 }));
      });
      writes++;
      await new Promise(resolve => setTimeout(resolve, 4));
    }
  };
  let writer;
  try {
    assert.equal(db.get("PRAGMA journal_mode").journal_mode, "wal");
    assert.equal(db.get("PRAGMA synchronous").synchronous, 2);
    sessions.put({ sessionHash: sessionHashOf(token), createdAt: clock.now(), lastSeenAt: clock.now(), expiresAt: "2026-12-02T00:00:00.000Z" });
    projector.upsert("dots", dot);
    projector.upsert("dotSessions", fx.dotSession({ dotId: dot.id }));
    if (orders) projector.upsert("projects", fx.project({ id: "project-A", rootPath: "/offline/project-a" }));
    registerDialogue(app, { dialogueQueue: queue, experiences, store, sink: bus, feed: bus, clock, sessions, gate: () => "open",
      goalPlanner: { receipts: new GoalReceipts(db, clock), resolveModel: async () => ({ model: faux.getModel() }),
        streamSimple: (...args) => { started = performance.now(); calls++; return streamSimple(...args); }, redact: text => text } });
    const allow = Array.from({ length: 8 }, (_, i) => "dot_" + i);
    const device = f.pair(allow), bot = f.bot(allow);
    const id = "wo_000001";
    const samples = [];
    writer = runWriter();
    for (let i = -1; i < count; i++) {
      const row = {};
      const question = "如何理解这个设置？第 " + (i + 2) + " 次";
      const t = performance.now();
      const check = await facts();
      assert.equal(check.status, 200);
      const { model } = await check.json();
      assert(model.available);
      row.contextMs = ms(t);
      const requestId = randomUUID();
      faux.setResponses([fauxAssistantMessage("本地演练回答")]);
      started = null;
      const before = performance.now();
      const response = await app.request(url, { method: "POST", headers, body: JSON.stringify({
        ...scope, text: question, requestId, modelRevision: model.revision, confirmModel: true }) });
      const receipt = await response.json();
      row.receiptMs = ms(before);
      assert.equal(response.status, 200, JSON.stringify(receipt));
      assert.equal(receipt.id, requestId);
      for (;;) {
        await tick();
        const record = (await (await facts()).json()).items.find(item => item.id === requestId);
        assert(record && !["failed", "cancelled"].includes(record.state), JSON.stringify(record));
        if (record.state === "answered") break;
        assert(ms(before) < 5000, "fake reply timed out");
      }
      assert(started !== null);
      row.fauxStartMs = +(started - before).toFixed(3);
      row.fullReadbackMs = ms(before);
      const pageStart = performance.now();
      const view = await (await device.snapshot({ offset: 0, query: "", filter: "all" })).json();
      row.pageMs = ms(pageStart);
      assert.equal(view.orders.length, orders ? 40 : 0);
      if (orders) {
        const q = performance.now();
        const result = await bot.run("/status " + shortCode(id));
        row.shortMs = ms(q);
        assert.equal(result.output.target, id);
        assert(result.output.visible());
      }
      if (i >= 0) samples.push(row);
    }
    assert.equal(calls, count + 1);
    assert(mode === "idle" ? !writes : writes > 0);
    return { orders, samples, writes, calls };
  } finally {
    writing = false;
    await writer;
    await queue.stop(); await bus.idle(); experiences.stop(); f.close();
  }
}
try {
  console.log(JSON.stringify({ mode, count, durability: "WAL/FULL", realModelRequests: 0,
    scenarios: [await scenario(0), await scenario(10000)] }));
} finally { rmSync(root, { recursive: true, force: true }); }
