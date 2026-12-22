// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的编号（#12）：服务端没有编号字段，按全部任务单的创建先后从 1 数起（任务单不会被删，编号不会变）。
// 设计稿 README 第 7 条：界面上不出现内部 id，用 #12 这样的编号和标题。读不到列表时不写编号。
import { useMemo } from "react";
import type { WorkOrderIndexEntry } from "../../../api/keys.ts";
import { useWorkOrderIndexRows } from "../../../api/queries.ts";

export interface WorkOrderIndex {
  /** 编号（#12 的 12）。 */
  numberOf: (workOrderId: string) => number | null;
  byId: ReadonlyMap<string, WorkOrderIndexEntry>;
  /** 标题 → 任务单（同名的取最新的那张），对话里「标题」做成链接用。 */
  byTitle: ReadonlyMap<string, WorkOrderIndexEntry>;
}

export function indexWorkOrders(list: readonly WorkOrderIndexEntry[]): WorkOrderIndex {
  const sorted = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const numbers = new Map<string, number>();
  const byId = new Map<string, WorkOrderIndexEntry>();
  const byTitle = new Map<string, WorkOrderIndexEntry>();
  sorted.forEach((w, i) => {
    numbers.set(w.id, i + 1);
    byId.set(w.id, w);
    byTitle.set(w.title, w);
  });
  return { numberOf: (id) => numbers.get(id) ?? null, byId, byTitle };
}

/** 全部任务单的编号和索引。 */
export function useWorkOrderIndex(): WorkOrderIndex {
  const all = useWorkOrderIndexRows();
  return useMemo(() => indexWorkOrders(all.data?.items ?? []), [all.data]);
}

/** "#12 "（读不到编号时是空串）。 */
export function numLabel(n: number | null): string {
  return n === null ? "" : `#${n}`;
}
