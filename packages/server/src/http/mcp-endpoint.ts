// SPDX-License-Identifier: GPL-3.0-or-later
import { legacyView, managedRecord } from "@opendots/core";
// MCP 适配层（m5-spec 5.8）：POST /mcp，只认 `Authorization: Bearer odt_…`，工具 opendots_* 转成同一套读模型和命令。
// 无状态：每个请求新建一个 McpServer 和传输（SDK 1.32.2 的 webStandardStreamableHttp，sessionIdGenerator: undefined、
// enableJsonResponse: true），不发会话编号、不推送；只接 POST，别的方法在交给传输之前回 405（V32：无状态的传输对 GET
// 会开一条不关的 SSE 流）。/mcp 不在 /api/* 下：Host、查询串里的令牌、Origin 由 hostOriginGuard 挡，认证、关口、
// 请求体上限在这里做。工具的处理函数只做"解析参数 → 读读模型或提交命令 → 写成文字"，权限一律由决策函数兜底。
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  AGENT_HOLDS_SLOT,
  AgentTarget,
  CLIENT_COMMAND_ID_MAX,
  CLIENT_MCP_SERVER_NAME,
  COMMAND_ROUTES,
  Command,
  PLATFORM_COMMAND_ID_PREFIX,
  WORK_ORDER_TERMINAL,
  ids,
  supportedLevels,
  type CommandRoute,
  type StoredEvent,
} from "@opendots/contracts";
import { allRuntimes } from "@opendots/core";
import type { Hono } from "hono";
import { z } from "zod";
import type { ClientAuth, ApiTokenService } from "./api-tokens.ts";
import { MCP_PATH, bearerOf, invalidTokenResponse } from "./auth.ts";
import { basePayload } from "./commands.ts";
import { configCatalog } from "../config-changes/catalog.ts";
import type { HttpAppDeps } from "./deps.ts";
import { apiErrorResponse, normalizeCode } from "./errors.ts";

/** 工具结果最多 2 万字（5.8），超出截断并说明怎么翻页。 */
export const MCP_RESULT_MAX_CHARS = 20_000;
/** opendots_wait 最多等 50 秒（5.8、V16）。 */
export const MCP_WAIT_MAX_SEC = 50;
export const MCP_WAIT_DEFAULT_SEC = 30;
/** /mcp 的请求体上限，和 /api 一样。 */
export const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** opendots_wait 先在库里往回找多少条事件（afterSequence 太旧时只看最近这么多）。 */
const WAIT_BACKLOG_LIMIT = 2_000;

const MCP_VERSION = "1";

const INSTRUCTIONS =
  "OpenDots 的工具：查看 Dot、任务单、Agent、收件箱、项目，给 Dot 发话、控制 Dot 和 Agent、回答提问。" +
  "配置方案可查字段并经主人单次授权提交草稿。审批、配置写入、令牌及密钥库由本人在主控处理。带 clientRequestId 的命令重试返回原结果。";

const TRUNCATED = "\n…（结果太长，截断了：用 limit、after、afterOrdinal 翻页）";

function cap(text: string): string {
  return text.length <= MCP_RESULT_MAX_CHARS ? text : text.slice(0, MCP_RESULT_MAX_CHARS - TRUNCATED.length) + TRUNCATED;
}

function ok(text: string): CallToolResult {
  return { content: [{ type: "text", text: cap(text) }] };
}

function fail(text: string): CallToolResult {
  return { content: [{ type: "text", text: cap(text) }], isError: true };
}

function json(v: unknown): string {
  return JSON.stringify(v, null, 2);
}

function routeOf(method: CommandRoute["method"], path: string): CommandRoute {
  const r = COMMAND_ROUTES.find((x) => x.method === method && x.path === path);
  if (!r) throw new Error(`没有这条路由：${method} ${path}`);
  return r;
}

