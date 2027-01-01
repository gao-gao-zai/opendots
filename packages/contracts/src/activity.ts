// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkOrder } from "./entities.ts";
/** Presentation only. No row, count, cursor or match grants permission to act. */
export const activityBuckets = ["attention", "running", "watching", "done"] as const;
export type ActivityBucket = (typeof activityBuckets)[number];
export type ActivityItem = {
  kind: "order" | "request" | "dialogue" | "schedule";
  id: string;
  dotId: string | null;
  title: string;
  bucket: ActivityBucket;
  status: string;
  updatedAt: string;
  next: string;
  revision?: number;
  requestId?: string;
  orderId?: string;
  goalId?: string;
  sourceDotId?: string;
  sourceSessionId?: string;
  sourceContextGeneration?: number;
  match?: "title" | "decision" | "dialogue" | "id";
  snippet?: string;
};
export type ActivityPage = {
  items: ActivityItem[];
  counts: Record<ActivityBucket, number>;
  nextCursor: string | null;
  checkedAt: string;
  sequence: number;
};

/** Classify only objects already selected by the entry's own access checks. */
export function activityBucket(status: string, paused: boolean, inboxGroup: string | null, pending = false): ActivityBucket {
  if (pending || status === "input_required" || inboxGroup === "执行结果待核实" || inboxGroup === "受阻任务" ||
      inboxGroup === "待接单" || inboxGroup === "证据过期" || inboxGroup === "证据清除" || inboxGroup === "费用待核对") return "attention";
  if (["completed", "partially_completed", "failed", "canceled", "rejected"].includes(status)) return "done";
  return paused ? "watching" : "running";
}

/** Mirrors the order summary for entries that already loaded a scoped order. */
export function activityReason(w: WorkOrder): string | null {
  const m = w.managed;
  if (!m) return null;
  if (m.recovery && !m.recovery.confirmedAt) return "执行结果待核实";
  if (m.criteria.some(c => c.evidenceClearedAt)) return "证据清除";
  if (m.criteria.some(c => c.evidenceExpiredAt)) return "证据过期";
  if (w.status !== "canceled" && (m.blockedBy || m.changedHead || m.criteria.some(c => c.status === "failed") ||
      (w.status === "working" && w.plan.some(step => step.managed && step.status === "blocked")))) return "受阻任务";
  if (!m.accepted && !m.paused && !m.agentId && w.status === "working") return "待接单";
  return null;
}
