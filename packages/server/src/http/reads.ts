// SPDX-License-Identifier: GPL-3.0-or-later
import { memorySummary } from "../store/work-order-summary.ts";
import { summaryRequest, goalRequest } from "./work-order-summary.ts";
import { legacyView } from "@opendots/core";
import { clientOf } from "./auth.ts";
// 读接口（7.2，READ_ROUTES）：直接读读模型；列表返回 { items, nextCursor }。
// 里程碑 2 的读接口（m2-spec 8.1）：层级图、任务单详情、Dot 消息、信息搜集任务和它的记录、网页。
// 网页接口一律返回 JSON、参数都校验（m2-spec 8.2 末尾：外部内容不能被浏览器当成 HTML）。
import {
  AgentStatus,
  WORK_ORDER_TERMINAL,
  apiModelOf,
  WorkOrderStatus,
  PROFILE_SCOPE,
  emptyUserProfile,
  type Agent,
  type Dot,
  type DotCompactionListItem,
  type DotHierarchy,
  type DotListItem,
  type DotMail,
  type HierarchyAgent,
  type HierarchyDot,
  type InfoTask,
  type MemoryDetail,
  type MemoryStatus,
  type MemoryType,
  type MemoryIndexResponse,
  type MemoryWriteDetail,
  type WorkOrder,
  type WorkOrderDetail,
  type Workspace,
} from "@opendots/contracts";
import { buildMemoryIndex, externalUsageLimits, windowOverrideOf, goalCost, workOrderCostParts, type Collection, type Entities, type Where } from "@opendots/core";
import type { Context, Hono } from "hono";
import { API_PREFIX } from "./commands.ts";
import { legacyWork } from "@opendots/core";
import { listRuntimes } from "./runtimes.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, notFound, HttpError } from "./errors.ts";
import { workOrderBoardRequest } from "./work-order-board.ts";
import { infoPageOf, infoPageSummaryOf, infoTaskFiles, pageInfoLog, parseInfoLog, savedPageNumbers } from "./info-files.ts";
import {
  AGENTS_QUERY,
  DOT_MAILS_QUERY,
  DOTS_QUERY,
  INFO_TASKS_QUERY,
  MEMORIES_QUERY,
  MEMORY_QUERY_MAX,
  MEMORY_WRITES_QUERY,
  QUERY_VALUE_MAX,
  QUERY_VALUES_MAX,
  WORK_ORDERS_QUERY,
  type MemorySort,
  type QueryParam,
} from "./read-filters.ts";
import { builtinContextWindow, compactionTriggerOf, listMemories, listMemoryWrites, memoryWritesPage } from "./memory-reads.ts";

export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 1000;

