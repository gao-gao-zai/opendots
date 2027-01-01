// SPDX-License-Identifier: GPL-3.0-or-later
import type { ActivityBucket, ActivityItem } from "@opendots/contracts";

export interface ActivityScope { dotId?: string; all?: boolean }
export interface ActivityQuery extends ActivityScope { bucket?: ActivityBucket; q?: string; cursor?: string; limit?: number }
export const activityPrefix = ["activity"] as const;
export const activityKey = (query: ActivityQuery) => ["activity", "page", query] as const;
export const activityResolveKey = (scope: ActivityScope, item: Pick<ActivityItem, "kind" | "id">) =>
  ["activity", "resolve", scope, item.kind, item.id] as const;

/** Only business changes invalidate projections; streamed output and heartbeats do not. */
export function activityEventInvalidates(type: string): boolean {
  return !/heartbeat|output|streaming/.test(type) && /^(work_order|agent_turn|request|goal|schedule|dot|dot_session|delivery|coordination|evidence|summary|dialogue|conversation_plan|source|watch|experience)\./.test(type)
    || type === "settings.updated" || /purge|cleared|rebuilt/.test(type);
}

export const activityBuckets: readonly ActivityBucket[] = ["attention", "running", "watching", "done"];
export const activityBucketLabels: Record<ActivityBucket, string> = {
  attention: "需要你", running: "进行中", watching: "持续关注", done: "已完成",
};

export function activityScope(scope: ActivityScope): ActivityScope {
  return scope.dotId ? { dotId: scope.dotId, ...(scope.all ? { all: true } : {}) } : { all: true };
}

/** Dialogue IDs are local to a Dot's current conversation. */
export const activityRowKey = (item: ActivityItem) => JSON.stringify(item.kind === "dialogue"
  ? [item.kind, item.id, item.dotId] : [item.kind, item.id]);
export function activityRows(items: readonly ActivityItem[]): ActivityItem[] {
  const rows = new Map<string, ActivityItem>();
  for (const item of items) {
    const key = activityRowKey(item);
    const previous = rows.get(key);
    if (!previous || (item.revision ?? 0) > (previous.revision ?? 0) ||
      (item.revision ?? 0) === (previous.revision ?? 0) && item.updatedAt >= previous.updatedAt) rows.set(key, item);
  }
  return [...rows.values()];
}

export function activityContinuation(item: ActivityItem) {
  return item.dotId && item.orderId && Number.isSafeInteger(item.revision) && item.revision! > 0
    ? { dotId: item.dotId, kind: item.kind, id: item.id, orderId: item.orderId, revision: item.revision! } : null;
}
