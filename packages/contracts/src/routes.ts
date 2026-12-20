// SPDX-License-Identifier: GPL-3.0-or-later
// REST 路由表（m1-spec 7.2）。server 的 HTTP 层按它注册路由，网页按它调用。
// 写操作都是命令：请求体是命令 payload 加上 commandId（没有请求体的放在 Idempotency-Key 头里），
// 路径参数会合并进 payload（比如 /agents/{id}/stop 的 id → agentId）。
// 成功返回 CommandResponse；失败返回 ApiError（400 bad_request、401、403、404 not_found、409 rejected/invalid_state/conflict）。
// 列表返回 { items, nextCursor }；分页的读接口用 ?after=&limit=。
import type { CommandType } from "./commands.ts";
import type { AgentStatus, ApiTokenScope, DotRole, DotStatus, Gate, VaultMode, WorkOrderOrigin, WorkOrderStatus } from "./enums.ts";
import type { Agent, AgentRuntime, Dot, DotCompaction, DotMail, InfoTask, Memory, MemoryUsage, MemoryWrite, PlatformPause, WorkOrder } from "./entities.ts";
import type { AutostartAction, AutostartStatus } from "./control.ts";
import type { McpAllowedTool } from "./settings.ts";

export interface CommandRoute {
  method: "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  command: CommandType;
  /** 路径参数名 → payload 字段名。 */
  params: Record<string, string>;
  /** 由服务端补上的 payload 字段（比如 from: "user"、by: "user"）。 */
  fixed?: Record<string, unknown>;
  /**
   * 外部程序令牌要什么档位（m5-spec 5.4）：operate 可操作、admin 管理、web 只认网页会话（令牌一律 403）。必须写。
   * 读路由都是只读档。HTTP 层和 MCP 按它先挡一次，决策函数按 CLIENT_COMMAND_SCOPE 兜底。
   */
  tokenScope: RouteTokenScope;
}

/** 路由要的令牌档位（m5-spec 5.4）。 */
export type RouteTokenScope = "operate" | "admin" | "web";

