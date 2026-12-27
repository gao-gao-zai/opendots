// SPDX-License-Identifier: GPL-3.0-or-later
// Synthetic production SQLite + HTTP route; no model, external network or worker.
import assert from "node:assert/strict";
import { listFixture } from "../src/store/list-testing.ts";
import { fx } from "../src/store/fixtures.ts";

const fixture = listFixture({ orders: 10000, bodyBytes: 4096 });
const samples = [];
try {
  const managed = {
    goalId: "bounded", goalTitle: "bounded goal", revision: 1, scope: { kind: "materials" },
    criteria: [], dependsOn: [], paused: false, history: [],
  };
  for (let i = 0; i < 16; i++) fixture.projector.upsert("workOrders", fx.workOrder({
    id: "bounded_" + i, dotId: "dot_1", status: "working", managed, description: "necessary detail",
  }));
  async function read(query) {
    const start = performance.now();
    const response = await fixture.owner.request("/api/v1/work-orders?managed=1&" + query);
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text);
    return { ms: +(performance.now() - start).toFixed(2), bytes: Buffer.byteLength(text), body };
  }
  for (let i = 0; i < 6; i++) {
    const composer = await read("view=summary&purpose=composer&owner=dot_1&limit=40");
    for (let write = 0; write < 100; write++) fixture.db.run(
      "UPDATE work_orders SET updated_at = ?, payload_json = json_set(payload_json, '$.updatedAt', ?) WHERE work_order_id = ?",
      "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "wo_" + String(write).padStart(6, "0"));
    const second = await read("view=summary&purpose=composer&owner=dot_1&limit=40&cursor=" +
      encodeURIComponent(composer.body.nextCursor));
    const inbox = await read("view=summary&purpose=inbox&limit=40");
    const config = await read("view=summary&purpose=config&limit=40");
    const goal = await read("view=goal&goalId=bounded");
    for (const result of [composer, second, inbox, config]) {
      assert(result.body.items.length <= 40);
      assert(result.body.items.every(order => !("description" in order) && !("plan" in order)));
    }
    assert(second.body.items.every(order => !composer.body.items.some(previous => previous.id === order.id)));
    assert.equal(goal.body.items.length, 16);
    assert(goal.body.items.every(order => order.managed.goalId === "bounded"));
    if (i) samples.push(Object.fromEntries(Object.entries({ composer, second, inbox, config, goal })
      .map(([name, { ms, bytes }]) => [name, { ms, bytes }])));
  }
  console.log(JSON.stringify({
    orders: 10016, samples,
    coverage: "HTTP to parsed JSON with 100 progress writes between summary pages; excludes global index, paint and network",
  }));
} finally {
  fixture.close();
}
