// SPDX-License-Identifier: GPL-3.0-or-later
// 迁移 007（m4-spec 13.2）：外部智能体条目表 agent_runtimes，agents、accounts 加列。
// 空库上跑完全部迁移；跑完 006、投影版本 6 的库（里程碑 3 的样子）跑 007，再按事件重建读模型（投影版本 6 → 7）：
// 老事件里没有 runtimeId 的 Agent、账号投影成 rt:codex、Codex 的能力常量，effectiveNetwork 等于 network；表结构和新装的库一样。
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_CAPABILITIES, CODEX_RUNTIME_ID, type EventBody } from "@opendots/contracts";
import { MemoryState } from "@opendots/core";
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

const AGENT_M4_KEYS = ["runtimeId", "levelRequested", "effectiveNetwork", "capabilities", "stateDir", "costUsd"] as const;

/** 里程碑 3 的事件：旧实体里没有里程碑 4 的字段。 */
function strip<T extends object>(e: T, keys: readonly string[]): T {
  const out = { ...e } as Record<string, unknown>;
  for (const k of keys) delete out[k];
  return out as T;
}
const M3_EVENTS: EventBody[] = [
  { type: "agent.updated", payload: strip(fx.agent({ id: "ag_1", network: false }), AGENT_M4_KEYS) },
  { type: "agent.updated", payload: strip(fx.agent({ id: "ag_2", network: true, status: "running", generation: 2 }), AGENT_M4_KEYS) },
  { type: "account.updated", payload: strip(fx.account(), ["runtimeId"]) },
];
const M4_EVENTS: EventBody[] = [
  { type: "runtime.updated", payload: fx.agentRuntime() },
  { type: "runtime.updated", payload: fx.agentRuntime({ id: "rt:acp:gone", name: "gone", accountId: "acc:acp:gone" }) },
  { type: "runtime.deleted", payload: { id: "rt:acp:gone" } },
  { type: "agent.updated", payload: fx.agent({ id: "ag_3", runtimeId: "rt:acp:local-1", driver: "acp", accountId: "acc:acp:local-1", network: true, effectiveNetwork: false }) },
];

/** 放着 001–006 的迁移目录。 */
function migrationsUpTo6(): string {
  const dir = mkdtempSync(join(tmpdir(), "opendots-m007-"));
  dirs.push(dir);
  for (const m of listMigrations().filter((x) => x.version <= 6)) copyFileSync(join(defaultMigrationsDir(), m.name), join(dir, m.name));
  return dir;
}

/** 只跑 001–006，造出里程碑 3 的库：里程碑 3 的事件、投影版本 6。 */
function m3Database(): Db {
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  expect(runMigrations(db, { dir: migrationsUpTo6() })).toHaveLength(6);
  let n = 0;
  for (const body of M3_EVENTS) appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
  db.run("INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, 6, ?)", PROJECTION_NAME, n);
  return db;
}

const tableNames = (db: Db) => db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);

const runtimeRow = (id: string, name: string, extra: Partial<Record<"kind" | "source" | "enabled" | "state", string | number>> = {}) => {
  const r = { kind: "acp", source: "local", enabled: 1, state: "unknown", ...extra };
  return [
    "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, state, status_json, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, 'acc', ?, '{}', 'x', 'x', '{}')",
    id,
    r.kind,
    name,
    r.source,
    r.enabled,
    r.state,
  ] as const;
};

