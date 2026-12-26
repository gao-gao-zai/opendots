// SPDX-License-Identifier: GPL-3.0-or-later
import type { Db } from "../db/database.ts";
import { orderSourceLabel } from "./order-summary.ts";

// These are fresh probes of already-authorized rows, not an authorization cache.
// Keep only identifiers and display sources; load existing history through the
// normal business functions only when a matching row actually exists.
const CHUNK = 256;
export function listSummary(db: Db, authorizedIds: readonly string[]) {
  const turns = new Set<string>();
  const costs = new Set<string>();
  const sources = new Map<string, { label: string; device: string }>();
  const channels = new Map<string, string>();
  for (let offset = 0; offset < authorizedIds.length; offset += CHUNK) {
    const ids = JSON.stringify(authorizedIds.slice(offset, offset + CHUNK));
    const audit = db.all<{ id: string; label: string; device: string }>(
      "SELECT ids.value AS id, a.label, a.device FROM json_each(?) ids JOIN console_audit a ON a.seq = " +
      "(SELECT seq FROM console_audit WHERE operation='create' AND target=ids.value AND outcome='accepted' ORDER BY seq DESC LIMIT 1)", ids);
    for (const { id, label, device } of audit) sources.set(id, { label, device });
    for (const { id, channel } of db.all<{ id: string; channel: string }>(
      "SELECT work_order_id AS id, channel FROM remote_order_sources WHERE work_order_id IN (SELECT value FROM json_each(?))", ids))
      channels.set(id, channel);
    for (const { id } of db.all<{ id: string }>(
      "SELECT ids.value AS id FROM json_each(?) ids WHERE EXISTS (SELECT 1 FROM agent_turns WHERE work_order_id=ids.value)", ids)) {
      turns.add(id);
      costs.add(id);
    }
    for (const { id } of db.all<{ id: string }>(
      "SELECT ids.value AS id FROM json_each(?) ids WHERE EXISTS (SELECT 1 FROM info_tasks WHERE work_order_id=ids.value)", ids))
      costs.add(id);
    for (const { id } of db.all<{ id: string }>(
      "SELECT ids.value AS id FROM json_each(?) ids WHERE EXISTS " +
      "(SELECT 1 FROM requests WHERE json_extract(payload_json, '$.autoReview.workOrderId')=ids.value " +
      "AND json_extract(payload_json, '$.autoReview.startedAt') IS NOT NULL)", ids))
      costs.add(id);
  }
  return {
    hasTurns: (id: string) => turns.has(id),
    hasCost: (id: string) => costs.has(id),
    // Redact the label at the caller, exactly as for the original per-row read.
    source: (id: string) => sources.get(id),
    channel: (id: string) => orderSourceLabel(channels.get(id)),
  };
}