export const COMMAND_ROUTES: readonly CommandRoute[] = [
  { method: "POST", path: "/goals", command: "goal.create", params: {}, tokenScope: "web" },
  { method: "POST", path: "/work-orders/:id/reassign", command: "work_order.reassign", params: { id: "workOrderId" }, tokenScope: "web" },
  { method: "POST", path: "/goals/:id/control", command: "goal.control", params: { id: "goalId" }, tokenScope: "web" },
  { method: "POST", path: "/goals/:id/extend", command: "goal.extend", params: { id: "goalId" }, tokenScope: "web" },
  { method: "POST", path: "/work-orders/:id/review", command: "work_order.review", params: { id: "workOrderId" }, tokenScope: "web" },
  { method: "POST", path: "/work-orders/:id/control", command: "work_order.control", params: { id: "workOrderId" }, tokenScope: "web" },
  { method: "POST", path: "/work-orders/:id/merge", command: "work_order.merge", params: { id: "workOrderId" }, tokenScope: "web" },
  { method: "POST", path: "/work-orders/:id/reconcile-cost", command: "work_order.reconcile_cost", params: { id: "workOrderId" }, tokenScope: "web" },
  { method: "POST", path: "/work-orders/:id/dispatch", command: "work_order.dispatch", params: { id: "workOrderId" }, tokenScope: "web" },
  { method: "POST", path: "/skills", command: "skill.install", params: {}, tokenScope: "web" },
  { method: "POST", path: "/skills/:id/enabled", command: "skill.set_enabled", params: {id:"id"}, tokenScope: "web" },
  { method: "POST", path: "/model-profiles", command: "model_profile.upsert", params: {}, tokenScope: "web" },
  { method: "DELETE", path: "/model-profiles/:id", command: "model_profile.delete", params: {id:"id"}, tokenScope: "web" },
  { method: "POST", path: "/workflows", command: "workflow.propose", params: {}, tokenScope: "web" },
  { method: "POST", path: "/workflows/:id/advance", command: "workflow.advance", params: {id:"workflowId"}, tokenScope: "web" },
  { method: "POST", path: "/workflows/:id/cancel", command: "workflow.cancel", params: {id:"workflowId"}, tokenScope: "web" },
  { method: "POST", path: "/system/codex/windows-sandbox/setup", command: "codex.windows_sandbox.setup", params: {}, tokenScope: "web" },
  { method: "POST", path: "/projects", command: "project.create", params: {}, tokenScope: "admin" },
  { method: "PATCH", path: "/projects/:id", command: "project.update", params: { id: "projectId" }, tokenScope: "admin" },
  { method: "POST", path: "/projects/:id/command-configs", command: "command_config.propose", params: { id: "projectId" }, tokenScope: "admin" },
  { method: "DELETE", path: "/workspaces/:id", command: "workspace.remove", params: { id: "workspaceId" }, tokenScope: "admin" },
  { method: "POST", path: "/workspaces/:id/reinit", command: "workspace.reinit", params: { id: "workspaceId" }, tokenScope: "admin" },
  { method: "POST", path: "/dots", command: "dot.create", params: {}, tokenScope: "admin" },
  { method: "PATCH", path: "/dots/:id", command: "dot.update", params: { id: "dotId" }, tokenScope: "admin" },
  { method: "POST", path: "/dots/:id/pause", command: "dot.pause", params: { id: "dotId" }, fixed: { reason: "user" }, tokenScope: "operate" },
  { method: "POST", path: "/dots/:id/archive", command: "dot.archive", params: { id: "dotId" }, tokenScope: "web" },
  { method: "POST", path: "/dots/:id/resume", command: "dot.resume", params: { id: "dotId" }, tokenScope: "operate" },
  { method: "POST", path: "/dots/:id/retry", command: "dot.retry", params: { id: "dotId" }, tokenScope: "operate" },
  { method: "POST", path: "/dots/:id/sessions", command: "dot.session.start_new", params: { id: "dotId" }, tokenScope: "operate" },
  { method: "POST", path: "/dots/:id/messages", command: "dot.message.send", params: { id: "dotId" }, tokenScope: "operate" },
  { method: "POST", path: "/work-orders/:id/cancel", command: "work_order.cancel", params: { id: "workOrderId" }, fixed: { by: "user" }, tokenScope: "operate" },
  { method: "POST", path: "/agents/:id/messages", command: "agent.message.send", params: { id: "agentId" }, fixed: { from: "user" }, tokenScope: "operate" },
  { method: "POST", path: "/agents/:id/interrupt", command: "agent.interrupt", params: { id: "agentId" }, tokenScope: "operate" },
  { method: "POST", path: "/agents/:id/stop", command: "agent.stop", params: { id: "agentId" }, fixed: { by: "user" }, tokenScope: "operate" },
  { method: "POST", path: "/agents/:id/reopen", command: "agent.reopen", params: { id: "agentId" }, tokenScope: "operate" },
  // ---- 里程碑 2（m2-spec 8.1） ----
  { method: "POST", path: "/agents", command: "agent.create", params: {}, tokenScope: "operate" },
  { method: "POST", path: "/agents/:id/handover", command: "agent.handover", params: { id: "agentId" }, tokenScope: "operate" },
  { method: "POST", path: "/agents/:id/archive", command: "agent.archive", params: { id: "agentId" }, tokenScope: "operate" },
  { method: "POST", path: "/agents/:id/host-environment/clean", command: "agent.environment.clean", params: { id: "agentId" }, tokenScope: "operate" },
  { method: "POST", path: "/workspaces", command: "workspace.create", params: {}, tokenScope: "admin" },
  { method: "POST", path: "/info-tasks/:id/stop", command: "info.stop", params: { id: "infoTaskId" }, tokenScope: "operate" },
  // ---- 里程碑 3（m3-spec 9.1）：你在网页上写记忆和档案，by 固定为 user ----
  { method: "POST", path: "/dots/:id/memories", command: "memory.create", params: { id: "dotId" }, fixed: { by: "user" }, tokenScope: "admin" },
  { method: "PATCH", path: "/memories/:id", command: "memory.update", params: { id: "memoryId" }, fixed: { by: "user" }, tokenScope: "admin" },
  { method: "POST", path: "/memories/:id/delete", command: "memory.delete", params: { id: "memoryId" }, fixed: { by: "user" }, tokenScope: "admin" },
  { method: "POST", path: "/memory-writes/:id/revert", command: "memory.revert", params: { id: "writeId" }, tokenScope: "admin" },
  { method: "PATCH", path: "/user-profile", command: "user_profile.update", params: {}, fixed: { by: "user" }, tokenScope: "admin" },
  {
    method: "POST",
    path: "/dots/:id/compact",
    command: "dot.compact",
    params: { id: "dotId" },
    fixed: { trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null },
    tokenScope: "operate",
  },
  { method: "POST", path: "/requests/:id/respond", command: "request.respond", params: { id: "requestId" }, fixed: { by: "user" }, tokenScope: "operate" },
  // 不跑检查直接合并（m4-spec 第 10 节）：只有你能发，HTTP 的发出方就是用户。
  { method: "POST", path: "/merges/:id/skip-checks", command: "branch.merge.skip_checks", params: { id: "mergeId" }, tokenScope: "web" },
  { method: "POST", path: "/notifications/:id/read", command: "notification.read", params: { id: "notificationId" }, tokenScope: "operate" },
  { method: "PATCH", path: "/settings", command: "settings.update", params: {}, tokenScope: "admin" },
  // 密钥：请求体是 { commandId, value }，服务端先加密再提交 secret.put（D-72：没有读取接口）。
  { method: "PUT", path: "/secrets/:name", command: "secret.put", params: { name: "name" }, tokenScope: "admin" },
  { method: "DELETE", path: "/secrets/:name", command: "secret.delete", params: { name: "name" }, tokenScope: "admin" },
  { method: "POST", path: "/maintenance/purge-leak", command: "secret.purge_leak", params: {}, tokenScope: "web" },
  // ---- 里程碑 5（m5-spec 11.1）。dot.resume 带 overCap（放行）、schedule.create 带 fromRequestId（批准）要的档位更高，
  // 由决策函数按字段核对（D 块）。 ----
  { method: "POST", path: "/work-orders/:id/budget", command: "work_order.set_budget", params: { id: "workOrderId" }, tokenScope: "admin" },
  { method: "POST", path: "/schedules", command: "schedule.create", params: {}, tokenScope: "admin" },
  { method: "POST", path: "/schedules/:id/update", command: "schedule.update", params: { id: "scheduleId" }, tokenScope: "admin" },
  { method: "POST", path: "/schedules/:id/pause", command: "schedule.pause", params: { id: "scheduleId" }, tokenScope: "admin" },
  { method: "POST", path: "/schedules/:id/resume", command: "schedule.resume", params: { id: "scheduleId" }, tokenScope: "admin" },
  { method: "POST", path: "/schedules/:id/delete", command: "schedule.delete", params: { id: "scheduleId" }, tokenScope: "admin" },
  // 令牌的新建、修改、吊销只能在网页上做（m5-spec 5.2）。新建的响应多带配对码，由 D 块的 http/api-tokens.ts 处理。
  { method: "POST", path: "/api-tokens", command: "api_token.create", params: {}, tokenScope: "web" },
  { method: "PATCH", path: "/api-tokens/:id", command: "api_token.update", params: { id: "tokenId" }, tokenScope: "web" },
  { method: "POST", path: "/api-tokens/:id/revoke", command: "api_token.revoke", params: { id: "tokenId" }, tokenScope: "web" },
  // ---- 里程碑 6（m6-spec 4.7、10.1）：全局暂停、继续只能在网页会话里做（令牌 403，它会停掉所有人的活，和 D-293 同一类）。
  // 托盘经控制通道提交（via: "tray"），不走这两条路由；这里把 via 固定成 web，网页冒充不了托盘。 ----
  { method: "POST", path: "/platform/pause", command: "platform.pause", params: {}, fixed: { via: "web" }, tokenScope: "web" },
  { method: "POST", path: "/platform/resume", command: "platform.resume", params: {}, fixed: { via: "web" }, tokenScope: "web" },
  // ---- 里程碑 7（m7-spec 12.2、13.1、14.3）：机器的命令只有你在网页上能发，管理员令牌也发不了（D-352），一律 web。 ----
  { method: "POST", path: "/machines", command: "machine.create", params: {}, tokenScope: "web" },
  { method: "PATCH", path: "/machines/:id", command: "machine.update", params: { id: "machineId" }, tokenScope: "web" },
  { method: "DELETE", path: "/machines/:id", command: "machine.delete", params: { id: "machineId" }, tokenScope: "web" },
  { method: "POST", path: "/machines/:id/confirm-host-key", command: "machine.confirm_host_key", params: { id: "machineId" }, tokenScope: "web" },
  { method: "POST", path: "/machines/:id/confirm-identity", command: "machine.confirm_identity", params: { id: "machineId" }, tokenScope: "web" },
  { method: "POST", path: "/machines/:id/connect", command: "machine.connect", params: { id: "machineId" }, tokenScope: "web" },
  { method: "POST", path: "/machines/:id/disconnect", command: "machine.disconnect", params: { id: "machineId" }, tokenScope: "web" },
  { method: "POST", path: "/machines/:id/abandon-processes", command: "machine.abandon_processes", params: { id: "machineId" }, tokenScope: "web" },
  { method: "POST", path: "/machines/:id/install-claude-sdk", command: "machine.install_claude_sdk", params: { id: "machineId" }, tokenScope: "web" },
  { method: "POST", path: "/machines/:id/refresh", command: "machine.refresh", params: { id: "machineId" }, tokenScope: "web" },
  // 在服务器上 clone（m7-spec 第 10 节，D-354）：只有你在网页上能发。结果带 effectId，进度在 GET /machines/:id/clones。
  { method: "POST", path: "/machines/:id/clone", command: "project.clone", params: { id: "machineId" }, tokenScope: "web" },
];

