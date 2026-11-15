// SPDX-License-Identifier: GPL-3.0-or-later
// TanStack Query 的查询键。列表一律是 [名字, 筛选条件]，筛选条件的字段名和实体字段同名，
// 这样事件带来的快照可以直接判断"该不该出现在这个列表里"（见 cacheUpdates.ts）。

export type ListFilter = Readonly<Record<string, string | undefined>>;

/** 列表查询的名字（键的第一个元素）。 */
export type ListName =
  | "projects"
  | "commandConfigs"
  | "workspaces"
  | "dots"
  | "dotSessions"
  | "deliveries"
  | "workOrders"
  | "agents"
  | "agentTurns"
  | "requests"
  | "notifications"
  | "merges";

const list = (name: ListName, filter: ListFilter = {}) => [name, filter] as const;

export const qk = {
  system: () => ["system"] as const,
  settings: () => ["settings"] as const,
  projects: () => list("projects"),
  project: (id: string) => ["project", id] as const,
  commandConfigs: (projectId: string) => list("commandConfigs", { projectId }),
  workspaces: (filter: { projectId?: string } = {}) => list("workspaces", filter),
  dots: () => list("dots"),
  dot: (id: string) => ["dot", id] as const,
  dotSessions: (dotId: string) => list("dotSessions", { dotId }),
  /** 分页（useInfiniteQuery）。 */
  dotMessages: (dotId: string, sessionId: string) => ["dotMessages", dotId, sessionId] as const,
  deliveries: (dotId: string, status?: string) => list("deliveries", { dotId, status }),
  workOrders: (filter: { dotId?: string; status?: string } = {}) => list("workOrders", filter),
  workOrder: (id: string) => ["workOrder", id] as const,
  agents: (filter: { dotId?: string; workOrderId?: string; status?: string } = {}) => list("agents", filter),
  agent: (id: string) => ["agent", id] as const,
  agentTurns: (agentId: string) => list("agentTurns", { agentId }),
  /** 分页（useInfiniteQuery）。 */
  agentItems: (agentId: string) => ["agentItems", agentId] as const,
  turnReport: (agentId: string, turnId: string) => ["turnReport", agentId, turnId] as const,
  requests: (filter: { status?: string } = {}) => list("requests", filter),
  notifications: (filter: { status?: string } = {}) => list("notifications", filter),
  merges: (filter: { projectId?: string } = {}) => list("merges", filter),
  merge: (id: string) => ["merge", id] as const,
  checkRun: (id: string) => ["checkRun", id] as const,
};

/** 列表接口的返回（routes.ts：{ items, nextCursor }）。 */
export interface ListPage<T> {
  items: T[];
  nextCursor?: string | null;
}
