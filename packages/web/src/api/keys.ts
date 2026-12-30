// SPDX-License-Identifier: GPL-3.0-or-later
// TanStack Query 的查询键。列表一律是 [名字, 筛选条件]，筛选条件的字段名和实体字段同名，
// 这样事件带来的快照可以直接判断"该不该出现在这个列表里"（见 cacheUpdates.ts）。
// 不是实体字段的筛选（Agent 的 owner、untracked，Dot 消息的 dotId）在 cacheUpdates.ts 的 LIST_MATCHERS 里另算。
import type { Settings, WorkOrder } from "@opendots/contracts";
import type { ApiClient } from "./client.ts";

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
  | "merges"
  | "dotMails"
  | "infoTasks"
  | "memoryRepos"
  | "dotCompactions"
  | "skillPackages"
  | "modelProfiles"
  | "workflows"
  | "workflowArtifacts"
  | "runtimes";

const list = (name: ListName, filter: ListFilter = {}) => [name, filter] as const;

export type AgentListFilter = {
  dotId?: string;
  workOrderId?: string;
  status?: string;
  owner?: "none";
  untracked?: "1";
};

export type WorkOrderListFilter = {
  dotId?: string;
  status?: string;
  issuerDotId?: string;
  origin?: string;
};

export type WorkOrderIndexEntry = Pick<WorkOrder, "id" | "title" | "createdAt">;

