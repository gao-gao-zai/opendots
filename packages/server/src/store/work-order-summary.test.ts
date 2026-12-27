// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { listFixture } from "./list-testing.ts";
import { fx } from "./fixtures.ts";
import { TABLES } from "./tables.ts";
import { SummaryResponse } from "../http/work-order-summary.ts";
import { memorySummary } from "./work-order-summary.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach(f => f.close());
});
function setup(orders = 96) {
  const f = listFixture({ orders, bodyBytes: 65536 });
  fixtures.push(f);
  return f;
}
const url = "/api/v1/work-orders?managed=1&view=summary";
const managed = {
  goalId: "group", goalTitle: "目标", revision: 1, scope: { kind: "materials" as const },
  criteria: [], dependsOn: [], paused: false, history: [],
};
async function summary(f: ReturnType<typeof setup>, query = "") {
  const response = await f.owner.request(url + query);
  expect(response.status).toBe(200);
  return SummaryResponse.parse(await response.json());
}

it("bounded summaries never parse or transfer full entities and preserve Unicode search and owner filtering", async () => {
  const f = setup();
  const parse = vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full parse"); });
  const first = await summary(f);
  expect(first.items).toHaveLength(40);
  expect(first.total).toBe(64);
  expect(JSON.stringify(first)).not.toContain("x".repeat(100));
  const second = await summary(f, "&cursor=" + encodeURIComponent(first.nextCursor!));
  expect(second.items).toHaveLength(24);
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.items, ...second.items].map(w => w.id)).size).toBe(64);
  expect((await summary(f, "&owner=dot_1")).items.every(w => w.dotId === "dot_1")).toBe(true);
  expect(parse).not.toHaveBeenCalled();
  parse.mockRestore();
  f.projector.upsert("workOrders", fx.workOrder({
    id: "unicode", title: "ÄNDERUNG", managed: { ...managed, goalId: "unique", goalTitle: "Задача" },
  }));
  expect((await summary(f, "&q=" + encodeURIComponent("änderung"))).items.map(w => w.id)).toEqual(["unicode"]);
  expect((await summary(f, "&q=" + encodeURIComponent("задача"))).items.map(w => w.id)).toEqual(["unicode"]);
});

it("rejects filter-mismatched cursors and owner projections without managed=1", async () => {
  const f = setup();
  const first = await summary(f);
  expect((await f.owner.request(url + "&owner=dot_1&cursor=" + first.nextCursor)).status).toBe(409);
  for (const view of ["summary", "goal", "%20summary%20", "goal,"])
    expect((await f.owner.request("/api/v1/work-orders?view=" + view + "&goalId=goal")).status).toBe(403);
  for (const query of ["&limit=101", "&limit=0", "&purpose=no", "&q=%00", "&cursor=bad"])
    expect((await f.owner.request(url + query)).status).toBe(400);
});

