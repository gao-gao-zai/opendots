// SPDX-License-Identifier: GPL-3.0-or-later
// 读接口的查询钩子（routes.ts 的 READ_ROUTES）。实时更新由事件流改缓存，这里只管首次拉取。
import { useEffect } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type {
  Agent,
  AgentTurn,
  CheckRun,
  CommandConfig,
  Delivery,
  Dot,
  DotMessage,
  DotSession,
  Item,
  Merge,
  Notification,
  Project,
  Report,
  Request,
  Settings,
  SystemInfo,
  WorkOrder,
  Workspace,
} from "@opendots/contracts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

export type WorkspaceRow = Workspace & { diskUsageBytes?: number | null };
export interface TurnReport {
  report: Report | null;
  fullText: string | null;
}

const PAGE_SIZE = 200;

function enc(id: string): string {
  return encodeURIComponent(id);
}

export function useSystem() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.system(), queryFn: () => api.get<SystemInfo>("/system") });
}

export function useSettings() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.settings(), queryFn: () => api.get<Settings>("/settings") });
}

export function useProjects() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.projects(), queryFn: () => api.get<ListPage<Project>>("/projects") });
}

export function useCommandConfigs(projectId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.commandConfigs(projectId ?? ""),
    queryFn: () => api.get<ListPage<CommandConfig>>(`/projects/${enc(projectId ?? "")}/command-configs`),
    enabled: !!projectId,
  });
}

export function useWorkspaces(filter: { projectId?: string } = {}) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.workspaces(filter), queryFn: () => api.get<ListPage<WorkspaceRow>>("/workspaces", filter) });
}

export function useDots() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.dots(), queryFn: () => api.get<ListPage<Dot>>("/dots") });
}

export function useDot(dotId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.dot(dotId ?? ""),
    queryFn: () => api.get<Dot>(`/dots/${enc(dotId ?? "")}`),
    enabled: !!dotId,
  });
}

export function useDotSessions(dotId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.dotSessions(dotId ?? ""),
    queryFn: () => api.get<ListPage<DotSession>>(`/dots/${enc(dotId ?? "")}/sessions`),
    enabled: !!dotId,
  });
}

export function useDeliveries(dotId: string | null, status: string) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.deliveries(dotId ?? "", status),
    queryFn: () => api.get<ListPage<Delivery>>(`/dots/${enc(dotId ?? "")}/deliveries`, { status }),
    enabled: !!dotId,
  });
}

/** 分页读到底：有下一页就接着拉（对话和时间线要看全）。 */
function useLoadAll(q: { hasNextPage: boolean; isFetchingNextPage: boolean; isError: boolean; fetchNextPage: () => unknown }) {
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = q;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
}

export function useDotMessages(dotId: string, sessionId: string | null) {
  const { api } = useServices();
  const q = useInfiniteQuery({
    queryKey: qk.dotMessages(dotId, sessionId ?? ""),
    queryFn: ({ pageParam }) =>
      api.get<ListPage<DotMessage>>(`/dots/${enc(dotId)}/sessions/${enc(sessionId ?? "")}/messages`, {
        after: pageParam,
        limit: PAGE_SIZE,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!sessionId,
  });
  useLoadAll(q);
  return q;
}

export function useWorkOrders(filter: { dotId?: string; status?: string }, enabled = true) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.workOrders(filter),
    queryFn: () => api.get<ListPage<WorkOrder>>("/work-orders", filter),
    enabled,
  });
}

export function useAgents(filter: { dotId?: string; workOrderId?: string; status?: string }, enabled = true) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.agents(filter), queryFn: () => api.get<ListPage<Agent>>("/agents", filter), enabled });
}

export function useAgent(agentId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.agent(agentId ?? ""),
    queryFn: () => api.get<Agent>(`/agents/${enc(agentId ?? "")}`),
    enabled: !!agentId,
  });
}

export function useAgentTurns(agentId: string) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.agentTurns(agentId),
    queryFn: () => api.get<ListPage<AgentTurn>>(`/agents/${enc(agentId)}/turns`),
  });
}

export function useAgentItems(agentId: string) {
  const { api } = useServices();
  const q = useInfiniteQuery({
    queryKey: qk.agentItems(agentId),
    queryFn: ({ pageParam }) =>
      api.get<ListPage<Item>>(`/agents/${enc(agentId)}/items`, { after: pageParam, limit: PAGE_SIZE }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  useLoadAll(q);
  return q;
}

export function useTurnReport(agentId: string, turnId: string, enabled: boolean) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.turnReport(agentId, turnId),
    queryFn: () => api.get<TurnReport>(`/agents/${enc(agentId)}/turns/${enc(turnId)}/report`),
    enabled,
  });
}

/** 服务端只按状态筛选（routes.ts），按 Agent、Dot 筛选在页面里做。 */
export function useRequests(status: string) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.requests({ status }), queryFn: () => api.get<ListPage<Request>>("/requests", { status }) });
}

export function useNotifications(status: string) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.notifications({ status }),
    queryFn: () => api.get<ListPage<Notification>>("/notifications", { status }),
  });
}

export function useMerges(filter: { projectId?: string } = {}) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.merges(filter), queryFn: () => api.get<ListPage<Merge>>("/merges", filter) });
}

export function useCheckRun(checkRunId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.checkRun(checkRunId ?? ""),
    queryFn: () => api.get<CheckRun>(`/check-runs/${enc(checkRunId ?? "")}`),
    enabled: !!checkRunId,
  });
}

/** 把分页结果摊平。 */
export function flattenPages<T>(data: { pages: ListPage<T>[] } | undefined): T[] {
  return data ? data.pages.flatMap((p) => p.items) : [];
}