/** 读接口（GET）。返回读模型里的实体（contracts/entities.ts）。 */
export const READ_ROUTES = [
  "/skills", "/skills/:id", "/model-profiles", "/workflows", "/workflows/:id", "/workflows/:id/artifacts", "/workflow-artifacts/:id",
  "/system", // SystemInfo
  "/projects", // { items: Project[] }
  "/projects/:id", // Project
  "/projects/:id/command-configs", // { items: CommandConfig[] }
  "/workspaces", // ?projectId= → { items: (Workspace & { diskUsageBytes: number | null })[] }
  "/dots", // ?status=&role=&archived=true（默认只列未归档的 Dot） → { items: DotListItem[] }
  "/dots/hierarchy", // DotHierarchy（m2-spec 8.1）
  "/dots/:id", // Dot
  "/dots/:id/sessions", // { items: DotSession[] }
  "/dots/:id/sessions/:sid/messages", // ?after=&limit= → { items: DotMessage[], nextCursor }
  "/dots/:id/deliveries", // ?status= → { items: Delivery[] }
  "/work-orders", // ?dotId=&status=&issuerDotId=&origin= → { items: WorkOrder[] }
  "/work-orders/:id", // WorkOrderDetail（m2-spec 8.1）
  "/agents", // ?dotId=&workOrderId=&status=&owner=none&untracked=1 → { items: Agent[] }
  "/agents/:id", // Agent
  "/agents/:id/host-environment", // 平台管理的电脑任务环境、路径与占用
  "/agents/:id/turns", // { items: AgentTurn[] }
  "/agents/:id/items", // ?after=&limit= → { items: Item[], nextCursor }
  "/agents/:id/items/:itemId/output", // text/plain
  "/agents/:id/turns/:turnId/report", // { report: Report | null, fullText: string | null }
  "/requests", // ?status= → { items: Request[] }
  "/notifications", // ?status= → { items: Notification[] }
  "/check-runs/:id", // CheckRun
  "/check-runs/:id/output", // ?index= → text/plain
  "/merges", // ?projectId= → { items: Merge[] }
  "/merges/:id", // Merge
  "/settings", // Settings
  "/dot-mails", // ?dotId=&workOrderId= → { items: DotMail[] }（dotId 匹配发件方或收件方）
  "/info-tasks", // ?dotId=&status= → { items: InfoTask[] }
  "/info-tasks/:id", // InfoTask
  "/info-tasks/:id/log", // ?after=&limit= → { items: InfoLogEntry[], nextCursor }
  "/info-tasks/:id/pages", // { items: InfoPageSummary[], nextCursor: null }：实际存下的网页，按编号（抓取失败的不在里面）
  "/info-tasks/:id/pages/:n", // InfoPage（JSON，不按 HTML 返回，m2-spec 8.2）
  // ---- 里程碑 3（m3-spec 9.1） ----
  "/dots/:id/memories", // ?q=&type=&status=&sort= → { items: MemoryListItem[] }（status 默认 live；sort 是 updated、used、title）
  "/dots/:id/memory-index", // MemoryIndexResponse："Dot 看到的索引"（现在生成的）
  "/dots/:id/compactions", // { items: DotCompactionListItem[] }，新的在前，不带摘要全文
  "/memories/:id", // MemoryDetail
  "/memory-writes", // ?scope=&memoryId=&before=&limit= → { items: MemoryWrite[], nextCursor }，新的在前
  "/memory-writes/:id", // MemoryWriteDetail
  "/memory-repos", // { items: MemoryRepo[] }
  "/user-profile", // UserProfile
  "/dot-compactions/:id", // DotCompaction（带摘要全文）
  // ---- 里程碑 5（m5-spec 11.1） ----
  "/dots/:id/brain", // 外部大脑的状态和如实标注（m5-spec 2.16）：server 的 http/dot-brain.ts 的 DotBrainResponse；API 大脑的 Dot 404
  // ---- 里程碑 7（m7-spec 13.1） ----
  "/machines", // { items: MachineView[] }（machine.ts）：机器加上检测表、没确认清掉的进程、实例编号、排着的动作
  "/machines/:id", // MachineView
  "/events", // SSE（7.3）
] as const;