/** 每个工具动作对应的写接口：和 REST 同一条路由、同样的固定字段（by: user 这类）。 */
const R = {
  dotSend: routeOf("POST", "/dots/:id/messages"),
  dotPause: routeOf("POST", "/dots/:id/pause"),
  dotResume: routeOf("POST", "/dots/:id/resume"),
  dotRetry: routeOf("POST", "/dots/:id/retry"),
  dotCompact: routeOf("POST", "/dots/:id/compact"),
  dotNewSession: routeOf("POST", "/dots/:id/sessions"),
  agentCreate: routeOf("POST", "/agents"),
  agentSend: routeOf("POST", "/agents/:id/messages"),
  agentInterrupt: routeOf("POST", "/agents/:id/interrupt"),
  agentStop: routeOf("POST", "/agents/:id/stop"),
  agentReopen: routeOf("POST", "/agents/:id/reopen"),
  agentArchive: routeOf("POST", "/agents/:id/archive"),
  agentHandover: routeOf("POST", "/agents/:id/handover"),
  answer: routeOf("POST", "/requests/:id/respond"),
  workOrderCancel: routeOf("POST", "/work-orders/:id/cancel"),
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

const clientRequestId = z
  .string()
  .min(1)
  .max(CLIENT_COMMAND_ID_MAX)
  .optional()
  .describe("幂等键：同一个再来返回原结果，不重复执行。不给就不去重");

type DraftDelivery = (tokenId: string, raw: unknown) => void;
interface ToolCtx {
  receiveDraft: DraftDelivery;
  deps: HttpAppDeps;
  svc: ApiTokenService;
  client: ClientAuth;
  /** 令牌被吊销、过期，或者平台关闭时触发（连接表，5.11）。 */
  signal: AbortSignal;
}

function messageText(m: unknown): string {
  const msg = (m ?? {}) as { content?: unknown };
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((p): p is { type: string; text: string } => !!p && typeof p === "object" && (p as { type?: unknown }).type === "text")
    .map((p) => String(p.text))
    .join("\n");
}

function pageLimit(v: number | undefined, def: number, max: number): number {
  if (v === undefined || !Number.isFinite(v)) return def;
  return Math.max(1, Math.min(max, Math.floor(v)));
}

// ---------- 读工具 ----------

function overview(ctx: ToolCtx): CallToolResult {
  const s = legacyView(ctx.deps.store);
  const dots = s.find("dots", {}, { orderBy: "createdAt" }).filter((d) => !d.archivedAt);
  const agents = s.find("agents", {});
  const running = agents.filter((a) => (AGENT_HOLDS_SLOT as readonly string[]).includes(a.status)).length;
  const queued = agents.filter((a) => a.status === "queued").length;
  const pending = s.find("requests", { status: "pending" });
  const approvals = pending.filter((r) => r.kind !== "agent_question" && r.kind !== "dot_question").length;
  const unread = s.find("notifications", { status: "unread" }).length;
  const lines = ["Dot："];
  if (dots.length === 0) lines.push("（还没有 Dot）");
  for (const d of dots) lines.push(`- ${d.id}「${d.name}」${d.role === "chief" ? "总 Dot" : "专业 Dot"}，状态 ${d.status}${d.pauseReason ? `（${d.pauseReason}）` : ""}`);
  lines.push(`Agent：在跑 ${running} 个，排队 ${queued} 个`);
  lines.push(`待你处理的请求：${pending.length} 条（其中 ${approvals} 条是审批，只能在网页上处理）`);
  lines.push(`未读通知：${unread} 条`);
  return ok(lines.join("\n"));
}

function dotRead(ctx: ToolCtx, a: { dotId: string; afterOrdinal?: number | undefined; limit?: number | undefined }): CallToolResult {
  const s = legacyView(ctx.deps.store);
  const dot = s.get("dots", a.dotId);
  if (!dot) return fail(`没有这个 Dot：${a.dotId}`);
  const lines = [`${dot.id}「${dot.name}」${dot.role === "chief" ? "总 Dot" : "专业 Dot"}，状态 ${dot.status}`];
  if (dot.pauseReason) lines.push(`暂停原因：${dot.pauseReason}`);
  if (dot.errorMessage) lines.push(`出错：${dot.errorMessage}`);
  const open = s.find("workOrders", { dotId: dot.id }).filter((w) => !WORK_ORDER_TERMINAL.includes(w.status));
  lines.push(open.length === 0 ? "在办任务单：没有" : "在办任务单：");
  for (const w of open) lines.push(`- ${w.id}「${w.title}」${w.status}`);
  if (!dot.currentSessionId) {
    lines.push("当前没有会话。");
    return ok(lines.join("\n"));
  }
  const limit = pageLimit(a.limit, 30, 100);
  const after = Math.max(0, Math.floor(a.afterOrdinal ?? 0));
  const msgs = s.dotMessages(dot.currentSessionId, after, limit);
  lines.push(`对话（会话 ${dot.currentSessionId}，从第 ${after} 条之后，不含工具细节）：`);
  let last = after;
  for (const m of msgs) {
    last = m.ordinal;
    if (m.excluded || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = messageText(m.message).trim();
    if (text === "") continue;
    lines.push(`[${m.ordinal}] ${m.role === "user" ? "送进 Dot 的消息" : "Dot"}（${m.createdAt}）：\n${text}`);
  }
  lines.push(msgs.length < limit ? "（到头了）" : `还有更多：afterOrdinal=${last}`);
  return ok(lines.join("\n"));
}

function workOrders(ctx: ToolCtx, a: { action: "list" | "read"; dotId?: string | undefined; status?: string | undefined; workOrderId?: string | undefined }): CallToolResult {
  const s = legacyView(ctx.deps.store);
  if (a.action === "read") {
    if (!a.workOrderId) return fail("action=read 要带 workOrderId");
    const w = s.get("workOrders", a.workOrderId);
    return w ? ok(json(w)) : fail(`没有这个任务单：${a.workOrderId}`);
  }
  let items = s.find("workOrders", a.dotId ? { dotId: a.dotId } : {});
  if (a.status) items = items.filter((w) => w.status === a.status);
  items.sort((x, y) => (x.updatedAt < y.updatedAt ? 1 : -1));
  if (items.length === 0) return ok("没有任务单。");
  return ok(items.map((w) => `- ${w.id}「${w.title}」${w.status}（Dot ${w.dotId}，更新于 ${w.updatedAt}）`).join("\n"));
}

function agentsTool(
  ctx: ToolCtx,
  a: { action: "list" | "read" | "timeline" | "report"; agentId?: string | undefined; dotId?: string | undefined; status?: string | undefined; after?: number | undefined; limit?: number | undefined },
): CallToolResult {
  const s = legacyView(ctx.deps.store);
  if (a.action === "list") {
    let items = s.find("agents", a.dotId ? { dotId: a.dotId } : {});
    items = a.status ? items.filter((x) => x.status === a.status) : items.filter((x) => x.status !== "archived");
    const limit = pageLimit(a.limit, 50, 200);
    if (items.length === 0) return ok("没有 Agent。");
    const shown = items.slice(-limit);
    const more = items.length > shown.length ? `\n（一共 ${items.length} 个，只列了最近的 ${shown.length} 个）` : "";
    return ok(shown.map((x) => `- ${x.id}「${x.title}」${x.status}（${x.preset}${x.network ? "，联网" : ""}${x.dotId ? `，Dot ${x.dotId}` : ""}）`).join("\n") + more);
  }
  if (!a.agentId) return fail(`action=${a.action} 要带 agentId`);
  const agent = s.get("agents", a.agentId);
  if (!agent) return fail(`没有这个 Agent：${a.agentId}`);
  if (a.action === "read") return ok(json(agent));
  if (a.action === "timeline") {
    const limit = pageLimit(a.limit, 50, 200);
    const after = Math.max(0, Math.floor(a.after ?? 0));
    const items = s.items(agent.id, after, limit);
    let last = after;
    const lines = items.map((it) => {
      last = it.ordinal;
      const body = JSON.stringify({ type: it.type, status: it.status, text: it.text, command: it.command, exitCode: it.exitCode });
      return `[${it.ordinal}] ${body.length > 600 ? `${body.slice(0, 600)}…` : body}`;
    });
    lines.push(items.length < limit ? "（到头了）" : `还有更多：after=${last}`);
    return ok(lines.join("\n"));
  }
  const turns = s.find("agentTurns", { agentId: agent.id }).sort((x, y) => y.ordinal - x.ordinal);
  const withReport = turns.find((t) => t.report);
  return withReport ? ok(json({ turnId: withReport.id, report: withReport.report })) : ok("这个 Agent 还没有汇报。");
}

function inbox(ctx: ToolCtx, a: { action: "list" | "read"; requestId?: string | undefined; status?: string | undefined }): CallToolResult {
  const s = legacyView(ctx.deps.store);
  const web = `http://127.0.0.1:${ctx.deps.port}/`;
  const isQuestion = (k: string) => k === "agent_question" || k === "dot_question";
  if (a.action === "read") {
    if (!a.requestId) return fail("action=read 要带 requestId");
    const r = s.get("requests", a.requestId);
    if (!r) return fail(`没有这个请求：${a.requestId}`);
    const note = isQuestion(r.kind) ? "可以用 opendots_answer 回答。" : `这是审批，只能在网页上处理：${web}`;
    return ok(`${json({ id: r.id, kind: r.kind, status: r.status, title: r.title, body: r.body, options: r.options, dotId: r.dotId, agentId: r.agentId, createdAt: r.createdAt })}\n${note}`);
  }
  const status = a.status ?? "pending";
  const reqs = s.find("requests", {}).filter((r) => r.status === status);
  const notes = s.find("notifications", { status: "unread" });
  const lines = [`请求（${status}）：`];
  if (reqs.length === 0) lines.push("（没有）");
  for (const r of reqs) lines.push(`- ${r.id} ${r.kind}「${r.title}」${isQuestion(r.kind) ? "" : `（审批，只能在网页上处理：${web}）`}`);
  lines.push("未读通知：");
  if (notes.length === 0) lines.push("（没有）");
  for (const n of notes) lines.push(`- ${n.id} ${n.kind}「${n.title}」${n.createdAt}`);
  return ok(lines.join("\n"));
}

function projects(ctx: ToolCtx): CallToolResult {
  const s = legacyView(ctx.deps.store);
  const lines = ["项目和工作区："];
  for (const p of s.find("projects", {}, { orderBy: "createdAt" })) {
    lines.push(`- ${p.id}「${p.name}」${p.rootPath}`);
    for (const w of s.find("workspaces", { projectId: p.id })) {
      if (w.status === "removed") continue;
      lines.push(`  - 工作区 ${w.id}（${w.kind}${w.branch ? `，分支 ${w.branch}` : ""}，${w.status}）`);
    }
  }
  lines.push("外部智能体条目（启用的）：");
  for (const rt of allRuntimes(s, ctx.deps.clock.now())) {
    if (!rt.enabled) continue;
    lines.push(`- ${rt.id}「${rt.name}」${rt.kind}，支持的档位：${supportedLevels(rt).join("、") || "（还没检测）"}`);
  }
  return ok(lines.join("\n"));
}

interface WaitArgs {
  dotId?: string | undefined;
  agentId?: string | undefined;
  requestId?: string | undefined;
  afterSequence?: number | undefined;
  timeoutSec?: number | undefined;
}

/** 对象有没有新动静：Dot 一轮结束、Agent 一轮结束、请求被回复；都没给就等待你处理的新请求或新通知。 */
function waitMatcher(a: WaitArgs): (e: StoredEvent) => string | null {
  return (e) => {
    const b = e.body;
    if (a.dotId) {
      if (b.type === "dot.turn.updated" && b.payload.dotId === a.dotId && b.payload.endedAt !== null) return `Dot ${a.dotId} 回完话了（一轮结束）`;
      if (b.type === "dot.updated" && b.payload.id === a.dotId && (b.payload.status === "paused" || b.payload.status === "error")) return `Dot ${a.dotId} 现在是 ${b.payload.status}`;
      return null;
    }
    if (a.agentId) {
      if (b.type === "agent_turn.updated" && b.payload.agentId === a.agentId && b.payload.status !== "running") return `Agent ${a.agentId} 的一轮结束了（${b.payload.status}）`;
      if (b.type === "request.updated" && b.payload.agentId === a.agentId && b.payload.status === "pending") return `Agent ${a.agentId} 有新请求 ${b.payload.id}（${b.payload.kind}）`;
      return null;
    }
    if (a.requestId) {
      if (b.type === "request.updated" && b.payload.id === a.requestId && b.payload.status !== "pending") return `请求 ${a.requestId} 现在是 ${b.payload.status}`;
      return null;
    }
    if (b.type === "request.updated" && b.payload.status === "pending") return `新请求 ${b.payload.id}（${b.payload.kind}）「${b.payload.title}」`;
    if (b.type === "notification.updated" && b.payload.status === "unread") return `新通知 ${b.payload.id}「${b.payload.title}」`;
    return null;
  };
}

async function waitTool(ctx: ToolCtx, a: WaitArgs): Promise<CallToolResult> {
  const { store, feed } = ctx.deps;
  const accepts = waitMatcher(a);
  const match = (e: StoredEvent) => managedRecord(store, e.body.payload) ? null : accepts(e);
  const timeoutMs = pageLimit(a.timeoutSec, MCP_WAIT_DEFAULT_SEC, MCP_WAIT_MAX_SEC) * 1000;
  const last = store.lastSequence();
  let cursor = a.afterSequence === undefined ? last : Math.max(0, Math.floor(a.afterSequence));
  // 先看库里游标之后已经有的（最多往回看 WAIT_BACKLOG_LIMIT 条）
  if (cursor < last) {
    let from = Math.max(cursor, last - WAIT_BACKLOG_LIMIT);
    while (from < last) {
      const page = store.eventsAfter(from, 500);
      if (page.length === 0) break;
      for (const e of page) {
        const hit = match(e);
        if (hit) return ok(`${hit}。新游标 afterSequence=${e.sequence}`);
        from = e.sequence;
      }
    }
    cursor = last;
  }
  if (ctx.signal.aborted) return fail(abortText(ctx.signal));
  return await new Promise<CallToolResult>((resolve) => {
    let done = false;
    const finish = (r: CallToolResult) => {
      if (done) return;
      done = true;
      unsubscribe();
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const unsubscribe = feed.subscribe((e) => {
      if (e.sequence <= cursor) return;
      cursor = e.sequence;
      const hit = match(e);
      if (hit) finish(ok(`${hit}。新游标 afterSequence=${e.sequence}`));
    });
    const timer = setTimeout(() => finish(ok(`还没有。游标 afterSequence=${cursor}`)), timeoutMs);
    const onAbort = () => finish(fail(abortText(ctx.signal)));
    ctx.signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortText(signal: AbortSignal): string {
  const r = signal.reason as unknown;
  return r instanceof Error ? r.message : "连接被断开了";
}

// ---------- 写工具：和 REST 同一条路由、同一个命令提交 ----------

async function runCommand(ctx: ToolCtx, route: CommandRoute, params: Record<string, string>, body: Record<string, unknown>, given: string | undefined): Promise<CallToolResult> {
  const { deps, svc, client } = ctx;
  if (ctx.signal.aborted) return fail(abortText(ctx.signal));
  if (given !== undefined && given.startsWith(PLATFORM_COMMAND_ID_PREFIX)) return fail("clientRequestId 不能以 cmd: 开头（那是平台自己的编号）");
  const commandId = ids.clientMcpCommand(client.tokenId, given ?? `auto-${randomUUID()}`);
  // 限流先于准备载荷（和 REST 的 submitCommandRoute 一样，审查 D-HTTP-2）。
  if (!svc.takeCommandSlot(client.tokenId)) return fail("这个令牌发命令太快了（每分钟最多 60 条），请稍后再试");
  const payload = basePayload(route, body, (name) => params[name]);
  const parsed = Command.safeParse({ commandId, actor: "client", issuedAt: deps.clock.now(), body: { type: route.command, payload } });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.slice(2).join(".") || "参数"}：${i.message}`);
    return fail(`参数不对：\n${issues.join("\n")}`);
  }
  const outcome = await deps.sink.submit(parsed.data);
  if (outcome.status === "rejected") {
    const code = normalizeCode(outcome.code);
    return fail(code === "invalid_token" ? "令牌已失效（吊销或过期），请在网页上重新建" : `被拒绝（${code}）：${outcome.message}`);
  }
  const head = outcome.duplicate ? "这条已经提交过了，下面是原来的结果" : "已提交";
  return ok(`${head}（序号 ${outcome.sequence}）。\n${json(outcome.result ?? null)}`);
}

// ---------- 服务 ----------

function buildServer(ctx: ToolCtx): McpServer {
  const server = new McpServer({ name: CLIENT_MCP_SERVER_NAME, version: MCP_VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "opendots_overview",
    { title: "OpenDots 概况", description: "Dot 列表（编号、名字、角色、状态）、在跑和排队的 Agent 数、待你处理的请求（其中几条是审批）、未读通知数", inputSchema: {}, annotations: READ_ONLY },
    async () => overview(ctx),
  );
  server.registerTool(
    "opendots_dot_read",
    {
      title: "看一个 Dot",
      description: "Dot 的状态、在办任务单、当前会话里你和 Dot 的对话（不含工具细节），按 afterOrdinal 分页",
      inputSchema: { dotId: z.string().min(1), afterOrdinal: z.number().int().nonnegative().optional(), limit: z.number().int().positive().max(100).optional() },
      annotations: READ_ONLY,
    },
    async (a) => dotRead(ctx, a),
  );
  server.registerTool(
    "opendots_work_orders",
    {
      title: "任务单",
      description: "action=list 列任务单（可按 dotId、status 筛选）；action=read 看一个任务单的详情（workOrderId）",
      inputSchema: { action: z.enum(["list", "read"]), dotId: z.string().optional(), status: z.string().optional(), workOrderId: z.string().optional() },
      annotations: READ_ONLY,
    },
    async (a) => workOrders(ctx, a),
  );
  server.registerTool(
    "opendots_agents",
    {
      title: "Agent",
      description: "action=list 列 Agent（可按 dotId、status 筛选，默认不含已归档）；read 看详情；timeline 看时间线（after、limit 分页）；report 看最近一次汇报",
      inputSchema: {
        action: z.enum(["list", "read", "timeline", "report"]),
        agentId: z.string().optional(),
        dotId: z.string().optional(),
        status: z.string().optional(),
        after: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().max(200).optional(),
      },
      annotations: READ_ONLY,
    },
    async (a) => agentsTool(ctx, a),
  );
  server.registerTool(
    "opendots_inbox",
    {
      title: "收件箱",
      description: "action=list 列请求（默认待处理的）和未读通知；action=read 看一个请求（requestId）。审批也列出来，但只能在网页上处理",
      inputSchema: { action: z.enum(["list", "read"]), requestId: z.string().optional(), status: z.enum(["pending", "answered", "resolved", "expired", "cancelled"]).optional() },
      annotations: READ_ONLY,
    },
    async (a) => inbox(ctx, a),
  );
  server.registerTool(
    "opendots_projects",
    { title: "项目", description: "项目、工作区、启用的外部智能体条目和它们支持的档位", inputSchema: {}, annotations: READ_ONLY },
    async () => projects(ctx),
  );
  server.registerTool(
    "opendots_wait",
    {
      title: "等动静",
      description:
        "等到对象有新动静：给 dotId 等 Dot 回完话，给 agentId 等 Agent 一轮结束，给 requestId 等请求被回复，都不给就等新的请求或通知。" +
        "返回摘要和新游标（afterSequence），下次带上它接着等；到时间（timeoutSec，最多 50 秒）返回\"还没有\"",
      inputSchema: {
        dotId: z.string().optional(),
        agentId: z.string().optional(),
        requestId: z.string().optional(),
        afterSequence: z.number().int().nonnegative().optional(),
        timeoutSec: z.number().positive().max(MCP_WAIT_MAX_SEC).optional(),
      },
      annotations: READ_ONLY,
    },
    async (a) => waitTool(ctx, a),
  );

  server.registerTool(
    "opendots_config_fields",
    { title: "查询可代改的配置字段", description: "查方案格式和取值。可按字段名、类别或中文关键词筛选，省略 query 列全部。只返回静态规则，不读取现有配置。",
      inputSchema: z.strictObject({ query: z.string().max(100).optional() }), annotations: READ_ONLY },
    async ({ query }) => ok(configCatalog(query)),
  );
  if (ctx.client.scope === "read") return server;

  // 可操作档和管理档的工具一样：没有管理档的工具，管理只走 REST（5.8）
  server.registerTool(
    "opendots_dot_send",
    { title: "给 Dot 发话", description: "给 Dot 发一条消息（来源仍是你，标明经这个外部程序）", inputSchema: { dotId: z.string().min(1), text: z.string().min(1), clientRequestId }, annotations: WRITE },
    async (a) => runCommand(ctx, R.dotSend, { id: a.dotId }, { text: a.text }, a.clientRequestId),
  );
  server.registerTool(
    "opendots_dot_control",
    {
      title: "控制 Dot",
      description: "暂停、继续、重试、手动压缩、新开会话",
      inputSchema: { dotId: z.string().min(1), action: z.enum(["pause", "resume", "retry", "compact", "new_session"]), clientRequestId },
      annotations: WRITE,
    },
    async (a) => {
      const route = { pause: R.dotPause, resume: R.dotResume, retry: R.dotRetry, compact: R.dotCompact, new_session: R.dotNewSession }[a.action];
      return runCommand(ctx, route, { id: a.dotId }, {}, a.clientRequestId);
    },
  );
  server.registerTool(
    "opendots_agent_create",
    {
      title: "新建 Agent",
      description: "新建项目任务或电脑任务。target.kind=host 不需要项目，target.kind=workspace 选择已有工作区；兼容旧 workspaceId，与 target 只给一个。默认只读。其他权限按实际约束在网页批准。",
      inputSchema: {
        workspaceId: z.string().min(1).optional(),
        target: AgentTarget.optional(),
        title: z.string().min(1),
        brief: z.string().min(1),
        runtimeId: z.string().optional(),
        level: z.enum(["read_only", "workspace_write", "full_access"]).optional().describe("权限档位，默认只读"),
        network: z.boolean().optional(),
        model: z.string().optional(),
        clientRequestId,
      },
      annotations: WRITE,
    },
    async (a) => {
      const body: Record<string, unknown> = { workspaceId: a.workspaceId, title: a.title, brief: a.brief, preset: a.level ?? "read_only", network: a.network ?? false, model: a.model ?? null };
      if (a.target !== undefined) body.target = a.target;
      if (a.runtimeId !== undefined) body.runtimeId = a.runtimeId;
      const r = await runCommand(ctx, R.agentCreate, {}, body, a.clientRequestId);
      const text = (r.content[0] as { text?: string } | undefined)?.text ?? "";
      if (!r.isError && /"approvalRequestId":\s*"/.test(text)) return ok(`已排队，等你在网页上批准（http://127.0.0.1:${ctx.deps.port}/）。\n${text}`);
      return r;
    },
  );
  server.registerTool(
    "opendots_agent_send",
    { title: "给 Agent 发消息", description: "给 Agent 发一条消息（排队，下一轮送到）", inputSchema: { agentId: z.string().min(1), text: z.string().min(1), clientRequestId }, annotations: WRITE },
    async (a) => runCommand(ctx, R.agentSend, { id: a.agentId }, { text: a.text }, a.clientRequestId),
  );
  server.registerTool(
    "opendots_agent_control",
    {
      title: "控制 Agent",
      description: "打断、停止、重新打开、归档、交给 Dot（handover 要带 dotId，可带 workOrderId）",
      inputSchema: {
        agentId: z.string().min(1),
        action: z.enum(["interrupt", "stop", "reopen", "archive", "handover"]),
        dotId: z.string().optional(),
        workOrderId: z.string().optional(),
        clientRequestId,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const route = { interrupt: R.agentInterrupt, stop: R.agentStop, reopen: R.agentReopen, archive: R.agentArchive, handover: R.agentHandover }[a.action];
      const body: Record<string, unknown> = {};
      if (a.action === "handover") {
        if (!a.dotId) return fail("handover 要带 dotId");
        body.dotId = a.dotId;
        body.workOrderId = a.workOrderId ?? null;
      }
      return runCommand(ctx, route, { id: a.agentId }, body, a.clientRequestId);
    },
  );
  server.registerTool(
    "opendots_answer",
    {
      title: "回答提问",
      description: "回答 Agent 或 Dot 的提问（optionId、text，或者按 q0～q3 分别给的 answers）。审批不能在这里处理",
      inputSchema: {
        requestId: z.string().min(1),
        optionId: z.string().optional(),
        text: z.string().optional(),
        answers: z.partialRecord(z.enum(["q0", "q1", "q2", "q3"]), z.string()).optional(),
        clientRequestId,
      },
      annotations: WRITE,
    },
    async (a) => {
      const body: Record<string, unknown> = { optionId: a.optionId ?? null, text: a.text ?? null };
      if (a.answers !== undefined) body.answers = a.answers;
      return runCommand(ctx, R.answer, { id: a.requestId }, body, a.clientRequestId);
    },
  );
  server.registerTool(
    "opendots_work_order_cancel",
    { title: "取消任务单", description: "取消一个任务单", inputSchema: { workOrderId: z.string().min(1), reason: z.string().optional(), clientRequestId }, annotations: DESTRUCTIVE },
    async (a) => runCommand(ctx, R.workOrderCancel, { id: a.workOrderId }, { reason: a.reason ?? "" }, a.clientRequestId),
  );
  server.registerTool(
    "opendots_config_draft",
    { title: "提交一份配置方案", description: "可先用 opendots_config_fields 查格式。主人在主控为当前客户端开放接收后提交一次。json 仅填一个 JSON 对象的字符串，全局用 field/value，对象另加 target 编号，私用机器人用 platform、botId 和可选 allow、defaultDot、features。不要传凭据或同意。只能交付草稿，不能查询或批准。",
      inputSchema: z.strictObject({ json: z.string().max(16_000) }), annotations: WRITE },
    async ({ json }) => {
      if (ctx.signal.aborted) return fail("连接已结束");
      try { ctx.receiveDraft(ctx.client.tokenId, JSON.parse(json)); }
      catch { return fail("未接收。请核对方案格式及主控为此客户端开放的单次接收范围和时限。"); }
      return ok("主控已收到方案，尚未应用。请本人核对差异并确认。");
    },
  );
  return server;
}

/** 某一档位的工具名（测试和网页说明用）。 */
export function mcpToolNames(scope: ClientAuth["scope"]): string[] {
  const read = ["opendots_overview", "opendots_dot_read", "opendots_work_orders", "opendots_agents", "opendots_inbox", "opendots_projects", "opendots_wait", "opendots_config_fields"];
  if (scope === "read") return read;
  return [...read, "opendots_dot_send", "opendots_dot_control", "opendots_agent_create", "opendots_agent_send", "opendots_agent_control", "opendots_answer", "opendots_work_order_cancel", "opendots_config_draft"];
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "no-store" },
  });
}

export function registerMcpEndpoint(app: Hono, deps: HttpAppDeps, receiveDraft: DraftDelivery): void {
  app.all(MCP_PATH, async (c) => {
    if (c.req.method !== "POST") {
      const r = apiErrorResponse("bad_request", "/mcp 只接 POST（无状态，不开事件流、没有会话）");
      return new Response(r.body, { status: 405, headers: { ...Object.fromEntries(r.headers), Allow: "POST" } });
    }
    // 关口（m5-spec 10.8）：锁定、等你确认搬家时 423，维护时 503
    const gate = deps.gate?.() ?? "open";
    if (gate === "locked" || gate === "confirm_move") return apiErrorResponse(gate, gate === "locked" ? "密钥库已锁定，请先在网页上解锁" : "数据目录搬家等你在网页上确认");
    if (gate === "maintenance") return apiErrorResponse("maintenance", "OpenDots 正在维护，请稍后再试");
    const svc = deps.apiTokens;
    const bearer = bearerOf(c.req.header("authorization"));
    const client = svc && bearer !== null ? svc.authenticate(bearer) : null;
    if (!svc || !client) return invalidTokenResponse();
    svc.touch(client.tokenId);
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MCP_MAX_BODY_BYTES) return jsonRpcError(413, -32600, "请求体太大");
    const text = await c.req.text();
    if (Buffer.byteLength(text, "utf8") > MCP_MAX_BODY_BYTES) return jsonRpcError(413, -32600, "请求体太大");
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(text);
    } catch {
      return jsonRpcError(400, -32700, "Parse error: 请求体不是合法的 JSON");
    }
    // 连接表（5.11）：吊销、过期、关闭时正在处理的请求（尤其是在等的 opendots_wait）立即返回错误
    const conn = svc.connect(client.tokenId);
    const server = buildServer({ deps, svc, client, signal: conn.signal, receiveDraft });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      const res = await transport.handleRequest(c.req.raw, { parsedBody });
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(res.body, { status: res.status, headers });
    } finally {
      conn.release();
      await server.close().catch(() => {});
    }
  });
}
