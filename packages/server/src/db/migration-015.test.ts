// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 K2 块（m7-spec 12.5、3.4）：迁移 015、投影版本 11、老事件的 upcast、实例编号的投影、搬数据目录跳过服务器上的实体。
import { readFileSync } from "node:fs";
import type { EventBody } from "@opendots/contracts";
import { MemoryState, type Collection } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "./database.ts";
import { listMigrations, runMigrations } from "./migrate.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { ensureProjections, PROJECTION_SCHEMA_VERSION, projectionMeta, Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

const T = "2026-11-29T00:00:00.000Z";
const MID = "mch_1";
const INSTANCE = "0123456789abcdef0123456789abcdef";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const cols = (db: Db, t: string) => db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${t}')`).map((r) => r.name);
const indexes = (db: Db, t: string) => db.all<{ name: string }>(`SELECT name FROM pragma_index_list('${t}')`).map((r) => r.name);

/** 跑到 014 为止的库（里程碑 6 的样子）。 */
function m6Database(): Db {
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
  for (const m of listMigrations().filter((x) => x.version <= 14)) {
    db.exec(readFileSync(m.path, "utf8"));
    db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", m.version, m.name, T);
  }
  return db;
}

const runtimeSql =
  "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, state, status_json, created_at, updated_at, payload_json) VALUES (?, 'codex', ?, ?, 1, 'acc', 'unknown', '{}', 'x', 'x', '{}')";

describe("015_machines.sql", () => {
  it("里程碑 6 的库跑 015：老数据还在、都记成本机；再跑一遍什么都不做", () => {
    const db = m6Database();
    const p = fx.project();
    db.run("INSERT INTO projects (project_id, root_path, updated_at, payload_json) VALUES (?, ?, ?, ?)", p.id, p.rootPath, p.updatedAt, JSON.stringify(p));
    db.run(runtimeSql, "rt:codex", "Codex", "builtin");
    const ws = fx.workspace();
    db.run("INSERT INTO workspaces (workspace_id, project_id, path, kind, status, payload_json) VALUES (?, ?, ?, ?, ?, ?)", ws.id, ws.projectId, ws.path, ws.kind, ws.status, JSON.stringify(ws));
    expect(runMigrations(db)).toEqual(["015_machines.sql", "016_antigravity_runtime.sql"]);
    expect(db.get("SELECT project_id, machine_id, root_path FROM projects")).toEqual({ project_id: p.id, machine_id: "", root_path: p.rootPath });
    expect(db.get("SELECT runtime_id, source, machine_id FROM agent_runtimes")).toEqual({ runtime_id: "rt:codex", source: "builtin", machine_id: "" });
    expect(db.get("SELECT machine_id FROM workspaces")).toEqual({ machine_id: "" });
    expect(new SqliteStore(db).get("projects", p.id)).toEqual(p);
    expect(runMigrations(db)).toEqual([]);
  });

  it("新表、新列、索引都在；项目按 (机器, 根目录) 唯一；条目名照旧全局唯一，source 认 machine", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    expect(cols(db, "machines")).toEqual(["machine_id", "name", "updated_at", "payload_json"]);
    for (const t of ["projects", "workspaces", "agents", "processes", "agent_runtimes"]) expect(cols(db, t), t).toContain("machine_id");
    expect(indexes(db, "workspaces")).toContain("workspaces_by_machine");
    expect(indexes(db, "agents")).toContain("agents_by_machine");
    expect(indexes(db, "processes")).toContain("processes_by_machine");
    expect(indexes(db, "agent_runtimes")).toEqual(expect.arrayContaining(["agent_runtimes_by_name", "agent_runtimes_by_machine"]));

    const project = (id: string, machine: string | null, root: string) =>
      machine === null
        ? db.run("INSERT INTO projects (project_id, root_path, updated_at, payload_json) VALUES (?, ?, 'x', '{}')", id, root)
        : db.run("INSERT INTO projects (project_id, machine_id, root_path, updated_at, payload_json) VALUES (?, ?, ?, 'x', '{}')", id, machine, root);
    project("prj_a", null, "/repo");
    // 同一个路径在服务器上可以再登记一次；同一台机器上不行
    project("prj_b", MID, "/repo");
    project("prj_c", "mch_2", "/repo");
    expect(() => project("prj_d", null, "/repo")).toThrow();
    expect(() => project("prj_e", MID, "/repo")).toThrow();

    db.run(runtimeSql, "rt:codex@mch_1", "Codex@gpu-1", "machine");
    expect(() => db.run(runtimeSql, "rt:codex@mch_2", "Codex@gpu-1", "machine")).toThrow();
    expect(() => db.run(runtimeSql, "rt:x", "x", "remote")).toThrow();

    db.run("INSERT INTO machines (machine_id, name, updated_at, payload_json) VALUES ('mch_1', 'gpu-1', 'x', '{}')");
    expect(() => db.run("INSERT INTO machines (machine_id, name, updated_at, payload_json) VALUES ('mch_2', 'gpu-1', 'x', '{}')")).toThrow();
  });
});