/**
 * 不是命令、但会联网或可能花钱的 POST 接口（m2-spec 8.1）。和写接口一样校验 Origin，不产生事件。
 * 实现在 server/src/http/info-probes.ts。
 */
export const PROBE_ROUTES = [
  { method: "POST", path: "/info/search-test" }, // InfoSearchTestRequest → InfoSearchTestResponse
  { method: "POST", path: "/info/mcp-servers/:id/tools" }, // 无请求体 → McpToolsResponse
] as const;

/** POST /info/search-test 的请求体：用一个搜索来源试搜一次。 */
export interface InfoSearchTestRequest {
  sourceId: string;
  query: string;
}
/** 搜索来源返回的一条结果（m2-spec 4.3 第 1 条）。 */
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}
export interface InfoSearchTestResponse {
  hits: SearchHit[];
}
/**
 * POST /info/mcp-servers/:id/tools 的返回：服务列出的工具和它们的哈希，给你勾选。
 * 每项是存进设置的那几项（McpAllowedTool），再加上对方自称的 title 和 annotations 里的几个提示（MCP 服务给了才有，
 * 只给你参考、不当依据，m2-spec 4.3 第 4 条）。勾选时存进设置的仍只是 McpAllowedTool 的字段。
 */
export interface McpToolsResponse {
  tools: (McpAllowedTool & {
    title?: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  })[];
}

