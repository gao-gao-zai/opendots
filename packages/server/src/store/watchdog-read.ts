// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkOrderCostParts } from "@opendots/core";
import type { Db } from "../db/database.ts";
import type { WatchdogAgent, WatchdogOrder, WatchdogPage, WatchdogPageOptions, WatchdogRequest } from "../watchdog/view.ts";

const open = "status NOT IN ('completed','partially_completed','failed','canceled','rejected')";

/** Not-yet-due requests are excluded using the existing (status, created_at)
 * index. Approval bodies and audit ledgers never cross into JS; questions only
 * extract the blocking flag for candidates old enough for either timeout.
 */
export function readWatchdogPendingRequests(db: Db, kind: "agent_approval" | "agent_question", createdThrough: string): WatchdogRequest[] {
  return db.all<{ id: string; createdAt: string; isBlocking: number }>(
    "SELECT request_id AS id, created_at AS createdAt, " +
    (kind === "agent_question" ? "COALESCE(json_extract(payload_json,'$.isBlocking'),0)" : "0") +
    " AS isBlocking FROM requests INDEXED BY requests_pending WHERE status='pending' AND created_at<=? AND kind=? ORDER BY request_id",
    createdThrough, kind).map(row => ({ id: row.id, createdAt: row.createdAt, isBlocking: !!row.isBlocking }));
}

export function readWatchdogWorkOrderLastId(db: Db): string | null {
  return db.get<{ id: string }>(`SELECT work_order_id AS id FROM all_order_summaries WHERE ${open} ORDER BY work_order_id DESC LIMIT 1`)?.id ?? null;
}

export function readWatchdogWorkOrders(db: Db, options: { afterId?: string; throughId?: string; limit?: number } = {}): WatchdogOrder[] {
  const rows = db.all<Record<string, unknown>>(`SELECT work_order_id AS id, body_id, status, origin,
    deadline, deadline_warned, unaccepted_warned, created_at, updated_at, budget_usd, budget_warned, budget_reached
    FROM all_order_summaries WHERE ${open}` + (options.afterId === undefined ? "" : " AND work_order_id > ?") +
    (options.throughId === undefined ? "" : " AND work_order_id <= ?") +
    " ORDER BY work_order_id" + (options.limit === undefined ? "" : " LIMIT ?"),
    ...(options.afterId === undefined ? [] : [options.afterId]),
    ...(options.throughId === undefined ? [] : [options.throughId]),
    ...(options.limit === undefined ? [] : [Math.max(1, Math.floor(options.limit))]));
  return rows.map(row => {
    if (row.body_id !== row.id) throw new Error("任务单投影主键与正文不一致");
    return {
      id: String(row.id), status: row.status as WatchdogOrder["status"], origin: row.origin as WatchdogOrder["origin"],
      deadline: row.deadline == null ? null : String(row.deadline), deadlineWarned: !!row.deadline_warned,
      unacceptedWarned: !!row.unaccepted_warned, createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      budget: { costUsd: row.budget_usd == null ? null : Number(row.budget_usd), warned: !!row.budget_warned, reached: !!row.budget_reached },
    };
  });
}

/** Three covering-index reads, no body parsing, per-order SQL calls or cross-tick cache.
 * TOTAL and the index traversal match StateView.sum on this same schema. The
 * sources remain separate so core still adds agents + info + review in its order.
 */
export function readWatchdogWorkOrderCosts(db: Db, ids: readonly string[]): Map<string, WorkOrderCostParts> {
  const parts = new Map<string, WorkOrderCostParts>();
  for (const id of ids) parts.set(id, { agents: 0, info: 0, review: 0, total: 0 });
  if (!ids.length) return parts;
  const keys = JSON.stringify([...parts.keys()]);
  const queries = [
    ["agents", "SELECT work_order_id AS id, TOTAL(cost_usd) AS spent FROM agent_turns INDEXED BY agent_turns_by_work_order " +
      "WHERE work_order_id IN (SELECT value FROM json_each(?)) GROUP BY work_order_id"],
    ["info", "SELECT work_order_id AS id, TOTAL(cost_usd) AS spent FROM info_tasks INDEXED BY info_tasks_by_work_order " +
      "WHERE work_order_id IS NOT NULL AND work_order_id IN (SELECT value FROM json_each(?)) GROUP BY work_order_id"],
    ["review", "SELECT json_extract(payload_json,'$.autoReview.workOrderId') AS id, " +
      "TOTAL(json_extract(payload_json,'$.autoReview.usage.costUsd')) AS spent FROM requests INDEXED BY requests_review_by_work_order " +
      "WHERE json_extract(payload_json,'$.autoReview.workOrderId') IN (SELECT value FROM json_each(?)) " +
      "AND json_extract(payload_json,'$.autoReview.startedAt') IS NOT NULL GROUP BY json_extract(payload_json,'$.autoReview.workOrderId')"],
  ] as const;
  for (const [source, sql] of queries) {
    for (const row of db.all<{ id: string; spent: number }>(sql, keys)) {
      const value = parts.get(row.id);
      if (value) value[source] = Number(row.spent);
    }
  }
  for (const value of parts.values()) value.total = value.agents + value.info + value.review;
  return parts;
}

/** No migration: materialize a key-only primary-key window BEFORE filtering,
 * joining or extracting JSON. LIMIT after a candidate sort would remain unbounded. */
