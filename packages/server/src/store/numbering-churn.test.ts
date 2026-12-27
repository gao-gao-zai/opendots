// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { listFixture } from "./list-testing.ts";
import { fx } from "./fixtures.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { vi.restoreAllMocks(); fixtures.splice(0).forEach(f => f.close()); });
describe("C52 incremental global numbering", () => {
  it("连续新增、删除、建单时间和主键变更沿用localeCompare编号，不重读全量键；回滚仍保守隔离", () => {
    const f = listFixture({ orders: 96 }); fixtures.push(f);
    const input = { where: {}, tab: "all" as const, closed: "all" as const, search: "", limit: 100,
      now: "2026-11-15T00:00:00.000Z", includeSuperseded: true };
    const reads = vi.spyOn(f.db, "all");
    const keyReads = () => reads.mock.calls.filter(([sql]) => sql.startsWith("SELECT work_order_id AS id, created_at AS createdAt FROM all_order_summaries")).length;
    const check = () => {
      const rows = f.db.all<{ id: string; created: string }>("SELECT work_order_id AS id, created_at AS created FROM all_order_summaries ORDER BY created_at, work_order_id");
      rows.sort((a, b) => (a.created ?? "").localeCompare(b.created ?? "") || a.id.localeCompare(b.id));
      const page = f.store.workOrderBoard(input);
      for (const row of page.items) expect(row.number).toBe(rows.findIndex(expected => expected.id === row.id) + 1);
      expect(page.total).toBe(rows.length);
    };
    check(); expect(keyReads()).toBe(1);
    for (const [i, id] of ["new", "New", "ä", "z", "é", "e\u0301"].entries()) {
      f.projector.upsert("workOrders", fx.workOrder({ id, createdAt: i % 2 ? "2020-01-01T00:00:00.000Z" : input.now }));
      check(); expect(keyReads()).toBe(1);
    }
    // Canonically equivalent Unicode ids compare equal under localeCompare.
    // Preserve the original stable SQLite key order when moving one into a tie.
    f.db.run("UPDATE work_orders SET created_at=?,payload_json=json_set(payload_json,'$.createdAt',?) WHERE work_order_id=?", input.now, input.now, "e\u0301");
    check(); expect(keyReads()).toBe(1);
    f.db.run("DELETE FROM work_orders WHERE work_order_id='New'");
    f.db.run("UPDATE work_orders SET created_at=?,payload_json=json_set(payload_json,'$.createdAt',?) WHERE work_order_id='new'", "2019-01-01T00:00:00.000Z", "2019-01-01T00:00:00.000Z");
    f.db.run("UPDATE work_orders SET work_order_id='renamed',payload_json=json_set(payload_json,'$.id','renamed') WHERE work_order_id='ä'");
    check(); expect(keyReads()).toBe(1);
    const beforeRollback = keyReads();
    expect(() => f.db.tx(() => {
      f.projector.upsert("workOrders", fx.workOrder({ id: "rollback", createdAt: "2018-01-01T00:00:00.000Z" }));
      check(); throw Error("rollback");
    })).toThrow("rollback");
    expect(keyReads()).toBe(beforeRollback + 1);
    f.projector.upsert("workOrders", fx.workOrder({ id: "reused-counter", createdAt: "2017-01-01T00:00:00.000Z" }));
    check(); expect(keyReads()).toBe(beforeRollback + 1);
    expect(f.store.workOrderBoard({ ...input, search: "#1" }).items[0]!.id).toBe("reused-counter");
    expect(f.db.all("SELECT id FROM temp.opendots_board_changes WHERE deleted=1")).toEqual([]);
    reads.mockClear();
    f.store.workOrderBoard(input);
    const aggregation = reads.mock.calls.findIndex(([sql]) => sql.includes("AS revisions"));
    expect(aggregation).toBeGreaterThanOrEqual(0);
    const result = reads.mock.results[aggregation]!;
    expect(result.type).toBe("return");
    if (result.type !== "return") throw Error("missing revision aggregation");
    const groups = result.value as { revisions: string }[];
    expect(groups.length).toBeLessThanOrEqual(40);
    const revisionKeys = groups.flatMap(group => (JSON.parse(group.revisions) as [string, number][]).map(([id]) => id));
    const currentKeys = f.db.all<{ id: string }>("SELECT work_order_id AS id FROM all_order_summaries").map(row => row.id);
    expect(revisionKeys.sort()).toEqual(currentKeys.sort());
    expect(new Set(revisionKeys).size).toBe(currentKeys.length);
  });
});