/**
 * GET /dots 的每一项：Dot 加上当前会话的 toolsetVersion（没有会话为 null），
 * 和当前会话的压缩触发点 token 数（m3-spec 9.1，网页算百分比用；算不出时为 null），
 * 以及模型的上下文窗口 token 数（0 表示模型没报窗口，网页提示按 warnAbsoluteTokens 触发压缩，m3-spec 7.1、9.2）。
 * 外部大脑（m5-spec 2.11）：窗口是对方上报的（Dot 上覆盖的优先），还没上报为 null；触发点按 min(窗口, 对方自动压缩的阈值) 算。
 */
export type DotListItem = Dot & { toolsetVersion: number | null; compactionTrigger: number | null; contextWindow: number | null };

/** GET /dots/:id/memories 的每一项（m3-spec 9.1）：Memory 去掉正文，加上使用次数和最后使用时间。 */
export type MemoryListItem = Omit<Memory, "body"> & { useCount: number; lastUsedAt: string | null };
/** GET /memories/:id 的返回：全文和使用次数（还没被读过时为 null）。 */
export interface MemoryDetail {
  memory: Memory;
  usage: MemoryUsage | null;
}
/** GET /dots/:id/memory-index 的返回：buildMemoryIndex 现在生成的索引（m3-spec 4.4）。 */
export interface MemoryIndexResponse {
  text: string;
  total: number;
  shown: number;
  truncated: boolean;
  bytes: number;
}
/** GET /memory-writes/:id 的返回：这次写入和上一次（prevWriteId，网页比较前后）。 */
export interface MemoryWriteDetail {
  write: MemoryWrite;
  previous: MemoryWrite | null;
}
/** GET /dots/:id/compactions 的每一项：不带摘要全文。 */
export type DotCompactionListItem = Omit<DotCompaction, "summary">;

/**
 * GET /work-orders/:id 的返回（m2-spec 8.1）。计划、结果、待决策问题、引用、转交的报告清单（`forwardedReports`）、
 * 停滞计数都在 WorkOrder 本身上；另外带上名下的 Agent、信息搜集任务和相关的 Dot 消息（挂在这张单上的 DotMail）。
 * 转交报告的全文用已有的 `/agents/:id/turns/:turnId/report`。WorkOrder 的字段照旧放在最外层，M1 的网页照样能读。
 */
