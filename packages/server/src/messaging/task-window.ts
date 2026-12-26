// SPDX-License-Identifier: GPL-3.0-or-later
import type { ReadStore } from "../types.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import type { ListReadEpoch } from "../store/list-validation.ts";
import { shortCode } from "../console/order-summary.ts";

type Cursor = { id: string; at: string };
const visibleKeys = "dot_id IN (SELECT value FROM json_each(?))";
const batch = 32;

// Keep the exact snapshot guard for small selections. For a large selection
// retain only a cursor, the search text and an epoch, never an array of bodies.
export function taskWindow(store: ReadStore, allowed: readonly string[], query: string, start: ListReadEpoch) {
  if (!(store instanceof SqliteStore) || Object.getPrototypeOf(store) !== SqliteStore.prototype) return;
  const scope = JSON.stringify(allowed);
  if (!store.db.get("SELECT 1 FROM work_orders WHERE " + visibleKeys + " LIMIT 1 OFFSET 1024", scope)) return;
  const codeQuery = query && /^[a-f0-9]{1,8}$/i.test(query) ? query.toUpperCase() : "";
  // A shortlist is not authorization. The consumer applies listBinding to
  // each item (including shared-input proofs) before counting it for a page.
  function* batches(cursor?: Cursor) {
    for (;;) {
      const after = cursor ? " AND (updated_at, work_order_id) < (?, ?)" : "";
      const match = query && !codeQuery ? " AND instr(json_extract(payload_json,'$.title'), ?) > 0" : "";
      const rows: (Cursor & { title?: string })[] = db.all(
        "SELECT work_order_id AS id, updated_at AS at" + (codeQuery ? ", json_extract(payload_json,'$.title') AS title" : "") +
        " FROM work_orders WHERE " + visibleKeys + after + match + " ORDER BY updated_at DESC, work_order_id DESC LIMIT ?",
        scope, ...(cursor ? [cursor.at, cursor.id] : []), ...(match ? [query] : []), batch);
      if (!rows.length) return;
      cursor = rows.at(-1)!;
      const keys = rows.filter(k => !codeQuery || k.title?.includes(query) || shortCode(k.id).includes(codeQuery));
      if (keys.length) {
        const stamps = new Map(keys.map(({ id, at }) => [id, { id, at }]));
        const orders = store.find("workOrders", { dotId: [...allowed], "managed.revision": { gte: 1 }, id: [...stamps.keys()] },
          { orderBy: "updatedAt", desc: true });
        yield { orders, stamps };
      }
      if (rows.length < batch) return;
    }
  }
  const db = store.db;
  let independent: boolean | undefined;
  function compatible(now: ListReadEpoch) {
    if (start.owner !== now.owner || start.dataVersion !== now.dataVersion || start.content !== now.content) return false;
    // A proof write may invalidate the visibility of an unseen dependent.
    // Prove *absence* of shared inputs only if a proof actually changed.
    if (now.generation - start.generation === now.scope - start.scope) return true;
    independent ??= !db.get("SELECT 1 FROM work_orders WHERE " + visibleKeys +
      " AND json_array_length(payload_json, '$.managed.inputs') > 0 LIMIT 1", scope);
    return independent;
  }
  return { batches, compatible };
}
