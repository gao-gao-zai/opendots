// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 003（m2-spec 7.7）：拿 M1 形状的库跑 003，表结构对、旧数据还在；按事件重建后的实体带上新字段的默认值。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventBody } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION, ensureProjections, projectionMeta } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { openDatabase, type Db } from "./database.ts";
import { defaultMigrationsDir, listMigrations, runMigrations } from "./migrate.ts";

const T = "2026-11-15T00:00:00.000Z";
const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 里程碑 2 加的字段：M1 写下的快照里没有它们。 */
const M2_KEYS: Record<string, readonly string[]> = {
  dot: ["role", "patrolIntervalMin", "patrol"],
  dotSession: ["board", "toolsetVersion"],
  dotMessage: ["board"],
  workOrder: [
    "issuerDotId", "trigger", "acceptanceCriteria", "decisionsNeeded", "refs", "deadline", "deadlineWarned", "unacceptedWarned", "dedupeKey",
    "basedOnWorkOrderId", "rejectReason", "blockedReason", "forwardedReports", "stall", "acceptedAt", "closedAt", "canceledBy",
  ],
  agent: ["createdBy", "takenOverAt", "runningSince", "patrolMark", "errorStreak", "failedTurnStreak"],
  agentTurn: ["toolCalls", "repeat"],
  item: ["tool"],
};

function m1<T extends object>(kind: keyof typeof M2_KEYS, e: T): T {
  const out = { ...e } as Record<string, unknown>;
  for (const k of M2_KEYS[kind]!) delete out[k];
  return out as T;
}

/** 只跑 001、002，造出 M1 的库：事件、读模型、投影版本 1。 */
function m1Database(): Db {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m003-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= 2)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  expect(runMigrations(db, { dir })).toEqual(["001_init.sql", "002_command_config_run_on.sql"]);

  const events: EventBody[] = [
    { type: "dot.created", payload: m1("dot", fx.dot()) },
    { type: "dot_session.started", payload: m1("dotSession", fx.dotSession()) },
    { type: "dot.message.appended", payload: m1("dotMessage", fx.dotMessage()) },
    { type: "work_order.updated", payload: m1("workOrder", fx.workOrder()) },
    { type: "agent.updated", payload: m1("agent", fx.agent()) },
    { type: "agent_turn.updated", payload: m1("agentTurn", fx.agentTurn()) },
    { type: "item.updated", payload: m1("item", fx.item()) },
    { type: "delivery.updated", payload: fx.delivery() },
    { type: "request.updated", payload: fx.request() },
    { type: "settings.updated", payload: { maxConcurrentAgents: 2 } as never },
  ];
  let n = 0;
  for (const body of events) appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });

  // M1 的读模型（只写几张要整表重建、加列的表），payload 是 M1 的形状。
  const dot = m1("dot", fx.dot());
  db.run("INSERT INTO dots (dot_id, status, current_session_id, updated_at, payload_json) VALUES (?, ?, ?, ?, ?)", dot.id, dot.status, dot.currentSessionId, T, JSON.stringify(dot));
  const dl = fx.delivery();
  db.run(
    "INSERT INTO deliveries (delivery_id, dot_id, dot_session_id, status, kind, source, created_at, delivered_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    dl.id, dl.dotId, null, dl.status, dl.kind, dl.source, T, null, JSON.stringify(dl),
  );
  const rq = fx.request();
  db.run(
    "INSERT INTO requests (request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    rq.id, rq.agentId, rq.dotId, rq.kind, rq.status, rq.responseCapability, T, null, JSON.stringify(rq),
  );
  const wo = m1("workOrder", fx.workOrder());
  db.run("INSERT INTO work_orders (work_order_id, dot_id, status, origin, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)", wo.id, wo.dotId, wo.status, wo.origin, T, JSON.stringify(wo));
  db.run("INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, 1, ?)", PROJECTION_NAME, n);
  return db;
}

const columns = (db: Db, table: string) => db.all<{ name: string; notnull: number; dflt_value: string | null }>(`PRAGMA table_info(${table})`);

