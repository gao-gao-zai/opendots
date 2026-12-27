// SPDX-License-Identifier: GPL-3.0-or-later
// Copy this SAME file to both checkouts. Run from each repo root on the build host:
// node packages/server/scripts/watchdog-load-bench.mjs --scenario all --orders 10000 --rounds 3
// Isolated synthetic WAL/FULL databases only; no socket, executor, model or bot starts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { decide, workOrderCostParts } from "@opendots/core";
import { CommandBus } from "../src/bus/command-bus.ts";
import { openDatabase } from "../src/db/database.ts";
import { listFixture } from "../src/store/list-testing.ts";
import { SqliteStore } from "../src/store/sqlite-store.ts";
import { fx } from "../src/store/fixtures.ts";
import { TABLES } from "../src/store/tables.ts";
import * as watchdogRules from "../src/watchdog/rules.ts";
import { InMemoryActivityTracker } from "../src/watchdog/activity.ts";

const { values } = parseArgs({ options: {
  scenario: { type: "string", default: "all" }, orders: { type: "string", default: "10000" },
  rounds: { type: "string", default: "3" }, "body-bytes": { type: "string", default: "4096" },
  "history-per-order": { type: "string", default: "16" }, "pending-history": { type: "boolean", default: false }, churn: { type: "string", default: "100" },
} });
const orders = Number(values.orders), rounds = Number(values.rounds), bodyBytes = Number(values["body-bytes"]);
const history = Number(values["history-per-order"]), churn = Number(values.churn);
assert(["all", "C50", "C51", "C52"].includes(values.scenario));
for (const [name, count, min, max] of [["orders", orders, 16, 100000], ["rounds", rounds, 1, 100],
  ["body-bytes", bodyBytes, 0, 65536], ["history-per-order", history, 1, 1000], ["churn", churn, 1, 10000]])
  assert(Number.isSafeInteger(count) && count >= min && count <= max, `invalid ${name}`);
const now = "2026-11-15T00:00:00.000Z", nowMs = Date.parse(now), idAt = i => "wo_" + String(i).padStart(6, "0");
const ms = n => Number(n.toFixed(3));
const root = mkdtempSync(join(tmpdir(), "od-watchdog-load-"));
const input = () => ({ settings: DEFAULT_SETTINGS, nowMs, activity: new InMemoryActivityTracker() });
const legacy = store => ({ find: store.find.bind(store), get: store.get.bind(store), sum: store.sum.bind(store) });
const optimized = typeof watchdogRules.evaluateWatchdogAsync === "function";
const evaluateAsync = watchdogRules.evaluateWatchdogAsync ?? (async (store, config) => watchdogRules.evaluateWatchdog(store, config));
const spend = costUsd => ({ seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
  cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: null, costUsd, source: "measured", priceRef: null, complete: true });
