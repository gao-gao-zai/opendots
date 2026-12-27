// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { WorkOrderStatus } from "@opendots/contracts";
import type { Where } from "@opendots/core";
import type { WorkOrder } from "@opendots/contracts";
import type { Db, SqlValue } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { ORDER_READ_SPEC } from "./work-order-read-model.ts";
import { whereSql } from "./where.ts";

export type BoardTab = "all" | "submitted" | "working" | "input_required" | "done";
export interface WorkOrderBoardInput {
  where: Where<WorkOrder>; tab: BoardTab; closed: "1d" | "7d" | "30d" | "all";
  search: string; limit: number; now: string; cursor?: string; sort?: "board" | "activity" | "id"; includeSuperseded?: boolean;
}
export interface WorkOrderBoardRow {
  id: string; number?: number; title: string; dotId: string; status: WorkOrderStatus; createdAt: string; updatedAt: string;
  deadline: string | null; closedAt: string | null; origin: string; issuerDotId: string | null;
  stall: { count: number; level: number };
  managed: { goalTitle: string; paused: boolean } | null;
  progress: { done: number; total: number; kind: "criteria" | "plan" };
}
export interface WorkOrderBoardPage {
  items: WorkOrderBoardRow[]; nextCursor: string | null; total: number;
  counts: Record<BoardTab, number>; openByDot?: Record<string, number>; asOf: string;
}
const cursorSchema = z.strictObject({ offset: z.number().int().min(1).max(1_000_000_000),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/), filter: z.string().length(64), asOf: z.string().datetime() });
const instances = new WeakMap<Db, string>();
const done = "('completed','partially_completed','failed','canceled','rejected')";
const bucket = `CASE WHEN t.status IN ${done} THEN 'done' ELSE t.status END`;

