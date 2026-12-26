// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BotEvent } from "@opendots/contracts";
import { openDatabase, type Db, type Row, type SqlValue } from "../db/database.ts";
import { Conversation } from "../messaging/conversation.ts";
import { telegram } from "../messaging/telegram.ts";
import { qq } from "../messaging/qq.ts";
import type { ReadStore } from "../types.ts";
import { fx } from "./fixtures.ts";
import { listFixture } from "./list-testing.ts";
import { listReadEpoch, sameListReadEpoch } from "./list-validation.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { TABLES } from "./tables.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
const others: Db[] = [];
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  others.splice(0).forEach(db => db.close());
  fixtures.splice(0).forEach(f => f.close());
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});
function setup(file = ":memory:") {
  const f = listFixture({ orders: 96, bodyBytes: 64, file });
  fixtures.push(f);
  return f;
}
function fileSetup() {
  const dir = mkdtempSync(join(tmpdir(), "od-list-epoch-"));
  dirs.push(dir);
  const file = join(dir, "state.sqlite");
  const f = setup(file);
  const other = openDatabase(file, { migrate: false });
  others.push(other);
  return { f, other };
}
const event = (): BotEvent => ({ kind: "message", eventId: "m", at: Date.now(), account: "111", thread: "", text: "/tasks" });
const features = { stream: false, markdown: true, buttons: true, template: "" };

it("checks the live Dot for the tasks menu shortcut and performs only one candidate traversal", async () => {
  const f = setup();
  const { binding, conversation } = f.bot(["dot_1"]);
  binding.platform = "qq";
  const find = vi.spyOn(f.store, "find");
  const menu = vi.spyOn(conversation, "menu");
  let title = "";
  conversation.onSend = (_event, _key, { card }) => { title = card.title; };
  const tasks = () => conversation.run({ kind: "menu", eventId: "m", at: Date.now(),
    account: "owner", thread: "", command: "tasks" }, "m");
  await tasks();
  expect(title).toContain("选择任务");
  expect(menu).not.toHaveBeenCalled();
  expect(find.mock.calls.filter(([c]) => c === "workOrders")).toHaveLength(1);
  const d = f.store.get("dots", "dot_1")!;
  f.projector.upsert("dots", { ...d, archivedAt: d.createdAt });
  await tasks();
  expect(title).toContain("不可用");
  expect(find.mock.calls.filter(([c]) => c === "workOrders")).toHaveLength(1);
});

it("tracks raw insert/update/delete on every binding dependency table without events or timestamp changes", () => {
  const f = setup();
  const records = [
    { collection: "workOrders", value: fx.workOrder() },
    { collection: "dots", value: fx.dot({ id: "epoch_dot" }) },
    { collection: "projects", value: fx.project() },
    { collection: "workspaces", value: fx.workspace() },
    { collection: "machines", value: fx.machine() },
    { collection: "agents", value: fx.agent() },
    { collection: "agentTurns", value: fx.agentTurn() },
    { collection: "checkRuns", value: fx.checkRun() },
  ] as const;
  const events = f.db.get<{ n: number }>("SELECT count(*) AS n FROM events")!.n;
  for (const { collection, value } of records) {
    const initial = listReadEpoch(f.store, f.db);
    expect(initial).toBeDefined();
    f.projector.upsert(collection, value);
    const inserted = listReadEpoch(f.store, f.db);
    expect(sameListReadEpoch(initial, inserted), collection + " insert").toBe(false);
    const spec = TABLES[collection];
    f.db.raw.prepare(`UPDATE ${spec.table} SET payload_json=payload_json WHERE ${spec.pk[0]}=?`).run(value.id);
    const updated = listReadEpoch(f.store, f.db);
    expect(sameListReadEpoch(inserted, updated), collection + " raw update").toBe(false);
    f.db.raw.prepare(`DELETE FROM ${spec.table} WHERE ${spec.pk[0]}=?`).run(value.id);
    expect(sameListReadEpoch(updated, listReadEpoch(f.store, f.db)), collection + " delete").toBe(false);
  }
  expect(f.db.get<{ n: number }>("SELECT count(*) AS n FROM events")!.n).toBe(events);
});

