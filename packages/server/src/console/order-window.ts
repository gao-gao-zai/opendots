// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";
import type { WorkOrder } from "@opendots/contracts";
import type { ReadStore } from "../types.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { listScope, listView, type Target } from "./resources.ts";

export const WindowRequest = z.strictObject({
  thread: z.strictObject({ id: z.string().max(256), target: z.string().max(256), revision: z.int().positive() }).optional(),
  offset: z.int().nonnegative().max(10_000_000),
  query: z.string().trim().max(256),
  filter: z.enum(["all", "active", "paused", "check"]),
});
export type WindowRequest = z.infer<typeof WindowRequest>;
export const PAGE_SIZE = 40;

export type OrderBatch = { visible: { w: WorkOrder; t: Target }[]; view: ReturnType<typeof listView> };

// Only keys are read ahead. Limit AFTER checking the live device scope and
// every upstream binding. The caller must consume each batch synchronously.
export function* orderBatches(store: ReadStore, targets: Target[], paged: boolean) {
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
  if (!paged || !(store instanceof SqliteStore)) {
    yield batch();
    return;
  }
  const keys = store.db.all<{ id: string }>(
    "SELECT work_order_id AS id FROM work_orders WHERE dot_id IN (SELECT value FROM json_each(?)) " +
    "ORDER BY updated_at DESC, work_order_id DESC", JSON.stringify(dotId));
  for (let i = 0; i < keys.length; i += 96) yield batch(keys.slice(i, i + 96).map(r => r.id));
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
