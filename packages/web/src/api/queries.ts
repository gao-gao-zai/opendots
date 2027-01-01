// SPDX-License-Identifier: GPL-3.0-or-later
// 读接口的查询钩子（routes.ts 的 READ_ROUTES）。实时更新由事件流改缓存，这里只管首次拉取。
import { useEffect } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Agent,
  AgentTurn,
  CheckRun,
  CommandConfig,
  Delivery,
  Dot,
  DotCompaction,
  DotCompactionListItem,
  DotHierarchy,
  DotListItem,
  DotMail,
  DotMessage,
  DotSession,
  InfoLogEntry,
  InfoPage,
  InfoPageSummary,
  InfoTask,
  Item,
  MemoryDetail,
  MemoryIndexResponse,
  MemoryListItem,
  MemoryRepo,
  MemoryWrite,
  MemoryWriteDetail,
  Merge,
  Notification,
  Project,
  Report,
  Request,
  SystemInfo,
  WorkOrder,
  WorkOrderDetail,
  UserProfile,
  Workspace,
} from "@opendots/contracts";
import { ApiRequestError } from "./client.ts";
import type { ApiClient } from "./client.ts";
import { qk, settingsQuery } from "./keys.ts";
import type { AgentListFilter, ListPage, MemoryListFilter, WorkOrderListFilter, WorkOrderIndexEntry } from "./keys.ts";
import { useServices } from "./services.ts";
import { cachedReferences, workOrderReferencesKey, type WorkOrderReference } from "./workOrderReferences.ts";
import { workOrderSummaryKey, goalWorkOrdersKey, type WorkOrderSummaryQuery, type WorkOrderSummaryPage } from "./workOrderSummary.ts";
import { workOrderBoardKey, type WorkOrderBoardPage, type WorkOrderBoardQuery } from "./workOrderBoard.ts";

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
  return useQuery(settingsQuery(api));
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

/** Dot 列表带当前会话的 toolsetVersion（DotListItem）；M1 的服务端不带，按 undefined 处理。 */
export function useDots() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.dots(), queryFn: () => api.get<ListPage<DotListItem>>("/dots") });
}

export function useArchivedDots() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.archivedDots(), queryFn: () => api.get<ListPage<DotListItem>>("/dots?archived=true") });
}

/** 层级图（m2-spec 8.2）。 */
export function useHierarchy() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.hierarchy(), queryFn: () => api.get<DotHierarchy>("/dots/hierarchy") });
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

/**
 * 一个会话从第 fromOrdinal 条起的消息，分页读到底（after 是消息序号）。会话分隔线的存记忆那一轮用它，不读整个旧会话；
 * 旧会话压缩后不再追加消息，所以不跟事件流。
 */
export function useDotMessagesFrom(dotId: string, sessionId: string, fromOrdinal: number, enabled = true) {
  const { api } = useServices();
  const q = useInfiniteQuery({
    queryKey: qk.dotMessagesFrom(dotId, sessionId, fromOrdinal),
    queryFn: ({ pageParam }) =>
      api.get<ListPage<DotMessage>>(`/dots/${enc(dotId)}/sessions/${enc(sessionId)}/messages`, { after: pageParam, limit: PAGE_SIZE }),
    initialPageParam: String(fromOrdinal - 1),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
  });
  useLoadAll(q);
  return q;
}

export function useWorkOrders(filter: WorkOrderListFilter, enabled = true) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.workOrders(filter),
    queryFn: () => api.get<ListPage<WorkOrder>>("/work-orders", { ...filter, managed: 1 }),
    enabled,
  });
}

/** Each caller receives one scalar page; goal bodies are fetched only after selection. */
export function useWorkOrderSummary(query: WorkOrderSummaryQuery, enabled = true) {
  const { api } = useServices();
  return useQuery({ queryKey: workOrderSummaryKey(query), queryFn: () => api.get<WorkOrderSummaryPage>("/work-orders", { ...query, managed: 1, view: "summary" }), enabled, retry: false });
}
export function useGoalWorkOrders(goalId: string | null, enabled = true) {
  const { api } = useServices();
  return useQuery({ queryKey: goalWorkOrdersKey(goalId ?? ""), queryFn: () => api.get<ListPage<WorkOrder>>("/work-orders", { managed: 1, view: "goal", goalId }), enabled: !!goalId && enabled, retry: false });
}

/** Owner board: one bounded page, never a full-body list or an auto-loaded feed. */
export function useWorkOrderBoard(query: WorkOrderBoardQuery, enabled = true) {
  const { api } = useServices();
  return useQuery({ queryKey: workOrderBoardKey(query),
    queryFn: () => api.get<WorkOrderBoardPage>("/work-orders", { ...query, managed: 1, view: "board" }), enabled, retry: false });
}

