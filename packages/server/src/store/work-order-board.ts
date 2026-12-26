// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { WorkOrderStatus } from "@opendots/contracts";
import type { Where } from "@opendots/core";
import type { WorkOrder } from "@opendots/contracts";
import type { Db, SqlValue } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { TABLES } from "./tables.ts";
import { whereSql } from "./where.ts";

export type BoardTab = "all" | "submitted" | "working" | "input_required" | "done";
export interface WorkOrderBoardInput {
  where: Where<WorkOrder>; tab: BoardTab; closed: "1d" | "7d" | "30d" | "all";
  search: string; limit: number; now: string; cursor?: string;
}
export interface WorkOrderBoardRow {
  id: string; title: string; dotId: string; status: WorkOrderStatus; createdAt: string; updatedAt: string;
  deadline: string | null; closedAt: string | null; origin: string; issuerDotId: string | null;
  stall: { count: number; level: number };
  managed: { goalTitle: string; paused: boolean } | null;
  progress: { done: number; total: number; kind: "criteria" | "plan" };
}
export interface WorkOrderBoardPage {
  items: WorkOrderBoardRow[]; nextCursor: string | null; total: number;
  counts: Record<BoardTab, number>; asOf: string;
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
    const result = read(db, input);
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
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS opendots_board_clock (revision INTEGER NOT NULL);
    INSERT INTO opendots_board_clock SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM opendots_board_clock);
    CREATE TEMP TABLE IF NOT EXISTS opendots_board_changes (id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TEMP TRIGGER IF NOT EXISTS opendots_board_insert AFTER INSERT ON main.work_orders BEGIN
      UPDATE opendots_board_clock SET revision = revision + 1;
      INSERT INTO opendots_board_changes VALUES (NEW.work_order_id, (SELECT revision FROM opendots_board_clock))
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS opendots_board_update AFTER UPDATE ON main.work_orders BEGIN
      UPDATE opendots_board_clock SET revision = revision + 1;
      INSERT INTO opendots_board_changes VALUES (NEW.work_order_id, (SELECT revision FROM opendots_board_clock))
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS opendots_board_delete AFTER DELETE ON main.work_orders BEGIN
      DELETE FROM opendots_board_changes WHERE id = OLD.work_order_id;
    END;`);
  const after = db.get<{ schema_version: number }>("PRAGMA temp.schema_version")!.schema_version;
  // Only the above two tables and three triggers are allowed to extend the
  // bot's pinned TEMP schema. Never trust an earlier, unrelated DDL change.
  if (!db.inTransaction && after === before + 5) schemaTransitions.set(db, { before, after });
  instances.set(db, randomUUID());
}
function read(db: Db, input: WorkOrderBoardInput): WorkOrderBoardPage {
  const nonce = instances.get(db)!;
  // TEMP triggers cover this writer. Changes from other connections conservatively
  // invalidate, because their TEMP triggers do not belong to this connection.
  const external = db.get<{ data_version: number }>("PRAGMA data_version")?.data_version ?? 0;
  const filter = createHash("sha256").update(JSON.stringify([input.where, input.tab, input.closed, input.search, input.limit])).digest("hex");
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
  const base = whereSql(TABLES.workOrders, input.where);
  const params: SqlValue[] = [...base.params];
  const clauses = [base.sql ? base.sql.slice(7) : "1", "json_extract(t.payload_json, '$.managed.supersededBy') IS NULL"];
  if (input.closed !== "all") {
    const days = input.closed === "1d" ? 1 : input.closed === "7d" ? 7 : 30;
    clauses.push(`(t.status NOT IN ${done} OR COALESCE(json_extract(t.payload_json, '$.closedAt'), t.updated_at) >= ?)`);
    params.push(new Date(Date.parse(asOf) - days * 86_400_000).toISOString());
  }
  const search = input.search.trim().toLowerCase();
  if (search) {
    const numeric = /^#?[1-9]\d*$/.test(search) && Number.isSafeInteger(Number(search.replace(/^#/, ""))) ? Number(search.replace(/^#/, "")) : null;
    clauses.push("(instr(opendots_board_lower(COALESCE(json_extract(t.payload_json, '$.title'),'')), ?) > 0 OR " +
      "instr(opendots_board_lower(COALESCE(json_extract(t.payload_json, '$.managed.goalTitle'),'')), ?) > 0 OR " +
      "instr(opendots_board_lower(t.work_order_id), ?) > 0" + (numeric !== null ?
        " OR t.work_order_id = (SELECT work_order_id FROM (SELECT work_order_id, row_number() OVER (ORDER BY created_at, work_order_id) AS n FROM work_orders) WHERE n = ?)" : "") + ")");
    params.push(search, search, search); if (numeric !== null) params.push(numeric);
  }
  const from = ` FROM work_orders t WHERE ${clauses.join(" AND ")}`;
  // Include only the filtered task ids and their writer-local revision counters.
  // Updating a different Dot's excluded task cannot invalidate this cursor.
  const version = createHash("sha256").update(JSON.stringify([nonce, external]));
  for (const row of db.all<{ id: string; revision: number }>(
    "SELECT t.work_order_id AS id, COALESCE(b.revision,0) AS revision FROM work_orders t " +
    "LEFT JOIN temp.opendots_board_changes b ON b.id = t.work_order_id WHERE " + clauses.join(" AND ") + " ORDER BY t.work_order_id", ...params))
    version.update(JSON.stringify([row.id, row.revision]));
  const snapshot = version.digest("hex");
  if (priorSnapshot && priorSnapshot !== snapshot)
    throw new HttpError("conflict", "列表已变化，请返回第一页重新核对", { boardReset: true });
  const counts: Record<BoardTab, number> = { all: 0, submitted: 0, working: 0, input_required: 0, done: 0 };
  for (const row of db.all<{ bucket: Exclude<BoardTab, "all">; n: number }>(`SELECT ${bucket} AS bucket, COUNT(*) AS n${from} GROUP BY ${bucket}`, ...params)) {
    if (row.bucket in counts) counts[row.bucket] = Number(row.n);
    counts.all += Number(row.n);
  }
  const total = counts[input.tab];
  const selected = input.tab === "all" ? "" : ` AND ${bucket} = ?`;
  const selectedParams = input.tab === "all" ? params : [...params, input.tab];
  // Match the old column order and deadline priority, adding a stable id tie-break.
  const order = ` ORDER BY CASE ${bucket} WHEN 'submitted' THEN 0 WHEN 'working' THEN 1 WHEN 'input_required' THEN 2 ELSE 3 END,
    CASE WHEN t.status NOT IN ${done} AND json_extract(t.payload_json, '$.deadline') IS NOT NULL THEN 0 ELSE 1 END,
    CASE WHEN t.status NOT IN ${done} THEN json_extract(t.payload_json, '$.deadline') ELSE NULL END ASC,
    CASE WHEN t.status IN ${done} THEN COALESCE(json_extract(t.payload_json, '$.closedAt'), t.updated_at) ELSE t.updated_at END DESC,
    t.work_order_id ASC`;
  const rows = db.all<Record<string, unknown>>(`WITH selected AS (SELECT t.work_order_id AS id${from}${selected}${order} LIMIT ? OFFSET ?)
    SELECT t.work_order_id AS id, json_extract(t.payload_json, '$.title') AS title, t.dot_id AS dotId, t.status,
      t.created_at AS createdAt, t.updated_at AS updatedAt, t.origin, t.issuer_dot_id AS issuerDotId,
      json_extract(t.payload_json, '$.deadline') AS deadline, json_extract(t.payload_json, '$.closedAt') AS closedAt,
      COALESCE(json_extract(t.payload_json, '$.stall.count'),0) AS stallCount, COALESCE(json_extract(t.payload_json, '$.stall.level'),0) AS stallLevel,
      json_type(t.payload_json, '$.managed') AS managedType, json_extract(t.payload_json, '$.managed.goalTitle') AS goalTitle,
      COALESCE(json_extract(t.payload_json, '$.managed.paused'),0) AS paused,
      CASE WHEN json_type(t.payload_json, '$.managed') = 'object' THEN json_array_length(t.payload_json, '$.managed.criteria') ELSE json_array_length(t.payload_json, '$.plan') END AS progressTotal,
      CASE WHEN json_type(t.payload_json, '$.managed') = 'object' THEN
        (SELECT COUNT(*) FROM json_each(t.payload_json, '$.managed.criteria') c WHERE json_extract(c.value, '$.status') = 'passed') ELSE
        (SELECT COUNT(*) FROM json_each(t.payload_json, '$.plan') p WHERE json_extract(p.value, '$.status') IN ('done','skipped')) END AS progressDone
      FROM work_orders t JOIN selected s ON s.id = t.work_order_id${order}`,
    ...selectedParams, input.limit, offset);
  const items: WorkOrderBoardRow[] = rows.map(row => ({
    id: String(row.id), title: String(row.title ?? ""), dotId: String(row.dotId), status: row.status as WorkOrderStatus,
    createdAt: String(row.createdAt), updatedAt: String(row.updatedAt), origin: String(row.origin ?? "user"),
    issuerDotId: row.issuerDotId == null ? null : String(row.issuerDotId), deadline: row.deadline == null ? null : String(row.deadline),
    closedAt: row.closedAt == null ? null : String(row.closedAt), stall: { count: Number(row.stallCount), level: Number(row.stallLevel) },
    managed: row.managedType === "object" ? { goalTitle: String(row.goalTitle ?? ""), paused: !!row.paused } : null,
    progress: { done: Number(row.progressDone ?? 0), total: Number(row.progressTotal ?? 0), kind: row.managedType === "object" ? "criteria" : "plan" },
  }));
  const nextCursor = offset + rows.length < total ? Buffer.from(JSON.stringify({ offset: offset + rows.length, snapshot, filter, asOf })).toString("base64url") : null;
  return { items, nextCursor, total, counts, asOf };
}