/** 写事件、两边一起投影（SQLite 和内存读模型）。 */
function setup() {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const mem = new MemoryState();
  let n = 0;
  const emit = (...bodies: EventBody[]) =>
    db.tx(() => {
      for (const body of bodies) {
        const e = appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
        projector.apply(e);
        mem.applyEvent(body, `cmd_${n}`);
      }
    });
  return { db, store, mem, emit };
}

/** 去掉里程碑 7 的新字段，当成里程碑 6 写的事件。 */
function legacy<T extends object>(e: T, ...keys: string[]): T {
  const out = { ...e } as Record<string, unknown>;
  for (const k of keys) delete out[k];
  return out as T;
}

describe("投影版本 11：老事件补里程碑 7 的字段", () => {
  it("版本是 11；老事件重放后 machineId 是 null、hostMachineIds 是空、remote 是 null；事件本身不变", () => {
    expect(PROJECTION_SCHEMA_VERSION).toBeGreaterThanOrEqual(11);
    const { db, store, mem, emit } = setup();
    emit(
      { type: "project.created", payload: legacy(fx.project(), "machineId") },
      { type: "workspace.updated", payload: legacy(fx.workspace(), "machineId") },
      { type: "dot.created", payload: legacy(fx.dot(), "hostMachineIds") },
      { type: "agent.updated", payload: legacy(fx.agent(), "machineId") },
      { type: "process.updated", payload: legacy(fx.process(), "machineId") },
      { type: "runtime.updated", payload: legacy(fx.agentRuntime(), "machineId", "remote", "antigravity") },
    );
    const before = db.all("SELECT payload_json FROM events ORDER BY sequence");
    // 模拟里程碑 6 的投影：版本记成 10，启动时重建
    db.run("UPDATE projection_meta SET schema_version = 10");
    expect(ensureProjections(db)).toBe(true);
    expect(projectionMeta(db)?.schemaVersion).toBe(PROJECTION_SCHEMA_VERSION);
    expect(db.all("SELECT payload_json FROM events ORDER BY sequence")).toEqual(before);
    const checks: [Collection, string, Record<string, unknown>][] = [
      ["projects", "prj_1", { machineId: null }],
      ["workspaces", "ws_1", { machineId: null }],
      ["dots", "dot_1", { hostMachineIds: [] }],
      ["agents", "ag_1", { machineId: null }],
      ["processes", "prc_1", { machineId: null }],
      ["agentRuntimes", "rt:acp:local-1", { machineId: null, remote: null, antigravity: null }],
    ];
    for (const [c, id, want] of checks) {
      expect(store.get(c, id), c).toMatchObject(want);
      expect(store.get(c, id), c).toEqual(mem.get(c, id));
    }
    // 列里本机写空串
    expect(db.get("SELECT machine_id FROM agents WHERE agent_id = 'ag_1'")).toEqual({ machine_id: "" });
    expect(store.find("agents", { machineId: null }).map((a) => a.id)).toEqual(["ag_1"]);
  });

  it("机器的快照进 machines 表，删了从表里拿掉；重建后一样", () => {
    const { db, store, mem, emit } = setup();
    emit(
      { type: "machine.updated", payload: fx.machine() },
      { type: "machine.updated", payload: fx.machine({ id: "mch_2", name: "gpu-2" }) },
      { type: "machine.updated", payload: fx.machine({ link: { state: "ready", reason: null, since: T }, lastReadyAt: T }) },
      { type: "machine.deleted", payload: { id: "mch_2" } },
      { type: "project.created", payload: fx.project({ id: "prj_r", rootPath: "/srv/repo", machineId: MID }) },
    );
    expect(store.find("machines", {}).map((m) => [m.id, m.link.state])).toEqual([[MID, "ready"]]);
    expect(store.find("machines", {})).toEqual(mem.find("machines", {}));
    expect(db.get("SELECT name, machine_id FROM machines")).toEqual({ name: "gpu-1", machine_id: MID });
    expect(db.get("SELECT machine_id FROM projects WHERE project_id = 'prj_r'")).toEqual({ machine_id: MID });
    expect(store.find("projects", { machineId: MID }).map((p) => p.id)).toEqual(["prj_r"]);
    rebuildProjections(db);
    expect(store.find("machines", {})).toEqual(mem.find("machines", {}));
    expect(store.get("machines", "mch_2")).toBeNull();
  });
});

