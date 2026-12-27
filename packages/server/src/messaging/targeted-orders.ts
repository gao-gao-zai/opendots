// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReadStore } from "../types.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { shortCode } from "../console/order-summary.ts";
import { listReadEpoch, type ListReadEpoch } from "../store/list-validation.ts";

// At most one bounded ID-only index per live store. Keep every collision. A
// lookup never caches a permission decision or any part of a task's content.
type Index = { epoch: ListReadEpoch; scope: string; ids: Map<string, string[]> };
const indexes = new WeakMap<SqliteStore, Index>();
function fresh(before: ListReadEpoch, epoch?: ListReadEpoch) {
  return epoch && before.owner === epoch.owner && before.addresses === epoch.addresses &&
    before.dataVersion === epoch.dataVersion;
}
function matchingIds(store: SqliteStore, allow: string[], address: string, epoch: ListReadEpoch) {
  const scope = JSON.stringify(allow);
  const previous = indexes.get(store);
  if (previous && previous.scope === scope && fresh(previous.epoch, epoch))
    return previous.ids.get(address) ?? [];
  indexes.delete(store);
  const keys = store.db.all<{ id: string }>(
    "SELECT work_order_id AS id FROM work_orders WHERE dot_id IN (SELECT value FROM json_each(?))", scope);
  if (keys.length > 32768 || keys.some(k => k.id.length > 256))
    return keys.filter(k => shortCode(k.id) === address).map(k => k.id);
  const index: Index = { epoch, scope, ids: new Map() };
  for (const key of keys) {
    const code = shortCode(key.id);
    const matches = index.ids.get(code);
    if (matches) matches.push(key.id);
    else index.ids.set(code, [key.id]);
  }
  indexes.set(store, index);
  return index.ids.get(address) ?? [];
}

// The short code is neither unique nor a capability. Only reduce the set
// of candidates; the caller verifies the binding, scope and quoted revision.
export function targetedOrders(store: ReadStore, allow: string[], address: string, allowCode: boolean) {
  if (!(store instanceof SqliteStore) || Object.getPrototypeOf(store) !== SqliteStore.prototype) return [];
  const id = [address];
  if (allowCode && /^[a-f0-9]{8}$/i.test(address)) {
    const code = address.toUpperCase();
    const epoch = listReadEpoch(store, store.db);
    if (epoch) {
      for (const key of matchingIds(store, allow, code, epoch)) id.push(key);
      const rows = store.find("workOrders", { id, dotId: allow, "managed.revision": { gte: 1 } });
      if (fresh(epoch, listReadEpoch(store, store.db))) return rows;
    }
    // An external commit may introduce a collision between the key scan
    // and the row lookup. Re-resolve both forms in a single snapshot.
    indexes.delete(store);
    return store.find("workOrders", { dotId: allow, "managed.revision": { gte: 1 } })
      .filter(row => row.id === address || shortCode(row.id) === code);
  }
  return store.find("workOrders", { id, dotId: allow, "managed.revision": { gte: 1 } });
}
