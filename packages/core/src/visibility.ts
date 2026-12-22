// SPDX-License-Identifier: GPL-3.0-or-later
import type { Collection, Entities, FindOptions, StateView, Where } from "./state.ts";

/** 旧工具、状态板和外部令牌没有受管访问权。关联只沿平台键查找，不按项目名或当前 Dot 猜。 */
export function managedRecord(view: Pick<StateView, "get">, row: unknown): boolean {
  if (!row || typeof row !== "object") return false;
  const r = row as Record<string, unknown>;
  if (r.managed !== undefined) return true;
  if (typeof r.workflowId === "string" && view.get("workflows", r.workflowId)?.managedRevision) return true;
  if (typeof r.sessionId === "string" && r.sessionId.startsWith("managed:")) return true;
  const agent = typeof r.agentId === "string" ? view.get("agents", r.agentId) : null;
  if (typeof r.mergeId === "string" && view.get("merges", r.mergeId)?.approval) return true;
  const attrs = r.attrs as Record<string, unknown> | undefined;
  const data = r.data as Record<string, unknown> | undefined;
  const ids = [r.workOrderId, agent?.workOrderId, attrs?.work_order, data?.workOrderId, r.basedOnWorkOrderId];
  return ids.some(id => typeof id === "string" && !!view.get("workOrders", id)?.managed);
}

const scoped = new Set<Collection>([
  "workOrders", "agents", "agentTurns", "items", "requests", "notifications", "deliveries",
  "dotMails", "dotTurns", "infoTasks", "checkRuns", "merges", "workflows", "workflowArtifacts", "processes",
]);

/** 在分页、命中数和截断前去除受管记录。只用于展示，不能拿来做计费、锁或启动资格决策。 */
export function legacyView<T extends StateView>(view: T): T {
  const filtered = Object.create(view) as T;
  filtered.get = <C extends Collection>(c: C, id: string): Entities[C] | null => {
    const row = view.get(c, id);
    return scoped.has(c) && managedRecord(view, row) ? null : row;
  };
  filtered.find = <C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>) => {
    if (!scoped.has(c)) return view.find(c, where, opts);
    // 常见的最近一轮查询先试读一页，只有遇到隐藏记录才需要补足。
    if (opts?.limit !== undefined) {
      const page = view.find(c, where, opts);
      if (!page.some(row => managedRecord(view, row))) return page;
    }
    const { limit, ...sort } = opts ?? {};
    const rows = view.find(c, where, sort).filter(row => !managedRecord(view, row));
    return limit === undefined ? rows : rows.slice(0, limit);
  };
  filtered.count = <C extends Collection>(c: C, where: Where<Entities[C]>) => {
    if (c === "workOrders") {
      const orders = where as Where<Entities["workOrders"]>;
      return view.count("workOrders", orders) - view.count("workOrders", { ...orders, "managed.revision": { gte: 1 } });
    }
    return scoped.has(c) ? filtered.find(c, where).length : view.count(c, where);
  };
  // An inherited projection would bypass this view's managed/linked-record checks.
  // Keep the fallback on filtered.find, including basedOnWorkOrderId visibility.
  filtered.workOrderIndex = where => filtered.find("workOrders", where)
    .map(({ id, title, createdAt }) => ({ id, title, createdAt }));
  return filtered;
}
