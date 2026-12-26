// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it, vi } from "vitest";
import { legacyView, managedBinding } from "@opendots/core";
import type { WorkOrder } from "@opendots/contracts";
import { inScope, listBinding, listScope, listView, resources } from "../console/resources.ts";
import { fx } from "./fixtures.ts";
import { listFixture } from "./list-testing.ts";
import { TABLES } from "./tables.ts";
import { findSql } from "./where.ts";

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

it("merges indexed Dot scans before applying the global limit, including duplicate permissions", () => {
  const f = setup();
  const dotId = ["dot_1", "dot_2", "dot_1"];
  const where = { dotId, "managed.revision": { gte: 1 } };
  for (const desc of [true, false]) {
    const opts = { orderBy: "updatedAt" as const, desc };
    const expected = f.store.find("workOrders", {}, opts).filter(w => w.managed && dotId.includes(w.dotId));
    expect(f.store.find("workOrders", where, opts)).toEqual(expected);
    expect(f.store.find("workOrders", where, { ...opts, limit: 5 })).toEqual(expected.slice(0, 5));
    expect(f.store.find("workOrders", { ...where, dotId: [] }, opts)).toEqual([]);
    expect(f.store.find("workOrders", { ...where, dotId: [...dotId, ...Array<string>(16).fill("dot_1")] }, opts)).toEqual(expected);
    const q = findSql(TABLES.workOrders, where, opts);
    const plan = f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + q.sql, ...q.params).map(r => r.detail);
    expect(plan.filter(row => row.includes("work_orders_by_dot_updated"))).toHaveLength(2);
    expect(plan.join(" ")).not.toContain("TEMP B-TREE");
  }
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
  expect(first.output.visible()).toBe(true);
  expect(parse).not.toHaveBeenCalled();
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

it("uses stable list epochs and checks every batch after writes, including duplicate titles and a missing off-page order", async () => {
  const f = listFixture({ orders: 600, bodyBytes: 64 });
  fixtures.push(f);
  const bot = f.bot(Array.from({ length: 8 }, (_, i) => "dot_" + i));
  const expected = f.store.find("workOrders", { "managed.revision": { gte: 1 } }, { orderBy: "updatedAt", desc: true });
  f.db.tx(() => { for (const w of expected) f.projector.upsert("workOrders", { ...w, title: "同名" }); });
  const card = await bot.run("/tasks 同名");
  expect(card.output.card.buttons.slice(0, 4).map(b => b.label.split(" · ").at(-1))).toEqual(Array(4).fill("同名"));
  const find = vi.spyOn(f.store, "find");
  const get = vi.spyOn(f.store, "get");
  expect(card.output.visible()).toBe(true);
  expect(find).not.toHaveBeenCalled();
  // A monitored write outside this card must fall back to the exact original
  // all-candidate guard, rather than treating a dirty epoch as invalidation.
  const unrelated = f.store.find("workOrders", {}).find(w => !w.managed)!;
  f.projector.upsert("workOrders", { ...unrelated, description: "unrelated write before send" });
  find.mockClear();
  get.mockClear();
  expect(card.output.visible()).toBe(true);
  const batches = find.mock.calls.filter(([c]) => c === "workOrders").map(([, where]) => (where as { id: string[] }).id);
  expect(batches.flat()).toEqual(expected.map(w => w.id));
  expect(batches.every(batch => batch.length <= 128)).toBe(true);
  expect(get.mock.calls.filter(([c]) => c === "dots")).toHaveLength(8);
  find.mockClear();
  get.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(find).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  f.projector.upsert("workOrders", { ...unrelated, description: "unrelated write after send" });
  expect(card.output.visible()).toBe(true);
  expect(find.mock.calls.filter(([c]) => c === "workOrders").flatMap(([, where]) => (where as { id: string[] }).id))
    .toEqual(expected.map(w => w.id));
  find.mockClear();
  f.db.run("DELETE FROM work_orders WHERE work_order_id=?", expected.at(-1)!.id);
  expect(card.output.visible()).toBe(false);
  expect(find).toHaveBeenCalled();
  const rejected = await bot.run("", { ref: card.output.card.buttons[0]!.ref, replyTo: card.message });
  expect(rejected.output.card.title).toContain("失效");
});

it("checks input evidence and shared workspace again on every guard", async () => {
  const f = setup();
  const dot = fx.dot({ id: "dot_1", name: "离线负责人 1" });
  const ws = fx.workspace();
  f.projector.upsert("dots", dot);
  f.projector.upsert("projects", fx.project());
  f.projector.upsert("workspaces", ws);
  const scope = { kind: "project", projectId: ws.projectId, workspaceId: ws.id } as const;
  const w = f.store.get("workOrders", "wo_000001")!;
  const criterion = { id: "proof", title: "交付", status: "passed" } as const;
  const source = { ...w, title: "输入单", managed: { ...w.managed!, scope, criteria: [criterion] } };
  f.projector.upsert("workOrders", source);
  const b = managedBinding(f.store, dot, { workOrderId: source.id, revision: 1 })!;
  const downstream = { ...w, id: "下游😀", title: "仅看下游", managed: { ...w.managed!, scope,
    dependsOn: [source.id], inputs: [{ workOrderId: source.id, revision: 1, criterionId: criterion.id, summary: "交付记录",
      scopeId: b.scopeId, generation: b.generation, sourceSessionId: b.sessionId, sharedAt: w.createdAt }] } };
  f.projector.upsert("workOrders", downstream);
  const address = { workOrderId: downstream.id, revision: 1 };
  const binding = managedBinding(f.store, dot, address);
  expect(binding).toBeTruthy();
  expect(listBinding(listView(f.store), dot, address)).toEqual(binding);
  const input = downstream.managed.inputs[0]!;
  // Two branches can share a source, but no edge can borrow the other's proof.
  for (const invalid of [{ revision: 2 }, { sourceSessionId: "managed:stale" }, { criterionId: "other" },
    { checkRunId: "check-other" }, { summaryClearedAt: w.createdAt }]) {
    const duplicate = { ...downstream, managed: { ...downstream.managed, inputs: [input, { ...input, ...invalid }] } };
    expect(listBinding(listView(f.store, [source, duplicate]), dot, address)).toBeNull();
  }
  const targets = resources(f.store, w.updatedAt);
  const target = inScope(f.store, targets, downstream)!;
  expect(target).toBeTruthy();
  expect(listScope(listView(f.store), [...targets, { ...target, id: "later" }])(downstream)).toEqual(target);
  const bot = f.bot([dot.id]);
  const card = await bot.run("/tasks 仅看下游");
  expect(card.output.card.buttons).toHaveLength(1);
  expect(card.output.visible()).toBe(true);
  f.projector.upsert("workOrders", { ...source, managed: { ...source.managed,
    criteria: [{ ...criterion, evidenceClearedAt: w.createdAt }] } });
  expect(card.output.visible()).toBe(false);
  expect(listScope(listView(f.store), targets)(downstream)).toBeUndefined();
  f.projector.upsert("workOrders", source);
  const refreshed = await bot.run("/tasks 仅看下游");
  expect(refreshed.output.visible()).toBe(true);
  f.projector.upsert("workspaces", { ...ws, workOrderId: "taken" });
  expect(refreshed.output.visible()).toBe(false);
});

it("counts every reachable order even after a shorter prefix and its inputs have already passed", () => {
  const f = setup(), dot = fx.dot();
  f.projector.upsert("dots", dot);
  const project = fx.project();
  f.projector.upsert("projects", project);
  const scope = { kind: "project" as const, projectId: project.id };
  const chain: WorkOrder[] = [];
  const address = (w: WorkOrder) => ({ workOrderId: w.id, revision: 1 });
  const seed = f.store.get("workOrders", "wo_000001")!;
  for (let i = 0; i < 17; i++) {
    const parent = chain.at(-1);
    const b = parent && managedBinding(f.store, dot, address(parent))!;
    const w: WorkOrder = { ...seed, id: "chain_" + i, dotId: dot.id, managed: {
      ...seed.managed!, scope, criteria: [{ id: "proof", title: "检查", status: "passed" }],
      dependsOn: parent ? [parent.id] : [], inputs: parent && b ? [{ workOrderId: parent.id,
        criterionId: "proof", revision: 1, summary: "通过", sharedAt: seed.createdAt,
        generation: b.generation, scopeId: b.scopeId, sourceSessionId: b.sessionId }] : [],
    } };
    f.projector.upsert("workOrders", w);
    chain.push(w);
  }
  const view = listView(f.store, chain);
  for (const w of chain.slice(0, 16)) expect(listBinding(view, dot, address(w))).toBeTruthy();
  expect(listBinding(view, dot, address(chain[16]!))).toBeNull();
  expect(listBinding(view, dot, address(chain[15]!))).toBeTruthy();
  // Failing late in a walk must never validate the cached prefix.
  const broken = chain.map((w, i) => i !== 1 ? w : { ...w, managed: { ...w.managed!,
    inputs: w.managed!.inputs!.map(input => ({ ...input, sourceSessionId: "managed:stale" })) } });
  const brokenView = listView(f.store, broken);
  for (const i of [15, 14, 15]) expect(listBinding(brokenView, dot, address(broken[i]!))).toBeNull();
});

it("invalidates a bot card after machine identity or Dot generation changes with the same order", async () => {
  const f = setup();
  const machine = fx.machine({ identity: { machineIdHash: "a".repeat(64), uid: 1000 },
    hostKeys: ["SHA256:" + "A".repeat(43)] });
  const dot = fx.dot({ allowHostAgents: true, hostMachineIds: [machine.id] });
  f.projector.upsert("machines", machine);
  f.projector.upsert("dots", dot);
  const w = f.store.get("workOrders", "wo_000001")!;
  f.projector.upsert("workOrders", { ...w, title: "远端任务", managed: { ...w.managed!,
    scope: { kind: "host", machineId: machine.id } } });
  const bot = f.bot([dot.id]);
  const card = await bot.run("/tasks 远端任务");
  expect(card.output.card.buttons).toHaveLength(1);
  expect(card.output.visible()).toBe(true);
  f.projector.upsert("machines", { ...machine, identity: { machineIdHash: "b".repeat(64), uid: 1000 } });
  expect(card.output.visible()).toBe(false);
  const refreshed = await bot.run("/tasks 远端任务");
  expect(refreshed.output.visible()).toBe(true);
  for (const id of ["wo_000010", "wo_000011"])
    f.projector.upsert("workOrders", { ...w, id, status: "working" });
  const selector = await bot.run("先别继续");
  expect(selector.output.card.buttons).toHaveLength(2);
  expect(selector.output.card.title).toContain("选择要暂停的任务");
  expect(selector.output.visible()).toBe(true);
  f.projector.upsert("dots", { ...dot, contextGeneration: 2 });
  expect(refreshed.output.visible()).toBe(false);
  expect(selector.output.visible()).toBe(false);
  const stale = await bot.run("", { ref: selector.output.card.buttons[0]!.ref, replyTo: selector.message });
  expect(stale.output.card.title).toContain("失效");
});
