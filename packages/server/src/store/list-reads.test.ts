// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it, vi } from "vitest";
import { legacyView } from "@opendots/core";
import type { WorkOrder } from "@opendots/contracts";
import { listFixture } from "./list-testing.ts";
import { TABLES } from "./tables.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { vi.restoreAllMocks(); fixtures.splice(0).forEach(f => f.close()); });
function setup() { const f = listFixture(); fixtures.push(f); return f; }
const indexOf = (rows: { id: string; title: string; createdAt: string }[]) =>
  rows.map(({ id, title, createdAt }) => ({ id, title, createdAt }));

it("owner index retains every id/filter/default ordering while excluding bodies at the SQLite boundary", async () => {
  const f = setup();
  const where = { dotId: ["dot_1", "dot_2"] };
  const expected = indexOf(f.store.find("workOrders", where));
  const parse = vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full work order parsed"); });
  const r = await f.owner.request("/api/v1/work-orders?managed=1&view=index&dotId=dot_1,dot_2");
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ items: expected, nextCursor: null });
  expect(parse).not.toHaveBeenCalled();
  parse.mockRestore();
  const full = await (await f.owner.request("/api/v1/work-orders?managed=1")).json() as { items: WorkOrder[] };
  expect(full.items).toHaveLength(96);
  expect(full.items[0]!.description).toHaveLength(4096);
  expect((await f.owner.request("/api/v1/work-orders?view=index,full")).status).toBe(400);
  expect((await f.owner.request("/api/v1/work-orders?view=unknown")).status).toBe(400);
  expect((await f.owner.request("/api/v1/work-orders?view=index&status=bad")).status).toBe(400);
});

it("legacy index cannot inherit the owner projection or leak managed/linked records", async () => {
  const f = setup();
  const old = f.store.find("workOrders", {}).find(w => !w.managed)!;
  const hidden = f.store.find("workOrders", {}).find(w => !!w.managed)!;
  f.projector.upsert("workOrders", { ...old, basedOnWorkOrderId: hidden.id });
  const expected = indexOf(legacyView(f.store).find("workOrders", {}));
  const direct = vi.spyOn(f.store, "workOrderIndex");
  const actual = await (await f.owner.request("/api/v1/work-orders?view=index")).json() as { items: ReturnType<typeof indexOf> };
  expect(actual.items).toEqual(expected);
  expect(actual.items.some((w: { id: string }) => w.id === old.id || w.id === hidden.id)).toBe(false);
  expect(direct).not.toHaveBeenCalled();
});

it("private snapshots filter candidates before parsing, retain global tie order and revoke devices", async () => {
  const f = setup();
  const device = f.pair(["dot_1", "dot_2"]);
  const expected = f.store.find("workOrders", {}, { orderBy: "updatedAt", desc: true })
    .filter(w => !!w.managed && ["dot_1", "dot_2"].includes(w.dotId)).map(w => w.id);
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  const snapshot = await (await device.snapshot()).json() as { orders: { id: string }[] };
  expect(snapshot.orders.map((w: { id: string }) => w.id)).toEqual(expected);
  expect(parse).toHaveBeenCalledTimes(expected.length);
  expect(parse.mock.results.every(r => {
    const w = r.type === "return" ? r.value as WorkOrder : null;
    return w && ["dot_1", "dot_2"].includes(w.dotId) && !!w.managed;
  })).toBe(true);
  const dot = f.store.get("dots", "dot_2")!;
  f.projector.upsert("dots", { ...dot, archivedAt: dot.createdAt });
  const next = await (await device.snapshot()).json() as typeof snapshot;
  expect(next.orders.every((w: { id: string }) => f.store.get("workOrders", w.id)?.dotId === "dot_1")).toBe(true);
  f.access.revoke(device.id);
  expect((await device.snapshot()).status).toBe(401);
});

it("uses the latest accepted creation source even with rejected or unrelated audit entries", async () => {
  const f = setup();
  const device = f.pair(["dot_1"]);
  const query = "SELECT label,device FROM console_audit WHERE operation='create' AND target=? AND outcome='accepted' ORDER BY seq DESC LIMIT 1";
  expect(f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + query, "wo_000001")
    .some(row => row.detail.includes("console_audit_created"))).toBe(true);
  for (const [label, op, outcome] of [["旧", "create", "accepted"], ["新", "create", "accepted"],
    ["撤销", "create", "rejected"], ["其他", "ask", "accepted"]] as const) {
    f.db.run("INSERT INTO console_audit(instance,device,label,operation,at,target,outcome,command,machine) VALUES('i','d',?,?,1,'wo_000001',?,'','')",
      label, op, outcome);
  }
  const snapshot = await (await device.snapshot()).json() as { orders: { id: string; source: string }[] };
  expect(snapshot.orders.find(w => w.id === "wo_000001")?.source).toBe("新 · d");
});

it("bot pages preserve global order and expire after a nonvisible candidate changes or a Dot is removed", async () => {
  const f = setup();
  const bot = f.bot(["dot_1", "dot_2"]);
  const expected = f.store.find("workOrders", {}, { orderBy: "updatedAt", desc: true })
    .filter(w => !!w.managed && bot.binding.allow.includes(w.dotId));
  const first = await bot.run("/tasks");
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  expect(first.output.visible()).toBe(true);
  expect(parse).toHaveBeenCalledTimes(expected.length);
  parse.mockRestore();
  expect(first.output.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1))).toEqual(expected.slice(0, 4).map(w => w.title));
  const next = first.output.card.buttons.find(b => b.label === "下一页")!;
  const second = await bot.run("", { ref: next.ref, replyTo: first.message });
  expect(second.output.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1))).toEqual(expected.slice(4, 8).map(w => w.title));
  const latest = await bot.run("/tasks");
  const offPage = expected.at(-1)!;
  f.projector.upsert("workOrders", { ...offPage, description: "changed outside the first page" });
  expect(latest.output.visible()).toBe(false);
  const refreshed = await bot.run("/tasks");
  bot.binding.allow.length = 0;
  expect(refreshed.output.visible()).toBe(false);
  const empty = await bot.run("/tasks");
  expect(empty.output.card.buttons).toEqual([]);
});
