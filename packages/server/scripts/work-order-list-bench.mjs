// SPDX-License-Identifier: GPL-3.0-or-later
// Run at repo root: node --expose-gc packages/server/scripts/work-order-list-bench.mjs
// Purely offline. Measures production read handlers + JSON encode/decode, not network/browser rendering.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { listFixture } from "../src/store/list-testing.ts";
import { fx } from "../src/store/fixtures.ts";
import { TABLES } from "../src/store/tables.ts";
import * as scopes from "../src/console/resources.ts";

const { values } = parseArgs({ options: {
  orders: { type: "string", default: "10000" }, rounds: { type: "string", default: "7" },
  "body-bytes": { type: "string", default: "4096" }, "authorized-dots": { type: "string", default: "2" },
  "production-only": { type: "boolean" }, profile: { type: "boolean" },
  "with-history": { type: "boolean" }, delivery: { type: "boolean" },
} });
const orders = Number(values.orders), rounds = Number(values.rounds), bodyBytes = Number(values["body-bytes"]);
const dots = Number(values["authorized-dots"]);
assert(Number.isSafeInteger(orders) && orders >= 96 && orders <= 100000);
assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 100);
assert(Number.isSafeInteger(bodyBytes) && bodyBytes >= 0 && bodyBytes <= 65536);
assert(Number.isSafeInteger(dots) && dots >= 1 && dots <= 8);
const root = mkdtempSync(join(tmpdir(), "od-list-bench-"));
const f = listFixture({ orders, bodyBytes, file: join(root, "lists.sqlite") });
const historical = new Set();
f.db.tx(() => {
  for (let i = 0; i < orders; i++) {
    const workOrderId = "wo_" + String(i).padStart(6, "0");
    f.db.run("INSERT INTO console_audit(instance,device,label,operation,at,target,outcome,command,machine) VALUES('i','d','offline','create',1,?,'accepted','','')",
      workOrderId);
    if (!values["with-history"] || !(i % 3) || i % 7 !== 1) continue;
    historical.add(workOrderId);
    const dotId = "dot_" + (i % 8);
    const completedAt = "2026-11-15T00:00:00.000Z";
    f.projector.upsert("agentTurns", fx.agentTurn({ id: "turn_" + i, agentId: "agent_" + i, dotId,
      workOrderId, status: "completed", completedAt,
      spend: { seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
        cacheWrite1hTokens: 0, model: "faux", costUsd: 0.25, source: "token_estimate", priceRef: "offline", complete: true } }));
    f.projector.upsert("infoTasks", fx.infoTask({ id: "info_" + i, dotId, workOrderId,
      usage: { ...fx.infoTask().usage, costUsd: 0.5 } }));
  }
});
const allowed = Array.from({ length: dots }, (_, i) => "dot_" + i);
const device = f.pair(allowed);
const find = f.store.find.bind(f.store), index = f.store.workOrderIndex.bind(f.store);
let baseline = false;
// Baseline replays the old unbounded candidate read, while retaining the exact
// production authorization, rendering and guards. It is not a second source checkout.
f.store.find = (collection, where, opts) => find(collection,
  baseline && collection === "workOrders" && where["managed.revision"] ? {} : where, opts);
const parse = TABLES.workOrders.fromRow;
let parsed = 0;
TABLES.workOrders.fromRow = row => { parsed++; return parse(row); };
const ms = n => Number(n.toFixed(3));
const series = new Map();
// Profiling is a separate pass. Timed rounds don't install DB or handler probes.
let profile;
function timed(object, key, group) {
  const original = object[key];
  object[key] = function (...args) {
    const name = group(...args);
    if (!name) return original.apply(this, args);
    const counter = profile[name] ??= { calls: 0, ms: 0 };
    const start = performance.now();
    try { return original.apply(this, args); }
    finally { counter.calls++; counter.ms += performance.now() - start; }
  };
  return () => { object[key] = original; };
}

async function http(path) {
  const response = await f.owner.request("/api/v1/work-orders" + path);
  assert.equal(response.status, 200);
  const text = await response.text();
  return { value: JSON.parse(text), bytes: Buffer.byteLength(text) };
}
const expectedIndex = (await http("?managed=1")).value.items.map(({ id, title, createdAt }) => ({ id, title, createdAt }));
const recent = find("workOrders", {}, { orderBy: "updatedAt", desc: true })
  .filter(w => !!w.managed && allowed.includes(w.dotId)).map(({ id, title }) => ({ id, title }));
