// SPDX-License-Identifier: GPL-3.0-or-later
// Run in an isolated checkout. No external service, model, bot token or SSH.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFixture } from "../src/store/list-testing.ts";

const root = mkdtempSync(join(tmpdir(), "od-progress-load-"));
const samples = [];
let f;
try {
  f = listFixture({ orders: 10000, bodyBytes: 4096, file: join(root, "list.sqlite") });
  const allow = Array.from({ length: 8 }, (_, i) => "dot_" + i);
  const bot = f.bot(allow);

  const base = "/api/v1/work-orders?managed=1";
  const board = base + "&view=board&closed=all&limit=40";
  const page = (await bot.run("/tasks")).output;
  const read = async url => {
    const start = performance.now();
    const response = await f.owner.request(url);
    assert.equal(response.status, 200);
    const text = await response.text();
    const payload = JSON.parse(text);
    return { payload, bytes: Buffer.byteLength(text), ms: +(performance.now() - start).toFixed(2) };
  };
  for (let i = 0; i < 6; i++) {
    // Alternate the first read. Include response serialization and parsing.
    const full = i % 2 ? await read(base) : undefined;
    const a = await read(board);
    const b = await read(board + "&cursor=" + encodeURIComponent(a.payload.nextCursor));
    const all = full ?? await read(base);
    assert.equal(all.payload.items.length, 10000);
    assert.equal(a.payload.total, 10000);
    assert.equal(a.payload.items.length, 40);
    assert.equal(new Set([...a.payload.items, ...b.payload.items].map(row => row.id)).size, 80);
    assert(!a.payload.items.some(w => "description" in w || "plan" in w));
    assert(page.visible(), "board unexpectedly disabled the private chat guard");
    const lookup = await read(board + "&q=" + encodeURIComponent("离线任务 1234"));
    assert.equal(lookup.payload.total, 1);
    const natural = performance.now();
    const status = await bot.run("有哪些任务？");
    const botMs = +(performance.now() - natural).toFixed(2);
    assert.equal(status.output.card.buttons.at(-1)?.label, "下一页");
    if (i) samples.push({ full: all.ms, first: a.ms, second: b.ms, search: lookup.ms, natural: botMs,
      fullBytes: all.bytes, firstBytes: a.bytes });
  }
  console.log(JSON.stringify({ orders: 10000, samples, coverage: "Owner route to parsed JSON, excludes index, paint and real network" }));
} finally {
  f?.close();
  rmSync(root, { recursive: true, force: true });
}