describe("007_agent_runtimes.sql", () => {
  it("空库跑完全部迁移：新表和新列都在，CHECK 拦住不认识的值，名字唯一", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    expect(tableNames(db)).toContain("agent_runtimes");
    const cols = (t: string) => db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${t}')`).map((r) => r.name);
    expect(cols("agents")).toEqual(expect.arrayContaining(["runtime_id", "level_requested", "effective_network", "capabilities", "state_dir", "cost_usd"]));
    expect(cols("accounts")).toContain("runtime_id");
    db.run(...runtimeRow("rt:acp:a", "a"));
    expect(() => db.run(...runtimeRow("rt:acp:b", "a"))).toThrow();
    expect(() => db.run(...runtimeRow("rt:acp:c", "c", { kind: "other" }))).toThrow();
    expect(() => db.run(...runtimeRow("rt:acp:d", "d", { source: "remote" }))).toThrow();
    expect(() => db.run(...runtimeRow("rt:acp:e", "e", { enabled: 2 }))).toThrow();
    expect(() => db.run(...runtimeRow("rt:acp:f", "f", { state: "broken" }))).toThrow();
  });

  it("里程碑 3 的库跑 007：新表是空的；再跑一遍什么都不做", () => {
    const db = m3Database();
    expect(runMigrations(db)).toEqual(["007_agent_runtimes.sql", "008_process_owner_runtime.sql", "009_process_owner_dot.sql", "010_budget_schedules.sql", "011_api_tokens.sql", "012_platform_state.sql", "013_agent_execution_kind.sql", "014_skills_workflows.sql", "015_machines.sql", "016_builtin_runtime.sql", "017_approval_review_cost.sql", "018_antigravity_runtime.sql", "019_pending_reported_cost.sql", "020_managed_context.sql", "021_config_changes.sql", "022_managed_recovery.sql", "023_managed_memory_origin.sql", "024_goal_receipts.sql", "025_work_order_list_indexes.sql", "026_active_order_indexes.sql", "027_order_summaries.sql", "028_purge_follow_up.sql", "029_remote_continuations.sql", "030_work_order_read_models.sql", "031_watchdog_scalar_projection.sql", "032_agent_steering.sql", "033_conversation_plans.sql", "034_coordination_runtime.sql", "035_activity.sql", "036_responsibilities.sql"]);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_runtimes")?.n).toBe(0);
    expect(runMigrations(db)).toEqual([]);
  });

  it("按事件重建读模型（投影版本 6 → 7）：没有 runtimeId 的老 Agent、账号投影成 rt:codex，effectiveNetwork 等于 network，和内存读模型一致", () => {
    const db = m3Database();
    runMigrations(db);
    let n = M3_EVENTS.length;
    for (const body of M4_EVENTS) appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
    expect(projectionMeta(db)?.schemaVersion).toBe(6);
    expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(7);
    expect(ensureProjections(db)).toBe(true);
    expect(projectionMeta(db)).toEqual({ schemaVersion: PROJECTION_SCHEMA_VERSION, lastSequence: n });
    expect(ensureProjections(db)).toBe(false);

    const store = new SqliteStore(db);
    const mem = new MemoryState();
    for (const body of [...M3_EVENTS, ...M4_EVENTS]) mem.applyEvent(body);

    // 老能力快照不能因程序升级被自动授予电脑任务能力。
    const old = { runtimeId: CODEX_RUNTIME_ID, driver: "codex", levelRequested: null, capabilities: { ...CODEX_CAPABILITIES, execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false } }, stateDir: null, costUsd: null };
    expect(store.get("agents", "ag_1")).toMatchObject({ ...old, network: false, effectiveNetwork: false });
    expect(store.get("agents", "ag_2")).toMatchObject({ ...old, network: true, effectiveNetwork: true });
    expect(store.get("accounts", "acc_1")).toMatchObject({ driver: "codex", runtimeId: CODEX_RUNTIME_ID });
    // 新事件里给了的照原样：关不住网的条目上 effectiveNetwork 可以和 network 不同。
    expect(store.get("agents", "ag_3")).toMatchObject({ runtimeId: "rt:acp:local-1", driver: "acp", network: true, effectiveNetwork: false });

    for (const c of ["agents", "accounts", "agentRuntimes"] as const) expect(store.find(c, {}), c).toEqual(mem.find(c, {}));
    expect(store.find("agentRuntimes", {}).map((r) => r.id)).toEqual(["rt:acp:local-1"]);
    expect(store.find("agents", { runtimeId: CODEX_RUNTIME_ID }).map((a) => a.id)).toEqual(["ag_1", "ag_2"]);
    expect(db.all("SELECT agent_id, runtime_id, effective_network, level_requested FROM agents ORDER BY agent_id")).toEqual([
      { agent_id: "ag_1", runtime_id: "rt:codex", effective_network: 0, level_requested: null },
      { agent_id: "ag_2", runtime_id: "rt:codex", effective_network: 1, level_requested: null },
      { agent_id: "ag_3", runtime_id: "rt:acp:local-1", effective_network: 0, level_requested: null },
    ]);
    expect(db.all("SELECT account_id, runtime_id FROM accounts")).toEqual([{ account_id: "acc_1", runtime_id: "rt:codex" }]);
    expect(db.all("SELECT runtime_id, kind, name, source, enabled, state FROM agent_runtimes")).toEqual([
      { runtime_id: "rt:acp:local-1", kind: "acp", name: "local-1", source: "local", enabled: 1, state: "unknown" },
    ]);
  });

  it("升级上来的库和新装的库表结构一样", () => {
    const up = m3Database();
    runMigrations(up);
    const fresh = openDatabase(":memory:");
    dbs.push(fresh);
    const schemaOf = (db: Db) =>
      db.all<{ type: string; name: string; sql: string }>("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name <> 'schema_migrations' ORDER BY type, name");
    expect(schemaOf(up)).toEqual(schemaOf(fresh));
  });
});