describe("003_chief_dot.sql", () => {
  it("M1 的库跑完 003：新列、新表、整表重建的两张表数据还在、CHECK 放宽", () => {
    const db = m1Database();
    // 之后的迁移跟着一起跑（升级上来的库就是这样）；004、005 只加索引列和索引，006 只加新表，见 migration-004/005/006.test.ts。
    expect(runMigrations(db)).toEqual(["003_chief_dot.sql", "004_history_indexes.sql", "005_info_task_cost.sql", "006_memory_compaction.sql", "007_agent_runtimes.sql", "008_process_owner_runtime.sql", "009_process_owner_dot.sql", "010_budget_schedules.sql", "011_api_tokens.sql", "012_platform_state.sql", "013_agent_execution_kind.sql", "014_skills_workflows.sql", "015_machines.sql", "016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);

    const role = columns(db, "dots").find((c) => c.name === "role");
    expect(role).toMatchObject({ notnull: 1, dflt_value: "'specialist'" });
    expect(db.get<{ role: string }>("SELECT role FROM dots WHERE dot_id = 'dot_1'")?.role).toBe("specialist");
    expect(columns(db, "work_orders").map((c) => c.name)).toEqual(expect.arrayContaining(["issuer_dot_id", "dedupe_key"]));
    expect(columns(db, "dot_messages").map((c) => c.name)).toContain("board_json");
    expect(columns(db, "dot_mails").map((c) => c.name)).toEqual(["dot_mail_id", "from_dot_id", "to_dot_id", "kind", "work_order_id", "created_at", "payload_json"]);
    expect(columns(db, "info_tasks").map((c) => c.name)).toEqual([
      "info_task_id", "dot_id", "work_order_id", "mode", "status", "dedupe_key", "created_at", "started_at", "completed_at", "updated_at", "payload_json", "cost_usd",
    ]);

    // 整表重建：旧行还在，新取值能写进去，非法取值照样拒绝。
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM deliveries")?.n).toBe(1);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM requests")?.n).toBe(1);
    db.run("INSERT INTO deliveries (delivery_id, dot_id, status, kind, source, created_at, payload_json) VALUES ('dlv_d', 'dot_1', 'pending', 'dot_mail', 'dot', 'T', '{}')");
    expect(() => db.run("INSERT INTO deliveries (delivery_id, dot_id, status, kind, source, created_at, payload_json) VALUES ('dlv_x', 'dot_1', 'pending', 'x', 'nobody', 'T', '{}')")).toThrow();
    db.run("INSERT INTO requests (request_id, kind, status, response_capability, created_at, payload_json) VALUES ('req_p', 'dot_proposal', 'pending', 'platform', 'T', '{}')");
    db.run("INSERT INTO requests (request_id, kind, status, response_capability, created_at, payload_json) VALUES ('req_i', 'info_approval', 'pending', 'platform', 'T', '{}')");
    const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('deliveries', 'requests') ORDER BY name").map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(["deliveries_by_source", "deliveries_pending", "requests_pending"]));

    // 总 Dot 最多一个。
    db.run("INSERT INTO dots (dot_id, status, updated_at, payload_json, role) VALUES ('dot_c1', 'idle', 'T', '{}', 'chief')");
    expect(() => db.run("INSERT INTO dots (dot_id, status, updated_at, payload_json, role) VALUES ('dot_c2', 'idle', 'T', '{}', 'chief')")).toThrow();
    expect(() => db.run("INSERT INTO dots (dot_id, status, updated_at, payload_json, role) VALUES ('dot_c3', 'idle', 'T', '{}', 'boss')")).toThrow();
  });

  it("启动时按事件重建读模型，重建出来的实体带上新字段的默认值", () => {
    const db = m1Database();
    runMigrations(db);
    expect(projectionMeta(db)?.schemaVersion).toBe(1);
    expect(ensureProjections(db)).toBe(true);
    expect(projectionMeta(db)).toEqual({ schemaVersion: PROJECTION_SCHEMA_VERSION, lastSequence: 10 });
    expect(ensureProjections(db)).toBe(false);

    const store = new SqliteStore(db);
    expect(store.get("dots", "dot_1")).toMatchObject({ role: "specialist", patrolIntervalMin: null, patrol: { seq: 0, lastAt: null } });
    expect(db.get<{ role: string }>("SELECT role FROM dots WHERE dot_id = 'dot_1'")?.role).toBe("specialist");
    expect(store.get("dotSessions", "dss_1")).toMatchObject({ toolsetVersion: 1, board: null });
    expect(store.get("dotMessages", "dss_1:0")).toMatchObject({ board: null });
    expect(store.get("workOrders", "wo_1")).toMatchObject({
      origin: "user",
      issuerDotId: null,
      decisionsNeeded: [],
      refs: { branches: [], commits: [], paths: [], agentIds: [] },
      forwardedReports: [],
      stall: { count: 0 },
      canceledBy: null,
    });
    expect(db.get<{ i: string | null }>("SELECT issuer_dot_id AS i FROM work_orders WHERE work_order_id = 'wo_1'")?.i).toBeNull();
    expect(store.get("agents", "ag_1")).toMatchObject({ createdBy: "dot", takenOverAt: null, runningSince: null, patrolMark: null, errorStreak: null, failedTurnStreak: 0 });
    expect(store.find("agentTurns", {})[0]).toMatchObject({ toolCalls: 0, repeat: null });
    expect(store.find("items", {})[0]).toMatchObject({ tool: null });
    expect(store.settings().patrol.intervalMin).toBe(15);
    expect(store.settings().maxConcurrentAgents).toBe(2);
    expect(store.find("dotMails", {})).toEqual([]);
    expect(store.find("infoTasks", {})).toEqual([]);
  });
});
