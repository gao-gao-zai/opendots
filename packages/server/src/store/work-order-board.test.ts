// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardResponse } from "../http/work-order-board.ts";
import { listReadEpoch } from "./list-validation.ts";
import { listFixture } from "./list-testing.ts";
import { fx } from "./fixtures.ts";
import { TABLES } from "./tables.ts";
import type { WorkOrderBoardPage } from "./work-order-board.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { vi.restoreAllMocks(); fixtures.splice(0).forEach(f => f.close()); });
function setup(orders = 96) { const f = listFixture({ orders, bodyBytes: 65536 }); fixtures.push(f); return f; }
async function board(f: ReturnType<typeof setup>, query = "") {
  const response = await f.owner.request("/api/v1/work-orders?managed=1&view=board" + query);
  expect(response.status).toBe(200);
  return BoardResponse.parse(await response.json()) satisfies WorkOrderBoardPage;
}

describe("主控轻量看板在 SQLite 的边界", () => {
  it("只返回有界列表标量，不调用完整实体解析，旧列表和 index 保持原协议", async () => {
    const f = setup();
    const parse = vi.spyOn(TABLES.workOrders, "fromRow").mockImplementation(() => { throw Error("full body parsed"); });
    const first = await board(f);
    expect(first.items).toHaveLength(40);
    expect(first.counts).toEqual({ all: 96, submitted: 0, working: 0, input_required: 0, done: 96 });
    expect(first.total).toBe(96);
    expect(JSON.stringify(first)).not.toContain("x".repeat(100));
    for (const row of first.items) {
      expect(Object.keys(row).sort()).toEqual(["closedAt", "createdAt", "deadline", "dotId", "id", "issuerDotId", "managed", "number", "origin", "progress", "stall", "status", "title", "updatedAt"]);
      expect(row).not.toHaveProperty("plan"); if (row.managed) expect(row.managed).not.toHaveProperty("scope");
    }
    expect(parse).not.toHaveBeenCalled();
    expect((await f.owner.request("/api/v1/work-orders?view=board")).status).toBe(403);
    expect((await f.owner.request("/api/v1/work-orders?view=%20board%20")).status).toBe(403);
    expect((await f.owner.request("/api/v1/work-orders?view=board,")).status).toBe(403);
    const index = await (await f.owner.request("/api/v1/work-orders?managed=1&view=index")).json() as { items: object[] };
    expect(index.items).toHaveLength(96);
    expect(Object.keys(index.items[0]!).sort()).toEqual(["createdAt", "id", "title"]);
    parse.mockRestore();
    const old = await (await f.owner.request("/api/v1/work-orders?managed=1")).json() as { items: { description: string }[] };
    expect(old.items[0]!.description.length).toBe(65536);
  });
  it("分页顺序稳定且不重不漏，相关任务写入或换过滤条件拒绝旧游标", async () => {
    const f = setup();
    const first = await board(f, "&limit=40");
    const second = await board(f, "&limit=40&cursor=" + first.nextCursor);
    const third = await board(f, "&limit=40&cursor=" + second.nextCursor);
    const ids = [...first.items, ...second.items, ...third.items].map(row => row.id);
    expect(new Set(ids).size).toBe(96); expect(ids).toHaveLength(96); expect(third.nextCursor).toBeNull();
    expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board&dotId=dot_1&limit=40&cursor=" + first.nextCursor)).status).toBe(409);
    f.projector.upsert("workOrders", fx.workOrder({ id: "inserted", title: "新事项" }));
    expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board&limit=40&cursor=" + first.nextCursor)).status).toBe(409);
    expect((await board(f)).total).toBe(97);
  });
  it("审计/会话/心跳等无关表和过滤集合外任务高频更新不阻断第二页", async () => {
    const f = setup();
    const first = await board(f, "&dotId=dot_1&limit=1");
    for (let i = 0; i < 20; i++) {
      f.db.run("INSERT INTO settings (key,value_json,updated_at) VALUES (?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json", "$test-heartbeat", JSON.stringify(i));
      f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.title',?) WHERE work_order_id=?", "其他负责人的进度 " + i, "wo_000000");
    }
    const next = await board(f, "&dotId=dot_1&limit=1&cursor=" + first.nextCursor);
    expect(next.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(next.total).toBe(12);
    f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.title','当前负责人变化') WHERE work_order_id='wo_000001'");
    expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board&dotId=dot_1&limit=1&cursor=" + first.nextCursor)).status).toBe(409);
  });
  it("主控标题与目标搜索沿用 Unicode 大小写语义，翻页和全量计数一致", async () => {
    const f = setup(0);
    const managed = { goalId: "g", goalTitle: "ÄNDERUNG 目标", revision: 1, scope: { kind: "materials" as const },
      criteria: [{ id: "c", title: "验收", status: "pending" as const }], dependsOn: [], paused: false, history: [] };
    f.projector.upsert("workOrders", fx.workOrder({ id: "one", status: "working", title: "Änderung 任务" }));
    f.projector.upsert("workOrders", fx.workOrder({ id: "two", status: "working", title: "Задача", managed }));
    f.projector.upsert("workOrders", fx.workOrder({ id: "other", status: "working", title: "Anderung" }));
    const q = "&limit=1&q=" + encodeURIComponent("änderung");
    const first = await board(f, q);
    expect(first.nextCursor).toBeTruthy();
    const next = await board(f, q + "&cursor=" + first.nextCursor);
    for (const page of [first, next]) expect(page).toMatchObject({ total: 2, counts: { working: 2, all: 2 } });
    expect([...first.items, ...next.items].map(item => item.id).sort()).toEqual(["one", "two"]);
    expect((await board(f, "&q=" + encodeURIComponent("задача"))).items.map(item => item.id)).toEqual(["two"]);
  });
  it("按全局编号或目标标题搜索，计数随来源/负责人过滤且不受页大小影响", async () => {
    const f = setup();
    const numbered = await board(f, "&q=%234");
    expect(numbered.items.map(x => x.id)).toEqual(["wo_000003"]);
    const filtered = await board(f, "&dotId=dot_1&origin=user&limit=1");
    expect(filtered.total).toBe(12); expect(filtered.items).toHaveLength(1);
    expect((await board(f, "&q=" + encodeURIComponent("离线目标"))).total).toBe(64);
    for (const value of ["&limit=0", "&limit=101", "&limit=1.5", "&tab=bad", "&closed=bad", "&q=%00", "&cursor=not-a-cursor"]) {
      expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board" + value)).status, value).toBe(400);
    }
  });
  it("列顺序、截止优先、结束时间和计划/验收计数均在 SQL 中计算，不返回验收正文", async () => {
    const f = setup(0);
    const now = "2026-11-15T00:00:00.000Z";
    const managed = { goalId: "goal", goalTitle: "独立目标", revision: 1, scope: { kind: "materials" as const },
      criteria: [{ id: "c", title: "PRIVATE CRITERION", status: "passed" as const }], dependsOn: [], paused: true, history: [] };
    for (const value of [
      fx.workOrder({ id: "pending", status: "submitted", updatedAt: now }),
      fx.workOrder({ id: "no_deadline", status: "working", updatedAt: now }),
      fx.workOrder({ id: "deadline", status: "working", deadline: now, managed,
        plan: [{ id: "s", title: "PRIVATE STEP", status: "done", notes: null, dependsOn: [], agentIds: [] }] }),
      fx.workOrder({ id: "need_input", status: "input_required", updatedAt: now }),
      fx.workOrder({ id: "recent", status: "completed", updatedAt: now }),
      fx.workOrder({ id: "old", status: "completed", updatedAt: "2026-01-01T00:00:00.000Z" }),
      fx.workOrder({ id: "superseded", managed: { ...managed, supersededBy: "replacement" } }),
    ]) f.projector.upsert("workOrders", value);
    const page = await board(f);
    expect(page.items.map(x => x.id)).toEqual(["pending", "deadline", "no_deadline", "need_input", "recent"]);
    expect(page.counts).toEqual({ all: 5, submitted: 1, working: 2, input_required: 1, done: 1 });
    expect(page.items.find(x => x.id === "deadline")).toMatchObject({ managed: { goalTitle: "独立目标", paused: true }, progress: { done: 1, total: 1, kind: "criteria" } });
    expect(JSON.stringify(page)).not.toMatch(/PRIVATE|"scope"|"criteria":/);
    expect((await board(f, "&closed=all")).total).toBe(6);
    const working = await board(f, "&tab=working&limit=1");
    expect(working.total).toBe(2); expect(working.counts.all).toBe(5);
  });
});

it("S10 机器人先查询再打开主控看板，两个列表的分页与撤权守卫不互相破坏", async () => {
  const f = setup();
  const first = listReadEpoch(f.store, f.db);
  expect(first).toBeDefined();
  const page = await board(f);
  expect(listReadEpoch(f.store, f.db)).toEqual(first);
  const item = f.store.get("workOrders", page.items[0]!.id)!;
  f.projector.upsert("workOrders", { ...item, description: "检查跨入口失效" });
  expect(listReadEpoch(f.store, f.db)?.content).toBeGreaterThan(first!.content);
  expect((await f.owner.request("/api/v1/work-orders?managed=1&view=board&cursor=" + page.nextCursor)).status).toBe(409);
});