describe("实例编号（m7-spec 3.4，D-351）", () => {
  it("remote.instance_created 投影进 platform_state；以后的不覆盖；重建读模型、搬数据目录后不变", () => {
    const { db, store, mem, emit } = setup();
    expect(store.platformState("remote_instance")).toBeNull();
    emit({ type: "remote.instance_created", payload: { instanceId: INSTANCE } });
    expect(store.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    expect(mem.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    // 不该有第二条；有了也不改
    emit({ type: "remote.instance_created", payload: { instanceId: "f".repeat(32) } });
    expect(store.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    expect(mem.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    // 搬数据目录
    emit({ type: "data_dir.moved", payload: { moveId: "mov_1", from: "/data/od", to: "/mnt/od" } });
    expect(store.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    // 重建读模型（投影版本变了的那种）
    db.run("UPDATE projection_meta SET schema_version = 10");
    expect(ensureProjections(db)).toBe(true);
    expect(store.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    rebuildProjections(db);
    expect(store.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
  });
});

describe("搬数据目录跳过服务器上的实体（m7-spec 12.5）", () => {
  const OLD = "/data/od";
  const NEW = "/mnt/new/od";

  it("本机 worktree 的路径改写，服务器上同名路径的工作区不改；SQLite 和内存一致，重建后一样", () => {
    const { db, store, mem, emit } = setup();
    emit(
      { type: "machine.updated", payload: fx.machine() },
      { type: "project.created", payload: fx.project() },
      { type: "project.created", payload: fx.project({ id: "prj_r", rootPath: "/repo/demo", machineId: MID }) },
      { type: "workspace.updated", payload: fx.workspace({ id: "ws_local", kind: "worktree", path: `${OLD}/worktrees/prj_1/ws_local` }) },
      // 服务器上的路径碰巧和本机的旧数据目录同名
      { type: "workspace.updated", payload: fx.workspace({ id: "ws_remote", projectId: "prj_r", kind: "worktree", path: `${OLD}/worktrees/prj_r/ws_remote`, machineId: MID }) },
      { type: "merge.updated", payload: fx.merge({ id: "mrg_1", status: "applying", checkedOutAt: `${OLD}/worktrees/prj_1/ws_local` }) },
      { type: "data_dir.moved", payload: { moveId: "mov_1", from: OLD, to: NEW } },
    );
    const check = () => {
      expect(store.get("workspaces", "ws_local")?.path).toBe(`${NEW}/worktrees/prj_1/ws_local`);
      expect(store.get("workspaces", "ws_remote")?.path).toBe(`${OLD}/worktrees/prj_r/ws_remote`);
      expect(db.get("SELECT path FROM workspaces WHERE workspace_id = 'ws_remote'")).toEqual({ path: `${OLD}/worktrees/prj_r/ws_remote` });
      expect(store.get("merges", "mrg_1")?.checkedOutAt).toBe(`${NEW}/worktrees/prj_1/ws_local`);
      for (const c of ["workspaces", "merges", "projects"] as const) expect(store.find(c, {}), c).toEqual(mem.find(c, {}));
    };
    check();
    rebuildProjections(db);
    check();
  });
});
