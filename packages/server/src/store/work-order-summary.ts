// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { z } from "zod";
import { WORK_ORDER_TERMINAL, type WorkOrder } from "@opendots/contracts";
import type { Where } from "@opendots/core";
import type { Db, SqlValue } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import { TABLES } from "./tables.ts";
import { whereSql } from "./where.ts";

export type SummaryPurpose = "composer" | "inbox" | "config";
export interface SummaryInput {
  where: Where<WorkOrder>;
  purpose: SummaryPurpose;
  owner?: string;
  goalId?: string;
  q: string;
  limit: number;
  cursor?: string;
}
export interface WorkOrderSummary {
  id: string;
  title: string;
  dotId: string;
  status: WorkOrder["status"];
  updatedAt: string;
  managed: { goalId: string; goalTitle: string; revision: number };
  inboxGroup: string | null;
}
export interface SummaryPage {
  items: WorkOrderSummary[];
  total: number;
  nextCursor: string | null;
}

const cursorSchema = z.strictObject({
  filter: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().max(100),
  id: z.string().min(1).max(200),
});
const created = "t.created_at";

function pageCursor(input: SummaryInput) {
  const filter = createHash("sha256").update(JSON.stringify([
    input.where, input.purpose, input.owner, input.goalId, input.q, input.limit,
  ])).digest("hex");
  let anchor: z.infer<typeof cursorSchema> | undefined;
  if (input.cursor) {
    try {
      anchor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
    } catch {
      throw new HttpError("bad_request", "分页编号无效，请返回第一页");
    }
    if (anchor.filter !== filter)
      throw new HttpError("conflict", "筛选条件已变化，请返回第一页", { summaryReset: true });
  }
  return {
    anchor,
    next: (createdAt: string, id: string) =>
      Buffer.from(JSON.stringify({ filter, createdAt, id })).toString("base64url"),
  };
}