/** 查询串 → 筛选条件；值里有逗号就是"属于其中之一"。 */
export function whereFrom<C extends Collection>(c: Context, fields: readonly string[]): Where<Entities[C]> {
  const where: Record<string, string | string[]> = {};
  for (const f of fields) {
    const raw = c.req.query(f);
    if (raw === undefined || raw === "") continue;
    const parts = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    if (parts.length === 0) continue;
    where[f] = parts.length === 1 ? (parts[0] as string) : parts;
  }
  return where as Where<Entities[C]>;
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * 按 read-filters.ts 的说明取查询参数并校验：有取值范围的必须在范围里，编号类的不能太长、不能有控制字符。
 * 值里有逗号就是"属于其中之一"（single 的除外）。不认识的参数忽略，和 M1 一样。
 */
export function filterFrom(c: Context, params: readonly QueryParam[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const p of params) {
    const raw = c.req.query(p.name);
    if (raw === undefined || raw === "") continue;
    const parts = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    if (parts.length === 0) continue;
    if (p.single && parts.length > 1) throw badRequest(`${p.name} 只能写一个值`);
    if (parts.length > QUERY_VALUES_MAX) throw badRequest(`${p.name} 最多列 ${QUERY_VALUES_MAX} 个`);
    for (const v of parts) {
      if (p.values) {
        if (!p.values.includes(v)) throw badRequest(`${p.name} 只能是 ${p.values.join("、")}`);
      } else if (v.length > QUERY_VALUE_MAX || hasControlChar(v)) {
        throw badRequest(`${p.name} 不对`);
      }
    }
    out[p.name] = parts.length === 1 ? (parts[0] as string) : parts;
  }
  return out;
}

/** ?after=&limit=。after 缺省为 -1（序号从 0 开始也能读到第一条）。 */
export function pageParams(c: Context): { after: number; limit: number } {
  const a = c.req.query("after");
  const l = c.req.query("limit");
  let after = -1;
  if (a !== undefined && a !== "") {
    if (!/^-?\d+$/.test(a)) throw badRequest("after 必须是整数");
    after = Number(a);
  }
  let limit = DEFAULT_PAGE_LIMIT;
  if (l !== undefined && l !== "") {
    if (!/^\d+$/.test(l) || Number(l) < 1) throw badRequest("limit 必须是正整数");
    limit = Math.min(Number(l), MAX_PAGE_LIMIT);
  }
  return { after, limit };
}

function list<T>(items: T[]): { items: T[]; nextCursor: null } {
  return { items, nextCursor: null };
}

/** 路径参数（路由里一定有，取不到当空串）。 */
function param(c: Context, name: string): string {
  return c.req.param(name) ?? "";
}

function page<T extends { ordinal: number }>(items: T[], limit: number): { items: T[]; nextCursor: string | null } {
  const last = items[items.length - 1];
  return { items, nextCursor: items.length >= limit && last ? String(last.ordinal) : null };
}

const LABEL: Partial<Record<Collection, string>> = {
  projects: "项目",
  dots: "Dot",
  dotSessions: "Dot 会话",
  workOrders: "任务单",
  agents: "Agent",
  agentTurns: "轮次",
  items: "条目",
  checkRuns: "检查运行",
  merges: "合并",
  dotMails: "Dot 消息",
  infoTasks: "信息搜集任务",
  skillPackages: "Skill",
  modelProfiles: "模型资料",
  workflows: "协作工作流",
  workflowArtifacts: "工作流产物",
};

/** 还没结束的任务单状态（层级图只列在办的）。 */
const OPEN_WORK_ORDER: readonly WorkOrderStatus[] = WorkOrderStatus.options.filter((s) => !WORK_ORDER_TERMINAL.includes(s));
/** 没归档的 Agent 状态。 */
const NOT_ARCHIVED: readonly Agent["status"][] = AgentStatus.options.filter((s) => s !== "archived");

/** 先按 createdAt，相同时按编号。 */
function byCreated<T extends { id: string; createdAt: string }>(rows: T[]): T[] {
  return rows.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** 页号：正整数（m2-spec 8.1，不拿参数直接拼路径）。 */
export function pageNumber(raw: string): number {
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) throw badRequest("页号必须是正整数");
  return Number(raw);
}

/** 读不到的文件不算错误（任务还没开始、没抓到这一页），只有别的原因才记一笔。 */
function isMissingFile(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "ENOENT";
}

export function registerReadRoutes(app: Hono, deps: HttpAppDeps): void {
  app.get(API_PREFIX + "/dots/:id/legacy-work", c => {
    c.header("Cache-Control", "no-store");
    if (clientOf(c) || (deps.gate && deps.gate() !== "open")) return c.json({ error: "forbidden" }, 403);
    return c.json(legacyWork(deps.store, param(c, "id")));
  });
  // 两套闭包各自持有固定读权限，并发请求不能互换 store。
  const legacy = new Map<string, (c: Context) => Response | Promise<Response>>();
  const legacyStore = legacyView(deps.store);
  legacyStore.workOrderBoard = undefined;
  readHandlers({ ...deps, store: legacyStore }, (path, h) => legacy.set(path, h));
  readHandlers(deps, (path, owner) => app.get(API_PREFIX + path, c => {
    if (path === "/work-orders" && c.req.query("view") === "board" && (clientOf(c) || c.req.query("managed") !== "1"))
      throw new HttpError("forbidden", "轻量看板仅供本人在主控查看");
    const restricted = clientOf(c) || path.endsWith("/deliveries") || (path.startsWith("/work-orders") && c.req.query("managed") !== "1");
    return restricted ? legacy.get(path)!(c) : owner(c);
  }));
}

function readHandlers(deps: HttpAppDeps, get: (path: string, h: (c: Context) => Response | Promise<Response>) => void): void {
  const { store } = deps;

  function mustGet<C extends Collection>(coll: C, id: string): Entities[C] {
    const e = store.get(coll, id);
    if (!e) throw notFound(`${LABEL[coll] ?? coll} ${id} 不存在`);
    return e;
  }

  /** 读数据目录里的大块内容，读不到时退回到摘要。 */
  async function readOr(file: string | null, fallback: string | null, what: string): Promise<string> {
    if (file) {
      try {
        return await deps.readTextFile(file);
      } catch (err) {
        deps.logger?.warn("读取输出文件失败", { file, error: String(err) });
      }
    }
    if (fallback !== null) return fallback;
    throw notFound(`${what}没有输出`);
  }

  // 里程碑 4（m4-spec 11.1）：codex 一块保留，另加每个外部智能体条目的状态摘要
  get("/system", async (c) => {
    const info = await deps.systemInfo();
    return c.json({ ...info, runtimes: info.runtimes ?? listRuntimes(deps.store, deps.clock.now()) });
  });
  get("/settings", (c) => c.json(store.settings()));
  get("/skills", (c) => c.json(list(store.find("skillPackages", {}, { orderBy: "createdAt" }))));
  get("/skills/:id", (c) => c.json(mustGet("skillPackages", param(c, "id"))));
  get("/model-profiles", (c) => c.json(list(store.find("modelProfiles", {}, { orderBy: "name" }))));
  get("/workflows", (c) => {
    const where = whereFrom<"workflows">(c, ["workOrderId", "dotId", "state"]);
    return c.json(list(store.find("workflows", where, { orderBy: "updatedAt", desc: true })));
  });
  get("/workflows/:id", (c) => c.json(mustGet("workflows", param(c, "id"))));
  get("/workflows/:id/artifacts", (c) => {
    const workflow = mustGet("workflows", param(c, "id"));
    return c.json(list(store.find("workflowArtifacts", { workflowId: workflow.id }, { orderBy: "createdAt" })));
  });
  get("/workflow-artifacts/:id", (c) => c.json(mustGet("workflowArtifacts", param(c, "id"))));

  // ---- 项目和工作区 ----
  get("/projects", (c) => c.json(list(store.find("projects", {}))));
  get("/projects/:id", (c) => c.json(mustGet("projects", param(c, "id"))));
  get("/projects/:id/command-configs", (c) => {
    const projectId = mustGet("projects", param(c, "id")).id;
    return c.json(list(store.find("commandConfigs", { ...whereFrom<"commandConfigs">(c, ["status", "kind"]), projectId })));
  });
  get("/workspaces", async (c) => {
    const rows = store.find("workspaces", whereFrom<"workspaces">(c, ["projectId", "status", "kind"]));
    const usage = deps.workspaceDiskUsage;
    const items = await Promise.all(
      rows.map(async (ws: Workspace) => {
        let diskUsageBytes: number | null = null;
        if (usage) {
          try {
            diskUsageBytes = await usage(ws);
          } catch (err) {
            deps.logger?.warn("计算工作区磁盘占用失败", { workspaceId: ws.id, error: String(err) });
          }
        }
        return { ...ws, diskUsageBytes };
      }),
    );
    return c.json(list(items));
  });

  // ---- Dot ----
  get("/dots", async (c) => {
    const archived = c.req.query("archived") === "true";
    const rows = store.find("dots", filterFrom(c, DOTS_QUERY) as Where<Dot>).filter((d) => !!d.archivedAt === archived);
    const settings = store.settings();
    const lookup = deps.contextWindowOf ?? ((d: Dot) => builtinContextWindow(apiModelOf(d), settings));
    // 查不到窗口不影响列表：当成不知道窗口（触发点就是 warnAbsoluteTokens）
    const windowOf = (d: Dot): Promise<number> => (d.model ? lookup(d).catch(() => 0) : Promise.resolve(0));
    // 压缩触发点按当前会话的模型窗口算（m3-spec 7.1、9.1）；没有当前会话时为 null。窗口本身也带上（0 是不知道窗口，
    // 网页提示"这个模型没有上下文窗口信息，按 N token 触发压缩"，7.1 末段、9.2）。
    const items = await Promise.all(
      rows.map(async (d): Promise<DotListItem> => {
        // 外部大脑（m5-spec 2.11，审查 DOT-1）：窗口是对方上报的（你在表单里覆盖的优先），记在当前会话上；触发点按
        // min(窗口, 对方自动压缩的阈值) 算，和大脑接口的 limits 同一个数。还没上报窗口时 contextWindow 是 null，不是 0
        // （0 是"模型没报窗口"，网页会提示按 warnAbsoluteTokens 触发）。
        if (d.brain.kind !== "api") {
          const s = d.currentSessionId ? store.get("dotSessions", d.currentSessionId) : null;
          const window = ((s ? windowOverrideOf(s.brain, d.brain) : d.brain.contextWindow) ?? s?.contextWindow ?? null) || null;
          return {
            ...d,
            compacting: d.compacting ?? false,
            toolsetVersion: toolsetVersionOf(d),
            compactionTrigger: s ? externalUsageLimits(settings, s, d.brain).trigger : null,
            contextWindow: window,
          };
        }
        const contextWindow = d.archivedAt ? null : await windowOf(d);
        return {
          ...d,
          compacting: d.compacting ?? false,
          toolsetVersion: toolsetVersionOf(d),
          compactionTrigger: d.currentSessionId && contextWindow !== null ? compactionTriggerOf(settings.usage, contextWindow) : null,
          contextWindow,
        };
      }),
    );
    return c.json(list(items));
  });
  // /dots/hierarchy 要在 /dots/:id 前面注册
  get("/dots/hierarchy", (c) => c.json(hierarchy()));
  get("/dots/:id", (c) => c.json(mustGet("dots", param(c, "id"))));
  get("/dots/:id/sessions", (c) => {
    const dotId = mustGet("dots", param(c, "id")).id;
    return c.json(list(store.find("dotSessions", { dotId }, { orderBy: "startedAt" })));
  });
  get("/dots/:id/sessions/:sid/messages", (c) => {
    const dotId = mustGet("dots", param(c, "id")).id;
    const sid = param(c, "sid");
    const session = store.get("dotSessions", sid);
    if (!session || session.dotId !== dotId) throw notFound(`Dot 会话 ${sid} 不存在`);
    const { after, limit } = pageParams(c);
    return c.json(page(store.dotMessages(sid, after, limit), limit));
  });
  get("/dots/:id/deliveries", (c) => {
    const dotId = mustGet("dots", param(c, "id")).id;
    return c.json(list(store.find("deliveries", { ...whereFrom<"deliveries">(c, ["status", "kind", "agentId"]), dotId })));
  });

  // ---- 任务单 ----
  get("/work-orders", (c) => {
    const { view, ...filters } = filterFrom(c, WORK_ORDERS_QUERY);
    const where = filters as Where<WorkOrder>;
    if (view === "summary" || view === "goal") {
      if (clientOf(c) || c.req.query("managed") !== "1") throw new HttpError("forbidden", "任务摘要仅供本人在主控查看");
      c.header("Cache-Control", "no-store");
      if (view === "summary") {
        const input = summaryRequest(c, where);
        return c.json(store.workOrderSummary ? store.workOrderSummary(input) : memorySummary(store.find("workOrders", where), input));
      }
      const goalId = goalRequest(c);
      const rows = store.goalWorkOrders ? store.goalWorkOrders(goalId) : store.find("workOrders", {}).filter(w => w.managed?.goalId === goalId && !w.managed.supersededBy);
      if (rows.length > 16) throw new HttpError("invalid_state", "目标成员超过16项，请先核对目标");
      return c.json(list(rows));
    }
    if (view === "board") {
      // Check the normalized view as well: spaces or trailing commas must not
      // reach an inherited owner projection through the legacy reader.
      if (clientOf(c) || c.req.query("managed") !== "1") throw new HttpError("forbidden", "轻量看板仅供本人在主控查看");
      c.header("Cache-Control", "no-store");
      if (!store.workOrderBoard) throw new HttpError("invalid_state", "当前读模型不支持轻量看板");
      return c.json(store.workOrderBoard(workOrderBoardRequest(c, where, deps.clock.now())));
    }
    if (view === "index") {
      const rows = store.workOrderIndex ? store.workOrderIndex(where) : store.find("workOrders", where)
        .map(({ id, title, createdAt }) => ({ id, title, createdAt }));
      return c.json(list(rows));
    }
    return c.json(list(store.find("workOrders", where)));
  });
  get("/work-orders/:id", (c) => {
    const wo = mustGet("workOrders", param(c, "id"));
    const workOrderId = wo.id;
    const detail: WorkOrderDetail = {
      ...wo,
      agents: byCreated(store.find("agents", { workOrderId })),
      infoTasks: byCreated(store.find("infoTasks", { workOrderId })),
      dotMails: byCreated(store.find("dotMails", { workOrderId })),
    };
    // 已经花了多少（审查 WO-1）：求和只在 core（不变量 17），网页照这个显示"已花 / 预算"
    const cost = workOrderCostParts(store, workOrderId);
    if (wo.managed) {
      detail.goalCost = goalCost(store, wo);
      detail.managedMerges = store.find("merges", { workOrderId }, { orderBy: "createdAt", desc: true })
        .map(({ id, status, message, targetBranch }) => ({ id, status, message, targetBranch }));
    }
    detail.cost = { totalUsd: cost.total, agentsUsd: cost.agents, infoUsd: cost.info, reviewUsd: cost.review };
    return c.json(detail);
  });

  // ---- Agent ----
  get("/agents", (c) => {
    const { owner, untracked, ...rest } = filterFrom(c, AGENTS_QUERY);
    const where: Record<string, string | string[] | null> = { ...rest };
    if (owner !== undefined) {
      if (rest.dotId !== undefined) throw badRequest("owner=none 不能和 dotId 一起用");
      where.dotId = null;
    }
    if (untracked !== undefined) {
      if (owner !== undefined) throw badRequest("owner=none 和 untracked=1 不能一起用");
      if (rest.workOrderId !== undefined) throw badRequest("untracked=1 不能和 workOrderId 一起用");
      where.workOrderId = null;
    }
    let rows = store.find("agents", where as Where<Agent>);
    // 交接过来、还没挂任务单（m2-spec 2.3、3.3、6.3）：有 Dot、交接过来（takenOverAt 有值）、没挂任务单、没归档，
    // 和状态板（core 的 isUntrackedAgent）、层级图、Dot 的 agent_list 的条件一致。这几条在 Where 里写不出来，查出来再筛
    if (untracked !== undefined) rows = rows.filter((a) => a.dotId !== null && a.takenOverAt !== null && a.status !== "archived");
    return c.json(list(rows));
  });
  get("/agents/:id", (c) => c.json(mustGet("agents", param(c, "id"))));
  get("/agents/:id/model-usage", c => {
    const agentId = mustGet("agents", param(c, "id")).id;
    return c.json({ agentId, usage: deps.modelUsage?.(agentId) ?? null });
  });
  get("/agents/:id/host-environment", async (c) => {
    const agent = mustGet("agents", param(c, "id"));
    if (agent.executionKind !== "host" || !agent.hostEnvironment) throw badRequest("项目任务没有电脑任务环境");
    if (!deps.hostEnvironment) throw notFound("电脑任务环境服务尚未接入");
    return c.json(await deps.hostEnvironment(agent));
  });
  get("/agents/:id/turns", (c) => {
    const agentId = mustGet("agents", param(c, "id")).id;
    return c.json(list(store.find("agentTurns", { agentId }, { orderBy: "ordinal" })));
  });
  get("/agents/:id/items", (c) => {
    const agentId = mustGet("agents", param(c, "id")).id;
    const { after, limit } = pageParams(c);
    return c.json(page(store.items(agentId, after, limit), limit));
  });
  get("/agents/:id/items/:itemId/output", async (c) => {
    const agentId = param(c, "id");
    const itemId = param(c, "itemId");
    const item = store.get("items", itemId);
    if (!item || item.agentId !== agentId) throw notFound(`条目 ${itemId} 不存在`);
    const text = await readOr(item.outputFile, item.outputTail, "这条条目");
    c.header("Cache-Control", "no-store");
    return c.text(text);
  });
  get("/agents/:id/turns/:turnId/report", async (c) => {
    const agentId = param(c, "id");
    const turnId = param(c, "turnId");
    const turn = store.get("agentTurns", turnId);
    if (!turn || turn.agentId !== agentId) throw notFound(`轮次 ${turnId} 不存在`);
    let fullText: string | null = null;
    if (turn.reportFile) {
      try {
        fullText = await deps.readTextFile(turn.reportFile);
      } catch (err) {
        deps.logger?.warn("读取汇报全文失败", { file: turn.reportFile, error: String(err) });
      }
    }
    return c.json({ report: turn.report, fullText });
  });

  // ---- 收件箱 ----
  get("/requests", (c) => c.json(list(store.find("requests", whereFrom<"requests">(c, ["status", "kind", "agentId", "dotId"])))));
  get("/notifications", (c) =>
    c.json(list(store.find("notifications", whereFrom<"notifications">(c, ["status", "kind", "agentId", "dotId"])))),
  );

  // ---- 检查和合并 ----
  get("/check-runs/:id", (c) => c.json(mustGet("checkRuns", param(c, "id"))));
  get("/check-runs/:id/output", async (c) => {
    const run = mustGet("checkRuns", param(c, "id"));
    const raw = c.req.query("index");
    let index = 0;
    if (raw !== undefined && raw !== "") {
      if (!/^\d+$/.test(raw)) throw badRequest("index 必须是非负整数");
      index = Number(raw);
    }
    const result = run.results[index];
    if (!result) throw notFound(`检查运行 ${run.id} 没有第 ${index} 项结果`);
    const text = await readOr(result.outputFile, result.outputTail, "这项检查");
    c.header("Cache-Control", "no-store");
    return c.text(text);
  });
  get("/merges", (c) => c.json(list(store.find("merges", whereFrom<"merges">(c, ["projectId", "dotId", "status"])))));
  get("/merges/:id", (c) => c.json(mustGet("merges", param(c, "id"))));

  // ---- 里程碑 2：Dot 之间的消息、信息搜集（m2-spec 8.1） ----
  get("/dot-mails", (c) => {
    const { dotId, ...rest } = filterFrom(c, DOT_MAILS_QUERY);
    if (dotId === undefined) return c.json(list(byCreated(store.find("dotMails", rest as Where<DotMail>))));
    // dotId 匹配发件方或收件方：两次查询合起来，按编号去重
    const byId = new Map<string, DotMail>();
    for (const m of store.find("dotMails", { ...rest, fromDotId: dotId } as Where<DotMail>)) byId.set(m.id, m);
    for (const m of store.find("dotMails", { ...rest, toDotId: dotId } as Where<DotMail>)) byId.set(m.id, m);
    return c.json(list(byCreated([...byId.values()])));
  });
  get("/info-tasks", (c) => c.json(list(byCreated(store.find("infoTasks", filterFrom(c, INFO_TASKS_QUERY) as Where<InfoTask>)))));
  get("/info-tasks/:id", (c) => c.json(mustGet("infoTasks", param(c, "id"))));
  get("/info-tasks/:id/log", async (c) => {
    const task = mustGet("infoTasks", param(c, "id"));
    const { after, limit } = pageParams(c);
    // 还没有记录（任务没开始、还没调过工具、文件找不到）时返回空列表，不报 404：和网页的约定（m2-spec 8.2），
    // 任务存在就能读，排队中的任务和刚开始的任务看起来一样，网页照常轮询
    const files = infoTaskFiles(task, deps.infoDir);
    const text = files ? await readInfoFileOrNull(files.log) : null;
    return c.json(pageInfoLog(text === null ? [] : parseInfoLog(text), after, limit));
  });
  get("/info-tasks/:id/pages", async (c) => {
    const task = mustGet("infoTasks", param(c, "id"));
    // 只列实际存下的网页（pages/<n>.md）：抓取失败的也占编号、计入 pagesFetched，但没有文件（info-files.ts 的 savedPageNumbers）。
    // 还没抓到网页（没开始、目录还没建、找不到文件）时返回空列表，和 /log 一样不报 404
    const files = infoTaskFiles(task, deps.infoDir);
    const names = files ? await listInfoDirOrEmpty(files.pagesDir) : [];
    const items = await Promise.all(savedPageNumbers(names).map(async (n) => infoPageSummaryOf(n, await readInfoFileOrNull(files!.pageMeta(n)))));
    return c.json(list(items));
  });
  get("/info-tasks/:id/pages/:n", async (c) => {
    const n = pageNumber(param(c, "n"));
    const task = mustGet("infoTasks", param(c, "id"));
    const missing = `信息搜集任务 ${task.id} 没有第 ${n} 页`;
    const files = infoTaskFiles(task, deps.infoDir);
    if (!files) throw notFound(missing);
    const text = await readInfoFile(files.page(n), missing);
    const meta = await readInfoFileOrNull(files.pageMeta(n));
    // 抓到的网页是外部内容：只按 JSON 返回，不按 HTML 或 Markdown 直接返回（m2-spec 8.2 末尾）
    return c.json(infoPageOf(n, text, meta));
  });

  // ---- 里程碑 3（m3-spec 9.1）：记忆列表（搜索走 ReadStore.searchMemories、类型和状态筛选、排序，见 memory-reads.ts）、
  // Dot 看到的索引、压缩记录（列表不带摘要全文）、记忆历史（按 before 分页）、仓库状态、用户档案。 ----
  get("/dots/:id/memories", (c) => {
    const dotId = mustGet("dots", param(c, "id")).id;
    const f = filterFrom(c, MEMORIES_QUERY);
    const arr = <T extends string>(v: string | string[] | undefined): T[] => (v === undefined ? [] : ((Array.isArray(v) ? v : [v]) as T[]));
    const rawQ = c.req.query("q");
    let q: string | null = null;
    if (rawQ !== undefined && rawQ.trim() !== "") {
      q = rawQ.trim();
      if ([...q].length > MEMORY_QUERY_MAX || hasControlChar(q)) throw badRequest(`q 最多 ${MEMORY_QUERY_MAX} 字，不能有控制字符`);
    }
    const statuses = arr<MemoryStatus>(f.status);
    const items = listMemories(store, {
      dotId,
      q,
      types: arr<MemoryType>(f.type),
      statuses: statuses.length > 0 ? statuses : ["live"],
      sort: (f.sort as MemorySort | undefined) ?? null,
    });
    return c.json(list(items));
  });
  get("/dots/:id/memory-index", (c) => {
    const dot = mustGet("dots", param(c, "id"));
    const { text, total, shown, truncated, bytes } = buildMemoryIndex(store, dot.id, store.settings());
    return c.json({ text, total, shown, truncated, bytes } satisfies MemoryIndexResponse);
  });
  get("/dots/:id/compactions", (c) => {
    const dotId = mustGet("dots", param(c, "id")).id;
    const rows = store.find("dotCompactions", { dotId }, { orderBy: "startedAt", desc: true });
    return c.json(list(rows.map(({ summary: _summary, ...rest }): DotCompactionListItem => rest)));
  });
  get("/memories/:id", (c) => {
    const memory = mustGet("memories", param(c, "id"));
    return c.json({ memory, usage: store.get("memoryUsage", memory.id) } satisfies MemoryDetail);
  });
  get("/memory-writes", (c) => {
    const f = filterFrom(c, MEMORY_WRITES_QUERY) as { scope?: string; memoryId?: string };
    if (f.scope === undefined && f.memoryId === undefined) throw badRequest("要给 scope（Dot 编号或者 profile）或者 memoryId");
    const pageOpts = memoryWritesPage({ before: c.req.query("before"), limit: c.req.query("limit") });
    return c.json(listMemoryWrites(store, f, pageOpts));
  });
  get("/memory-writes/:id", (c) => {
    const write = mustGet("memoryWrites", param(c, "id"));
    const previous = write.prevWriteId ? store.get("memoryWrites", write.prevWriteId) : null;
    return c.json({ write, previous } satisfies MemoryWriteDetail);
  });
  get("/memory-repos", (c) => c.json(list(store.find("memoryRepos", {}))));
  get("/user-profile", (c) => c.json(store.get("userProfile", PROFILE_SCOPE) ?? emptyUserProfile()));
  get("/dot-compactions/:id", (c) => c.json(mustGet("dotCompactions", param(c, "id"))));

  async function readInfoFile(file: string, missing: string): Promise<string> {
    const text = await readInfoFileOrNull(file);
    if (text === null) throw notFound(missing);
    return text;
  }

  async function listInfoDirOrEmpty(dir: string): Promise<string[]> {
    if (!deps.listDir) return [];
    try {
      return await deps.listDir(dir);
    } catch (err) {
      if (!isMissingFile(err)) deps.logger?.warn("列出信息搜集的网页失败", { dir, error: String(err) });
      return [];
    }
  }

  async function readInfoFileOrNull(file: string): Promise<string | null> {
    try {
      return await deps.readTextFile(file);
    } catch (err) {
      if (!isMissingFile(err)) deps.logger?.warn("读取信息搜集文件失败", { file, error: String(err) });
      return null;
    }
  }

  function toolsetVersionOf(dot: Dot): number | null {
    if (!dot.currentSessionId) return null;
    return store.get("dotSessions", dot.currentSessionId)?.toolsetVersion ?? null;
  }

  /** 层级图（m2-spec 8.1、8.2）：你 → 总 Dot → 专业 Dot → Agent，另有一枝没有 Dot 的 Agent。 */
  function hierarchy(): DotHierarchy {
    const dots = byCreated(store.find("dots", {}).filter((d) => !d.archivedAt));
    const openOrders = byCreated(store.find("workOrders", { status: OPEN_WORK_ORDER }));
    const agents = byCreated(store.find("agents", { status: NOT_ARCHIVED }));
    const agentNode = (a: Agent): HierarchyAgent => ({
      id: a.id,
      title: a.title,
      status: a.status,
      workOrderId: a.workOrderId,
      untracked: a.dotId !== null && a.takenOverAt !== null && a.workOrderId === null,
    });
    const dotNode = (d: Dot): HierarchyDot => ({
      id: d.id,
      name: d.name,
      role: d.role,
      status: d.status,
      toolsetVersion: toolsetVersionOf(d),
      // 专业 Dot 是它办理的单，总 Dot 是它下发的单
      workOrders: openOrders
        .filter((w) => (d.role === "chief" ? w.issuerDotId === d.id : w.dotId === d.id))
        .map((w) => ({ id: w.id, title: w.title, status: w.status, origin: w.origin, dotId: w.dotId, issuerDotId: w.issuerDotId })),
      agents: agents.filter((a) => a.dotId === d.id).map(agentNode),
    });
    // 总 Dot 最多一个（决策函数和 dots 表的部分唯一索引保证）；万一有多个，只取最早的
    const chief = dots.find((d) => d.role === "chief") ?? null;
    return {
      chief: chief ? dotNode(chief) : null,
      specialists: dots.filter((d) => d.role !== "chief").map(dotNode),
      unownedAgents: agents.filter((a) => a.dotId === null).map(agentNode),
    };
  }
}