it("frequent progress, unrelated writes and deletion of the anchor cannot block or duplicate the next page", async () => {
  const f = setup();
  const first = await summary(f);
  for (let i = 0; i < 100; i++) {
    f.db.run("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      "$summary-heartbeat", JSON.stringify(i), "2026-11-16T00:00:00.000Z");
    const changed = "2026-11-" + (16 + i % 10) + "T00:00:00.000Z";
    f.db.run("UPDATE work_orders SET updated_at = ?, payload_json = json_set(payload_json, '$.updatedAt', ?) WHERE work_order_id = ?",
      changed, changed, "wo_" + String(i % 96).padStart(6, "0"));
  }
  f.db.run("DELETE FROM work_orders WHERE work_order_id = ?", first.items.at(-1)!.id);
  f.projector.upsert("workOrders", fx.workOrder({
    id: "newest", createdAt: "2026-12-01T00:00:00.000Z", managed,
  }));
  f.projector.upsert("workOrders", fx.workOrder({
    id: "older", createdAt: "2026-01-01T00:00:00.000Z", managed,
  }));
  const second = await summary(f, "&cursor=" + encodeURIComponent(first.nextCursor!));
  expect(second.items).toHaveLength(25);
  expect(second.items.some(w => w.id === "older")).toBe(true);
  expect(second.items.some(w => w.id === "newest")).toBe(false);
  expect(second.items.every(w => !first.items.some(previous => previous.id === w.id))).toBe(true);
  expect((await summary(f)).items[0]?.id).toBe("newest");
});

it("nullable migrated created_at values retain a stable final bucket and equal timestamps use id ties", async () => {
  const f = setup(0);
  for (const id of ["known", "null_a", "null_b"])
    f.projector.upsert("workOrders", fx.workOrder({ id, managed }));
  f.db.run("UPDATE work_orders SET created_at = NULL WHERE work_order_id IN ('null_a', 'null_b')");
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await summary(f, "&limit=1" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
    ids.push(...page.items.map(w => w.id));
    cursor = page.nextCursor;
  } while (cursor);
  expect(ids).toEqual(["known", "null_a", "null_b"]);
});

it("SQL inbox grouping and config eligibility match the in-memory host without leaking criteria text", async () => {
  const f = setup(0);
  const orders = [
    fx.workOrder({ id: "waiting", status: "working", managed }),
    fx.workOrder({ id: "blocked", status: "working", managed: { ...managed, blockedBy: "PRIVATE BLOCK" } }),
    fx.workOrder({ id: "paused", status: "working", managed: { ...managed, paused: true } }),
    fx.workOrder({ id: "done", status: "completed", managed }),
    fx.workOrder({ id: "old", status: "working", managed: { ...managed, supersededBy: "waiting" } }),
  ];
  for (const order of orders) f.projector.upsert("workOrders", order);
  for (const purpose of ["inbox", "config", "composer"] as const) {
    const actual = await summary(f, "&purpose=" + purpose);
    const expected = memorySummary(orders, { where: {}, purpose, q: "", limit: 40 });
    expect(actual.items).toEqual(expected.items);
    expect(actual.total).toBe(expected.total);
    expect(JSON.stringify(actual)).not.toContain("PRIVATE BLOCK");
  }
});

it("goal bodies stay in one current group, the legacy list remains and oversized goals fail closed", async () => {
  const f = setup(0);
  const m = { ...managed, goalId: "chosen" };
  for (let i = 0; i < 16; i++) f.projector.upsert("workOrders", fx.workOrder({
    id: "chosen_" + i, description: "needed body", managed: m,
  }));
  f.projector.upsert("workOrders", fx.workOrder({
    id: "unrelated", description: "UNRELATED BODY", managed: { ...m, goalId: "other" },
  }));
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  const response = await f.owner.request("/api/v1/work-orders?managed=1&view=goal&goalId=chosen");
  expect(response.status).toBe(200);
  const body = await response.json() as { items: unknown[] };
  expect(body.items).toHaveLength(16);
  expect(JSON.stringify(body)).not.toContain("UNRELATED");
  expect(parse).toHaveBeenCalledTimes(16);
  f.projector.upsert("workOrders", fx.workOrder({ id: "overflow", managed: m }));
  expect((await f.owner.request("/api/v1/work-orders?managed=1&view=goal&goalId=chosen")).status).toBe(409);
  expect((await f.owner.request("/api/v1/work-orders?managed=1&view=goal")).status).toBe(400);
  const old = await (await f.owner.request("/api/v1/work-orders?managed=1")).json() as { items: unknown[] };
  expect(old.items).toHaveLength(18);
});


it("C69 short-code summary lookup finds an off-page task through authorized scalar rows", async () => {
  const f = setup();
  const first = await summary(f);
  const second = await summary(f, "&cursor=" + encodeURIComponent(first.nextCursor!));
  const target = second.items[0]!;
  const code = createHash("sha256").update(JSON.stringify(target.id)).digest("hex").slice(0, 8).toUpperCase();
  const parse = vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full parse"); });
  const found = await summary(f, "&q=" + code);
  expect(found.items.map(row => row.id)).toContain(target.id);
  expect(found.total).toBe(found.items.length);
  expect(parse).not.toHaveBeenCalled();
  parse.mockRestore();
  const hidden = fx.workOrder({ id: "hidden-code", dotId: "another-owner", managed });
  const own = fx.workOrder({ id: "own-code", dotId: "dot_1", managed });
  for (const row of [hidden, own]) f.projector.upsert("workOrders", row);
  for (const row of [hidden, own]) {
    const q = createHash("sha256").update(JSON.stringify(row.id)).digest("hex").slice(0, 8);
    const result = await summary(f, "&owner=dot_1&q=" + q);
    expect(result.items.map(item => item.id)).toEqual(row === own ? [own.id] : []);
    expect(result.items).toEqual(memorySummary([hidden, own], { where: {}, purpose: "composer", owner: "dot_1", q, limit: 40 }).items);
  }
});
