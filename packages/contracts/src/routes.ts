// SPDX-License-Identifier: GPL-3.0-or-later
// REST 路由表（m1-spec 7.2）。server 的 HTTP 层按它注册路由，网页按它调用。
// 写操作都是命令：请求体是命令 payload 加上 commandId（没有请求体的放在 Idempotency-Key 头里），
// 路径参数会合并进 payload（比如 /agents/{id}/stop 的 id → agentId）。
// 成功返回 CommandResponse；失败返回 ApiError（400 bad_request、401、403、404 not_found、409 rejected/invalid_state/conflict）。
// 列表返回 { items, nextCursor }；分页的读接口用 ?after=&limit=。
import type { CommandType } from "./commands.ts";

export interface CommandRoute {
  method: "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  command: CommandType;
  /** 路径参数名 → payload 字段名。 */
  params: Record<string, string>;
  /** 由服务端补上的 payload 字段（比如 from: "user"、by: "user"）。 */
  fixed?: Record<string, unknown>;
}

export const COMMAND_ROUTES: readonly CommandRoute[] = [
  { method: "POST", path: "/system/codex/windows-sandbox/setup", command: "codex.windows_sandbox.setup", params: {} },
  { method: "POST", path: "/projects", command: "project.create", params: {} },
  { method: "PATCH", path: "/projects/:id", command: "project.update", params: { id: "projectId" } },
  { method: "POST", path: "/projects/:id/command-configs", command: "command_config.propose", params: { id: "projectId" } },
  { method: "DELETE", path: "/workspaces/:id", command: "workspace.remove", params: { id: "workspaceId" } },
  { method: "POST", path: "/workspaces/:id/reinit", command: "workspace.reinit", params: { id: "workspaceId" } },
  { method: "POST", path: "/dots", command: "dot.create", params: {} },
  { method: "PATCH", path: "/dots/:id", command: "dot.update", params: { id: "dotId" } },
  { method: "POST", path: "/dots/:id/pause", command: "dot.pause", params: { id: "dotId" }, fixed: { reason: "user" } },
  { method: "POST", path: "/dots/:id/resume", command: "dot.resume", params: { id: "dotId" } },
  { method: "POST", path: "/dots/:id/retry", command: "dot.retry", params: { id: "dotId" } },
  { method: "POST", path: "/dots/:id/sessions", command: "dot.session.start_new", params: { id: "dotId" } },
  { method: "POST", path: "/dots/:id/messages", command: "dot.message.send", params: { id: "dotId" } },
  { method: "POST", path: "/work-orders/:id/cancel", command: "work_order.cancel", params: { id: "workOrderId" } },
  { method: "POST", path: "/agents/:id/messages", command: "agent.message.send", params: { id: "agentId" }, fixed: { from: "user" } },
  { method: "POST", path: "/agents/:id/interrupt", command: "agent.interrupt", params: { id: "agentId" } },
  { method: "POST", path: "/agents/:id/stop", command: "agent.stop", params: { id: "agentId" }, fixed: { by: "user" } },
  { method: "POST", path: "/agents/:id/reopen", command: "agent.reopen", params: { id: "agentId" } },
  { method: "POST", path: "/requests/:id/respond", command: "request.respond", params: { id: "requestId" }, fixed: { by: "user" } },
  { method: "POST", path: "/notifications/:id/read", command: "notification.read", params: { id: "notificationId" } },
  { method: "PATCH", path: "/settings", command: "settings.update", params: {} },
  // 密钥：请求体是 { commandId, value }，服务端先加密再提交 secret.put（D-72：没有读取接口）。
  { method: "PUT", path: "/secrets/:name", command: "secret.put", params: { name: "name" } },
  { method: "DELETE", path: "/secrets/:name", command: "secret.delete", params: { name: "name" } },
  { method: "POST", path: "/maintenance/purge-leak", command: "secret.purge_leak", params: {} },
];

/** 读接口（GET）。返回读模型里的实体（contracts/entities.ts）。 */
export const READ_ROUTES = [
  "/system", // SystemInfo
  "/projects", // { items: Project[] }
  "/projects/:id", // Project
  "/projects/:id/command-configs", // { items: CommandConfig[] }
  "/workspaces", // ?projectId= → { items: (Workspace & { diskUsageBytes: number | null })[] }
  "/dots", // { items: Dot[] }
  "/dots/:id", // Dot
  "/dots/:id/sessions", // { items: DotSession[] }
  "/dots/:id/sessions/:sid/messages", // ?after=&limit= → { items: DotMessage[], nextCursor }
  "/dots/:id/deliveries", // ?status= → { items: Delivery[] }
  "/work-orders", // ?dotId=&status= → { items: WorkOrder[] }
  "/work-orders/:id", // WorkOrder
  "/agents", // ?dotId=&workOrderId=&status= → { items: Agent[] }
  "/agents/:id", // Agent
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
  "/events", // SSE（7.3）
] as const;

/** GET /system 的返回。 */
export interface SystemInfo {
  version: string;
  dataDir: string;
  platform: string;
  checks: {
    node: { version: string; ok: boolean };
    sqlite: { version: string | null; fts5: boolean };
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
}