export const qk = {
  quotas: () => ["quotas"] as const,
  dotQuotas: (id?: string) => id ? ["quotas", "dot", id] as const : ["quotas", "dot"] as const,
  system: () => ["system"] as const,
  settings: () => ["settings"] as const,
  projects: () => list("projects"),
  project: (id: string) => ["project", id] as const,
  commandConfigs: (projectId: string) => list("commandConfigs", { projectId }),
  workspaces: (filter: { projectId?: string } = {}) => list("workspaces", filter),
  dots: () => list("dots"),
  archivedDots: () => ["archivedDots"] as const,
  dot: (id: string) => ["dot", id] as const,
  /** 层级图（GET /dots/hierarchy），由事件就地修补（lib/hierarchy.ts）。 */
  hierarchy: () => ["hierarchy"] as const,
  dotSessions: (dotId: string) => list("dotSessions", { dotId }),
  /** 分页（useInfiniteQuery）。 */
  dotMessages: (dotId: string, sessionId: string) => ["dotMessages", dotId, sessionId] as const,
  /** 分页（useInfiniteQuery）：一个会话从第 fromOrdinal 条起的消息（存记忆那一轮）。只读旧会话，不跟事件流。 */
  dotMessagesFrom: (dotId: string, sessionId: string, fromOrdinal: number) => ["dotMessagesFrom", dotId, sessionId, fromOrdinal] as const,
  deliveries: (dotId: string, status?: string) => list("deliveries", { dotId, status }),
  workOrders: (filter: WorkOrderListFilter = {}) => list("workOrders", filter),
  // 和完整列表共用失效前缀。最后一项只区分投影，不参与实体筛选。
  workOrderIndex: () => ["workOrders", {}, "index"] as const,
  /** WorkOrderDetail：任务单本身加上名下的 Agent、信息搜集任务和 Dot 消息。 */
  workOrder: (id: string) => ["workOrder", id] as const,
  agents: (filter: AgentListFilter = {}) => list("agents", filter),
  agent: (id: string) => ["agent", id] as const,
  agentHostEnvironment: (id: string) => ["agentHostEnvironment", id] as const,
  skillPackages: () => list("skillPackages"),
  skillPackage: (id: string) => ["skillPackage", id] as const,
  modelProfiles: () => list("modelProfiles"),
  modelProfile: (id: string) => ["modelProfile", id] as const,
  workflows: (filter: { workOrderId?: string; dotId?: string } = {}) => list("workflows", filter),
  workflow: (id: string) => ["workflow", id] as const,
  workflowArtifacts: (workflowId: string) => list("workflowArtifacts", { workflowId }),
  workflowArtifact: (id: string) => ["workflowArtifact", id] as const,
  agentTurns: (agentId: string) => list("agentTurns", { agentId }),
  /** 分页（useInfiniteQuery）。 */
  agentItems: (agentId: string) => ["agentItems", agentId] as const,
  turnReport: (agentId: string, turnId: string) => ["turnReport", agentId, turnId] as const,
  requests: (filter: { status?: string } = {}) => list("requests", filter),
  notifications: (filter: { status?: string } = {}) => list("notifications", filter),
  merges: (filter: { projectId?: string } = {}) => list("merges", filter),
  merge: (id: string) => ["merge", id] as const,
  checkRun: (id: string) => ["checkRun", id] as const,
  /** dotId 匹配发件方或收件方。 */
  dotMails: (filter: { dotId?: string; workOrderId?: string } = {}) => list("dotMails", filter),
  infoTasks: (filter: { dotId?: string; status?: string } = {}) => list("infoTasks", filter),
  infoTask: (id: string) => ["infoTask", id] as const,
  /** 分页（useInfiniteQuery），工具调用记录没有事件，任务更新时重新拉。 */
  infoLog: (id: string) => ["infoLog", id] as const,
  infoPage: (id: string, n: number) => ["infoPage", id, n] as const,
  /** 实际存下的网页（不含正文）：没有事件，任务更新时重新拉。 */
  infoPages: (id: string) => ["infoPages", id] as const,
  // ---- 里程碑 3（m3-spec 9.2） ----
  /** 一个 Dot 的记忆列表；filter 是查询参数（q、type、status、sort）。记忆的事件来了按 ["memories", dotId] 整个重新拉。 */
  memories: (dotId: string, filter: MemoryListFilter = {}) => ["memories", dotId, filter] as const,
  memoriesOf: (dotId: string) => ["memories", dotId] as const,
  /** MemoryDetail：全文和使用次数。 */
  memory: (id: string) => ["memory", id] as const,
  memoryIndex: (dotId: string) => ["memoryIndex", dotId] as const,
  /** 分页（useInfiniteQuery）：按仓库（scope）或者按一条记忆（memoryId）。 */
  memoryWrites: (filter: { scope?: string; memoryId?: string }) => ["memoryWrites", filter] as const,
  /** MemoryWriteDetail：一次写入和上一次，不会变。 */
  memoryWrite: (id: string) => ["memoryWrite", id] as const,
  memoryRepos: () => list("memoryRepos"),
  userProfile: () => ["userProfile"] as const,
  dotCompactions: (dotId: string) => list("dotCompactions", { dotId }),
  /** DotCompaction（带摘要全文）。 */
  dotCompaction: (id: string) => ["dotCompaction", id] as const,
  // ---- 里程碑 4（m4-spec 11.1）：外部智能体条目。GET /system 的 runtimes 另由 cacheUpdates.ts 跟着改。 ----
  runtimes: () => list("runtimes"),
  runtime: (id: string) => ["runtime", id] as const,
  /** 最近一次安装的结果（GET /runtimes/:id/install，只在内存里，没有事件：装的时候轮询）。 */
  runtimeInstall: (id: string) => ["runtimeInstall", id] as const,
  // ---- 里程碑 7（m7-spec 13.1）：机器页（GET /machines 的 MachineView）。事件来了整个重拉（cacheUpdates.ts）。 ----
  machines: () => ["machines"] as const,
  /** 这台服务器上最近几次 clone 的进度（GET /machines/:id/clones，只在服务端内存里，没有事件：clone 着的时候轮询，m7-spec 第 10 节）。 */
  machineClones: (machineId: string) => ["machineClones", machineId] as const,
  /** 当 Dot 的大脑时会被带进上下文的用户级说明文件（GET /runtimes/:id/user-instructions，服务端每次现查，没有事件）。 */
  runtimeUserInstructions: (id: string) => ["runtimeUserInstructions", id] as const,
  /** 官方 ACP 注册表（GET /acp-registry，后台缓存 10 分钟）。 */
  acpRegistry: () => ["acpRegistry"] as const,
  // ---- 里程碑 5（m5-spec 5.11、11.1）：外部程序令牌和网页会话。列表上有服务端算的字段（最后使用、配对码到期），
  // api_token.updated 来了整个重新拉（cacheUpdates.ts）。 ----
  apiTokens: () => ["apiTokens"] as const,
  /** 令牌最近的操作（命令回执，没有事件：打开详情时拉）。 */
  apiTokenActivity: (id: string) => ["apiTokenActivity", id] as const,
  webSessions: () => ["webSessions"] as const,
  // ---- 里程碑 5（m5-spec 2.16、6、7）：大脑卡片、花费、定时任务。都有服务端算的字段，相关的事件来了整个重新拉（cacheUpdates.ts）。 ----
  /** GET /dots/:id/brain（外部大脑的 Dot）。 */
  dotBrain: (dotId: string) => ["dotBrain", dotId] as const,
  /** GET /dots/:id/costs；不带 dotId 是全部 Dot 的。 */
  dotCosts: (dotId?: string) => (dotId === undefined ? (["dotCosts"] as const) : (["dotCosts", dotId] as const)),
  /** GET /costs；不带查询是全部。 */
  costs: (q?: Readonly<Record<string, string | undefined>>) => (q === undefined ? (["costs"] as const) : (["costs", q] as const)),
  /** GET /schedules 和 POST /schedules/preview；schedules() 是全部。 */
  schedules: () => ["schedules"] as const,
  scheduleList: (f: Readonly<Record<string, string | undefined>>) => ["schedules", "list", f] as const,
  schedulePreview: (b: unknown) => ["schedules", "preview", b] as const,
  // ---- 里程碑 5（m5-spec 9、10、11.1）：密钥库、数据目录。都是服务端按状态算的，相关的事件来了整个重新拉（cacheUpdates.ts）。 ----
  /** GET /vault。 */
  vault: () => ["vault"] as const,
  /** GET /data-dir（各部分大小服务端缓存一分钟）。 */
  dataDir: () => ["dataDir"] as const,
  // ---- 里程碑 6（m6-spec 6.3、10.1）：登录时自启。以注册表为准，每次问托盘，没有事件（api/autostart.ts）。 ----
  /** GET /autostart。 */
  autostart: () => ["autostart"] as const,
};

/**
 * GET /settings 的查询（useSettings 和系统通知器共用）。gcTime 是 Infinity：系统通知要按服务端的开关和"只显示种类"来弹
 * （m5-spec 8.2、8.3），哪个页面都开着时也不能被清掉；settings.updated 事件会就地改它。
 */
export function settingsQuery(api: ApiClient) {
  return { queryKey: qk.settings(), queryFn: () => api.get<Settings>("/settings"), gcTime: Infinity };
}

export type MemoryListFilter = { q?: string; type?: string; status?: string; sort?: string };

/** 列表接口的返回（routes.ts：{ items, nextCursor }）。 */
export interface ListPage<T> {
  items: T[];
  nextCursor?: string | null;
}
