// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkOrderCostParts } from "@opendots/core";
import type { Db } from "../db/database.ts";
import type { WatchdogOrder, WatchdogRequest } from "../watchdog/view.ts";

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
