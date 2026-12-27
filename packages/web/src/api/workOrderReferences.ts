// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkOrderIndexEntry } from "./keys.ts";
export interface WorkOrderReference { id: string; title: string; number?: number }
export const workOrderReferencesKey = (ids: readonly string[]) => ["workOrders", { ids: [...new Set(ids)].sort() }, "references"] as const;
export function cachedReferences(index: readonly WorkOrderIndexEntry[], ids: readonly string[]): { items: WorkOrderReference[] } {
  const wanted = new Set(ids);
  return { items: [...index].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .flatMap((row, index) => wanted.has(row.id) ? [{ id: row.id, title: row.title, number: index + 1 }] : []) };
}
