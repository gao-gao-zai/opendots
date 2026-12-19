// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务的读接口（m5-spec 7.3、11.1）：GET /api/v1/schedules（?dotId=&status=）、POST /api/v1/schedules/preview（接下来 3 次和粗估花费，
// 不是命令）。新建、修改、暂停、恢复、删除是命令，在 contracts 的 COMMAND_ROUTES。C 块的文件。
// 时间都按 core 的 schedule-time.ts 算（和决策函数是同一份），这里只拼成网页要的样子。
import { ScheduleInput, ScheduledTaskStatus, type Dot, type ScheduledTask } from "@opendots/contracts";
import { canonicalTimeZone, countOccurrences, describeSchedule, formatLocal, nextRuns, normalizeSchedule, platformTimeZone, usd } from "@opendots/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { choosePrice, costOf, loadCatalog, priceForModelRef, type PriceChoice } from "../proxy/pricing.ts";
import { API_PREFIX } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, notFound, zodDetails } from "./errors.ts";

const DAY_MS = 86_400_000;
/** 粗估时一次定时任务大概输出多少 token（汇报、几次工具调用）。 */
const TYPICAL_OUTPUT_TOKENS = 2000;

const PreviewBody = z.object({
  dotId: z.string().optional(),
  schedule: ScheduleInput,
  timezone: z.string().optional(),
});

function withDescription(t: ScheduledTask): ScheduledTask & { describe: string; nextRunLocal: string | null } {
  const next = t.nextRunAt ? Date.parse(t.nextRunAt) : Number.NaN;
  return { ...t, describe: describeSchedule(t.schedule, t.timezone), nextRunLocal: Number.isNaN(next) ? null : formatLocal(next, t.timezone) };
}

export function registerScheduleRoutes(app: Hono, deps: HttpAppDeps): void {
  const { store } = deps;

  // 列表：不给 status 时列除已删除以外的。
  app.get(`${API_PREFIX}/schedules`, (c: Context) => {
    const dotId = c.req.query("dotId");
    const status = c.req.query("status");
    if (status !== undefined && status !== "" && !ScheduledTaskStatus.options.includes(status as ScheduledTask["status"])) {
      throw badRequest(`status 只能是 ${ScheduledTaskStatus.options.join("、")}`);
    }
    const statuses = status ? [status as ScheduledTask["status"]] : ScheduledTaskStatus.options.filter((s) => s !== "deleted");
    const rows = store.find("scheduledTasks", { status: statuses, ...(dotId ? { dotId } : {}) });
    rows.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1));
    return c.json({ items: rows.map(withDescription), nextCursor: null });
  });

  // 预览（m5-spec 7.3）：核对写法、接下来 3 次、粗估每次花多少。不是命令，什么都不写。
  app.post(`${API_PREFIX}/schedules/preview`, async (c: Context) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw badRequest("请求体要是 JSON");
    }
    const parsed = PreviewBody.safeParse(raw);
    if (!parsed.success) throw badRequest("请求体不对", zodDetails(parsed.error.issues));
    const p = parsed.data;
    const tz = p.timezone && p.timezone.trim() !== "" ? canonicalTimeZone(p.timezone.trim()) : platformTimeZone();
    if (!tz) throw badRequest(`时区「${p.timezone}」不认识：用 IANA 时区名，比如 Asia/Shanghai、America/New_York、UTC`);
    const nowMs = deps.clock.nowMs();
    const settings = store.settings();
    const norm = normalizeSchedule(p.schedule, tz, nowMs, settings.schedules.minIntervalMin);
    if (!norm.ok) return c.json({ ok: false, reason: norm.reason, timezone: tz });
    const s = norm.schedule;
    const runs = nextRuns(s, tz, nowMs, 3);
    const runsPer30Days = countOccurrences(s, tz, nowMs + 1, nowMs + 30 * DAY_MS);
    let dot: Dot | null = null;
    if (p.dotId) {
      dot = store.get("dots", p.dotId);
      if (!dot) throw notFound(`Dot ${p.dotId} 不存在`);
    }
    return c.json({
      ok: true,
      timezone: tz,
      schedule: s,
      describe: describeSchedule(s, tz),
      nextRuns: runs,
      nextRunsLocal: runs.map((r) => formatLocal(Date.parse(r), tz)),
      runsPer30Days,
      estimate: dot ? await estimate(dot, runsPer30Days) : null,
    });
  });

  /**
   * 粗估（m5-spec 7.3 的卡片）：按 Dot 现在的上下文全部重新写入缓存、输出约 2000 token 算一次。不是账单，网页标"粗估"。
   * 不按量计费的（订阅）、单价未知的给不出数，照实说。
   */
  async function estimate(dot: Dot, runsPer30Days: number): Promise<{ perRunUsd: number | null; per30DaysUsd: number | null; contextTokens: number | null; priceRef: string | null; note: string }> {
    const session = dot.currentSessionId ? store.get("dotSessions", dot.currentSessionId) : null;
    const contextTokens = session?.lastContextTokens ?? null;
    const cat = await loadCatalog();
    let choice: PriceChoice | null = null;
    if (dot.brain.kind === "api") {
      if (dot.model) choice = priceForModelRef(dot.model, store.settings().providers.find((x) => x.provider === dot.model!.provider)?.price ?? null, cat);
    } else {
      const rt = store.get("agentRuntimes", dot.brain.runtimeId);
      const subscription = rt?.kind === "claude" ? rt.claude?.auth === "subscription" : rt?.kind === "antigravity" ? rt.antigravity?.auth === "oauth" : false;
      if (subscription) return { perRunUsd: null, per30DaysUsd: null, contextTokens, priceRef: null, note: "粗估：这个 Dot 走订阅额度，不按美元计" };
      choice = choosePrice(rt, dot.brain.model ?? rt?.defaultModel ?? null, cat);
    }
    if (!choice) return { perRunUsd: null, per30DaysUsd: null, contextTokens, priceRef: null, note: "粗估：查不到这个模型的单价，算不出花费" };
    const perRun = costOf({ inputTokens: 0, outputTokens: TYPICAL_OUTPUT_TOKENS, cacheReadTokens: 0, cacheWriteTokens: contextTokens ?? 0, cacheWrite1hTokens: 0 }, choice.price);
    const ctx = contextTokens === null ? "上下文用量还不知道，只算了输出" : `现在的上下文 ${contextTokens} token 全部重新写入缓存`;
    return {
      perRunUsd: perRun,
      per30DaysUsd: perRun * runsPer30Days,
      contextTokens,
      priceRef: choice.ref,
      note: `粗估：按${ctx}、输出约 ${TYPICAL_OUTPUT_TOKENS} token 算，每次约 ${usd(perRun)}；实际看那时的上下文和做了多少事，不是账单`,
    };
  }
}