it("keeps initial, transport and post-receipt checks cheap without retaining list rows or bodies in TEMP", async () => {
  const f = setup();
  f.db.exec("CREATE TABLE bot_receipts(key TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
  const bot = f.bot(["dot_1", "dot_2"]);
  const card = await bot.run("/tasks");
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  expect(card.output.visible()).toBe(true);
  f.db.run("INSERT INTO bot_receipts VALUES('receipt','unknown')");
  expect(card.output.visible()).toBe(true);
  f.db.run("UPDATE bot_receipts SET state='sent' WHERE key='receipt'");
  expect(card.output.visible()).toBe(true);
  expect(parse).not.toHaveBeenCalled();
  expect(f.db.all<{ name: string }>("SELECT name FROM temp.sqlite_schema WHERE type='table'")
    .map(row => row.name)).toEqual(["__od_bot_list_epoch"]);
  expect(f.db.all("SELECT * FROM temp.__od_bot_list_epoch")).toHaveLength(1);
});

it("falls back for external commits even though this connection's TEMP counter did not move", async () => {
  const { f, other } = fileSetup();
  const bot = f.bot(["dot_1"]);
  const card = await bot.run("/tasks");
  const initial = listReadEpoch(f.store, f.db)!;
  const find = vi.spyOn(f.store, "find");
  other.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','outside card') WHERE work_order_id='wo_000000'");
  const changed = listReadEpoch(f.store, f.db)!;
  expect(changed.generation).toBe(initial.generation);
  expect(changed.dataVersion).not.toBe(initial.dataVersion);
  expect(card.output.visible()).toBe(true);
  expect(find).toHaveBeenCalled();
  find.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(find).not.toHaveBeenCalled();
  other.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','off-page change') WHERE work_order_id='wo_000001'");
  expect(card.output.visible()).toBe(false);
  expect(find).toHaveBeenCalled();
});

it("does not return an epoch when another connection commits during its sample", () => {
  const { f, other } = fileSetup();
  expect(listReadEpoch(f.store, f.db)).toBeDefined();
  const get = f.db.get.bind(f.db) as typeof f.db.get;
  let injected = false;
  function sample<T = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    const result = get<T>(sql, ...params);
    if (!injected && sql.startsWith("SELECT generation FROM temp.")) {
      injected = true;
      other.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','concurrent') WHERE work_order_id='wo_000000'");
    }
    return result;
  }
  vi.spyOn(f.db, "get").mockImplementation(sample);
  expect(listReadEpoch(f.store, f.db)).toBeUndefined();
  expect(injected).toBe(true);
});

it("falls back throughout transactions and never arms from a transaction that later rolls back", async () => {
  const f = setup();
  const bot = f.bot(["dot_1"]);
  const card = await bot.run("/tasks");
  const find = vi.spyOn(f.store, "find");
  expect(() => f.db.tx(() => {
    expect(listReadEpoch(f.store, f.db)).toBeUndefined();
    expect(card.output.visible()).toBe(true);
    expect(find).toHaveBeenCalled();
    find.mockClear();
    f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','rolled back') WHERE work_order_id='wo_000001'");
    expect(card.output.visible()).toBe(false);
    expect(find).toHaveBeenCalled();
    throw new Error("rollback");
  })).toThrow("rollback");
  find.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(find).toHaveBeenCalled();
  find.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(find).not.toHaveBeenCalled();
});

it("does not turn a changed-then-restored dependency into permanent card invalidation", async () => {
  const f = setup();
  const bot = f.bot(["dot_1"]);
  const card = await bot.run("/tasks");
  const original = f.store.get("workOrders", "wo_000001")!;
  f.projector.upsert("workOrders", { ...original, description: "temporary" });
  expect(card.output.visible()).toBe(false);
  f.projector.upsert("workOrders", original);
  const find = vi.spyOn(f.store, "find");
  expect(card.output.visible()).toBe(true);
  expect(find).toHaveBeenCalled();
  find.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(find).not.toHaveBeenCalled();
});

