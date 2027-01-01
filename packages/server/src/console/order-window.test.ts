// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it, vi } from "vitest";
import { fx } from "../store/fixtures.ts";
import { listFixture } from "../store/list-testing.ts";
import { TABLES } from "../store/tables.ts";
import { shortCode } from "./order-summary.ts";

it("prunes empty searches and paused lists before parsing bodies, then checks live scope and displayed text", async () => {
  const f = listFixture({ orders: 640, bodyBytes: 64 });
  const spy = vi.spyOn(TABLES.workOrders, "fromRow");
  try {
    const d = f.pair(["dot_1", "dot_2", "dot_4", "dot_5", "dot_7"]);
    const rows = async (query: string, filter = "all") => {
      const result = await d.snapshot({ query, filter, offset: 0 });
      expect(result.status).toBe(200);
      return (await result.json() as { orders: { id: string }[] }).orders.map(o => o.id);
    };
    spy.mockClear();
    expect(await rows("没有这样的任务")).toEqual([]);
    expect(await rows("", "paused")).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    const id = "wo_000001", w = f.store.get("workOrders", id)!;
    spy.mockClear();
    expect(await rows(id)).toEqual([id]);
    expect(spy.mock.calls.length).toBeLessThan(10);
    f.db.run("INSERT INTO remote_order_sources VALUES(?,?)", id, "qq");
    expect(await rows("离线任务 1 qq 本人私聊 离线负责人 1")).toEqual([id]);
    const mask = vi.spyOn(f.access["deps"], "redact").mockImplementation(value => value.replace("不可显示", "已隐藏"));
    f.projector.upsert("workOrders", { ...w, title: "不可显示" });
    expect(await rows("不可显示")).toEqual([]);
    expect(await rows("已隐藏 qq")).toEqual([id]);
    mask.mockRestore();
    f.projector.upsert("workOrders", w);
    f.db.run("INSERT INTO console_audit(instance,device,label,operation,at,target,outcome,command,machine) " +
      "VALUES('i','device12345','书房','create',1,?,'accepted','','')", id);
    expect(await rows("书房 · device12")).toEqual([id]);
    expect(await rows("离线任务 1 qq")).toEqual([]);
    f.projector.upsert("workOrders", { ...w, status: "working", managed: { ...w.managed!, paused: true } });
    expect(await rows("", "paused")).toEqual([id]);
    expect(await rows("", "active")).toEqual([id]);
    f.projector.upsert("workOrders", { ...w, managed: { ...w.managed!, scope: { kind: "host", machineId: null } } });
    expect(await rows("书房")).toEqual([]);
    expect(await rows(id)).toEqual([]);
  } finally { spy.mockRestore(); f.close(); }
});

it("S7 recovery scans skip cost totals and private labels until the final fresh page", async () => {
  const f = listFixture({ orders: 640, bodyBytes: 32 });
  try {
    const d = f.pair(["dot_1", "dot_2", "dot_4", "dot_5", "dot_7"]);
    const spy = vi.spyOn(f.db, "all");
    const scan = async () => (await (await d.snapshot({ query: "", filter: "check", offset: 0 })).json() as { orders: { id: string }[] }).orders;
    expect(await scan()).toEqual([]);
    expect(spy.mock.calls.filter(([sql]) => sql.includes("a.label, a.device"))).toHaveLength(0);
    const id = "wo_000001", w = f.store.get("workOrders", id)!;
    f.projector.upsert("workOrders", { ...w, managed: { ...w.managed!, changedHead: "new" } });
    expect(await scan()).toMatchObject([{ id }]);
    expect(spy.mock.calls.filter(([sql]) => sql.includes("a.label, a.device"))).toHaveLength(1);
    spy.mockRestore();
  } finally { f.close(); }
});

it("yields during sparse checks and never returns rows or permissions retained across a yield", async () => {
  const f = listFixture({ orders: 600, bodyBytes: 32 });
  try {
    const d = f.pair(["dot_1", "dot_2", "dot_4", "dot_5", "dot_7"]);
    const first = (await (await d.snapshot()).json() as { orders: { id: string }[] }).orders[0]!;
    const w = f.store.get("workOrders", first.id)!;
    f.projector.upsert("workOrders", { ...w, managed: { ...w.managed!, changedHead: "different-head" } });
    const check = () => d.snapshot({ query: "", filter: "check", offset: 0 });
    const before = await check();
    expect((await before.json() as { orders: unknown[] }).orders).toMatchObject([{ id: first.id }]);
    let changed = false;
    setImmediate(() => { f.projector.upsert("workOrders", w); changed = true; });
    const after = await check();
    expect(changed).toBe(true);
    expect((await after.json() as { orders: unknown[] }).orders).toEqual([]);
    setImmediate(() => f.access.revoke(d.id));
    expect((await check()).status).toBe(403);
  } finally { f.close(); }
});

it("interrupts a recovery scan between batches without rendering a stale page or closing the device", async () => {
  const f = listFixture({ orders: 640, bodyBytes: 32 });
  const spy = vi.spyOn(TABLES.workOrders, "fromRow");
  try {
    const d = f.pair(["dot_1", "dot_2", "dot_4", "dot_5", "dot_7"]);
    const page = { query: "", filter: "check", offset: 0 };
    const abort = new AbortController();
    spy.mockClear();
    setImmediate(() => abort.abort());
    const stopped = await d.snapshot(page, abort.signal);
    expect(stopped.status).toBe(408);
    expect(await stopped.json()).toEqual({ error: "已取消筛选" });
    const interrupted = spy.mock.calls.length;
    expect(interrupted).toBeGreaterThan(0);
    spy.mockClear();
    expect((await d.snapshot(page, abort.signal)).status).toBe(408);
    expect(spy).not.toHaveBeenCalled();
    expect((await d.snapshot(page)).status).toBe(200);
    expect(spy.mock.calls.length).toBeGreaterThan(interrupted);
  } finally { spy.mockRestore(); f.close(); }
});

it("keeps global order and the more flag when recovery groups interleave across pages", async () => {
  const f = listFixture({ orders: 420, bodyBytes: 16 });
  try {
    const d = f.pair(["dot_1", "dot_2", "dot_4", "dot_5", "dot_7"]);
    f.db.tx(() => {
      for (const w of f.store.find("workOrders", {})) {
        if (!w.managed) continue;
        const n = Number(w.id.slice(3));
        f.projector.upsert("workOrders", { ...w, managed: { ...w.managed, goalId: "g-" + (n % 31),
          ...(n % 2 && { changedHead: "changed" }) } });
      }
    });
    type Row = { id: string; needsCheck: boolean };
    const all = (await (await d.snapshot()).json() as { orders: Row[] }).orders.filter(w => w.needsCheck);
    expect(all.length).toBeGreaterThan(80);
    for (let offset = 0; offset < all.length; offset += 40) {
      const result = await (await d.snapshot({ offset, filter: "check", query: "" })).json() as {
        orders: Row[]; page: { more: boolean } };
      expect(result.orders).toEqual(all.slice(offset, offset + 40));
      expect(result.page.more).toBe(offset + 40 < all.length);
    }
  } finally { f.close(); }
});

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