/** A bounded set of historical references, with global numbers computed by SQLite. */
export function useWorkOrderReferences(ids: readonly string[]) {
  const { api } = useServices();
  const qc = useQueryClient();
  const stableIds = [...new Set(ids)].sort();
  const source = () => {
    const state = qc.getQueryState<ListPage<WorkOrderIndexEntry>>(qk.workOrderIndex());
    if (state?.data && !state.isInvalidated) return state;
    const full = qc.getQueryState<ListPage<WorkOrder>>(qk.workOrders());
    return full?.data && !full.isInvalidated ? full : undefined;
  };
  return useQuery({ queryKey: workOrderReferencesKey(stableIds),
    queryFn: async (): Promise<{ items: WorkOrderReference[] }> => {
      const page = await api.get<WorkOrderBoardPage>("/work-orders", { ids: stableIds.join(","), history: "1", tab: "all", closed: "all", q: "", limit: 100, managed: 1, view: "board" });
      return { items: page.items.map(({ id, title, number }) => ({ id, title, number })) };
    }, enabled: stableIds.length > 0, retry: false,
    initialData: () => { if (!stableIds.length) return undefined; const data = source()?.data; return data ? cachedReferences(data.items, stableIds) : undefined; },
    initialDataUpdatedAt: () => source()?.dataUpdatedAt,
  });
}

/** Shared complete index for display numbers and title links, without task bodies. */
export function useWorkOrderIndexRows() {
  const { api } = useServices();
  const qc = useQueryClient();
  return useQuery({
    queryKey: qk.workOrderIndex(),
    queryFn: () => api.get<ListPage<WorkOrderIndexEntry>>("/work-orders", { managed: 1, view: "index" }),
    // A mounted full list may already have the same complete index. Seed from it
    // without mounting another full-list observer or copying task bodies.
    initialData: () => {
      const state = qc.getQueryState<ListPage<WorkOrder>>(qk.workOrders());
      const full = state?.isInvalidated ? undefined : state?.data;
      return full ? { items: full.items.map(({ id, title, createdAt }) => ({ id, title, createdAt })), nextCursor: null } : undefined;
    },
    initialDataUpdatedAt: () => qc.getQueryState(qk.workOrders())?.dataUpdatedAt,
  });
}

/** 任务单详情（WorkOrderDetail）。M1 的服务端只返回 WorkOrder，缺的子列表按空的算。 */
export function useWorkOrder(workOrderId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.workOrder(workOrderId ?? ""),
    queryFn: async () => {
      const w = await api.get<Partial<WorkOrderDetail> & WorkOrder>(`/work-orders/${enc(workOrderId ?? "")}`, { managed: 1 });
      return { ...w, agents: w.agents ?? [], infoTasks: w.infoTasks ?? [], dotMails: w.dotMails ?? [] } satisfies WorkOrderDetail;
    },
    enabled: !!workOrderId,
  });
}

export function useAgents(filter: AgentListFilter, enabled = true) {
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
    enabled: !!agentId,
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
export function useRequests(status: string, verifyOnOpen = false) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.requests({ status }), ...(verifyOnOpen && { refetchOnMount: "always" as const }), queryFn: () => api.get<ListPage<Request>>("/requests", { status }) });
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

// ---------- 里程碑 2：Dot 消息、信息搜集 ----------

export function useDotMails(filter: { dotId?: string; workOrderId?: string }, enabled = true) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.dotMails(filter), queryFn: () => api.get<ListPage<DotMail>>("/dot-mails", filter), enabled });
}

export function useInfoTasks(filter: { dotId?: string; status?: string }, enabled = true) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.infoTasks(filter),
    queryFn: () => api.get<ListPage<InfoTask>>("/info-tasks", filter),
    enabled,
  });
}

export function useInfoTask(infoTaskId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.infoTask(infoTaskId ?? ""),
    queryFn: () => api.get<InfoTask>(`/info-tasks/${enc(infoTaskId ?? "")}`),
    enabled: !!infoTaskId,
  });
}

/** 一页工具调用记录。missing 为真：服务端没有这个任务的记录文件（回了 404）。 */
export type InfoLogPage = ListPage<InfoLogEntry> & { missing?: true };

/**
 * 读一页工具调用记录。现在的服务端找不到记录文件时回空列表（server/src/http/reads.ts），页面按用量判断记录是不是丢了
 * （pages/info/info.ts 的 logGapText）。以前的服务端回 404 not_found：当作空的一页、不算出错，但标上 missing，
 * 页面据此写"没有记录"，不说成"没有发出去的内容"。任务本身不存在的 404 由任务详情的查询报出来。
 */
