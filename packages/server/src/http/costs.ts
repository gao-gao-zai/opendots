// SPDX-License-Identifier: GPL-3.0-or-later
// 花费的读接口（m5-spec 6.8、11.1）：GET /api/v1/dots/:id/costs（今天、本月的花费和上限，按来源和"自己 / 信息搜集 / Agent"拆分）、
// GET /api/v1/costs（?from&to&groupBy=dot|day|source，读模型求和）。C 块的文件。
// 任务单预算（POST /api/v1/work-orders/:id/budget）是命令，在 contracts 的 COMMAND_ROUTES。
// 求和只在 core/cost.ts（不变量 17）：这里只调它、拼成网页要的样子。估算不说成账单：每一笔都带来源。
import type { Context, Hono } from "hono";
import {
  COST_SOURCES,
  capReport,
  costBySource,
  dotCostParts,
  dotMetered,
  localDate,
  localDayRange,
  localMonthRange,
  periodKey,
  totalCostInRange,
  unownedAgentCost,
  unpricedAgentTurns,
  type CostParts,
  type DayRange,
  type SourceCosts,
} from "@opendots/core";
import { API_PREFIX } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, notFound } from "./errors.ts";

/** GET /api/v1/costs 最多查这么多天（按天分组时一天一行）。 */
const MAX_RANGE_DAYS = 366;
const DAY_MS = 86_400_000;

/** 每种来源在网页上的说法（m5-spec 6.1 的表），不把估算说成账单。 */
export const COST_SOURCE_LABEL: Record<(typeof COST_SOURCES)[number], string> = {
  measured: "平台按回应里的用量和单价计算，可能和服务商账单有出入",
  proxy_estimate: "平台按代理读到的用量估算",
  token_estimate: "平台按智能体上报的 token 估算",
  agent_reported: "智能体自己估算，一轮结束才知道",
  unmetered: "走订阅额度，不计入花费",
  unknown_auth: "登录方式不明，花费没有计入",
};

function total(p: CostParts): number {
  return p.self + p.info + p.agents;
}

/** 按来源的拆分，只列有花费的。 */
function sourceRows(s: SourceCosts): { source: string; label: string; self: number; info: number; agents: number; totalUsd: number }[] {
  return COST_SOURCES.map((source) => ({ source, label: COST_SOURCE_LABEL[source], ...s[source], totalUsd: total(s[source]) })).filter((r) => r.totalUsd > 0);
}

/** `YYYY-MM-DD`（平台本地的那一天 0 点）或 ISO 时间。 */
function parseWhen(raw: string | undefined, name: string, endOfDay: boolean): number | null {
  if (raw === undefined || raw === "") return null;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (day) {
    const [y, m, d] = day.slice(1).map(Number) as [number, number, number];
    const t = new Date(y, m - 1, d + (endOfDay ? 1 : 0)).getTime();
    if (Number.isNaN(t) || new Date(y, m - 1, d).getMonth() !== m - 1) throw badRequest(`${name} 不是有效的日期`);
    return t;
  }
  const t = Date.parse(raw);
  if (Number.isNaN(t) || !/^\d{4}-\d{2}-\d{2}T/.test(raw)) throw badRequest(`${name} 要写成 YYYY-MM-DD 或 ISO 8601 时间`);
  return t;
}

export function registerCostRoutes(app: Hono, deps: HttpAppDeps): void {
  const { store } = deps;
  const range = (fromMs: number, toMs: number): DayRange => ({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() });

  // 一个 Dot 今天、本月的花费和上限（m5-spec 6.4：自己、信息搜集、它派出的 Agent 分开显示）。
  app.get(`${API_PREFIX}/dots/:id/costs`, (c: Context) => {
    const id = c.req.param("id") ?? "";
    const dot = store.get("dots", id);
    if (!dot) throw notFound(`Dot ${id} 不存在`);
    const nowMs = deps.clock.nowMs();
    const period = (kind: "daily" | "monthly") => {
      const r = kind === "daily" ? localDayRange(nowMs) : localMonthRange(nowMs);
      const parts = dotCostParts(store, dot.id, r);
      return {
        period: periodKey(kind, nowMs),
        from: r.from,
        to: r.to,
        ...parts,
        totalUsd: total(parts),
        bySource: sourceRows(costBySource(store, r, dot.id)),
        unpricedAgentTurns: unpricedAgentTurns(store, r, dot.id),
      };
    };
    const settings = store.settings();
    return c.json({
      dotId: dot.id,
      metered: dotMetered(store, dot),
      status: dot.status,
      pauseReason: dot.pauseReason,
      pausedPeriod: dot.pausedPeriod,
      capOverride: dot.capOverride,
      budget: dot.budget,
      today: period("daily"),
      month: period("monthly"),
      caps: capReport(store, dot.id, nowMs),
      warnPercent: settings.budget.warnPercent,
      autoResume: settings.budget.autoResume,
      timeZoneNote: "日、月按平台进程的本地时区算",
      notes: {
        unknownPrice: "单价未知的花费不计入上限",
        unmetered: "走订阅额度、登录方式不明的不计入花费，上限对它们不生效",
        workOrderBudget: "任务单预算只算任务单下有计量的 Agent 和信息搜集，不含 Dot 自己的对话",
      },
    });
  });

  // 读模型求和（m5-spec 11.1）：?from&to&groupBy=dot|day|source。不给时是本月。
  app.get(`${API_PREFIX}/costs`, (c: Context) => {
    const nowMs = deps.clock.nowMs();
    const month = localMonthRange(nowMs);
    const fromMs = parseWhen(c.req.query("from"), "from", false) ?? Date.parse(month.from);
    const toMs = parseWhen(c.req.query("to"), "to", true) ?? Date.parse(month.to);
    if (toMs <= fromMs) throw badRequest("to 要晚于 from");
    if (toMs - fromMs > (MAX_RANGE_DAYS + 1) * DAY_MS) throw badRequest(`最多查 ${MAX_RANGE_DAYS} 天`);
    const groupBy = c.req.query("groupBy") ?? "dot";
    const r = range(fromMs, toMs);
    const base = { from: r.from, to: r.to, groupBy, totalUsd: totalCostInRange(store, r), unpricedAgentTurns: unpricedAgentTurns(store, r) };
    if (groupBy === "dot") {
      const items: { dotId: string | null; name: string | null; self: number; info: number; agents: number; totalUsd: number }[] = [];
      for (const dot of store.find("dots", {})) {
        const p = dotCostParts(store, dot.id, r);
        items.push({ dotId: dot.id, name: dot.name, ...p, totalUsd: total(p) });
      }
      const unowned = unownedAgentCost(store, r);
      items.push({ dotId: null, name: null, self: 0, info: 0, agents: unowned, totalUsd: unowned });
      return c.json({ ...base, items });
    }
    if (groupBy === "day") {
      const items: { day: string; from: string; to: string; totalUsd: number }[] = [];
      let t = Date.parse(localDayRange(fromMs).from);
      while (t < toMs) {
        const d = localDayRange(t);
        // 头尾不满一天的按查询范围截。
        const from = Math.max(Date.parse(d.from), fromMs);
        const to = Math.min(Date.parse(d.to), toMs);
        if (to > from) items.push({ day: localDate(t), from: new Date(from).toISOString(), to: new Date(to).toISOString(), totalUsd: totalCostInRange(store, range(from, to)) });
        t = Date.parse(d.to);
      }
      return c.json({ ...base, items });
    }
    if (groupBy === "source") return c.json({ ...base, items: sourceRows(costBySource(store, r)) });
    throw badRequest("groupBy 只能是 dot、day、source");
  });
}