export type WorkOrderDetail = WorkOrder & {
  agents: Agent[];
  infoTasks: InfoTask[];
  dotMails: DotMail[];
  /** 里程碑 5（m5-spec 6.7、11.2）：平台算好的花费（core 的 workOrderCostParts，网页不自己加总）。老的后台没有。 */
  cost?: WorkOrderCost;
  goalCost?: {
    totalUsd: number; reservedUsd: number; unresolved: number; unmetered: number;
    pending: { turnId: string; expectedSeq: number | null; knownUsd: number; startedAt: string }[];
  };
  managedMerges?: { id: string; status: string; message: string | null; targetBranch: string }[];
};

/** 任务单已经花了多少：按开始时归属的 Agent 轮次、信息搜集和自动审核，不含 Dot 自己的对话。 */
export interface WorkOrderCost {
  totalUsd: number;
  agentsUsd: number;
  infoUsd: number;
  /** 自动审核费用；旧服务端没有此项。 */
  reviewUsd?: number;
}

/** GET /dots/hierarchy 的返回（m2-spec 8.1、8.2 的层级图）。 */
export interface DotHierarchy {
  chief: HierarchyDot | null;
  specialists: HierarchyDot[];
  /** 没有 Dot 的 Agent（你直接建的，还没交给 Dot）。 */
  unownedAgents: HierarchyAgent[];
}
export interface HierarchyDot {
  id: string;
  name: string;
  role: DotRole;
  status: DotStatus;
  toolsetVersion: number | null;
  /** 在办的任务单（办理的；总 Dot 是它下发的）。 */
  workOrders: { id: string; title: string; status: WorkOrderStatus; origin: WorkOrderOrigin; dotId: string; issuerDotId: string | null }[];
  /** 没归档的 Agent。 */
  agents: HierarchyAgent[];
}
export interface HierarchyAgent {
  id: string;
  title: string;
  status: AgentStatus;
  workOrderId: string | null;
  /** 交接过来（takenOverAt 有值）、没挂任务单、没归档（m2-spec 2.3，core 的 isUntrackedAgent）。 */
  untracked: boolean;
}

/** 信息搜集的一条工具调用记录（`<数据目录>/info/<id>/log.jsonl` 的一行，m2-spec 4.1 第 7 条）。 */
export interface InfoLogEntry {
  /** 从 1 开始的序号，分页用。 */
  seq: number;
  at: string;
  tool: string;
  /** 脱敏后的参数。 */
  params: unknown;
  resultChars: number;
  durationMs: number;
  /** 发出去的内容（搜索词、抓取的网址、MCP 工具的参数）。 */
  outbound: boolean;
  error: string | null;
}

/**
 * GET /info-tasks/:id/pages 的每一项：实际存下的一个网页（`pages/<n>.md`），按 n 从小到大。
 * 抓取失败（HTTP 错误、连不上、内容类型不支持、转换失败）也计入 usage.pagesFetched、占掉一个编号，但不存网页，
 * 所以编号可能不连续，个数也可能比 pagesFetched 少；网页按这个列表列"抓到的网页"，不按 1..pagesFetched 推算。
 * url、title 取元数据文件 `pages/<n>.json`，没有时为空串（正文和完整的元数据用 `/info-tasks/:id/pages/:n` 读）。
 */
export interface InfoPageSummary {
  n: number;
  url: string;
  title: string;
}

/** GET /info-tasks/:id/pages/:n 的返回：抓到的网页。 */
export interface InfoPage {
  n: number;
  url: string;
  title: string;
  markdown: string;
}

