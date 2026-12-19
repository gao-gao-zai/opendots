// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { ANTIGRAVITY_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "./database.ts";
import { listMigrations, runMigrations } from "./migrate.ts";
import { fx } from "../store/fixtures.ts";
import { PROJECTION_SCHEMA_VERSION, projectionMeta, Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

const T = "2026-12-06T00:00:00.000Z";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function dbUpTo15(): Db {
  const db = openDatabase(":memory:", { migrate: false });
  dbs.push(db);
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT");
  for (const m of listMigrations().filter((x) => x.version <= 15)) {
    db.exec(readFileSync(m.path, "utf8"));
    db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", m.version, m.name, T);
  }
  return db;
}

describe("016_antigravity_runtime.sql", () => {
  it("preserves existing agent_runtimes rows and permits inserting kind=antigravity", () => {
    const db = dbUpTo15();
    db.run(
      "INSERT INTO agent_runtimes (runtime_id, kind, name, source, enabled, account_id, state, status_json, created_at, updated_at, payload_json, machine_id) VALUES (?, 'codex', 'codex', 'builtin', 1, 'acc:codex', 'unknown', '{}', ?, ?, '{}', '')",
      "rt:codex",
      T,
      T,
    );

    expect(runMigrations(db)).toEqual(["016_antigravity_runtime.sql"]);
    expect(runMigrations(db)).toEqual([]);

    const cols = db.all<{ name: string }>("SELECT name FROM pragma_table_info('agent_runtimes')").map((r) => r.name);
    expect(cols).toContain("antigravity_json");
    expect(db.get("SELECT runtime_id, antigravity_json FROM agent_runtimes WHERE runtime_id = 'rt:codex'")).toEqual({
      runtime_id: "rt:codex",
      antigravity_json: null,
    });

    const rt = fx.agentRuntime({
      id: ANTIGRAVITY_RUNTIME_ID,
      kind: "antigravity",
      name: "antigravity",
      source: "builtin",
      enabled: false,
      accountId: "acc:antigravity",
      antigravity: { auth: "oauth", executable: null, configDir: null, sandbox: true },
    });
    new Projector(db).apply({
      sequence: 1,
      occurredAt: T,
      body: { type: "runtime.updated", payload: rt },
    });
    const store = new SqliteStore(db);
    expect(store.get("agentRuntimes", ANTIGRAVITY_RUNTIME_ID)).toEqual(rt);
    expect(
      db.get("SELECT kind, antigravity_json FROM agent_runtimes WHERE runtime_id = ?", ANTIGRAVITY_RUNTIME_ID),
    ).toMatchObject({ kind: "antigravity" });
    expect(PROJECTION_SCHEMA_VERSION).toBe(12);
    expect(projectionMeta(db)).toBeDefined();
  });
});
