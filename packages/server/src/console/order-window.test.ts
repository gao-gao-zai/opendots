// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it, vi } from "vitest";
import { fx } from "../store/fixtures.ts";
import { listFixture } from "../store/list-testing.ts";
import { TABLES } from "../store/tables.ts";
import { shortCode } from "./order-summary.ts";

it("pages over authorized rows in global order and filters before truncating, including off-page matches", async () => {
  const f = listFixture({ orders: 520, bodyBytes: 32 });
  try {
    const d = f.pair(["dot_1", "dot_4", "dot_5"]);
    type Row = { id: string; code: string; title: string };
    const all = (await (await d.snapshot()).json() as { orders: Row[] }).orders;
    expect(all.length).toBeGreaterThan(80);
    const page = async (offset: number, query = "", filter = "all") =>
      await (await d.snapshot({ offset, query, filter })).json() as { orders: Row[]; page: { more: boolean } };
    for (let i = 0; i < all.length; i += 40) {
      const snapshot = await page(i);
      expect(snapshot.orders).toEqual(all.slice(i, i + 40));
      expect(snapshot.page.more).toBe(i + 40 < all.length);
    }
    const last = all.at(-1)!;
    expect((await page(0, last.code.toLowerCase())).orders).toEqual([last]);
    expect((await page(0, "负责人 4")).orders).toEqual(all.filter(w => Number(w.id.slice(3)) % 8 === 4).slice(0, 40));
    expect((await page(0, "", "active")).orders).toEqual([]);
    expect((await page(0, "wo_000002")).orders).toEqual([]);
    expect((await d.snapshot({ offset: -1, query: "", filter: "all" })).status).toBe(400);
    f.access.revoke(d.id);
    expect((await d.snapshot({ offset: 0, query: "", filter: "all" })).status).toBe(401);
  } finally { f.close(); }
});

it("short code lookup keeps exact collisions ambiguous and avoids parsing the full list on a unique hit", async () => {
  const f = listFixture({ orders: 230, bodyBytes: 100 });
  const spy = vi.spyOn(TABLES.workOrders, "fromRow");
  try {
    const bot = f.bot(["dot_1", "dot_2"]);
    const id = "wo_000001";
    const code = shortCode(id);
    const first = await bot.run("/status " + code);
    expect(first.output.target).toBe(id);
    expect(spy.mock.calls.length).toBeLessThan(10);
    const order = f.store.get("workOrders", id)!;
    f.projector.upsert("workOrders", { ...order, id: code });
    expect((await bot.run("/status " + code)).output.card.title).toContain("选择任务");
    expect((await bot.run("/status wo_000004")).output.target).toBeUndefined();
    const current = await bot.run("/tasks");
    f.projector.upsert("agentTurns", fx.agentTurn());
    spy.mockClear();
    expect(current.output.visible()).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    f.projector.upsert("workOrders", { ...order, title: "正文已变化" });
    expect(current.output.visible()).toBe(false);
  } finally { spy.mockRestore(); f.close(); }
});
