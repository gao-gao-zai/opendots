// SPDX-License-Identifier: GPL-3.0-or-later
// 读接口（7.2，READ_ROUTES）：直接读读模型；列表返回 { items, nextCursor }。
import type { Workspace } from "@opendots/contracts";
import type { Collection, Entities, Where } from "@opendots/core";
import type { Context, Hono } from "hono";
import { API_PREFIX } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { HttpError, badRequest, notFound } from "./errors.ts";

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
};

export function registerReadRoutes(app: Hono, deps: HttpAppDeps): void {
  const { store } = deps;
  const get = (path: string, h: (c: Context) => Response | Promise<Response>) => app.get(API_PREFIX + path, h);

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

  get("/system", async (c) => c.json(await deps.systemInfo()));
  get("/settings", (c) => c.json(store.settings()));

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
  get("/dots", (c) => c.json(list(store.find("dots", whereFrom<"dots">(c, ["status"])))));
  // 里程碑 2 的读接口（m2-spec 8.1）先占好位置，G 块实现。/dots/hierarchy 要在 /dots/:id 前面注册。
  const notYet = (): Response => {
    throw new HttpError("bad_request", "未实现");
  };
  get("/dots/hierarchy", notYet);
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
  get("/work-orders", (c) => c.json(list(store.find("workOrders", whereFrom<"workOrders">(c, ["dotId", "status"])))));
  get("/work-orders/:id", (c) => c.json(mustGet("workOrders", param(c, "id"))));

  // ---- Agent ----
  get("/agents", (c) =>
    c.json(list(store.find("agents", whereFrom<"agents">(c, ["dotId", "workOrderId", "workspaceId", "status"])))),
  );
  get("/agents/:id", (c) => c.json(mustGet("agents", param(c, "id"))));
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

  // ---- 里程碑 2：Dot 之间的消息、信息搜集（m2-spec 8.1，G 块实现） ----
  get("/dot-mails", notYet);
  get("/info-tasks", notYet);
  get("/info-tasks/:id", notYet);
  get("/info-tasks/:id/log", notYet);
  get("/info-tasks/:id/pages/:n", notYet);
}