/** Scalar pages follow immutable keys. Frequent progress or heartbeat writes cannot reset a cursor. */
export function readWorkOrderSummary(db: Db, input: SummaryInput): SummaryPage {
  const started = !db.inTransaction;
  if (started) db.exec("BEGIN");
  try {
    const cursor = pageCursor(input);
    const base = whereSql(TABLES.workOrders, input.where);
    const clauses = [base.sql ? base.sql.slice(7) : "1"];
    const params: SqlValue[] = [...base.params];
    if (input.owner) {
      clauses.push(`(t.dot_id = ? OR t.coordinator_id = ?)`);
      params.push(input.owner, input.owner);
    }
    if (input.goalId) {
      clauses.push(`t.goal_id = ?`);
      params.push(input.goalId);
    }
    if (input.q) {
      // Short codes are derived from the complete authorized scalar projection,
      // not the visible page. Retain every collision and never load order bodies.
      const codeIds = /^[a-f0-9]{8}$/i.test(input.q) ? db.all<{ id: string }>(
        "SELECT t.work_order_id AS id FROM current_order_summaries t WHERE " + clauses.join(" AND "), ...params)
        .filter(row => createHash("sha256").update(JSON.stringify(row.id)).digest("hex").slice(0, 8).toLowerCase() === input.q.toLowerCase())
        .map(row => row.id) : null;
      clauses.push(`(instr(opendots_summary_lower(COALESCE(t.title, '')), ?) > 0 OR
        instr(opendots_summary_lower(COALESCE(t.goal_title, '')), ?) > 0 OR
        instr(opendots_summary_lower(t.work_order_id), ?) > 0${codeIds ? ' OR t.work_order_id IN (SELECT value FROM json_each(?))' : ''})`);
      params.push(input.q.toLowerCase(), input.q.toLowerCase(), input.q.toLowerCase());
      if (codeIds) params.push(JSON.stringify(codeIds));
    }
    if (input.purpose === "inbox") clauses.push("t.inbox_group IS NOT NULL");
    if (input.purpose === "config") clauses.push("t.config_candidate = 1");
    const from = ` FROM current_order_summaries t WHERE ${clauses.join(" AND ")}`;
    const total = Number(db.get<{ n: number }>("SELECT count(*) AS n" + from, ...params)?.n ?? 0);
    // Counts describe the current read snapshot. New or newly matching rows before
    // the anchor appear on the first page, rather than moving existing rows around.
    const after = cursor.anchor ? ` AND (${created} < ? OR (${created} = ? AND t.work_order_id > ?))` : "";
    const afterParams = cursor.anchor ? [cursor.anchor.createdAt, cursor.anchor.createdAt, cursor.anchor.id] : [];
    const rows = db.all<Record<string, unknown>>(`SELECT t.work_order_id AS id, t.dot_id AS dotId,
      t.status, t.updated_at AS updatedAt, ${created} AS anchorCreatedAt,
      t.title AS title, t.goal_id AS goalId,
      t.goal_title AS goalTitle, t.revision AS revision,
      ${input.purpose === "inbox" ? "t.inbox_group" : "NULL"} AS inboxGroup` + from + after +
      ` ORDER BY ${created} DESC, t.work_order_id ASC LIMIT ?`, ...params, ...afterParams, input.limit + 1);
    const selected = rows.slice(0, input.limit);
    const items = selected.map(row => ({
      id: String(row.id), title: String(row.title ?? ""), dotId: String(row.dotId),
      status: row.status as WorkOrder["status"], updatedAt: String(row.updatedAt),
      managed: { goalId: String(row.goalId), goalTitle: String(row.goalTitle ?? ""), revision: Number(row.revision) },
      inboxGroup: row.inboxGroup == null ? null : String(row.inboxGroup),
    }));
    const last = selected.at(-1);
    const nextCursor = rows.length > input.limit && last
      ? cursor.next(String(last.anchorCreatedAt), String(last.id)) : null;
    if (started) db.exec("COMMIT");
    return { items, total, nextCursor };
  } catch (error) {
    if (started && db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Full bodies are confined to one current goal. Reject oversized or corrupt projections. */
export function readGoalWorkOrders(db: Db, goalId: string): WorkOrder[] {
  const rows = db.all<Record<string, unknown>>(`SELECT t.work_order_id, t.payload_json FROM work_orders t
    WHERE json_extract(t.payload_json, '$.managed.goalId') = ?
      AND json_extract(t.payload_json, '$.managed.supersededBy') IS NULL
    ORDER BY t.work_order_id LIMIT 17`, goalId);
  if (rows.length > 16) throw new HttpError("invalid_state", "目标成员超过16项，请先核对目标");
  return rows.map(row => {
    const order = TABLES.workOrders.fromRow(row) as WorkOrder;
    if (order.id !== row.work_order_id) throw new HttpError("invalid_state", "任务编号与正文不一致");
    return order;
  });
}

/** In-memory test hosts already hold entities; production SQLite never uses this adapter. */
export function memorySummary(orders: WorkOrder[], input: SummaryInput): SummaryPage {
  let items = orders.filter(w => w.managed && !w.managed.supersededBy &&
    (!input.owner || w.dotId === input.owner || w.managed.coordination?.coordinatorId === input.owner) &&
    (!input.goalId || w.managed.goalId === input.goalId));
  const group = (w: WorkOrder) => {
    const m = w.managed!;
    if (m.recovery && !m.recovery.confirmedAt) return "执行结果待核实";
    if (w.status !== "canceled" && (m.blockedBy || m.changedHead ||
        (!WORK_ORDER_TERMINAL.includes(w.status) && w.plan.some(s => s.managed && s.status === "blocked")) ||
        m.criteria.some(c => c.status === "failed" || c.evidenceClearedAt || c.evidenceExpiredAt))) return "受阻任务";
    if (WORK_ORDER_TERMINAL.includes(w.status)) return "最近交付结果";
    return !m.accepted && !m.paused && !m.agentId && w.status === "working" ? "待接单" : null;
  };
  if (input.q) items = items.filter(w => [w.id, w.title, w.managed!.goalTitle]
    .some(value => value.toLowerCase().includes(input.q.toLowerCase())) ||
    /^[a-f0-9]{8}$/i.test(input.q) && createHash("sha256").update(JSON.stringify(w.id)).digest("hex").slice(0, 8).toLowerCase() === input.q.toLowerCase());
  if (input.purpose === "inbox") items = items.filter(w => group(w));
  if (input.purpose === "config") items = items.filter(w => !WORK_ORDER_TERMINAL.includes(w.status) &&
    !w.managed!.paused && !w.managed!.blockedBy && !w.managed!.originPermits?.length);
  // Match SQLite BINARY ordering rather than locale-specific browser collation.
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  items.sort((a, b) => compare(b.createdAt ?? "", a.createdAt ?? "") || compare(a.id, b.id));
  const total = items.length;
  const cursor = pageCursor(input);
  const anchor = cursor.anchor;
  if (anchor) items = items.filter(w => (w.createdAt ?? "") < anchor.createdAt ||
    ((w.createdAt ?? "") === anchor.createdAt && w.id > anchor.id));
  const selected = items.slice(0, input.limit);
  const last = selected.at(-1);
  return {
    total,
    nextCursor: items.length > input.limit && last ? cursor.next(last.createdAt ?? "", last.id) : null,
    items: selected.map(w => ({
      id: w.id, title: w.title, dotId: w.dotId, status: w.status, updatedAt: w.updatedAt,
      managed: { goalId: w.managed!.goalId, goalTitle: w.managed!.goalTitle, revision: w.managed!.revision },
      inboxGroup: input.purpose === "inbox" ? group(w) : null,
    })),
  };
}
