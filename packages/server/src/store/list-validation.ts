// SPDX-License-Identifier: GPL-3.0-or-later
import type { Db } from "../db/database.ts";
import type { ReadStore } from "../types.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { TABLES } from "./tables.ts";

// The complete get() surface of listBinding/managedBinding, including missing
// upstream orders and execution proof records. Watch whole tables rather than
// duplicating their conditional dependency graph. Unrelated writes may force a
// full check, but never invalidate a card by themselves.
const COLLECTIONS = ["workOrders", "dots", "projects", "workspaces", "machines", "agents", "agentTurns", "checkRuns"] as const;
const COUNTER = "__od_bot_list_epoch";
type State = { schema: number; tempSchema: number };
const states = new WeakMap<Db, State | null>();

export type ListReadEpoch = { readonly owner: object; readonly generation: number; readonly dataVersion: number };

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function schema(db: Db, temporary = false) {
  return integer(db.get<{ schema_version: number }>("PRAGMA " + (temporary ? "temp" : "main") + ".schema_version")?.schema_version);
}
function dataVersion(db: Db) {
  return integer(db.get<{ data_version: number }>("PRAGMA main.data_version")?.data_version);
}
function install(db: Db): State | null {
  // No persistent schema, event or content copy. One row and 24 TEMP triggers
  // belong to this connection and disappear when it closes. TEMP trigger bodies
  // deliberately use the unqualified name; their target is explicitly main.
  const initialSchema = schema(db);
  if (initialSchema === undefined) return null;
  db.exec("SAVEPOINT od_bot_list_epoch_setup");
  try {
    db.exec(`CREATE TEMP TABLE ${COUNTER} (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL) STRICT;
      INSERT INTO ${COUNTER} VALUES(1,0);`);
    for (const collection of COLLECTIONS) for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
      const table = TABLES[collection].table;
      db.exec(`CREATE TEMP TRIGGER ${COUNTER}_${table}_${operation.toLowerCase()}
        AFTER ${operation} ON main.${table} BEGIN
          UPDATE ${COUNTER} SET generation=generation+1 WHERE id=1;
        END`);
    }
    db.exec("RELEASE od_bot_list_epoch_setup");
  } catch (error) {
    db.exec("ROLLBACK TO od_bot_list_epoch_setup");
    db.exec("RELEASE od_bot_list_epoch_setup");
    throw error;
  }
  const main = schema(db), temporary = schema(db, true);
  return main === undefined || main !== initialSchema || temporary === undefined ? null : { schema: main, tempSchema: temporary };
}

/** A proof of unchanged SQLite inputs, never a cached authorization decision.
 * Outside this exact store/connection, inside any transaction, after any DDL or
 * on an incomplete/unstable read the caller must run its original full guard.
 * TEMP triggers see same-connection raw DML; data_version covers other writers.
 * Receipts are intentionally not watched: the post-send receipt update cannot
 * change listBinding. No list IDs, bodies or per-button rows are retained here.
 */
export function listReadEpoch(store: ReadStore, db: Db): ListReadEpoch | undefined {
  if (!(store instanceof SqliteStore) || Object.getPrototypeOf(store) !== SqliteStore.prototype || store.db !== db)
    return undefined;
  try {
    if (db.inTransaction) return undefined;
    if (!states.has(db)) states.set(db, install(db));
    const state = states.get(db);
    if (!state) return undefined;
    const main = schema(db), temporary = schema(db, true), before = dataVersion(db);
    if (main !== state.schema || temporary !== state.tempSchema || before === undefined) return undefined;
    const generation = integer(db.get<{ generation: number }>(`SELECT generation FROM temp.${COUNTER} WHERE id=1`)?.generation);
    const after = dataVersion(db), mainAfter = schema(db), temporaryAfter = schema(db, true);
    if (db.inTransaction || generation === undefined || before !== after || main !== mainAfter || temporary !== temporaryAfter)
      return undefined;
    return { owner: state, generation, dataVersion: before };
  } catch {
    // A failed setup/read must not turn a permission check into a send error or
    // leave a partially trusted tracker. Keep this connection on the full guard.
    states.set(db, null);
    return undefined;
  }
}

export function sameListReadEpoch(before: ListReadEpoch | undefined, after: ListReadEpoch | undefined): boolean {
  return !!before && !!after && before.owner === after.owner && before.generation === after.generation &&
    before.dataVersion === after.dataVersion;
}
