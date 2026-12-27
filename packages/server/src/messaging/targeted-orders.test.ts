// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/database.ts";
import { expect, it, vi } from "vitest";
import { shortCode } from "../console/order-summary.ts";
import { Projector } from "../store/projector.ts";
import { listFixture } from "../store/list-testing.ts";
import { targetedOrders } from "./targeted-orders.ts";

it("C68 repeated short codes reread membership and preserve ID ambiguity after progress and rebind", async () => {
  const f = listFixture({ orders: 1600, bodyBytes: 32 });
  try {
    const w = f.store.get("workOrders", "wo_000001")!;
    const code = shortCode(w.id);
    const allow = ["dot_1", "dot_2"];
    const bot = f.bot(allow);
    const lookup = () => targetedOrders(f.store, allow, code, true).map(x => x.id).sort();
    expect((await bot.run("/status " + code.toLowerCase())).output.target).toBe(w.id);
    f.projector.upsert("workOrders", { ...w, progress: "updated" });
    expect(targetedOrders(f.store, allow, code, true)[0]!.progress).toBe("updated");
    const other = { ...w, id: code, dotId: "dot_2" };
    f.projector.upsert("workOrders", other);
    expect(lookup()).toEqual([w.id, code].sort());
    expect(targetedOrders(f.store, allow, code, false).map(x => x.id)).toEqual([code]);
    expect((await bot.run("/status " + code)).output.target).not.toBe(w.id);
    f.projector.upsert("workOrders", { ...other, dotId: "dot_3" });
    expect(lookup()).toEqual([w.id]);
    allow.shift();
    expect(lookup()).toEqual([]);
    allow.push("dot_3");
    expect(lookup()).toEqual([code]);
    f.db.run("DELETE FROM work_orders WHERE work_order_id=?", code);
    expect(lookup()).toEqual([]);
  } finally { f.close(); }
});

it("C68 progress reuses ID index but an external insert, rollback and dropped trigger cannot cause a stale unique match", () => {
  const root = mkdtempSync(join(tmpdir(), "od-short-"));
  const file = join(root, "short.sqlite");
  const f = listFixture({ file, orders: 48, bodyBytes: 4 });
  const other = openDatabase(file);
  const scan = vi.spyOn(f.db, "all");
  try {
    const w = f.store.get("workOrders", "wo_000001")!;
    const code = shortCode(w.id);
    const lookup = () => targetedOrders(f.store, ["dot_1"], code, true).map(x => x.id).sort();
    const reads = () => scan.mock.calls.filter(([sql]) => sql.includes("SELECT work_order_id AS id FROM work_orders")).length;
    expect(lookup()).toEqual([w.id]);
    f.projector.upsert("workOrders", { ...w, progress: "second" });
    expect(lookup()).toEqual([w.id]);
    expect(reads()).toBe(1);
    expect(() => f.db.tx(() => {
      f.projector.upsert("workOrders", { ...w, id: code });
      expect(lookup()).toEqual([code, w.id].sort());
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(lookup()).toEqual([w.id]);
    new Projector(other).upsert("workOrders", { ...w, id: code });
    expect(lookup()).toEqual([code, w.id].sort());
    f.db.exec("DROP TRIGGER temp.__od_bot_list_epoch_work_orders_delete");
    f.db.run("DELETE FROM work_orders WHERE work_order_id=?", code);
    expect(lookup()).toEqual([w.id]);
  } finally {
    scan.mockRestore();
    other.close(); f.close(); rmSync(root, { recursive: true, force: true });
  }
});

it("C68 a second connection adding a match during the ID scan cannot leave a unique literal match", () => {
  const root = mkdtempSync(join(tmpdir(), "od-short-race-"));
  const file = join(root, "short.sqlite");
  const f = listFixture({ file, orders: 48, bodyBytes: 4 });
  const other = openDatabase(file);
  const all = f.db.all.bind(f.db);
  const scan = vi.spyOn(f.db, "all");
  try {
    const w = f.store.get("workOrders", "wo_000001")!;
    const added = { ...w, id: "wo_new_concurrent" };
    const literal = shortCode(added.id);
    f.projector.upsert("workOrders", { ...w, id: literal });
    let inserted = false;
    scan.mockImplementation((sql, ...params) => {
      const rows = all(sql, ...params);
      if (!inserted && sql.includes("SELECT work_order_id AS id FROM work_orders")) {
        inserted = true;
        new Projector(other).upsert("workOrders", added);
      }
      return rows;
    });
    const lookup = () => targetedOrders(f.store, [w.dotId], literal, true).map(row => row.id).sort();
    expect(lookup()).toEqual([literal, added.id].sort());
    expect(inserted).toBe(true);
    expect(lookup()).toEqual([literal, added.id].sort());
  } finally {
    scan.mockRestore();
    other.close(); f.close(); rmSync(root, { recursive: true, force: true });
  }
});
