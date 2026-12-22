// SPDX-License-Identifier: GPL-3.0-or-later
// Run at repo root: node --expose-gc packages/server/scripts/work-order-list-bench.mjs
// Purely offline. Measures production read handlers + JSON encode/decode, not network/browser rendering.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { listFixture } from "../src/store/list-testing.ts";
import { TABLES } from "../src/store/tables.ts";

const { values } = parseArgs({ options: {
  orders: { type: "string", default: "10000" }, rounds: { type: "string", default: "7" },
  "body-bytes": { type: "string", default: "4096" }, "authorized-dots": { type: "string", default: "2" },
} });
const orders = Number(values.orders), rounds = Number(values.rounds), bodyBytes = Number(values["body-bytes"]);
const dots = Number(values["authorized-dots"]);
assert(Number.isSafeInteger(orders) && orders >= 96 && orders <= 100000);
assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 100);
assert(Number.isSafeInteger(bodyBytes) && bodyBytes >= 0 && bodyBytes <= 65536);
assert(Number.isSafeInteger(dots) && dots >= 1 && dots <= 8);
const root = mkdtempSync(join(tmpdir(), "od-list-bench-"));
const f = listFixture({ orders, bodyBytes, file: join(root, "lists.sqlite") });
f.db.tx(() => {
  for (let i = 0; i < orders; i++) {
    f.db.run("INSERT INTO console_audit(instance,device,label,operation,at,target,outcome,command,machine) VALUES('i','d','offline','create',1,?,'accepted','','')",
      "wo_" + String(i).padStart(6, "0"));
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
const indexCase = async () => {
  f.store.workOrderIndex = baseline ? undefined : index;
  const result = await http("?managed=1&view=index");
  assert.deepEqual(result.value, { items: expectedIndex, nextCursor: null });
  return result;
};
const consoleCase = async () => {
  const response = await device.snapshot();
  assert.equal(response.status, 200);
  const text = await response.text(), value = JSON.parse(text);
  assert.deepEqual(value.orders.map(w => w.id), expectedIds);
  return { value, bytes: Buffer.byteLength(text) };
};
const botCase = async () => {
  const bot = f.bot([...allowed]);
  const { output } = await bot.run("/tasks");
  assert.deepEqual(output.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1)), recent.slice(0, 4).map(w => w.title));
  assert(output.visible()); // Pre-send validation.
  assert(output.visible()); // Post-send validation. Transport-specific retries are not simulated.
  const text = JSON.stringify(output.card);
  return { bytes: Buffer.byteLength(text) };
};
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
  for (const mode of [true, false]) {
    baseline = mode;
    for (const [name, run] of [["index", indexCase], ["console", consoleCase], ["bot-tasks", botCase]])
      await sample(name, run, true);
  }
  // Alternate which variant runs first in each round to reduce load-order bias.
  for (let round = 0; round < rounds; round++) for (const mode of round % 2 ? [false, true] : [true, false]) {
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
    baseline: "same production handlers with the old unbounded candidate read; index fallback reads full entities",
    coverage: "SQLite -> production in-process Hono/Access/Conversation -> JSON. One creation audit row per completed order. Bot includes two visible() guard validations. No model or transport.",
    limitations: "No network/auth middleware/browser paint or active executor histories. SQL json_extract still inspects JSON. Eight authorized Dots exercise the worst case with no authorization pruning. Heap delta is not peak RSS.",
    results }, null, 2));
} finally {
  TABLES.workOrders.fromRow = parse;
  f.close();
  rmSync(root, { recursive: true, force: true });
}
