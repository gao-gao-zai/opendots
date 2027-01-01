// SPDX-License-Identifier: GPL-3.0-or-later
// T19：只用 001～019 的迁移目录模拟旧程序。全程不启动执行器，恢复后先查动作和费用。
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import type { EventBody } from "@opendots/contracts";
import { decide, dotCostOnDay, legacyView, legacyWork, managedBinding } from "@opendots/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { copyDataDir, DB_FILE, verifyCopy } from "../runtime/data-dir/copy.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { ensureProjections, Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { openDatabase, type Db } from "./database.ts";
import { listMigrations, runMigrations } from "./migrate.ts";

const T = "2026-11-15T00:00:00.000Z";
const message = { dotId: "dot_1", text: "旧会话尚未送达的消息" };
const dbs: Db[] = [];
let root: string;

function open(file: string, options?: Parameters<typeof openDatabase>[1]) {
  const db = openDatabase(file, options);
  dbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  rmSync(root, { recursive: true, force: true });
});

function oldInstance() {
  root = mkdtempSync(join(tmpdir(), "opendots-t19-"));
  const migrationsDir = join(root, "migrations-019");
  const from = join(root, "live");
  const to = join(root, "snapshot");
  mkdirSync(migrationsDir);
  mkdirSync(to);
  for (const m of listMigrations()) {
    if (m.version <= 19) copyFileSync(m.path, join(migrationsDir, m.name));
  }
  const file = join(from, DB_FILE);
  const db = open(file, { migrationsDir });
  const events: EventBody[] = [
    { type: "project.created", payload: fx.project() },
    { type: "workspace.updated", payload: fx.workspace() },
    { type: "dot.created", payload: fx.dot({ permissionCeiling: "read_only" }) },
    { type: "dot.created", payload: fx.dot({
      id: "dot_old", name: "已归档", archivedAt: T, status: "paused", pauseReason: "user", currentSessionId: null,
    }) },
    { type: "dot_session.started", payload: fx.dotSession() },
    { type: "dot.message.appended", payload: fx.dotMessage() },
    { type: "dot.turn.updated", payload: fx.dotTurn({ startedAt: T, endedAt: T, modelRequests: 1, costUsd: 0.25 }) },
    { type: "work_order.updated", payload: fx.workOrder({ status: "working" }) },
    { type: "agent.updated", payload: fx.agent({
      workOrderId: "wo_1", generation: 1, status: "waiting", turnCount: 1, currentTurnId: "agt_1", nativeThreadId: "thread_old",
    }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_old", status: "archived" }) },
    { type: "agent_turn.updated", payload: fx.agentTurn({ dotId: "dot_1", workOrderId: "wo_1", startedAt: T, spend: {
      seq: 2, requests: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
      cacheWrite1hTokens: 0, costUsd: 0.5, source: "agent_reported", priceRef: null, model: null, complete: false,
    } }) },
    { type: "request.updated", payload: fx.request({ turnId: "agt_1", autoReview: {
      status: "manual", model: fx.dot().model!, policyHash: "old-policy", requestHash: "old-request", requestedAt: T,
      startedAt: T, completedAt: T, workOrderId: "wo_1", reason: "需人工审核",
      usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.125 },
    } }) },
    { type: "api_token.updated", payload: {
      id: "tok_old", name: "旧只读令牌", scope: "read", status: "active", tokenHash: "a".repeat(64),
      createdAt: T, claimedAt: T, expiresAt: null, revokedAt: null,
    } },
    { type: "delivery.updated", payload: fx.delivery(message) },
  ];
  db.tx(() => {
    const projector = new Projector(db);
    events.forEach((body, i) => projector.apply(appendEvent(db, {
      body, eventId: `evt_${i}`, commandId: body.type === "delivery.updated" ? "cmd_send" : `cmd_${i}`, occurredAt: T,
    })));
    db.run(`INSERT INTO command_receipts (command_id, command_type, status, result_sequence, result_json, accepted_at)
            VALUES ('cmd_send', 'dot.message.send', 'accepted', ?, '{"deliveryId":"dlv_1"}', ?)`, events.length, T);
    db.run(`INSERT INTO effects (effect_id, command_id, queue_key, effect_type, payload_json, status, attempt_count,
                               available_at, created_at, updated_at, completed_at) VALUES
            ('sent', 'cmd_8', 'agent:ag_1', 'agent.start', ?, 'succeeded', 1, ?, ?, ?, ?),
            ('waiting', 'cmd_send', 'dot:dot_1', 'dot.wake', '{"dotId":"dot_1"}', 'pending', 0, ?, ?, ?, NULL)`,
      JSON.stringify({ agentId: "ag_1", generation: 1, turnId: "agt_1", text: "brief" }), T, T, T, T, T, T, T);
  });
  expectOldSchema(db);
  checkHistory(db);
  return { db, file, migrationsDir, from, to };
}

function expectOldSchema(db: Db) {
  expect(db.get("SELECT max(version) AS v FROM schema_migrations")).toEqual({ v: 19 });
  expect(db.all("SELECT name FROM pragma_table_info('command_receipts') WHERE name='managed_request_hash'")).toEqual([]);
  expect(db.all("SELECT name FROM sqlite_master WHERE name IN ('managed_memories','managed_memory_receipts','config_changes')")).toEqual([]);
}

function checkHistory(db: Db) {
  const store = new SqliteStore(db);
  const old = legacyView(store);
  expect(store.count("dots", {})).toBe(2);
  const dot = store.get("dots", "dot_1")!;
  expect(dot).toMatchObject({ projectIds: ["prj_1"], permissionCeiling: "read_only", allowHostAgents: false, currentSessionId: "dss_1" });
  expect(store.get("dots", "dot_old")).toMatchObject({ archivedAt: T, status: "paused", currentSessionId: null });
  expect(store.get("apiTokens", "tok_old")).toMatchObject({ scope: "read", status: "active" });
  expect(store.get("dotSessions", "dss_1")).toEqual(fx.dotSession());
  expect(store.dotMessages("dss_1", -1, 10)).toEqual([fx.dotMessage()]);
  expect(old.find("workOrders", {})).toEqual([fx.workOrder({ status: "working" })]);
  expect(managedBinding(store, dot, { workOrderId: "wo_1", revision: 1 })).toBeNull();
  expect(old.find("deliveries", {})).toEqual([fx.delivery(message)]);
  expect(old.get("agents", "ag_old")?.status).toBe("archived");
  expect(old.get("agents", "ag_1")).toMatchObject({ status: "waiting", nativeThreadId: "thread_old", turnCount: 1, currentTurnId: "agt_1" });
  expect(old.find("requests", {})).toMatchObject([{ id: "req_1", status: "pending", agentId: "ag_1", turnId: "agt_1" }]);
  expect(store.find("agentTurns", {})).toMatchObject([{ id: "agt_1", spend: { seq: 2, requests: 2, costUsd: 0.5 } }]);
  expect(dotCostOnDay(store, dot.id, { from: T, to: "2026-11-16T00:00:00.000Z" })).toBe(0.875);
  expect(store.effects({})).toMatchObject([{ effectId: "waiting", status: "pending", attemptCount: 0 }]);
  expect(store.effect("sent")).toMatchObject({ status: "succeeded", attemptCount: 1, body: { type: "agent.start" } });
  expect(store.receipt("cmd_send")).toMatchObject({ status: "accepted", result: { deliveryId: "dlv_1" } });
}

describe("T19：019 旧库升级和独立快照恢复", () => {
  it("T01 keeps two project specialists distinct across upgrade and projection rebuild", () => {
    const { db } = oldInstance();
    const second = fx.dot({ id: "dot_2", name: "另一个助手", currentSessionId: "dss_2", projectIds: ["prj_2"] });
    const additional: EventBody[] = [
      { type: "project.created", payload: fx.project({ id: "prj_2", rootPath: "/repo/second", name: "second" }) },
      { type: "dot.created", payload: second },
      { type: "dot_session.started", payload: fx.dotSession({ id: "dss_2", dotId: second.id }) },
    ];
    db.tx(() => {
      const projector = new Projector(db);
      additional.forEach((body, i) => projector.apply(appendEvent(db, {
        body, eventId: `evt_second_${i}`, commandId: `cmd_second_${i}`, occurredAt: T,
      })));
    });
    const store = new SqliteStore(db);
    const original = store.find("dots", {}).sort((a, b) => a.id.localeCompare(b.id));
    expect(original).toHaveLength(3);
    expect(original.filter(d => !d.archivedAt)).toMatchObject([
      { id: "dot_1", projectIds: ["prj_1"], permissionCeiling: "read_only" },
      { id: "dot_2", projectIds: ["prj_2"], permissionCeiling: "workspace_write" },
    ]);
    runMigrations(db);
    for (let i = 0; i < 2; i++) {
      rebuildProjections(db);
      expect(store.find("dots", {}).sort((a, b) => a.id.localeCompare(b.id))).toEqual(original);
      expect(store.get("workOrders", "wo_1")?.dotId).toBe("dot_1");
      expect(store.get("dotSessions", "dss_2")?.dotId).toBe(second.id);
    }
  });

  it("从 021 升级只为现有记忆建立索引，不会将历史投递加入恢复队列", () => {
    const { db, migrationsDir } = oldInstance();
    for (const m of listMigrations()) {
      if (m.version === 20 || m.version === 21) copyFileSync(m.path, join(migrationsDir, m.name));
    }
    runMigrations(db, { dir: migrationsDir });
    db.run("INSERT INTO managed_memories VALUES ('id','dot',1,'task','session',NULL,'升级记录','offline-search')");
    expect(runMigrations(db)).toEqual(["022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(db.get("SELECT version FROM managed_memories WHERE id='id'")).toEqual({ version: 1 });
    expect(db.get("SELECT memory_id FROM managed_memory_fts WHERE managed_memory_fts MATCH 'offline'")).toEqual({ memory_id: "id" });
    expect(db.all("SELECT * FROM managed_pending")).toEqual([]);
    expect(db.all("SELECT * FROM managed_memory_history")).toEqual([]);
    expect(db.all("SELECT * FROM managed_memory_origin")).toEqual([]);
    checkHistory(db);
  });

  it("备份失败不改动旧库，完整性正常但事件缺失的快照不能通过核对", async () => {
    const { db, from, to } = oldInstance();
    const input = { from, to, db: db.raw };
    await expect(copyDataDir({ ...input, backup: async () => { throw new Error("模拟空间不足"); } })).rejects.toThrow("模拟空间不足");
    expectOldSchema(db);
    checkHistory(db);
    const result = await copyDataDir({ ...input, backup });
    const damaged = open(join(to, DB_FILE), { migrate: false });
    damaged.run("DELETE FROM events WHERE command_id='cmd_send'");
    damaged.close();
    await expect(verifyCopy({ from, to, result })).rejects.toThrow(/事件对不上/);
    checkHistory(db);
  });

  it("C53 迁移登记前中断，重开核账、重试和旧版副本恢复均保留待办且不重领", async () => {
    const { db, file, migrationsDir, from, to } = oldInstance();
    const result = await copyDataDir({ from, to, db: db.raw, backup });
    await verifyCopy({ from, to, result });
    const snapshot = join(to, DB_FILE);
    const original = readFileSync(snapshot);
    const ledger = (d: Db) => [
      d.all("SELECT * FROM effects ORDER BY effect_id"),
      d.all("SELECT * FROM events ORDER BY sequence"),
      d.all("SELECT command_id, command_type, status, result_sequence, result_json FROM command_receipts ORDER BY command_id"),
    ];
    const initial = ledger(db);
    db.exec("CREATE TEMP TRIGGER interrupt_migration BEFORE INSERT ON schema_migrations " +
      "WHEN NEW.version=31 BEGIN SELECT RAISE(ABORT,'interrupted before receipt'); END");
    expect(() => runMigrations(db)).toThrow("interrupted before receipt");
    db.close();
    const restart = open(file, { migrate: false });
    expect(restart.get("SELECT max(version) AS v FROM schema_migrations")).toEqual({ v: 30 });
    expect(restart.get("SELECT type FROM sqlite_master WHERE name='current_order_summaries'")).toEqual({ type: "table" });
    expect(ledger(restart)).toEqual(initial);
    expect(runMigrations(restart)[0]).toBe("031_watchdog_scalar_projection.sql");
    expect(runMigrations(restart)).toEqual([]);
    rebuildProjections(restart);
    checkHistory(restart);
    expect(ledger(restart)).toEqual(initial);
    restart.close();
    expect(readFileSync(snapshot)).toEqual(original);
    const restored = open(snapshot, { migrationsDir });
    expectOldSchema(restored);
    checkHistory(restored);
    expect(ledger(restored)).toEqual(initial);
  });

  it("重建中断可回滚，两次重放不重派或增权，旧版拒绝新库后从独立副本恢复", async () => {
    const { db, file, migrationsDir, from, to } = oldInstance();
    const result = await copyDataDir({ from, to, db: db.raw, backup });
    await verifyCopy({ from, to, result });
    const snapshot = join(to, DB_FILE);
    const original = readFileSync(snapshot);
    const effects = db.all("SELECT * FROM effects ORDER BY effect_id");
    const events = db.all("SELECT * FROM events ORDER BY sequence");

    expect(runMigrations(db)).toEqual(["020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(runMigrations(db)).toEqual([]);
    expect(db.get("SELECT managed_request_hash FROM command_receipts")).toEqual({ managed_request_hash: null });
    for (const table of ["managed_memories", "managed_memory_receipts", "config_changes"]) {
      expect(db.all(`SELECT * FROM ${table}`)).toEqual([]);
    }
    checkHistory(db);
    // 快照后的新单只留在升级库。旧工具不能从同一 Dot 的旧历史读到它。
    db.tx(() => new Projector(db).apply(appendEvent(db, {
      eventId: "evt_new", commandId: "cmd_new", occurredAt: T,
      body: { type: "work_order.updated", payload: fx.workOrder({ id: "wo_new", title: "升级后新单", managed: {
        goalId: "g", goalTitle: "升级后目标", revision: 1, scope: { kind: "project", projectId: "prj_1" },
        dependsOn: [], criteria: [], paused: false, history: [],
      } }) },
    })));
    db.exec(`CREATE TEMP TRIGGER fail_rebuild BEFORE INSERT ON requests
             BEGIN SELECT RAISE(ABORT, '模拟重建中断'); END`);
    expect(() => rebuildProjections(db)).toThrow("模拟重建中断");
    db.exec("DROP TRIGGER fail_rebuild");
    checkHistory(db);
    expect(new SqliteStore(db).get("workOrders", "wo_new")?.title).toBe("升级后新单");
    db.close();

    for (let pass = 0; pass < 2; pass++) {
      const current = open(file);
      expect(rebuildProjections(current)).toBe(events.length + 1);
      expect(ensureProjections(current)).toBe(false);
      const store = new SqliteStore(current);
      const onCommitted = vi.fn();
      let n = 0;
      const bus = new CommandBus({
        db: current, store, decide, onCommitted, clock: { now: () => T, nowMs: () => Date.parse(T) },
        ids: { newId: kind => `${kind}_new_${++n}` },
      });
      const send = { commandId: "cmd_send", actor: "user", issuedAt: T, body: { type: "dot.message.send", payload: message } } as const;
      expect(await bus.submit(send)).toMatchObject({ status: "accepted", duplicate: true, result: { deliveryId: "dlv_1" } });
      const body = { type: "dot.message.send", payload: { ...message, managed: { workOrderId: "wo_1", revision: 1 } } } as const;
      expect(await bus.submit({ ...send, body })).toMatchObject({ status: "rejected", code: "conflict" });
      expect(await bus.submit({ ...send, commandId: "cmd_scope", body })).toMatchObject({ status: "rejected", code: "forbidden" });
      expect(await bus.submit({ ...send, actor: "client", commandId: "cmd:ext:tok_old:send" })).toMatchObject({ status: "rejected", code: "forbidden" });
      const waiting = legacyWork(store, "dot_1");
      expect(waiting.map(row => row.kind)).toEqual(expect.arrayContaining(["order", "agent", "request", "message"]));
      expect(JSON.stringify(waiting)).not.toContain(message.text);
      expect(await bus.submit({ ...send, commandId: "cmd_new_goal", body: { type: "goal.create", payload: {
        title: "切换模式", items: [{ dotId: "dot_1", scope: { kind: "materials" },
          title: "新任务", description: "仅新材料", criteria: ["已核对"] }],
      } } })).toMatchObject({ status: "rejected", code: "conflict" });
      expect(onCommitted).not.toHaveBeenCalled();
      expect(store.get("workOrders", "wo_new")?.title).toBe("升级后新单");
      expect(current.all("SELECT * FROM effects ORDER BY effect_id")).toEqual(effects);
      checkHistory(current);
      current.close();
    }

    expect(() => open(file, { migrationsDir })).toThrow(/数据库比程序新/);
    const restoredDir = join(root, "restored");
    mkdirSync(restoredDir);
    const restoredFile = join(restoredDir, DB_FILE);
    copyFileSync(snapshot, restoredFile);
    await verifyCopy({ from: to, to: restoredDir, result });
    const restored = open(restoredFile, { migrationsDir });
    expectOldSchema(restored);
    expect(restored.all("SELECT * FROM events ORDER BY sequence")).toEqual(events);
    expect(restored.all("SELECT * FROM effects ORDER BY effect_id")).toEqual(effects);
    expect(new SqliteStore(restored).get("workOrders", "wo_new")).toBeNull();
    checkHistory(restored);
    restored.close();
    expect(readFileSync(snapshot).equals(original)).toBe(true);
    expect(new SqliteStore(open(file)).get("workOrders", "wo_new")?.title).toBe("升级后新单");
  });
});