it("checks in-place allow changes on every call and retains equivalent reordered authorization", async () => {
  const f = setup();
  const bot = f.bot(["dot_1", "dot_2"]);
  const card = await bot.run("/tasks");
  const find = vi.spyOn(f.store, "find");
  bot.binding.allow.reverse();
  expect(card.output.visible()).toBe(true);
  expect(find).toHaveBeenCalled();
  find.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(find).not.toHaveBeenCalled();
  bot.binding.allow.length = 0;
  expect(card.output.visible()).toBe(false);
  expect(find).toHaveBeenCalled();
});

it("checks the live conversation before accepting an unchanged SQLite epoch", async () => {
  const f = setup();
  const previous = f.bot(["dot_1"]);
  let current = true;
  const chat = new Conversation(previous.conversation.deps, previous.binding, () => current, () => {});
  let output!: Parameters<Conversation["onSend"]>[2];
  chat.onSend = (_event, _key, value) => { output = value; };
  await chat.run({ ...event(), account: "owner" }, "read");
  expect(output.visible()).toBe(true);
  current = false;
  expect(output.visible()).toBe(false);
});

it.each(["main", "temp"] as const)("keeps the full guard after unexpected %s DDL", async namespace => {
  const f = setup();
  const bot = f.bot(["dot_1"]);
  const card = await bot.run("/tasks");
  f.db.exec(`CREATE ${namespace === "temp" ? "TEMP " : ""}TABLE unrelated_epoch_ddl(x INTEGER)`);
  expect(listReadEpoch(f.store, f.db)).toBeUndefined();
  const find = vi.spyOn(f.store, "find");
  expect(card.output.visible()).toBe(true);
  expect(find).toHaveBeenCalled();
  find.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(find).toHaveBeenCalled();
  f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','changed after DDL') WHERE work_order_id='wo_000001'");
  expect(card.output.visible()).toBe(false);
});

it("falls back if a TEMP trigger disappears, including writes it can no longer count", async () => {
  const f = setup();
  const bot = f.bot(["dot_1"]);
  const card = await bot.run("/tasks");
  f.db.exec("DROP TRIGGER temp.__od_bot_list_epoch_work_orders_update");
  f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','uncounted') WHERE work_order_id='wo_000001'");
  expect(listReadEpoch(f.store, f.db)).toBeUndefined();
  expect(card.output.visible()).toBe(false);
});

it("rolls back incomplete TEMP setup and leaves list reads on the full guard", async () => {
  const f = setup();
  const bot = f.bot(["dot_1"]);
  const exec = f.db.exec.bind(f.db);
  vi.spyOn(f.db, "exec").mockImplementation(sql => {
    if (sql.includes("CREATE TEMP TRIGGER")) throw new Error("TEMP unavailable");
    exec(sql);
  });
  const card = await bot.run("/tasks");
  expect(f.db.inTransaction).toBe(false);
  expect(f.db.all("SELECT name FROM temp.sqlite_schema WHERE name LIKE '__od_bot_list_epoch%'")).toEqual([]);
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  expect(card.output.visible()).toBe(true);
  expect(parse).toHaveBeenCalled();
  parse.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(parse).toHaveBeenCalled();
});

it("does not share epochs with facades, subclasses, another db or another connection", async () => {
  const f = setup();
  const other = openDatabase(":memory:");
  others.push(other);
  const facade = Object.create(f.store) as ReadStore;
  expect(listReadEpoch(facade, f.db)).toBeUndefined();
  expect(listReadEpoch(f.store, other)).toBeUndefined();
  const bot = f.bot(["dot_1"]);
  bot.conversation.deps.store = facade;
  const card = await bot.run("/tasks");
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  expect(card.output.visible()).toBe(true);
  expect(parse).toHaveBeenCalled();
  parse.mockClear();
  expect(card.output.visible()).toBe(true);
  expect(parse).toHaveBeenCalled();
  expect(sameListReadEpoch(listReadEpoch(f.store, f.db), listReadEpoch(new SqliteStore(other), other)))
    .toBe(false);
});

