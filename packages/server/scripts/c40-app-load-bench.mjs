// SPDX-License-Identifier: GPL-3.0-or-later
// node packages/server/scripts/c40-app-load-bench.mjs
// Synthetic, isolated SQLite + production HTTP handlers. No sockets, workers or external services.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { openDatabase } from "../src/db/database.ts";
import { listFixture } from "../src/store/list-testing.ts";
import { evaluateWatchdog } from "../src/watchdog/rules.ts";
import { InMemoryActivityTracker } from "../src/watchdog/activity.ts";

const root = mkdtempSync(join(tmpdir(), "od-c40-app-"));
const file = join(root, "c40.sqlite");
const samples = [];
let f;
try {
  f = listFixture({ orders: 10000, bodyBytes: 4096, file });
  // Legacy/unmanaged and managed orders are both seeded by listFixture.
  f.db.tx(() => {
    for (let index = 0; index < 1000; index++) {
      const order = f.store.get("workOrders", "wo_" + String(index).padStart(6, "0"));
      f.projector.upsert("workOrders", { ...order, status: "working", deadline: index % 2 ? null : "2026-11-14T00:00:00.000Z" });
    }
  });
  assert.equal(f.db.get("PRAGMA journal_mode").journal_mode, "wal");
  assert.equal(f.db.get("PRAGMA synchronous").synchronous, 2);
  let keyReads = 0;
  const all = f.db.all.bind(f.db);
  f.db.all = (sql, ...params) => {
    if (sql.startsWith("SELECT work_order_id AS id, created_at AS createdAt FROM all_order_summaries")) keyReads++;
    return all(sql, ...params);
  };
  async function read(query) {
    const start = performance.now();
    const response = await f.owner.request("/api/v1/work-orders?managed=1&" + query);
    if (response.status !== 200) throw Error(`HTTP ${response.status}: ${await response.text()}`);
    const text = await response.text();
    const body = JSON.parse(text);
    return { ms: +(performance.now() - start).toFixed(2), bytes: Buffer.byteLength(text), body };
  }
  const timed = (run) => { const start = performance.now(); const result = run(); return { ms: +(performance.now() - start).toFixed(2), result }; };
  const cold = await read("view=board&closed=all&limit=40");
  assert.equal(cold.body.total, 10000);
  assert.equal(keyReads, 1);
  const walBytes = () => { try { return statSync(file + "-wal").size; } catch { return 0; } };
  const boardBase = "view=board&closed=all&limit=40";
  const activity = new InMemoryActivityTracker();
  for (let round = 0; round < 6; round++) {
    const first = await read(boardBase);
    const second = await read(boardBase + "&cursor=" + encodeURIComponent(first.body.nextCursor));
    assert.equal(new Set([...first.body.items, ...second.body.items].map(row => row.id)).size, 80);
    const search = await read(boardBase + "&q=" + encodeURIComponent("离线任务 1234"));
    assert.equal(search.body.total, 1);
    const number = await read(boardBase + "&q=%234");
    assert.equal(number.body.items[0].id, "wo_000003");
    const sidebar = await read(boardBase + "&dotId=dot_1&sort=activity");
    const refs = await read("view=board&closed=all&limit=100&history=1&ids=wo_000000,wo_000999");
    assert.deepEqual(refs.body.items.map(row => row.id).sort(), ["wo_000000", "wo_000999"]);
    const index = await read("view=index");
    assert.equal(index.body.items.length, 10000);
    assert(index.body.items.every(row => Object.keys(row).sort().join() === "createdAt,id,title"));
    for (const page of [first, second, search, number, sidebar, refs]) {
      assert(page.body.items.length <= (page === refs ? 100 : 40));
      assert(page.body.items.every(row => Number.isInteger(row.number) && !('description' in row) && !('plan' in row)));
    }
    let orderFinds = 0, scalarReads = 0;
    const scalar = f.store.watchdogWorkOrders.bind(f.store);
    f.store.watchdogWorkOrders = (...args) => { scalarReads++; const rows = scalar(...args); assert.equal(rows.length, 1000); return rows; };
    const find = f.store.find.bind(f.store);
    f.store.find = (...args) => { if (args[0] === "workOrders") orderFinds++; return find(...args); };
    const watchdog = timed(() => evaluateWatchdog(f.store, { settings: DEFAULT_SETTINGS, nowMs: Date.parse("2026-11-15T00:00:00.000Z"), activity }));
    f.store.find = find;
    f.store.watchdogWorkOrders = scalar;
    assert.equal(orderFinds, 0, "watchdog must not read full order bodies");
    assert.equal(scalarReads, 1, "one complete scalar scan per synchronous compatibility evaluation");
    assert(watchdog.result.some(fire => fire.rule === "work_order_deadline"));
    // Each call commits separately under WAL/FULL. No group commit or relaxed durability.
    const beforeWal = walBytes();
    const writeSamples = [];
    const writesStarted = performance.now();
    for (let write = 0; write < 100; write++) {
      const updatedAt = new Date(Date.parse("2026-11-16T00:00:00.000Z") + round * 100000 + write * 1000).toISOString();
      writeSamples.push(timed(() => f.db.run(
        "UPDATE work_orders SET updated_at=?, payload_json=json_set(payload_json,'$.updatedAt',?,'$.progress',?) WHERE work_order_id=?",
        updatedAt, updatedAt, `round ${round} progress ${write}`, "wo_" + String(write).padStart(6, "0"))).ms);
    }
    const progressWrites = { totalMs: +(performance.now() - writesStarted).toFixed(2), maxMs: Math.max(...writeSamples),
      p95Ms: [...writeSamples].sort((a,b) => a-b)[94], walBytesBefore: beforeWal, walBytesAfter: walBytes() };
    const afterWrites = await read(boardBase);
    assert.equal(afterWrites.body.total, 10000);
    assert.equal(keyReads, 1, "progress writes must not reload global numbering keys");
    const stale = await f.owner.request("/api/v1/work-orders?managed=1&" + boardBase + "&cursor=" + encodeURIComponent(first.body.nextCursor));
    assert.equal(stale.status, 409);
    assert.equal(f.db.get("PRAGMA synchronous").synchronous, 2);
    if (round) samples.push({ ...Object.fromEntries(Object.entries({ first, second, search, number, sidebar, refs, index, afterWrites }).map(([name, value]) => [name, { ms: value.ms, bytes: value.bytes }])),
      watchdog: { ms: watchdog.ms, orderFinds, scalarReads, fires: watchdog.result.length }, progressWrites });
  }
  f.close(); f = undefined;
  const reopened = openDatabase(file);
  try {
    assert.equal(reopened.get("SELECT count(*) AS n FROM work_orders").n, 10000);
    assert.equal(reopened.get("SELECT json_extract(payload_json, '$.progress') AS progress FROM work_orders WHERE work_order_id='wo_000099'").progress, "round 5 progress 99");
    assert.equal(reopened.get("PRAGMA synchronous").synchronous, 2);
  } finally { reopened.close(); }
  console.log(JSON.stringify({ scenario: "C40", orders: 10000, active: 1000, bodyBytes: 4096,
    durability: { reopenVerified: true, journalMode: "wal", synchronous: "FULL", commitsPerWriteRound: 100 },
    cold: { ms: cold.ms, bytes: cold.bytes, keyReads }, samples,
    coverage: "Production routes to parsed JSON, current/legacy orders, numbered board/search, two pages, Dot sidebar, Agent references, complete scalar index, watchdog and 100 independent durable progress writes. Excludes real network and browser paint." }));
} finally { f?.close(); rmSync(root, { recursive: true, force: true }); }
