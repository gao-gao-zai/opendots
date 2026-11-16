// SPDX-License-Identifier: GPL-3.0-or-later
// 层级图（m2-spec 8.2）：你 → 总 Dot → 专业 Dot → Agent，另有一枝"你直接建的 Agent"。
// GET /dots/hierarchy 一次拉全；之后由事件就地修补（patchHierarchy），认不出的变化让它重新拉。纯函数，便于测试。
import type {
  Agent,
  Dot,
  DotHierarchy,
  DotSession,
  HierarchyAgent,
  HierarchyDot,
  WorkOrder,
} from "@opendots/contracts";
import { WORK_ORDER_DONE, isUntrackedAgent } from "./status.ts";

/** 事件带来的变化。 */
export type HierarchyChange =
  | { kind: "agent"; entity: Agent }
  | { kind: "dot"; entity: Dot }
  | { kind: "session"; entity: DotSession }
  | { kind: "workOrder"; entity: WorkOrder };

function agentNode(a: Agent): HierarchyAgent {
  return { id: a.id, title: a.title, status: a.status, workOrderId: a.workOrderId, untracked: isUntrackedAgent(a) };
}

function upsert<T extends { id: string }>(list: readonly T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = [...list];
  next[i] = item;
  return next;
}

function without<T extends { id: string }>(list: readonly T[], id: string): T[] {
  return list.some((x) => x.id === id) ? list.filter((x) => x.id !== id) : (list as T[]);
}

function allDots(h: DotHierarchy): HierarchyDot[] {
  return h.chief ? [h.chief, ...h.specialists] : h.specialists;
}

function mapDot(h: DotHierarchy, dotId: string, fn: (d: HierarchyDot) => HierarchyDot): DotHierarchy {
  if (h.chief?.id === dotId) return { ...h, chief: fn(h.chief) };
  return { ...h, specialists: h.specialists.map((d) => (d.id === dotId ? fn(d) : d)) };
}

/**
 * 按一条变化修补层级图。返回新的层级图；返回 null 表示认不出（比如 Agent 归到了图里还没有的 Dot），
 * 调用方让它重新拉。没有影响时原样返回同一个对象。
 */
export function patchHierarchy(h: DotHierarchy, change: HierarchyChange): DotHierarchy | null {
  switch (change.kind) {
    case "agent": {
      const a = change.entity;
      // 先从所有位置拿掉，再放到它现在该在的地方（没归档的才在图里）。
      let next: DotHierarchy = {
        chief: h.chief && { ...h.chief, agents: without(h.chief.agents, a.id) },
        specialists: h.specialists.map((d) => ({ ...d, agents: without(d.agents, a.id) })),
        unownedAgents: without(h.unownedAgents, a.id),
      };
      if (a.status === "archived") return next;
      if (a.dotId === null) return { ...next, unownedAgents: upsert(next.unownedAgents, agentNode(a)) };
      if (!allDots(next).some((d) => d.id === a.dotId)) return null;
      next = mapDot(next, a.dotId, (d) => ({ ...d, agents: upsert(d.agents, agentNode(a)) }));
      return next;
    }
    case "dot": {
      const d = change.entity;
      const existing = allDots(h).find((x) => x.id === d.id);
      if (existing) return mapDot(h, d.id, (x) => ({ ...x, name: d.name, status: d.status }));
      const node: HierarchyDot = { id: d.id, name: d.name, role: d.role, status: d.status, toolsetVersion: null, workOrders: [], agents: [] };
      if (d.role === "chief") return h.chief ? null : { ...h, chief: node };
      return { ...h, specialists: [...h.specialists, node] };
    }
    case "session": {
      const s = change.entity;
      // 新开的会话就是这个 Dot 的当前会话。
      if (s.status !== "active") return h;
      if (!allDots(h).some((d) => d.id === s.dotId)) return h;
      return mapDot(h, s.dotId, (d) => ({ ...d, toolsetVersion: s.toolsetVersion }));
    }
    case "workOrder": {
      const w = change.entity;
      const done = WORK_ORDER_DONE.includes(w.status);
      const node = { id: w.id, title: w.title, status: w.status, origin: w.origin, dotId: w.dotId, issuerDotId: w.issuerDotId };
      const place = (d: HierarchyDot): HierarchyDot => ({ ...d, workOrders: done ? without(d.workOrders, w.id) : upsert(d.workOrders, node) });
      if (!h.specialists.some((d) => d.id === w.dotId)) return null;
      let next = mapDot(h, w.dotId, place);
      if (w.issuerDotId && next.chief?.id === w.issuerDotId) next = { ...next, chief: place(next.chief) };
      return next;
    }
  }
}

// ---------- 树的显示 ----------

/** 层级图里一个专业 Dot 下的一组 Agent。 */
export interface AgentGroup {
  /** React 的 key：任务单编号，或者几个固定的组名。 */
  key: string;
  /** 挂的任务单；"已结束的任务单"一组是空串，两组没挂单的是 null。 */
  workOrderId: string | null;
  title: string;
  agents: HierarchyAgent[];
}

/**
 * 一个专业 Dot 下的 Agent 按任务单分组：挂了单的按单；挂在已结束单上的单列一组。没挂单的分两组：
 * 交接过来、还没登记进任务单的（untracked，和状态板、core 的 isUntrackedAgent 同一个条件）列"未挂任务单"（m2-spec 2.3）；
 * 其余没挂单的（Dot 没挂单就派的、M1 留下的）另列"没有任务单"，不混进"未挂任务单"，也不丢。
 */
export function groupAgentsByWorkOrder(d: HierarchyDot): AgentGroup[] {
  const out: AgentGroup[] = d.workOrders.map((w) => ({
    key: w.id,
    workOrderId: w.id,
    title: w.title,
    agents: d.agents.filter((a) => a.workOrderId === w.id),
  }));
  const known = new Set(d.workOrders.map((w) => w.id));
  // 挂在已结束的单上、还没归档的 Agent（正在收尾）也列出来，不丢。
  const orphaned = d.agents.filter((a) => a.workOrderId !== null && !known.has(a.workOrderId));
  if (orphaned.length) out.push({ key: "ended", workOrderId: "", title: "已结束的任务单", agents: orphaned });
  const loose = d.agents.filter((a) => a.workOrderId === null);
  const untracked = loose.filter((a) => a.untracked);
  if (untracked.length) out.push({ key: "untracked", workOrderId: null, title: "未挂任务单", agents: untracked });
  const none = loose.filter((a) => !a.untracked);
  if (none.length) out.push({ key: "none", workOrderId: null, title: "没有任务单", agents: none });
  return out;
}

/** 总 Dot 下发、还在办的单，按办理的专业 Dot 计数。 */
export function issuedCountByDot(chief: HierarchyDot | null): Map<string, number> {
  const m = new Map<string, number>();
  for (const w of chief?.workOrders ?? []) m.set(w.dotId, (m.get(w.dotId) ?? 0) + 1);
  return m;
}