/** Read a bounded projection in one SQLite read snapshot. No full entity parser. */
export function readWorkOrderBoard(db: Db, input: WorkOrderBoardInput): WorkOrderBoardPage {
  ensureBoardTracker(db);
  const started = !db.inTransaction;
  if (started) db.exec("BEGIN");
  try {
    const result = read(db, input, started);
    if (started) db.exec("COMMIT");
    return result;
  } catch (error) { if (started && db.inTransaction) db.exec("ROLLBACK"); throw error; }
}
const schemaTransitions = new WeakMap<Db, { before: number; after: number }>();
export function isBoardSetup(db: Db, before: number, after: number | undefined) {
  const transition = schemaTransitions.get(db);
  return !!transition && transition.before === before && transition.after === after;
}
function ensureBoardTracker(db: Db) {
  if (instances.has(db) && db.get("SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='opendots_board_clock'")) return;
  // Match the previous browser search even for non-ASCII titles. SQLite's
  // built-in lower() only folds ASCII. Register once per connection.
  if (!instances.has(db)) db.raw.function("opendots_board_lower", { deterministic: true, directOnly: true },
    value => typeof value === "string" ? value.toLowerCase() : "");
  // Connection-local only: no migration or main-database writes. Unrelated audit,
  // session and heartbeat writes never change these task revision counters.
  const before = db.get<{ schema_version: number }>("PRAGMA temp.schema_version")!.schema_version;
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS opendots_board_clock (revision INTEGER NOT NULL, number_revision INTEGER NOT NULL);
    INSERT INTO opendots_board_clock SELECT 0, 0 WHERE NOT EXISTS (SELECT 1 FROM opendots_board_clock);
    CREATE TEMP TABLE IF NOT EXISTS opendots_board_changes (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, number_revision INTEGER NOT NULL, created_at TEXT, deleted INTEGER NOT NULL);
    CREATE TEMP TRIGGER IF NOT EXISTS opendots_board_insert AFTER INSERT ON main.work_orders BEGIN
      UPDATE opendots_board_clock SET revision = revision + 1, number_revision = number_revision + 1;
      INSERT INTO opendots_board_changes SELECT NEW.work_order_id, revision, number_revision, NEW.created_at, 0 FROM opendots_board_clock WHERE 1
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, number_revision = excluded.number_revision, created_at = excluded.created_at, deleted = 0;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS opendots_board_update AFTER UPDATE ON main.work_orders BEGIN
      UPDATE opendots_board_clock SET revision = revision + 1,
        number_revision = number_revision + CASE WHEN NEW.created_at IS NOT OLD.created_at OR NEW.work_order_id IS NOT OLD.work_order_id THEN 1 ELSE 0 END;
      INSERT INTO opendots_board_changes SELECT OLD.work_order_id, revision, number_revision, OLD.created_at, 1 FROM opendots_board_clock WHERE OLD.work_order_id<>NEW.work_order_id
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, number_revision = excluded.number_revision, deleted = 1;
      INSERT INTO opendots_board_changes SELECT NEW.work_order_id, revision, number_revision, NEW.created_at, 0 FROM opendots_board_clock WHERE 1
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision,
          number_revision = CASE WHEN NEW.created_at IS NOT OLD.created_at OR NEW.work_order_id IS NOT OLD.work_order_id THEN excluded.number_revision ELSE opendots_board_changes.number_revision END,
          created_at = excluded.created_at, deleted = 0;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS opendots_board_delete AFTER DELETE ON main.work_orders BEGIN
      UPDATE opendots_board_clock SET revision = revision + 1, number_revision = number_revision + 1;
      INSERT INTO opendots_board_changes SELECT OLD.work_order_id, revision, number_revision, OLD.created_at, 1 FROM opendots_board_clock WHERE 1
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, number_revision = excluded.number_revision, deleted = 1;
    END;`);
  const after = db.get<{ schema_version: number }>("PRAGMA temp.schema_version")!.schema_version;
  // Only the above two tables and three triggers are allowed to extend the
  // bot's pinned TEMP schema. Never trust an earlier, unrelated DDL change.
  if (!db.inTransaction && after === before + 5) schemaTransitions.set(db, { before, after });
  numberCache.delete(db);
  instances.set(db, randomUUID());
}
interface Numbering {
  revision: number; external: number; numbers: Map<string, number>; ids: string[]; created: Map<string, string>;
}
const numberCache = new WeakMap<Db, Numbering>();
function globalNumbers(db: Db, external: number, cacheable: boolean): Numbering {
  const revision = Number(db.get<{ number_revision: number }>("SELECT number_revision FROM temp.opendots_board_clock")!.number_revision);
  const old = numberCache.get(db);
  if (old?.revision === revision && old.external === external) return old;
  let ids: string[], created: Map<string, string>;
  if (cacheable && old && old.external === external && revision > old.revision) {
    // This writer knows exactly which immutable keys changed. Churn must not
    // reread and locale-sort every historical key after each single insertion.
    const changes = db.all<{ id: string; created_at: string | null; deleted: number }>(
      "SELECT id, created_at, deleted FROM temp.opendots_board_changes WHERE number_revision > ?", old.revision);
    const changed = new Set(changes.map(row => row.id));
    ids = old.ids.filter(id => !changed.has(id));
    created = new Map(old.created);
    for (const row of changes) {
      created.delete(row.id);
      if (row.deleted) continue;
      const key = row.created_at ?? "";
      created.set(row.id, key);
      let low = 0, high = ids.length;
      while (low < high) {
        const middle = (low + high) >>> 1, other = ids[middle]!;
        const compare = key.localeCompare(created.get(other)!) || row.id.localeCompare(other) || Buffer.compare(Buffer.from(row.id), Buffer.from(other));
        if (compare < 0) high = middle; else low = middle + 1;
      }
      ids.splice(low, 0, row.id);
    }
  } else {
    // External commits and caller-owned write transactions conservatively reload.
    // Keep the browser's localeCompare ordering, including historical tasks.
    const rows = db.all<{ id: string; createdAt: string | null }>("SELECT work_order_id AS id, created_at AS createdAt FROM all_order_summaries ORDER BY created_at, work_order_id");
    rows.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id) || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
    ids = rows.map(row => row.id);
    created = new Map(rows.map(row => [row.id, row.createdAt ?? ""]));
  }
  const value = { revision, external, ids, created, numbers: new Map(ids.map((id, index) => [id, index + 1])) };
  // A rolled-back transaction can reuse its counters with different task keys.
  if (cacheable) {
    numberCache.set(db, value);
    db.run("DELETE FROM temp.opendots_board_changes WHERE deleted=1 AND number_revision<=?", revision);
  }
  return value;
}

function read(db: Db, input: WorkOrderBoardInput, cacheable: boolean): WorkOrderBoardPage {
  const nonce = instances.get(db)!;
  // Pin the main read snapshot before consulting a warm key cache. BEGIN and
  // TEMP reads alone do not pin it: an external commit in that gap could make
  // current rows disagree with cached global numbers. data_version remains fixed
  // for this main read snapshot and is refreshed by the next read transaction.
  db.get("SELECT work_order_id FROM all_order_summaries LIMIT 1");
  // TEMP triggers cover this writer. Changes from other connections conservatively
  // invalidate, because their TEMP triggers do not belong to this connection.
  const external = db.get<{ data_version: number }>("PRAGMA data_version")?.data_version ?? 0;
  const numbering = globalNumbers(db, external, cacheable);
  const filter = createHash("sha256").update(JSON.stringify([input.where, input.tab, input.closed, input.search, input.limit, input.sort, input.includeSuperseded])).digest("hex");
  let offset = 0;
  let asOf = input.now;
  let priorSnapshot: string | undefined;
  if (input.cursor) {
    let cursor: z.infer<typeof cursorSchema>;
    try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"))); }
    catch { throw new HttpError("bad_request", "分页编号无效，请返回第一页"); }
    if (cursor.filter !== filter)
      throw new HttpError("conflict", "列表已变化，请返回第一页重新核对", { boardReset: true });
    offset = cursor.offset; asOf = cursor.asOf; priorSnapshot = cursor.snapshot;
  }
  const base = whereSql(ORDER_READ_SPEC, input.where);
  const params: SqlValue[] = [...base.params];
  const clauses = [base.sql ? base.sql.slice(7) : "1", input.includeSuperseded ? "1" : "t.current = 1"];
  if (input.closed !== "all") {
    const days = input.closed === "1d" ? 1 : input.closed === "7d" ? 7 : 30;
    clauses.push(`(t.status NOT IN ${done} OR COALESCE(t.closed_at, t.updated_at) >= ?)`);
    params.push(new Date(Date.parse(asOf) - days * 86_400_000).toISOString());
  }
  const search = input.search.trim().toLowerCase();
  if (search) {
    const numeric = /^#?[1-9]\d*$/.test(search) && Number.isSafeInteger(Number(search.replace(/^#/, ""))) ? Number(search.replace(/^#/, "")) : null;
    clauses.push("(instr(opendots_board_lower(COALESCE(t.title,'')), ?) > 0 OR " +
      "instr(opendots_board_lower(COALESCE(t.goal_title,'')), ?) > 0 OR " +
      "instr(opendots_board_lower(t.work_order_id), ?) > 0" + (numeric !== null ?
        " OR t.work_order_id = ?" : "") + ")");
    params.push(search, search, search); if (numeric !== null) params.push(numbering.ids[numeric - 1] ?? null);
  }
  const from = ` FROM all_order_summaries t WHERE ${clauses.join(" AND ")}`;
  // Keep the same filtered revision set, but aggregate it with counts in SQLite.
  // A row per task and a JS->crypto call per task made every append/query cycle
  // pay O(n) object allocation and native crossings before returning 40 items.
  const version = createHash("sha256").update(JSON.stringify([nonce, external]));
  const counts: Record<BoardTab, number> = { all: 0, submitted: 0, working: 0, input_required: 0, done: 0 };
  const openByDot = Object.create(null) as Record<string, number>;
  for (const row of db.all<{ bucket: Exclude<BoardTab, "all">; dotId: string; n: number; revisions: string }>(
    `SELECT ${bucket} AS bucket, t.dot_id AS dotId, COUNT(*) AS n,
      json_group_array(json_array(t.work_order_id, COALESCE(b.revision,0)) ORDER BY t.work_order_id) AS revisions
      FROM all_order_summaries t LEFT JOIN temp.opendots_board_changes b ON b.id=t.work_order_id
      WHERE ${clauses.join(" AND ")} GROUP BY ${bucket}, t.dot_id ORDER BY ${bucket}, t.dot_id`, ...params)) {
    version.update(JSON.stringify([row.bucket, row.dotId, Number(row.n)]));
    version.update(row.revisions);
    if (row.bucket in counts) counts[row.bucket] += Number(row.n);
    counts.all += Number(row.n);
    if (row.bucket !== "done") openByDot[row.dotId] = (openByDot[row.dotId] ?? 0) + Number(row.n);
  }
  const snapshot = version.digest("hex");
  if (priorSnapshot && priorSnapshot !== snapshot)
    throw new HttpError("conflict", "列表已变化，请返回第一页重新核对", { boardReset: true });
  const total = counts[input.tab];
  const selected = input.tab === "all" ? "" : ` AND ${bucket} = ?`;
  const selectedParams = input.tab === "all" ? params : [...params, input.tab];
  // Match the old column order and deadline priority, adding a stable id tie-break.
  const order = input.sort === "id" ? " ORDER BY t.work_order_id ASC" : input.sort === "activity"
    ? ` ORDER BY CASE WHEN t.status IN ${done} THEN 1 ELSE 0 END, t.updated_at DESC, t.work_order_id ASC`
    : ` ORDER BY CASE ${bucket} WHEN 'submitted' THEN 0 WHEN 'working' THEN 1 WHEN 'input_required' THEN 2 ELSE 3 END,
    CASE WHEN t.status NOT IN ${done} AND t.deadline IS NOT NULL THEN 0 ELSE 1 END,
    CASE WHEN t.status NOT IN ${done} THEN t.deadline ELSE NULL END ASC,
    CASE WHEN t.status IN ${done} THEN COALESCE(t.closed_at, t.updated_at) ELSE t.updated_at END DESC,
    t.work_order_id ASC`;
  const rows = db.all<Record<string, unknown>>(`WITH selected AS (
    SELECT t.work_order_id AS id${from}${selected}${order} LIMIT ? OFFSET ?)
    SELECT t.work_order_id AS id, t.title, t.dot_id AS dotId, t.status,
      t.created_at AS createdAt, t.updated_at AS updatedAt, t.origin, t.issuer_dot_id AS issuerDotId,
      t.deadline, t.closed_at AS closedAt, t.stall_count AS stallCount, t.stall_level AS stallLevel,
      t.managed AS managedType, t.goal_title AS goalTitle, t.paused,
      t.progress_total AS progressTotal, t.progress_done AS progressDone
    FROM all_order_summaries t JOIN selected s ON s.id = t.work_order_id${order}`,
    ...selectedParams, input.limit, offset);
  const items: WorkOrderBoardRow[] = rows.map(row => ({
    id: String(row.id), number: numbering.numbers.get(String(row.id)), title: String(row.title ?? ""), dotId: String(row.dotId), status: row.status as WorkOrderStatus,
    createdAt: String(row.createdAt), updatedAt: String(row.updatedAt), origin: String(row.origin ?? "user"),
    issuerDotId: row.issuerDotId == null ? null : String(row.issuerDotId), deadline: row.deadline == null ? null : String(row.deadline),
    closedAt: row.closedAt == null ? null : String(row.closedAt), stall: { count: Number(row.stallCount), level: Number(row.stallLevel) },
    managed: Number(row.managedType) === 1 ? { goalTitle: String(row.goalTitle ?? ""), paused: !!row.paused } : null,
    progress: { done: Number(row.progressDone ?? 0), total: Number(row.progressTotal ?? 0), kind: Number(row.managedType) === 1 ? "criteria" : "plan" },
  }));
  const nextCursor = offset + rows.length < total ? Buffer.from(JSON.stringify({ offset: offset + rows.length, snapshot, filter, asOf })).toString("base64url") : null;
  return { items, nextCursor, total, counts, openByDot, asOf };
}