function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: samples.length, p50Ms: ms(sorted[Math.ceil(sorted.length * .5) - 1]),
    p95Ms: ms(sorted[Math.ceil(sorted.length * .95) - 1]), maxMs: ms(sorted.at(-1)) };
}
function walBytes(file) { try { return statSync(file + "-wal").size; } catch (e) { if (e.code === "ENOENT") return 0; throw e; } }
function seed(name, dense) {
  const file = join(root, name + ".sqlite"), f = listFixture({ orders: 0, file });
  const body = "x".repeat(bodyBytes);
  let edges = 0;
  f.db.tx(() => {
    for (let i = 0; i < orders; i++) {
      const first = Math.floor(i / 16) * 16, members = Array.from({ length: Math.min(16, orders - first) }, (_, slot) => idAt(first + slot));
      const dependencies = dense ? members.slice(0, i - first) : [];
      edges += dependencies.length;
      f.projector.upsert("workOrders", fx.workOrder({ id: idAt(i), dotId: "dot_" + i % 8, title: "Offline load " + i,
        description: body, acceptanceCriteria: body, status: "working", createdAt: now, updatedAt: now,
        deadline: i % 2 ? null : "2026-11-14T00:00:00.000Z", budget: { costUsd: 1, warned: false, reached: false },
        managed: { goalId: "load_goal_" + first, goalTitle: "Offline group " + first, members, revision: 1,
          scope: { kind: "materials" }, criteria: [], dependsOn: dependencies, paused: false, history: [] } }));
    }
    if (dense) for (let i = 0; i < orders; i++) for (let turn = 0; turn < history; turn++) {
      const key = `${i}_${turn}`, workOrderId = idAt(i);
      f.projector.upsert("agentTurns", fx.agentTurn({ id: "turn_" + key, agentId: "history_" + i, ordinal: turn,
        workOrderId, input: "history", status: "completed", completedAt: now, spend: spend(turn % 7 ? 1 / 64 : null) }));
      const task = fx.infoTask({ id: "info_" + key, workOrderId, status: "completed", startedAt: now, completedAt: now });
      f.projector.upsert("infoTasks", { ...task, usage: { ...task.usage, costUsd: 2 / 64 } });
      f.projector.upsert("requests", fx.request({ id: "review_" + key, status: values["pending-history"] ? "pending" : "resolved",
        resolvedAt: values["pending-history"] ? null : now, autoReview: {
        status: "manual", model: fx.dot().model, policyHash: "offline", requestHash: "offline", requestedAt: now,
        startedAt: turn % 3 ? now : null, completedAt: now, workOrderId, reason: "offline history",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 1 / 64 },
      } }));
    }
  });
  assert.equal(f.db.get("PRAGMA journal_mode").journal_mode, "wal");
  assert.equal(f.db.get("PRAGMA synchronous").synchronous, 2);
  return { ...f, file, edges };
}
async function board(f, extra = "") {
  const response = await f.owner.request("/api/v1/work-orders?managed=1&view=board&closed=all&limit=40" + extra);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
function instrument(f) {
  const counts = { orderBodies: 0, requestBodies: 0, sums: 0, aggregates: 0, keyReads: 0, pages: 0, maxPage: 0 };
  const fromRow = TABLES.workOrders.fromRow, requestFromRow = TABLES.requests.fromRow, all = f.db.all.bind(f.db), sum = f.store.sum.bind(f.store);
  TABLES.workOrders.fromRow = row => { counts.orderBodies++; return fromRow(row); };
  TABLES.requests.fromRow = row => { counts.requestBodies++; return requestFromRow(row); };
  f.store.sum = (...args) => { counts.sums++; return sum(...args); };
  f.db.all = (sql, ...args) => {
    if (sql.includes("TOTAL(") && sql.includes("GROUP BY")) counts.aggregates++;
    if (sql.startsWith("SELECT work_order_id AS id, created_at AS createdAt FROM all_order_summaries")) counts.keyReads++;
    const rows = all(sql, ...args);
    if (sql.includes("body_id, status, origin")) { counts.pages++; counts.maxPage = Math.max(counts.maxPage, rows.length); }
    return rows;
  };
  return { counts, reset: () => { for (const key of Object.keys(counts)) counts[key] = 0; },
    restore: () => { TABLES.workOrders.fromRow = fromRow; TABLES.requests.fromRow = requestFromRow; f.db.all = all; f.store.sum = sum; } };
}
async function evaluateMeasured(f) {
  const started = performance.now(); let last = started, maxGap = 0, heartbeats = 0, complete = false;
  const cpuStarted = process.cpuUsage();
  const monitor = (async () => { while (!complete) { await yieldToLoop(); const at = performance.now();
    maxGap = Math.max(maxGap, at - last); last = at; heartbeats++; } })();
  const fires = await evaluateAsync(f.store, input());
  complete = true; await monitor;
  const cpu = process.cpuUsage(cpuStarted), memory = process.memoryUsage();
  return { fires, totalMs: ms(performance.now() - started), maxEventLoopGapMs: ms(maxGap), heartbeats,
    cpuMs: ms((cpu.user + cpu.system) / 1000), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed };
}
async function c50() {
  const f = seed("C50", false), samples = [];
  try {
    const counters = instrument(f);
    try {
      let serial = 0;
      const bus = new CommandBus({ db: f.db, store: f.store, decide, clock: { now: () => now, nowMs: () => nowMs },
        ids: { newId: kind => `${kind}_${++serial}` } });
      for (let round = 0; round < rounds; round++) {
        const target = idAt(orders - 1), current = f.store.get("workOrders", target);
        if (current.managed.paused) f.projector.upsert("workOrders", { ...current, managed: { ...current.managed, paused: false } });
        counters.reset();
        let stopStarted, stopFinished, stopOutcome;
        const requestedAt = performance.now();
        // Schedule the request before beginning patrol, so its queue delay includes
        // all synchronous patrol work before the first event-loop opportunity.
        const stop = new Promise((resolve, reject) => setImmediate(async () => {
          try {
            stopStarted = performance.now();
            stopOutcome = await bus.submit({ commandId: "C50-stop-" + round, actor: "user", issuedAt: now,
              body: { type: "work_order.control", payload: { workOrderId: target, revision: current.managed.revision, action: "pause" } } });
            stopFinished = performance.now(); resolve();
          } catch (error) { reject(error); }
        }));
        const evaluation = await evaluateMeasured(f);
        await stop; await bus.idle();
        assert.equal(stopOutcome.status, "accepted", JSON.stringify(stopOutcome));
        assert.equal(f.store.get("workOrders", target).managed.paused, true);
        assert.equal(f.store.receipt("C50-stop-" + round).status, "accepted");
        assert.equal(evaluation.fires.filter(fire => fire.rule === "work_order_deadline").length, Math.ceil(orders / 2));
        const { fires, ...timing } = evaluation;
        samples.push({ ...timing, fires: fires.length, stopQueueMs: ms(stopStarted - requestedAt),
          stopCommitMs: ms(stopFinished - stopStarted), stopEndToEndMs: ms(stopFinished - requestedAt), ...counters.counts });
      }
    } finally { counters.restore(); }
    const dbFile = f.file; f.close();
    const reopened = openDatabase(dbFile);
    try {
      const store = new SqliteStore(reopened);
      assert.equal(store.get("workOrders", idAt(orders - 1)).managed.paused, true);
      assert.equal(store.receipt("C50-stop-" + (rounds - 1)).status, "accepted");
      assert.equal(reopened.get("PRAGMA synchronous").synchronous, 2);
    } finally { reopened.close(); }
    return { scenario: "C50", samples, stopReopenVerified: true,
      coverage: "All orders active with individual $1 budgets; timed real owner pause through CommandBus while production patrol evaluation runs. Reminder delivery, network and OS process termination excluded." };
  } finally { f.close(); }
}
async function c51() {
  const f = seed("C51", true), samples = [];
  try {
    // Independent pre-measure oracle includes unknown agent costs and queued reviews.
    const knownAgent = Array.from({ length: history }, (_, i) => i).filter(i => i % 7).length;
    const startedReview = Array.from({ length: history }, (_, i) => i).filter(i => i % 3).length;
    const parts = { agents: knownAgent / 64, info: history * 2 / 64, review: startedReview / 64 };
    for (const index of [0, Math.floor(orders / 2), orders - 1]) {
      const actual = workOrderCostParts(f.store, idAt(index));
      assert.deepEqual(actual, { ...parts, total: parts.agents + parts.info + parts.review });
    }
    const reference = watchdogRules.evaluateWatchdog(legacy(f.store), input());
    const counters = instrument(f);
    try {
      for (let round = 0; round < rounds; round++) {
        counters.reset();
        const evaluation = await evaluateMeasured(f);
        assert.deepEqual(evaluation.fires, reference);
        if (optimized) {
          assert.equal(counters.counts.orderBodies, 0); assert.equal(counters.counts.sums, 0);
          assert.equal(counters.counts.requestBodies, 0);
          assert(counters.counts.maxPage <= 128);
          assert.equal(counters.counts.aggregates, Math.ceil(orders / 128) * 3);
        }
        const { fires, ...timing } = evaluation;
        samples.push({ ...timing, fires: fires.length, ...counters.counts });
      }
    } finally { counters.restore(); }
    return { scenario: "C51", pendingHistory: values["pending-history"], historyRows: orders * history * 3, dependencyEdges: f.edges,
      partsPerOrder: parts, samples, coverage: "Dense bounded 16-member dependency DAGs and historical agent/info/review ledger; exact fire order compared with the scalar-sum legacy adapter." };
  } finally { f.close(); }
}
async function c52() {
  const f = seed("C52", false), samples = [];
  try {
    const counters = instrument(f);
    try {
      await board(f);
      assert.equal(counters.counts.keyReads, 1);
      const source = f.store.get("workOrders", idAt(0));
      const allow = Array.from({ length: 8 }, (_, i) => "dot_" + i);
      const device = f.pair(allow), bot = f.bot(allow);
      for (let round = 0; round < rounds; round++) {
        const insertMs = [], readMs = [], progressMs = [], multiMs = [], before = walBytes(f.file);
        counters.reset();
        for (let i = 0; i < churn; i++) {
          const id = `zz_append_${String(round * churn + i).padStart(8, "0")}`;
          const at = new Date(nowMs + (round * churn + i + 1) * 1000).toISOString();
          let started = performance.now();
          f.projector.upsert("workOrders", { ...source, id, title: id, createdAt: at, updatedAt: at,
            managed: { ...source.managed, goalId: id, members: [id] } });
          insertMs.push(performance.now() - started);
          started = performance.now();
          // Independent durable progress commit, outside the insertion transaction.
          f.db.run("UPDATE work_orders SET updated_at=?,payload_json=json_set(payload_json,'$.updatedAt',?,'$.progress',?) WHERE work_order_id=?", at, at, id, idAt(i % orders));
          progressMs.push(performance.now() - started);
          started = performance.now(); const page = await board(f); readMs.push(performance.now() - started);
          assert.equal(page.total, orders + round * churn + i + 1);
          assert(page.items.every(row => Number.isSafeInteger(row.number) && row.number > 0));
          if (i % 10 === 0) {
            const start = performance.now();
            const [numbered, mobile, chat] = await Promise.all([
              board(f, "&q=%23" + (orders + round * churn + i + 1)),
              device.snapshot({ offset: 0, query: "", filter: "all" }).then(r => r.json()), bot.run("/tasks"),
            ]);
            assert.equal(numbered.items[0].id, id);
            assert(mobile.orders.some(row => row.id === id), "the private page must include the new task");
            assert(chat.output.visible(), "chat list invalidated without another write");
            assert(chat.output.card.buttons.some(button => button.label.includes(id)), "chat must see the new task");
            multiMs.push(performance.now() - start);
          }
        }
        if (optimized) assert.equal(counters.counts.keyReads, 0, "same-connection insertions apply key deltas");
        assert.equal(f.db.inTransaction, false); assert.equal(f.db.get("PRAGMA synchronous").synchronous, 2);
        samples.push({ inserts: stats(insertMs), progressCommits: stats(progressMs), reads: stats(readMs), ownerConsoleBot: stats(multiMs),
          walBytesBefore: before, walBytesAfter: walBytes(f.file), ...counters.counts });
      }
    } finally { counters.restore(); }
    const file = f.file; f.close(); const reopened = openDatabase(file);
    try {
      assert.equal(reopened.get("SELECT count(*) AS n FROM work_orders").n, orders + rounds * churn);
      assert.equal(reopened.get("SELECT json_extract(payload_json,'$.progress') AS progress FROM work_orders WHERE work_order_id=?",
        idAt((churn - 1) % orders)).progress, `zz_append_${String(rounds * churn - 1).padStart(8, "0")}`);
      assert.equal(reopened.get("PRAGMA synchronous").synchronous, 2);
      assert.equal(reopened.get("PRAGMA integrity_check").integrity_check, "ok");
    } finally { reopened.close(); }
    return { scenario: "C52", independentCommitsPerRound: churn * 2, samples, reopenVerified: true,
      coverage: "Continuous individually durable task insertions, progress commits, board queries and concurrent owner numeric lookup, private page and chat; no group commit or relaxed durability." };
  } finally { f.close(); }
}
try {
  const results = [];
  for (const [name, run] of [["C50", c50], ["C51", c51], ["C52", c52]]) if (values.scenario === "all" || values.scenario === name) results.push(await run());
  console.log(JSON.stringify({ optimized, node: process.version, orders, rounds, bodyBytes, historyPerOrder: history,
    durability: { journalMode: "wal", synchronous: "FULL" }, results }));
} finally { rmSync(root, { recursive: true, force: true }); }