const expectedIds = recent.map(w => w.id);
// Run separately so the original two-check benchmark keeps its original meaning.
// Replay a private menu event, queue and adapter guards, a receipt write, the
// post-send guard and the actual registered callbacks. No message leaves this process.
async function delivery() {
  f.db.exec(`CREATE TABLE bot_receipts(key TEXT PRIMARY KEY, epoch TEXT NOT NULL, thread TEXT NOT NULL,
    at INTEGER NOT NULL, state TEXT NOT NULL, message TEXT, ref TEXT, target TEXT, revision INTEGER)`);
  const rows = [];
  for (let i = 0; i <= rounds; i++) {
    global.gc?.();
    const { conversation, binding } = f.bot([...allowed]);
    binding.platform = "qq";
    const phases = {}, base = { thread: "", account: "owner", at: Date.now() };
    let output;
    conversation.onSend = (_event, _key, card) => { output = card; };
    async function time(name, run) {
      const before = parsed, at = performance.now();
      await run();
      phases[name] = { ms: ms(performance.now() - at), parsed: parsed - before };
    }
    const key = "menu-" + i;
    f.db.run("INSERT INTO bot_receipts(key,epoch,thread,at,state) VALUES(?,?,'',?,'unknown')", key, binding.epoch, base.at);
    await time("create", () => conversation.run({ ...base, kind: "menu", eventId: key, command: "tasks" }, key));
    const first = output;
    assert.deepEqual(first.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1)), recent.slice(0, 4).map(w => w.title));
    await time("queue", () => assert(first.visible()));
    await time("adapter", () => assert(first.visible()));
    await time("receipt", () => assert.equal(f.db.run(
      "UPDATE bot_receipts SET state='sent', message='first' WHERE key=?", key).changes, 1));
    await time("post", () => assert(first.visible()));
    first.register(["first"], true);
    const next = first.card.buttons.find(button => button.label === "下一页");
    const click = (ref, replyTo) => conversation.run({ ...base, kind: "callback", eventId: ref, replyTo, ref }, ref);
    await time("page", () => click(next.ref, "first"));
    const second = output;
    assert.deepEqual(second.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1)), recent.slice(4, 8).map(w => w.title));
    assert(second.visible());
    second.register(["second"], true);
    await time("select", () => click(second.card.buttons[0].ref, "second"));
    assert.equal(output.target, recent[4].id);
    assert(output.visible());
    // A write to a dependency table (even a no-op) must exercise the full recheck.
    f.db.run("UPDATE work_orders SET status=status WHERE work_order_id=?", recent.at(-1).id);
    await time("changed", () => assert(first.visible()));
    await time("stableAgain", () => assert(first.visible()));
    console.error(i ? "sample" : "warmup", i, JSON.stringify(phases));
    if (i) rows.push(phases);
  }
  return rows;
}
const indexCase = async () => {
  f.store.workOrderIndex = baseline ? undefined : index;
  const result = await http("?managed=1&view=index");
  assert.deepEqual(result.value, { items: expectedIndex, nextCursor: null });
  return result;
};
const consoleCase = async () => {
  const start = performance.now();
  const response = await device.snapshot();
  assert.equal(response.status, 200);
  const sent = performance.now();
  const text = await response.text(), value = JSON.parse(text);
  if (profile) {
    profile.consoleHttpMs = sent - start;
    profile.consoleDecodeMs = performance.now() - sent;
  }
  assert.deepEqual(value.orders.map(w => w.id), expectedIds);
  for (const row of value.orders) assert.equal(row.spent, historical.has(row.id) ? 0.75 : 0);
  return { value, bytes: Buffer.byteLength(text) };
};
const botCase = async () => {
  const bot = f.bot([...allowed]);
  if (profile) {
    timed(bot.conversation, "listSession", () => "botSession");
    timed(bot.conversation, "listEntry", () => "botEntry");
  }
  const start = performance.now();
  const { output } = await bot.run("/tasks");
  const created = performance.now();
  assert.deepEqual(output.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1)), recent.slice(0, 4).map(w => w.title));
  assert(output.visible()); // Pre-send validation.
  const checked = performance.now();
  assert(output.visible()); // Post-send validation. Transport-specific retries are not simulated.
  const visible = performance.now();
  const text = JSON.stringify(output.card);
  if (profile) {
    profile.botCreateMs = created - start;
    profile.botPreSendMs = checked - created;
    profile.botPostSendMs = visible - checked;
    profile.botEncodeMs = performance.now() - visible;
  }
  return { bytes: Buffer.byteLength(text) };
};
async function profileReads() {
  profile = {};
  let phase = "console";
  const sql = query => {
    if (/\b(?:console_audit|remote_order_sources)\b/i.test(query)) return "sourceSql";
    if (/\b(?:agents|agent_turns|requests|info_tasks)\b/i.test(query)) return "historySql";
    return phase + "OtherSql";
  };
  const undo = [
    timed(f.db, "get", sql), timed(f.db, "all", sql),
    timed(f.access, "snapshot", () => "consoleSnapshot"),
    timed(f.store, "find", (c, where) => c === "workOrders" &&
      (where["managed.revision"] ? phase + "Candidates" : "botRecheckBatch")),
    timed(f.store, "get", c => c === "workOrders" && phase + "OrderGet"),
  ];
  try {
    await consoleCase();
    phase = "bot";
    await botCase();
  } finally {
    for (const restore of undo) restore();
  }
  // Repeat only the scope check on already materialized candidates, outside the handler.
  const candidates = find("workOrders", { dotId: allowed, "managed.revision": { gte: 1 } });
  const targets = scopes.resources(f.store, new Date().toISOString()).filter(t => allowed.includes(t.dotId));
  const start = performance.now();
  const match = scopes.listScope ? scopes.listScope(scopes.listView(f.store), targets) :
    w => scopes.inScope(scopes.currentOrderView(f.store, w), targets, w);
  assert.equal(candidates.filter(match).length, expectedIds.length);
  profile.consoleScopeReplayMs = performance.now() - start;
  profile.note = "One extra instrumented pass. SQL is nested in handler timings. Scope replay is separate. HTTP includes JSON encoding. Bot creation includes initial validation.";
  return profile;
}
async function sample(name, run, warm = false) {
  global.gc?.();
  parsed = 0;
  const heapBefore = process.memoryUsage().heapUsed, start = performance.now();
  const result = await run();
  const sample = { ms: ms(performance.now() - start), parsedWorkOrders: parsed,
    bytes: result.bytes, heapDelta: process.memoryUsage().heapUsed - heapBefore };
  console.error(warm ? "warmup" : "sample", name, sample.ms, "ms");
  if (!warm) {
    const rows = series.get(name) ?? [];
    rows.push(sample); series.set(name, rows);
  }
}
try {
  if (values.delivery) {
    const samples = await delivery();
    console.log(JSON.stringify({ node: process.version, orders, bodyBytesPerField: bodyBytes, authorizedDots: dots,
      expectedPrivateRows: expectedIds.length, rounds, samples,
      coverage: "Offline menu and callbacks; three guard checks and one local receipt update. No network or transport. Page and select time only callback handling. changed uses a no-op work-order write." }, null, 2));
  } else {
  const modes = values["production-only"] ? [false] : [true, false];
  for (const mode of modes) {
    baseline = mode;
    for (const [name, run] of [["index", indexCase], ["console", consoleCase], ["bot-tasks", botCase]])
      await sample(name, run, true);
  }
  // Alternate which variant runs first in each round to reduce load-order bias.
  for (let round = 0; round < rounds; round++) for (const mode of round % 2 ? [...modes].reverse() : modes) {
    baseline = mode;
    const label = mode ? "unbounded-baseline" : "optimized";
    for (const [name, run] of [["index", indexCase], ["console", consoleCase], ["bot-tasks", botCase]])
      await sample(label + "/" + name, run);
  }
  baseline = false;
  await sample("unchanged-full-owner-http", () => http("?managed=1"));
  const results = Object.fromEntries([...series].map(([name, rows]) => {
    const sorted = rows.map(r => r.ms).sort((a, b) => a - b);
    return [name, { medianMs: sorted[Math.floor(sorted.length / 2)],
      p90Ms: sorted[Math.ceil(sorted.length * .9) - 1], maxMs: sorted.at(-1), samples: rows }];
  }));
  console.log(JSON.stringify({ node: process.version, orders, bodyBytesPerField: bodyBytes, bodyFields: 2,
    authorizedDots: dots, rounds, gc: !!global.gc, journalMode: f.db.get("PRAGMA journal_mode"),
    synchronous: f.db.get("PRAGMA synchronous"), expectedPrivateRows: expectedIds.length,
    historicalOrders: historical.size,
    baseline: values["production-only"] ? "disabled" : "same production handlers with the old unbounded candidate read; index fallback reads full entities",
    coverage: "SQLite -> production in-process Hono/Access/Conversation -> JSON. One creation audit row per completed order. Bot includes two visible() guard validations. No model or transport.",
    limitations: "No network/auth middleware/browser paint or active executor histories. SQL json_extract still inspects JSON. Eight authorized Dots exercise the worst case with no authorization pruning. Heap delta is not peak RSS.",
    profile: values.profile ? await profileReads() : undefined, results }, null, 2));
  }
} finally {
  TABLES.workOrders.fromRow = parse;
  f.close();
  rmSync(root, { recursive: true, force: true });
}