/** GET /system 的返回。 */
export interface SystemInfo {
  version: string;
  dataDir: string;
  platform: string;
  checks: {
    node: { version: string; ok: boolean };
    /** trigram：FTS5 的 trigram 分词器（m3-spec 4.3），记忆的全文检索要它。 */
    sqlite: { version: string | null; fts5: boolean; trigram: boolean };
    git: { version: string | null; ok: boolean };
  };
  codex: {
    version: string | null;
    loggedIn: boolean | null;
    /** 可选模型（model/list）。 */
    models: string[];
    windowsSandbox: unknown;
    message: string | null;
  };
  maxConcurrentAgents: number;
  runningAgents: number;
  /**
   * 外部智能体条目（m4-spec 7.3、11.1）：已有的加上还没补齐的内置条目（core 的 allRuntimes），内置的在前。
   * 可选：老的后台没有这一项。
   */
  runtimes?: AgentRuntime[];
  // ---- 里程碑 5（m5-spec 10.8）。可选：老的后台没有。 ----
  /** 服务的关口。 */
  gate?: Gate;
  vault?: { mode: VaultMode; state: "unlocked" | "locked" };
  /**
   * 数据目录的来源和主密钥位置（m5-spec 10.8 的 dataDir {path, source, masterKeyFile}）。上面的 dataDir 是里程碑 1 起就有的
   * 路径字符串，网页已经在用，所以另起这个名字。
   */
  dataDirInfo?: { path: string; source: "env" | "pointer" | "default"; masterKeyFile: string };
  // ---- 里程碑 6（m6-spec 10.1）。可选：老的后台没有。 ----
  /** 安装方式和位置（server 的 runtime/layout.ts，打包版读 build.json）。 */
  install?: InstallInfo;
  /** 有没有托盘经控制通道连着（m6-spec 4.5、5.3）。 */
  tray?: { connected: boolean; trayVersion: string | null };
  /** 全局暂停的标记（m6-spec 4.7）：读模型 platform_state 的 paused 行，没暂停为 null。 */
  paused?: PlatformPause | null;
}

/**
 * 安装方式（m6-spec 2.1）：安装程序装的、Windows 压缩包、Linux 压缩包、开发时直接跑源码。
 * 网页按它显示安装方式，自启按它决定默认值（第 6.4 节）。
 */
export type InstallChannel = "installer" | "zip" | "tar" | "dev";

/**
 * GET /system 的 install（m6-spec 10.1）。开发版 channel 是 dev，installDir、appDir、commit、builtAt 为 null；
 * nodePath 一直是跑服务的那个 Node（process.execPath）。
 */
export interface InstallInfo {
  channel: InstallChannel;
  installDir: string | null;
  appDir: string | null;
  nodePath: string;
  nodeVersion: string;
  arch: string;
  commit: string | null;
  builtAt: string | null;
}

// ---------- 登录时自动启动（m6-spec 6.2、6.3、10.1） ----------

/**
 * GET /api/v1/autostart 的返回，POST 也返回改完以后的这一份。只给网页会话；不进事件库（是系统状态，不是 OpenDots 的数据）。
 * 服务经控制通道问托盘（autostart.query），2 秒没回就是 unsupported 加原因。状态以注册表为准，库里不另存。
 */
export interface AutostartInfo {
  status: AutostartStatus;
  /** 这一份 OpenDots 写进 Run 的命令（托盘报的 selfCommand）；没有托盘连着为 null。 */
  command: string | null;
  /** other_copy、moved 时 Run 里指向的那个 exe。 */
  otherPath: string | null;
  /** 说明：unsupported 的原因、命令超过 260 个字符写不进去等；没有为 null。 */
  limitNote: string | null;
}

/** POST /api/v1/autostart 的请求体（m6-spec 6.2 的四种动作）。reenable 只在 disabled_by_you 时可用。 */
export interface AutostartRequest {
  action: AutostartAction;
}

/** /autostart 的两条路由（m6-spec 10.1）：不是命令，只认网页会话，Origin 校验照旧；不用密钥，locked、confirm_move 时也能用。 */
export const AUTOSTART_ROUTES = [
  { method: "GET", path: "/autostart" }, // AutostartInfo
  { method: "POST", path: "/autostart" }, // AutostartRequest → AutostartInfo
] as const;

// ---------- 核对式配对（m6-spec 5.6、10.1） ----------

/**
 * 核对式配对的路由：不在 /api 下，不要会话，Host、Origin 照常校验。只在控制模式下、托盘开的 2 分钟窗口里有效；
 * GET /pair?code= 照旧给终端打印的链接用（不变量 12）。
 */
export const PAIR_REQUEST_ROUTES = [
  { method: "POST", path: "/pair/requests" }, // 无请求体 → PairRequestCreated，另设等待凭证的 Cookie
  { method: "GET", path: "/pair/requests/:id" }, // 带等待凭证 → PairRequestView；approved 时同时设会话 Cookie
] as const;

/**
 * POST /pair/requests 的返回：给配对页显示的 6 位数字（不是秘密，用来让你在托盘里认出是不是这个浏览器发的申请）。
 * 等待凭证只在 HttpOnly、SameSite=Strict 的临时 Cookie 里，不在响应体里。
 */
export interface PairRequestCreated {
  requestId: string;
  /** 6 位数字，比如 "482913"。 */
  code: string;
  /** 这次申请作废的时间（核对窗口 2 分钟没回答就作废）。 */
  expiresAt: string;
}