it("does not arm from an initial traversal whose source changed after the find", async () => {
  const f = setup();
  const bot = f.bot(["dot_1"]);
  const find = f.store.find.bind(f.store) as typeof f.store.find;
  const read: typeof f.store.find = (collection, where, opts) => {
    const rows = find(collection, where, opts);
    if (collection === "workOrders" && "managed.revision" in where)
      f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','during initial read') WHERE work_order_id='wo_000001'");
    return rows;
  };
  vi.spyOn(f.store, "find").mockImplementation(read);
  const card = await bot.run("/tasks");
  expect(card.output.visible()).toBe(false);
});

it("rejects even the current check when a write races the full fallback read", async () => {
  const f = setup();
  const bot = f.bot(["dot_1"]);
  const card = await bot.run("/tasks");
  f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','unrelated') WHERE work_order_id='wo_000000'");
  const find = f.store.find.bind(f.store) as typeof f.store.find;
  let injected = false;
  const read: typeof f.store.find = (collection, where, opts) => {
    const rows = find(collection, where, opts);
    if (!injected && collection === "workOrders" && "id" in where) {
      injected = true;
      f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','after fallback read') WHERE work_order_id='wo_000001'");
    }
    return rows;
  };
  const spy = vi.spyOn(f.store, "find").mockImplementation(read);
  expect(card.output.visible()).toBe(false);
  expect(injected).toBe(true);
  spy.mockRestore();
  expect(card.output.visible()).toBe(false);
});

it.each([400, 429])("rechecks the card after Telegram %i before fallback or retry", async status => {
  const f = setup();
  const card = await f.bot(["dot_1"]).run("/tasks");
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(url);
    f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','changed during send') WHERE work_order_id='wo_000001'");
    return Response.json(status === 429 ? { error_code: 429, parameters: { retry_after: 1 } } : {}, { status });
  }));
  const adapter = telegram({ platform: "telegram", botId: "123", features }, "123:test", "111");
  expect(await adapter.send(event(), card.output.card, new AbortController().signal, undefined, card.output.visible))
    .toEqual({ state: "expired", superseded: true });
  expect(calls).toHaveLength(1);
});

it("rechecks after QQ awaits authorization and does not send a changed card", async () => {
  const f = setup();
  const card = await f.bot(["dot_1"]).run("/tasks");
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(url);
    f.db.run("UPDATE work_orders SET payload_json=json_set(payload_json,'$.description','changed during auth') WHERE work_order_id='wo_000001'");
    return Response.json({ access_token: "token" });
  }));
  const adapter = qq({ platform: "qq", botId: "123", features }, "fake-secret");
  expect(await adapter.send(event(), card.output.card, new AbortController().signal, undefined, card.output.visible))
    .toEqual({ state: "expired", superseded: true });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("/app/getAppAccessToken");
});

it("narrows a single stable member update only, never multiple writes or a replacement", async () => {
  const f = setup();
  const bot = f.bot(["dot_1", "dot_2"]);
  const card = await bot.run("/tasks");
  const order = f.store.get("workOrders", "wo_000001")!;
  const parse = vi.spyOn(TABLES.workOrders, "fromRow");
  f.projector.upsert("workOrders", order);
  expect(card.output.visible()).toBe(true);
  expect(parse).toHaveBeenCalledTimes(1);
  parse.mockClear();
  f.projector.upsert("workOrders", order);
  f.projector.upsert("workOrders", order);
  expect(card.output.visible()).toBe(true);
  expect(parse.mock.calls.length).toBeGreaterThan(1);
  f.db.run("UPDATE OR REPLACE work_orders SET work_order_id=? WHERE work_order_id=?", "wo_000002", order.id);
  expect(card.output.visible()).toBe(false);
});
