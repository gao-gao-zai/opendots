// SPDX-License-Identifier: GPL-3.0-or-later
import type { Db } from "../db/database.ts";
import type { ManagedProcess, WorkOrder, AgentTurn } from "@opendots/contracts";
import { readWatchdogWorkOrderCosts } from "../store/watchdog-read.ts";
import type { ReadStore } from "../types.ts";
import { executionState, orderSourceLabel } from "./order-summary.ts";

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

// Only hydrate the current authorized batch. A row may refer to a missing or
// unrelated Agent. Resolve ownership before loading processes, and keep orphan
// turns in accounting. No state here survives a snapshot or authorizes a write.
export function listExecution(db: Db, store: ReadStore, visible: readonly { w: WorkOrder; t: { machine: string } }[],
  summary?: ReturnType<typeof listSummary>) {
  const rows = new Map<string, ReturnType<typeof executionState> & { spent: number }>();
  for (let from = 0; from < visible.length; from += CHUNK) {
    const batch = visible.slice(from, from + CHUNK);
    const ids = batch.map(({ w }) => w.id);
    // During a recovery scan only unresolvedCost and execution facts affect
    // inclusion. Read every authorized turn (including orphans) once. Defer
    // accounting, audit labels and source hydration to the final fresh page.
    const costs = summary && readWatchdogWorkOrderCosts(db, ids.filter(summary.hasCost));
    const orders = summary ? ids.filter(summary.hasTurns) : ids;
    const turns = new Map<string, AgentTurn[]>();
    if (orders.length) for (const turn of store.find("agentTurns", { workOrderId: orders })) {
      if (turn.workOrderId) add(turns, turn.workOrderId, turn);
    }
    const selected = batch.flatMap(({ w }) => w.managed?.agentId ? [w.managed.agentId] : []);
    const agents = new Map((selected.length ? store.find("agents", { id: selected }) : []).map(a => [a.id, a]));
    const active = batch.flatMap(({ w }) => {
      const a = w.managed?.agentId && agents.get(w.managed.agentId);
      return a && a.workOrderId === w.id && a.dotId === w.dotId ? [a.id] : [];
    });
    const processes = new Map<string, ManagedProcess[]>();
    if (active.length) for (const proc of store.find("processes", { agentId: active })) {
      if (proc.agentId) add(processes, proc.agentId, proc);
    }
    for (const { w, t } of batch) {
      const id = w.managed?.agentId;
      const state = executionState(store, w, t.machine, turns.get(w.id) ?? [],
        { agent: id ? agents.get(id) ?? null : null, processes: id ? processes.get(id) ?? [] : [] });
      rows.set(w.id, { ...state, spent: costs?.get(w.id)?.total ?? 0 });
    }
  }
  return rows;
}

function add<T>(index: Map<string, T[]>, id: string, value: T) {
  const group = index.get(id);
  if (group) group.push(value);
  else index.set(id, [value]);
}
