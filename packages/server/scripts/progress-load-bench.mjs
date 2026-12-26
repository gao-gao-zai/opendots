// SPDX-License-Identifier: GPL-3.0-or-later
// Run in an isolated checkout. No external service, model, bot token or SSH.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFixture } from "../src/store/list-testing.ts";
import { fx } from "../src/store/fixtures.ts";
import { shortCode } from "../src/console/order-summary.ts";

const root = mkdtempSync(join(tmpdir(), "od-progress-load-"));
const legacy = process.argv.includes("--full");
const samples = [];
let f;
try {
  f = listFixture({ orders: 10000, bodyBytes: 4096, file: join(root, "list.sqlite") });
  const allow = Array.from({ length: 8 }, (_, i) => "dot_" + i);
  const d = f.pair(allow);
  const bot = f.bot(allow);
  const reference = (await (await d.snapshot()).json()).orders;
  assert.equal(reference.length, 6666);
  const id = reference.at(-1).id;
  const card = (await bot.run("/tasks")).output;
  assert(card.visible());
  for (let i = 0; i < 6; i++) {
    const row = {};
    async function time(name, run) {
      const start = performance.now();
      const value = await run();
      row[name] = +(performance.now() - start).toFixed(2);
      return value;
    }
    const page = await time("browser", async () =>
      (await d.snapshot(legacy ? undefined : { offset: 0, query: "", filter: "all" })).json());
    assert.deepEqual(page.orders, legacy ? reference : reference.slice(0, 40));
    if (!legacy) assert.equal(page.page.more, true);
    const query = await time("shortCode", () => bot.run("/status " + shortCode(id)));
    assert.equal(query.output.target, id);
    assert(query.output.visible());
    const turn = fx.agentTurn({ id: "progress", ordinal: 1, agentId: "background" });
    f.projector.upsert("agentTurns", turn);
    await time("proofWriteGuard", () => assert(card.visible()));
    const order = f.store.get("workOrders", id);
    f.projector.upsert("workOrders", order);
    await time("orderWriteGuard", () => assert(card.visible()));
    if (i) samples.push(row);
  }
  const last = f.store.get("workOrders", id);
  f.projector.upsert("workOrders", { ...last, description: "changed off-page" });
  assert(!card.visible());
  f.access.revoke(d.id);
  assert.equal((await d.snapshot(legacy ? undefined : { offset: 0, query: "", filter: "all" })).status, 401);
  console.log(JSON.stringify({ legacy, orders: 10000, visible: reference.length, samples,
    coverage: "Interleaved local commits and reads; no shared inputs. Full snapshot vs first 40 rows. Excludes platform and browser paint." }));
} finally {
  f?.close();
  rmSync(root, { recursive: true, force: true });
}