/**
 * 一次配对申请的状态：等你在托盘里核对、你点了"是我"、你点了"不是"、超时作废、
 * 作废（同一个窗口里来了第二个申请，两个都作废；窗口关了）。
 */
export type PairRequestStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";

/** GET /pair/requests/:id 的返回。approved 时会话 Cookie 已经设好，配对页跳到首页。 */
export interface PairRequestView {
  requestId: string;
  status: PairRequestStatus;
}

/**
 * 小程序 opendots-mcp 的位置（m5-spec 5.9）：GET /api-tokens 的附加字段 mcpShim（只给网页会话）。网页照它拼出能直接复制运行的
 * 命令，和小程序 pair 打印的一字不差。老的后台没有这一项。
 */
export interface McpShimInfo {
  /** 跑小程序的 Node：服务自己的 process.execPath（开发时是你装的 Node，安装包里是附带的 Node）。 */
  nodePath: string;
  /** 小程序脚本：安装包里是和服务放在一起的 opendots-mcp.mjs，开发时是源码 server/src/cli/mcp-shim.ts。都找不到时为 null。 */
  scriptPath: string | null;
  /** 令牌文件所在的目录 <配置目录>/clients：令牌文件是 <clientsDir>/<令牌编号>.json。 */
  clientsDir: string;
  /** 服务所在的平台（process.platform）：win32 时网页另给 PowerShell 和 cmd 能跑的写法。 */
  platform: string;
}

/** GET /api-tokens 的返回：令牌列表加上小程序的位置。 */
export interface ApiTokenListMeta {
  mcpShim?: McpShimInfo | null;
}

// ---------- 外部程序令牌的档位（m5-spec 5.2、5.6） ----------

/**
 * 外部程序（actor=client）能发的命令和最低档位（m5-spec 5.6 第 3 点）。表里没有的命令一律 forbidden。
 * 字段级的限制（CLIENT_FORBIDDEN_SETTING_PATHS、Dot 模型的地址和密钥、调高 permissionCeiling、放行、批准定时任务申请、
 * request.respond 只能回答提问）由决策函数另外核对。api_token.claim 是领取：令牌还是 pending，档位不看。
 */
export const CLIENT_COMMAND_SCOPE: Readonly<Partial<Record<CommandType, ApiTokenScope>>> = {
  "api_token.claim": "read",
  // 和 Dot 对话；Dot 的暂停、继续、重试、手动压缩、新开会话
  "dot.message.send": "operate",
  "dot.pause": "operate",
  "dot.resume": "operate",
  "dot.retry": "operate",
  "dot.compact": "operate",
  "dot.session.start_new": "operate",
  "work_order.cancel": "operate",
  "agent.create": "operate",
  "agent.message.send": "operate",
  "agent.interrupt": "operate",
  "agent.stop": "operate",
  "agent.reopen": "operate",
  "agent.archive": "operate",
  "agent.environment.clean": "operate",
  "agent.handover": "operate",
  "request.respond": "operate",
  "info.stop": "operate",
  "notification.read": "operate",
  // 项目、工作区、Dot 的新建和修改；提议检查命令
  "project.create": "admin",
  "project.update": "admin",
  "workspace.create": "admin",
  "workspace.remove": "admin",
  "workspace.reinit": "admin",
  "dot.create": "admin",
  "dot.update": "admin",
  "command_config.propose": "admin",
  // 改设置；写入、删除密钥
  "settings.update": "admin",
  "secret.put": "admin",
  "secret.delete": "admin",
  // 写记忆和用户档案、一键撤销
  "memory.create": "admin",
  "memory.update": "admin",
  "memory.delete": "admin",
  "memory.revert": "admin",
  "user_profile.update": "admin",
  // 调高任务单预算；定时任务的直接新建、修改、暂停、删除
  "work_order.set_budget": "admin",
  "schedule.create": "admin",
  "schedule.update": "admin",
  "schedule.pause": "admin",
  "schedule.resume": "admin",
  "schedule.delete": "admin",
};

/** 档位够不够：read < operate < admin。 */
export const API_TOKEN_SCOPE_RANK: Readonly<Record<ApiTokenScope, number>> = { read: 0, operate: 1, admin: 2 };

/** 每个令牌每分钟最多多少条命令（m5-spec 5.4，失控保护，不是预算）。读不限。 */
export const CLIENT_COMMANDS_PER_MINUTE = 60;
