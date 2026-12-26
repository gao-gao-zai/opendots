// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReadStore } from "../types.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { shortCode } from "../console/order-summary.ts";

// The short code is neither unique nor a capability. Only reduce the set
// of candidates; the caller verifies the binding, scope and quoted revision.
export function targetedOrders(store: ReadStore, allow: string[], address: string, allowCode: boolean) {
  if (!(store instanceof SqliteStore) || Object.getPrototypeOf(store) !== SqliteStore.prototype) return [];
  const id = [address];
  if (allowCode && /^[a-f0-9]{8}$/i.test(address)) {
    const keys = store.db.all<{ id: string }>(
      "SELECT work_order_id AS id FROM work_orders WHERE dot_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(allow));
    for (const key of keys) if (shortCode(key.id) === address.toUpperCase()) id.push(key.id);
  }
  return store.find("workOrders", { id, dotId: allow, "managed.revision": { gte: 1 } });
}