function physicalPage(table: "agents" | "requests", key: string, options: WatchdogPageOptions) {
  return { sql: `WITH page AS MATERIALIZED (SELECT ${key} FROM ${table} WHERE ${key}<=?` +
      (options.afterId === undefined ? "" : ` AND ${key}>?`) + ` ORDER BY ${key} LIMIT ?) `,
    params: [options.throughId, ...(options.afterId === undefined ? [] : [options.afterId]), Math.max(1, Math.min(128, Math.floor(options.limit)))] };
}
export function readWatchdogScanLastId(db: Db, collection: "agents" | "requests"): string | null {
  const key = collection === "agents" ? "agent_id" : "request_id";
  return db.get<{ id: string }>(`SELECT ${key} AS id FROM ${collection} ORDER BY ${key} DESC LIMIT 1`)?.id ?? null;
}
function pageResult<T>(rows: ({ cursor: string; id: string | null } & Record<string, unknown>)[], options: WatchdogPageOptions,
  map: (row: Record<string, unknown>) => T): WatchdogPage<T> {
  return { items: rows.filter(row => row.id !== null).map(row => map(row)), afterId: rows.at(-1)?.cursor,
    done: rows.length < Math.max(1, Math.min(128, Math.floor(options.limit))) || rows.at(-1)?.cursor === options.throughId };
}
export function readWatchdogRequestPage(db: Db, kind: "agent_approval" | "agent_question", createdThrough: string,
  options: WatchdogPageOptions): WatchdogPage<WatchdogRequest> {
  let page = physicalPage("requests", "request_id", options);
  // A long history usually has very few overdue requests. Probe one bounded
  // index range before walking the entire primary key space. Do not filter by
  // kind or high watermark until after LIMIT: either can exclude a large prefix.
  if (options.afterId === undefined) {
    const limit = Math.max(1, Math.min(128, Math.floor(options.limit)));
    const due = db.all<{ id: string }>(
      "SELECT request_id AS id FROM requests INDEXED BY requests_pending WHERE status='pending' AND created_at<=? LIMIT ?",
      createdThrough, limit);
    if (!due.length) return { items: [], afterId: undefined, done: true };
    // A full probe is inconclusive. Keep the normal paginated path, including
    // its yield points and the recheck of later pages after concurrent edits.
    if (due.length < limit) page = {
      sql: "WITH page AS MATERIALIZED (SELECT value AS request_id FROM json_each(?) WHERE value<=?) ",
      params: [JSON.stringify(due.map(row => row.id)), options.throughId],
    };
  }
  const rows = db.all<{ cursor: string; id: string | null; createdAt: string; isBlocking: number }>(page.sql +
    "SELECT p.request_id AS cursor, r.request_id AS id, r.created_at AS createdAt, " +
    (kind === "agent_question" ? "COALESCE(json_extract(r.payload_json,'$.isBlocking'),0)" : "0") +
    " AS isBlocking FROM page p LEFT JOIN requests r ON r.request_id=p.request_id AND r.status='pending' AND r.kind=? AND r.created_at<=? ORDER BY p.request_id",
    ...page.params, kind, createdThrough);
  return pageResult(rows, options, row => ({ id: String(row.id), createdAt: String(row.createdAt), isBlocking: !!row.isBlocking }));
}
export function readWatchdogAgentPage(db: Db, statuses: readonly WatchdogAgent["status"][], options: WatchdogPageOptions,
  dotId?: string): WatchdogPage<WatchdogAgent> {
  const page = physicalPage("agents", "agent_id", options);
  const rows = db.all<{ cursor: string; id: string | null } & Record<string, unknown>>(page.sql +
    `SELECT p.agent_id AS cursor, a.agent_id AS id, a.status, a.dot_id AS dotId, a.updated_at AS updatedAt,
      json_extract(a.payload_json,'$.version') AS version,
      json_extract(a.payload_json,'$.lastActivityAt') AS lastActivityAt,
      json_extract(a.payload_json,'$.stopping') AS stopping,
      json_extract(a.payload_json,'$.finishing') AS finishing,
      json_extract(a.payload_json,'$.sessionLoaded') AS sessionLoaded,
      json_extract(a.payload_json,'$.idleSince') AS idleSince,
      COALESCE(NULLIF(json_extract(a.payload_json,'$.runningSince'),''), t.started_at, a.updated_at) AS runningSince,
      (COALESCE(o.managed,0) OR COALESCE(json_extract(w.payload_json,'$.managedRevision'),0)<>0) AS patrolManaged
    FROM page p LEFT JOIN agents a ON a.agent_id=p.agent_id AND a.status IN (SELECT value FROM json_each(?))` +
    (dotId === undefined ? "" : " AND a.dot_id=?") +
    ` LEFT JOIN agent_turns t ON t.turn_id=json_extract(a.payload_json,'$.currentTurnId')
      LEFT JOIN all_order_summaries o ON o.work_order_id=a.work_order_id
      LEFT JOIN workflows w ON w.workflow_id=json_extract(a.payload_json,'$.workflowId') ORDER BY p.agent_id`,
    ...page.params, JSON.stringify(statuses), ...(dotId === undefined ? [] : [dotId]));
  return pageResult(rows, options, row => ({ id: String(row.id), status: row.status as WatchdogAgent["status"],
    dotId: row.dotId as string, version: Number(row.version), updatedAt: String(row.updatedAt),
    lastActivityAt: row.lastActivityAt as string | null,
    stopping: row.stopping == null ? null : JSON.parse(String(row.stopping)) as WatchdogAgent["stopping"],
    finishing: row.finishing == null ? null : JSON.parse(String(row.finishing)) as WatchdogAgent["finishing"],
    sessionLoaded: !!row.sessionLoaded, idleSince: row.idleSince as string | null,
    runningSince: String(row.runningSince), patrolManaged: !!row.patrolManaged }));
}