export async function fetchInfoLogPage(api: ApiClient, infoTaskId: string, after: string | null): Promise<InfoLogPage> {
  try {
    return await api.get<ListPage<InfoLogEntry>>(`/info-tasks/${enc(infoTaskId)}/log`, { after, limit: PAGE_SIZE });
  } catch (e) {
    if (e instanceof ApiRequestError && e.status === 404) return { items: [], nextCursor: null, missing: true };
    throw e;
  }
}

/** 工具调用记录：分页读到底。 */
export function useInfoLog(infoTaskId: string) {
  const { api } = useServices();
  const q = useInfiniteQuery({
    queryKey: qk.infoLog(infoTaskId),
    queryFn: ({ pageParam }) => fetchInfoLogPage(api, infoTaskId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  useLoadAll(q);
  return q;
}

/**
 * 实际存下的网页（编号、网址、标题，不含正文），按编号从小到大。抓取失败的占了编号、计入 pagesFetched，但不在里面。
 * 任务每次更新时重新拉（cacheUpdates.ts）。
 */
export function useInfoPages(infoTaskId: string, enabled: boolean) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.infoPages(infoTaskId),
    queryFn: () => api.get<ListPage<InfoPageSummary>>(`/info-tasks/${enc(infoTaskId)}/pages`),
    enabled,
  });
}

/** 抓到的第 n 个网页（JSON，正文按纯文本显示）。展开时才拉。 */
export function useInfoPage(infoTaskId: string, n: number, enabled: boolean) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.infoPage(infoTaskId, n),
    queryFn: () => api.get<InfoPage>(`/info-tasks/${enc(infoTaskId)}/pages/${n}`),
    enabled,
    staleTime: Infinity,
  });
}

/** 把分页结果摊平。 */
export function flattenPages<T>(data: { pages: ListPage<T>[] } | undefined): T[] {
  return data ? data.pages.flatMap((p) => p.items) : [];
}

// ---- 里程碑 3：记忆、用户档案、压缩（m3-spec 9.1、9.2） ----

/** 一个 Dot 的记忆列表（不带正文，带使用次数）。 */
export function useMemories(dotId: string | null, filter: MemoryListFilter = {}, enabled = true) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.memories(dotId ?? "", filter),
    queryFn: () => api.get<ListPage<MemoryListItem>>(`/dots/${enc(dotId ?? "")}/memories`, filter),
    enabled: !!dotId && enabled,
  });
}

export function useMemory(memoryId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.memory(memoryId ?? ""),
    queryFn: () => api.get<MemoryDetail>(`/memories/${enc(memoryId ?? "")}`),
    enabled: !!memoryId,
  });
}

/** "Dot 看到的索引"：展开时才拉。 */
export function useMemoryIndex(dotId: string, enabled: boolean) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.memoryIndex(dotId),
    queryFn: () => api.get<MemoryIndexResponse>(`/dots/${enc(dotId)}/memory-index`),
    enabled,
  });
}

/** 写入历史，新的在前；不自动读到底，页面上"再往前"按钮翻页。 */
export function useMemoryWrites(filter: { scope?: string; memoryId?: string }, enabled = true) {
  const { api } = useServices();
  return useInfiniteQuery({
    queryKey: qk.memoryWrites(filter),
    queryFn: ({ pageParam }) => api.get<ListPage<MemoryWrite>>("/memory-writes", { ...filter, before: pageParam, limit: 50 }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
  });
}

/** 一次写入和上一次（展开看差异时才拉；写入只增不改）。 */
export function useMemoryWrite(writeId: string, enabled: boolean) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.memoryWrite(writeId),
    queryFn: () => api.get<MemoryWriteDetail>(`/memory-writes/${enc(writeId)}`),
    enabled,
    staleTime: Infinity,
  });
}

export function useMemoryRepos() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.memoryRepos(), queryFn: () => api.get<ListPage<MemoryRepo>>("/memory-repos") });
}

export function useUserProfile() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.userProfile(), queryFn: () => api.get<UserProfile>("/user-profile") });
}

/** 一个 Dot 的压缩记录（新的在前，不带摘要）。 */
export function useDotCompactions(dotId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.dotCompactions(dotId ?? ""),
    queryFn: () => api.get<ListPage<DotCompactionListItem>>(`/dots/${enc(dotId ?? "")}/compactions`),
    enabled: !!dotId,
    // SSE 推来的新记录追加在缓存列表末尾：按开始时间重新排成新的在前（和服务端一致）
    select: (d) => ({ ...d, items: [...d.items].sort((a, b) => b.startedAt.localeCompare(a.startedAt)) }),
  });
}

/** 一次压缩（带摘要全文），展开时才拉。 */
export function useDotCompaction(compactionId: string | null, enabled = true) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.dotCompaction(compactionId ?? ""),
    queryFn: () => api.get<DotCompaction>(`/dot-compactions/${enc(compactionId ?? "")}`),
    enabled: !!compactionId && enabled,
  });
}
