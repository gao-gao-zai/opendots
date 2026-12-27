// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import { WORK_ORDER_TERMINAL, type WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { listScope, listView, type Target } from "./resources.ts";
import { orderSourceLabel, shortCode } from "./order-summary.ts";

export const WindowRequest = z.strictObject({
  thread: z.strictObject({ id: z.string().max(256), target: z.string().max(256), revision: z.int().positive() }).optional(),
  offset: z.int().nonnegative().max(10_000_000),
  query: z.string().trim().max(256),
  filter: z.enum(["all", "active", "paused", "check"]),
});
export type WindowRequest = z.infer<typeof WindowRequest>;
export const PAGE_SIZE = 40;

export type OrderBatch = { visible: { w: WorkOrder; t: Target }[]; view: ReturnType<typeof listView>; settled?: string[] };

type Window = { page: WindowRequest; labels: Map<string, string>; redact: (text: string) => string; groupRecovery?: boolean };

// Only exclude impossible matches. Never use the index to authorize a row or
// infer uniqueness. Keep all revisions, including superseded roots.
function candidates(store: SqliteStore, targets: Target[], dots: string[], { page, labels, redact }: Window) {
  const ids = JSON.stringify(dots);
  if (!page.query && page.filter === "all") {
    return store.db.all<{ id: string }>(
      "SELECT work_order_id AS id FROM work_orders WHERE dot_id IN (SELECT value FROM json_each(?)) " +
      "ORDER BY updated_at DESC, work_order_id DESC", ids);
  }
  const open = page.filter === "active" || page.filter === "paused";
  const where = " FROM all_order_summaries o WHERE o.dot_id IN (SELECT value FROM json_each(?)) AND o.managed=1" +
    (open ? " AND o.status NOT IN (SELECT value FROM json_each(?))" : "") +
    (page.filter === "paused" ? " AND o.paused<>0" : "") +
    " ORDER BY o.updated_at DESC, o.work_order_id DESC";
  const params = open ? [ids, JSON.stringify(WORK_ORDER_TERMINAL)] : [ids];
  if (!page.query) return store.db.all<{ id: string }>("SELECT o.work_order_id AS id" + where, ...params);

  // Do not fetch device labels before the live scope check. Rows with a
  // custom source go through the regular path. Other rows use the same
  // redacted text, including spaces between fields, as the final predicate.
  const rows = store.db.all<{ id: string; dot: string; title: string | null; channel: string | null; custom: number }>(
    "SELECT o.work_order_id AS id, o.dot_id AS dot, o.title," +
    " (SELECT channel FROM remote_order_sources WHERE work_order_id=o.work_order_id) AS channel," +
    " EXISTS (SELECT 1 FROM console_audit WHERE operation='create' AND outcome='accepted' AND target=o.work_order_id) AS custom" +
    where, ...params);
  const byDot = new Map<string, string[]>();
  for (const t of targets) {
    const group = byDot.get(t.dotId) ?? [];
    group.push(labels.get(t.id)!);
    byDot.set(t.dotId, group);
  }
  const query = page.query.toLowerCase();
  return rows.filter(row => {
    if (row.custom || row.title === null) return true;
    const prefix = [shortCode(row.id), row.id, redact(row.title), orderSourceLabel(row.channel ?? undefined)].join(" ");
    return byDot.get(row.dot)!.some(label => (prefix + " " + label).toLowerCase().includes(query));
  });
}

// A sparse recovery scan often visits every row. Check siblings together so
// shared proofs are read once per synchronous batch. Release IDs only through
// the contiguous prefix already examined in the original display order.
function* recoveryGroups(store: SqliteStore, dots: string[]) {
  const rows = store.db.all<{ id: string; goal: string | null }>(
    "SELECT work_order_id AS id, goal_id AS goal FROM all_order_summaries " +
    "WHERE managed=1 AND dot_id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC, work_order_id DESC",
    JSON.stringify(dots));
  const groups = new Map<string, string[]>();
  for (const { id, goal } of rows) {
    const key = goal ?? id;
    const group = groups.get(key) ?? [];
    group.push(id);
    groups.set(key, group);
  }
  const grouped = [...groups.values()].flat();
  const visited = new Set<string>();
  let next = 0;
  for (let i = 0; i < grouped.length; i += 32) {
    const ids = grouped.slice(i, i + 32);
    for (const id of ids) visited.add(id);
    const settled: string[] = [];
    while (next < rows.length && visited.delete(rows[next]!.id)) settled.push(rows[next++]!.id);
    yield { ids, settled };
  }
}

// Limit AFTER checking the live device scope and every upstream binding.
// The caller must consume each batch synchronously.
export function* orderBatches(store: ReadStore, targets: Target[], window?: Window, selected?: string[]): Generator<OrderBatch> {
  const dotId = [...new Set(targets.map(t => t.dotId))];
  if (!dotId.length) return;
  function batch(ids?: string[]) {
    const rows = store.find("workOrders", { dotId, "managed.revision": { gte: 1 }, ...(ids && { id: ids }) },
      { orderBy: "updatedAt", desc: true });
    const view = listView(store, rows);
    const match = listScope(view, targets);
    const visible = rows.flatMap(w => {
      const t = w.managed && match(w);
      return t ? [{ w, t }] : [];
    });
    return { visible, view };
  }
  if (selected) {
    if (selected.length) yield batch(selected);
    return;
  }
  if (!window || !(store instanceof SqliteStore)) {
    yield batch();
    return;
  }
  if (window.groupRecovery && window.page.filter === "check" && !window.page.query) {
    for (const { ids, settled } of recoveryGroups(store, dotId)) yield { ...batch(ids), settled };
    return;
  }
  const keys = candidates(store, targets, dotId, window);
  const size = scanInSlices(window.page) ? 24 : 96;
  for (let i = 0; i < keys.length; i += size) yield batch(keys.slice(i, i + size).map(r => r.id));
}

export function scanInSlices(page: WindowRequest) {
  return !!page.query || page.filter !== "all" || page.offset >= PAGE_SIZE * 2;
}

type Summary = { id: string; code: string; title: string; source: string;
  closed: boolean; paused: boolean; needsCheck: boolean; costPending: boolean };

export function matchesWindow(request: WindowRequest, row: Summary, target: Target, label: string): boolean {
  const { filter, query } = request;
  if (filter === "active" && row.closed || filter === "paused" && (!row.paused || row.closed) ||
    filter === "check" && !(row.needsCheck || row.costPending || !target.ready)) return false;
  // Search exactly the text transmitted to this device, never the raw payload.
  return !query || [row.code, row.id, row.title, row.source, label].join(" ").toLowerCase().includes(query.toLowerCase());
}
