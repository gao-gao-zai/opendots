// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import type { Dot, PlatformQuota, WatchRule } from "@opendots/contracts";
import type { Db } from "../db/database.ts";
import type { WatchObservation, WatchState } from "./engine.ts";

type EventRow = { id: string; sequence: number; at: string; projectId: string | null; status: string; blocked: string | null; recovery: string | null; revision: number | null };
const pageSize = 256;
export type Incidents = { id: string; changes: Map<string, string | null> };
function incident(row: EventRow) {
  const status = ["input_required", "failed", "partially_completed", "rejected"].includes(row.status) ? row.status : null;
  return status || row.blocked || row.recovery ? createHash("sha256").update(
    JSON.stringify([row.revision, status, row.blocked, row.recovery])).digest("hex") : null;
}

/** A paused watch never scans the missing interval. Only reconcile its
 * previously open incidents with current, still authorized scalar states. */
export function reconcileIncidents(db: Db, id: string, dot: Dot, projectId: string | null) {
  const current = db.all<EventRow>(`SELECT w.work_order_id AS id,w.status,
    json_extract(w.payload_json,'$.managed.revision') AS revision,
    json_extract(w.payload_json,'$.managed.blockedBy') AS blocked,
    CASE WHEN json_extract(w.payload_json,'$.managed.recovery.confirmedAt') IS NULL
      THEN json_extract(w.payload_json,'$.managed.recovery.detectedAt') END AS recovery
    FROM watch_issues i JOIN work_orders w ON w.work_order_id=i.order_id
    WHERE i.watch_id=? AND (? OR w.dot_id=? OR json_extract(w.payload_json,'$.issuerDotId')=?
      OR json_extract(w.payload_json,'$.managed.coordination.coordinatorId')=?)
    AND (? IS NULL OR json_extract(w.payload_json,'$.managed.scope.projectId')=?)`,
    id, Number(dot.role === "chief"), dot.id, dot.id, dot.id, projectId, projectId);
  db.run("DELETE FROM watch_issues WHERE watch_id=?", id);
  for (const row of current) {
    const key = incident(row);
    if (key) db.run("INSERT INTO watch_issues VALUES(?,?,?)", id, row.id, key);
  }
}

/** Work-order transitions only. No notification text, stored prompts, model
 * outputs or live execution handles are copied into an owner's reminders. */
export function observation(db: Db, dot: Dot, rule: WatchRule, state: WatchState | null,
    quota: PlatformQuota | undefined, now: number, incidents: Incidents): WatchObservation {
  if (rule.kind === "quota") {
    if (!quota) throw Error("Quota source unavailable");
    return { kind: "quota", sourceId: quota.id, status: quota.status, at: quota.at ? Date.parse(quota.at) : null, windows: quota.windows };
  }
  const chief = dot.role === "chief";
  if (rule.kind === "event") {
    const watermark = db.get<{ n: number }>("SELECT coalesce(max(sequence),0) AS n FROM events")!.n;
    const cursor = state?.eventWatermark ?? watermark;
    if (cursor >= watermark) return { kind: "event", watermark, events: [], complete: cursor === watermark };
    // Bound backlog work even when the service was offline for weeks. Read
    // the most recent page and explicitly report that older changes may be missing.
    const rows = db.all<EventRow>(`SELECT sequence, occurred_at AS at, json_extract(payload_json,'$.id') AS id,
      json_extract(payload_json,'$.managed.scope.projectId') AS projectId,
      json_extract(payload_json,'$.status') AS status,
      json_extract(payload_json,'$.managed.revision') AS revision,
      json_extract(payload_json,'$.managed.blockedBy') AS blocked,
      CASE WHEN json_extract(payload_json,'$.managed.recovery.confirmedAt') IS NULL
        THEN json_extract(payload_json,'$.managed.recovery.detectedAt') END AS recovery
      FROM events WHERE event_type='work_order.updated' AND sequence>? AND sequence<=?
      AND (? OR json_extract(payload_json,'$.dotId')=? OR json_extract(payload_json,'$.issuerDotId')=?
        OR json_extract(payload_json,'$.managed.coordination.coordinatorId')=?)
      AND (? IS NULL OR json_extract(payload_json,'$.managed.scope.projectId')=?)
      ORDER BY sequence DESC LIMIT ?`, cursor, watermark, Number(chief), dot.id, dot.id, dot.id,
      rule.projectId, rule.projectId, pageSize + 1);
    // Collapse multiple updates to the same incident at the source. Only
    // a later event can ever emit a new notice.
    const complete = rows.length <= pageSize;
    const latest = new Map<string, EventRow>();
    const changed = new Set<string>();
    for (const row of rows.slice(0, pageSize)) {
      if (!row.id) continue;
      const last = latest.get(row.id);
      if (!last) latest.set(row.id, row);
      else if (incident(last) !== incident(row)) changed.add(row.id);
    }
    const events = [...latest.values()].flatMap(row => {
      const issue = incident(row);
      if (rule.filter === "issues") {
        const previous = db.get<{ fingerprint: string }>("SELECT fingerprint FROM watch_issues WHERE watch_id=? AND order_id=?",
          incidents.id, row.id)?.fingerprint ?? null;
        if (issue !== previous) incidents.changes.set(row.id, issue);
        if (!issue || previous === issue && !changed.has(row.id)) return [];
      }
      const label = issue ? "有工作需要核对" : row.status === "completed" ? "有工作已完成" :
        row.status === "canceled" ? "有工作已取消" : "工作进度发生变化";
      return [{ sequence: row.sequence, at: Date.parse(row.at), filter: rule.filter, projectId: row.projectId,
        text: label + "，请在活动中查看当前状态。" }];
    });
    return { kind: "event", watermark, events, complete,
      ...(!complete && { gap: { from: state?.lastCheckAt ?? now, to: now, reason: "积压超过单次合并上限，只保留最近变化。" } }) };
  }
  // An owner can explicitly request chief-level aggregates, never bodies.
  const rows = db.all<{ status: string; n: number }>(`SELECT status,count(*) AS n FROM all_order_summaries
    WHERE current=1 AND (? OR dot_id=? OR issuer_dot_id=? OR coordinator_id=?) GROUP BY status`,
    Number(chief), dot.id, dot.id, dot.id);
  const count = (...statuses: string[]) => rows.reduce((n, r) => n + (statuses.includes(r.status) ? r.n : 0), 0);
  const total = rows.reduce((n, r) => n + r.n, 0);
  return { kind: "summary", complete: true,
    text: "当前共 " + total + " 项，进行中 " + count("submitted", "working") + " 项，待处理或异常 " +
      count("input_required", "failed", "partially_completed", "rejected") + " 项，完成 " + count("completed") + " 项。" };
}
