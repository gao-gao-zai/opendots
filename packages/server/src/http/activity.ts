// SPDX-License-Identifier: GPL-3.0-or-later
import { activityBucket, activityBuckets, type ActivityItem, type ActivityPage } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { clientOf, readSessionToken, verifyWebSession } from "./auth.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { digest } from "./dialogue-log.ts";
import { badRequest, HttpError } from "./errors.ts";

const id = z.string().trim().min(1).max(256);
const scope = z.strictObject({ dotId: id.optional(), all: z.boolean().default(false) });
const query = scope.extend({
  q: z.string().trim().max(180).default(""), bucket: z.enum(activityBuckets).optional(),
  cursor: z.string().regex(/^[1-9]\d{0,8}\.[0-9a-f]{64}$/).optional(),
  limit: z.int().min(1).max(40).default(40),
});
const resolve = scope.extend({ kind: z.enum(["order", "request", "schedule", "dialogue"]), id });
type Query = z.infer<typeof query>;
type Target = z.infer<typeof resolve>;
type DotInfo = { id: string; sessionId: string | null; generation: number };
type OrderRow = {
  id: string; dotId: string; title: string; goalId: string | null; goalTitle: string | null;
  revision: number | null; status: string; updatedAt: string; paused: number; reason: string | null;
};
type DecisionRow = { id: string; dotId: string | null; orderId: string | null; title: string; status: string; updatedAt: string };
type ScheduleRow = { id: string; dotId: string; title: string; updatedAt: string; status: string };
const missing = () => new HttpError("not_found", "当前范围内找不到这项活动，请刷新。");
const stale = () => new HttpError("conflict", "活动已变化，请从第一页重新核对。");
const pause = () => new Promise<void>(done => setImmediate(done));
const folded = (s: string) => s.normalize("NFKC").toLowerCase();

function orderNext(o: OrderRow) {
  if (o.reason === "执行结果待核实") return "核对原轮次、产物和费用，先不要重复执行。";
  if (o.reason === "费用待核对") return "费用尚未核实，先核对原执行和账单。";
  if (o.reason === "证据过期") return "验收依据已过期，请重新核对。";
  if (o.reason === "证据清除") return "验收依据已清除，请核对当前版本。";
  if (o.reason === "受阻任务") return "查看卡住的原因，核对如何继续。";
  if (o.status === "input_required") return "需要补充信息，请查看原任务。";
  if (o.status === "failed") return "执行失败，请查看失败事实和处理建议。";
  if (o.status === "partially_completed") return "部分完成，请核对未交付的内容。";
  if (o.status === "completed") return "查看结果和验收依据。";
  if (o.status === "canceled" || o.status === "rejected") return "已结束，可查阅原记录。";
  if (o.paused) return "已暂停，可核对在途操作和恢复条件。";
  if (o.reason === "待接单") return "等候接单，请核对条件。";
  return "查看当前进度或暂停办理。";
}

function decisionNext(status: string) {
  if (status === "pending") return "等待你决定，请核对原请求、影响和可选操作。";
  if (status === "expired") return "请求已过期，原决定入口已关闭。";
  if (status === "cancelled") return "请求已撤销。";
  return "已有处理记录，请核对实际执行结果。";
}

// Keep the heavy bodies behind the detail boundary. Use keyset slices of the
// maintained scalar projections, yielding to urgent commands between slices.
const orderSql = `SELECT s.work_order_id AS id, s.dot_id AS dotId, s.title, s.goal_id AS goalId,
  s.goal_title AS goalTitle, s.revision, s.updated_at AS updatedAt, s.status, s.paused,
  CASE WHEN s.inbox_group='执行结果待核实' THEN s.inbox_group
    WHEN invalid.cleared=1 THEN '证据清除' WHEN invalid.cleared=0 THEN '证据过期'
    WHEN s.managed=1 AND EXISTS (SELECT 1 FROM activity_costs p WHERE p.work_order_id=s.work_order_id)
      THEN '费用待核对' ELSE s.inbox_group END AS reason
  FROM all_order_summaries s LEFT JOIN activity_invalid_orders invalid ON invalid.work_order_id=s.work_order_id
  WHERE s.current=1`;
const decisionsSql = `SELECT r.request_id AS id, COALESCE(r.dot_id,a.dot_id) AS dotId, r.status,
  CASE WHEN a.dot_id=r.dot_id OR r.dot_id IS NULL THEN a.work_order_id END AS orderId,
  json_extract(r.payload_json,'$.title') AS title,
  coalesce(r.resolved_at,json_extract(r.payload_json,'$.answeredAt'),r.created_at) AS updatedAt
  FROM requests r LEFT JOIN agents a ON a.agent_id=r.agent_id
  LEFT JOIN all_order_summaries linked ON linked.work_order_id=a.work_order_id AND linked.current=1
    AND (r.dot_id IS NULL OR a.dot_id=r.dot_id) WHERE 1`;
const schedulesSql = `SELECT schedule_id AS id, dot_id AS dotId, status, updated_at AS updatedAt,
  json_extract(payload_json,'$.title') AS title FROM scheduled_tasks WHERE status<>'deleted'`;

async function collect(db: Db, deps: HttpAppDeps, token: string, input: Query, target: Target | undefined, check: () => void) {
  const dots = new Map(db.all<DotInfo>(`SELECT dot_id AS id,current_session_id AS sessionId,
    COALESCE(json_extract(payload_json,'$.contextGeneration'),1) AS generation FROM dots
    WHERE json_extract(payload_json,'$.archivedAt') IS NULL`).map(d => [d.id, d]));
  if (input.dotId && !dots.has(input.dotId)) throw missing();
  const owner = input.all ? undefined : input.dotId;
  const term = folded(input.q);
  const items: ActivityItem[] = [];
  const matches = (s?: string | null) => !!s && folded(s).includes(term);
  const add = (item: ActivityItem, ...relatedTitles: (string | null | undefined)[]) => {
    if (term && item.kind !== "dialogue") {
      if (matches(item.id) || matches(item.orderId) || matches(item.goalId)) item.match = "id";
      else if (matches(item.title)) item.match = item.kind === "request" ? "decision" : "title";
      else if (relatedTitles.some(matches)) item.match = "title";
      else return;
    }
    items.push(item);
  };
  const decisions = new Map<string, DecisionRow[]>();
  async function scan<T extends { id: string }>(sql: string, column: string, args: string[], only: string | undefined,
      visit: (row: T) => void) {
    let last = "";
    for (;;) {
      check();
      const rows = db.all<T>(sql + " AND " + column + (only ? "=?" : ">?") + " ORDER BY " + column + " LIMIT 512", ...args, only ?? last);
      for (const row of rows) visit(row);
      if (only || rows.length < 512) return;
      last = rows.at(-1)!.id;
      await pause();
    }
  }
  if (!target || target.kind === "request") {
    // Agent ownership comes from the current primary records, not the display
    // string or a work-order number supplied in a native request body.
    await scan<DecisionRow>(decisionsSql + (!target && !term ? " AND r.status='pending'" : "") +
      (owner ? " AND (COALESCE(r.dot_id,a.dot_id)=? OR linked.coordinator_id=? OR linked.issuer_dot_id=?)" : ""), "r.request_id", owner ? [owner, owner, owner] : [], target?.id, row => {
      if (row.dotId && !dots.has(row.dotId)) return;
      const ref = row.orderId ?? "";
      const list = decisions.get(ref) ?? [];
      list.push(row);
      decisions.set(ref, list);
    });
  }
  function addDecision(row: DecisionRow, order?: OrderRow) {
    const pending = row.status === "pending";
    add({
      kind: "request", requestId: row.id, id: row.id, dotId: row.dotId, title: row.title,
      updatedAt: row.updatedAt, status: row.status, bucket: pending ? "attention" : "done", next: decisionNext(row.status),
      ...(order && { orderId: order.id, revision: order.revision ?? undefined, goalId: order.goalId ?? undefined }),
    }, order?.title, order?.goalTitle);
  }
  const link = target?.kind === "request" ? [...decisions.keys()][0] : undefined;
  if (!target || target.kind === "order" || link) {
    await scan<OrderRow>(orderSql + (owner ? " AND (s.dot_id=? OR s.coordinator_id=? OR s.issuer_dot_id=?)" : ""),
      "s.work_order_id", owner ? [owner, owner, owner] : [], link || target?.id, row => {
      if (!dots.has(row.dotId)) return;
      const related = decisions.get(row.id)?.filter(r => r.dotId === row.dotId) ?? [];
      for (const decision of related) addDecision(decision, row);
      if (related.length) decisions.delete(row.id);
      if (link || related.some(r => r.status === "pending")) return;
      add({
        kind: "order", id: row.id, orderId: row.id, dotId: row.dotId, title: row.title,
        status: row.status, updatedAt: row.updatedAt, revision: row.revision ?? undefined, goalId: row.goalId ?? undefined,
        bucket: activityBucket(row.status, !!row.paused, row.reason), next: orderNext(row),
      }, row.goalTitle);
    });
  }
  for (const rows of decisions.values()) for (const row of rows) addDecision(row);
  if (!target || target.kind === "schedule") {
    await scan<ScheduleRow>(schedulesSql + (owner ? " AND dot_id=?" : ""), "schedule_id", owner ? [owner] : [], target?.id, row => {
      if (!dots.has(row.dotId)) return;
      add({ ...row, kind: "schedule", bucket: row.status === "ended" ? "done" : "watching",
        next: row.status === "ended" ? "定时任务已结束。" : row.status === "paused" ? "定时任务已暂停。" : "查看下次运行时间和执行记录。" });
    });
  }
  const planner = deps.goalPlanner;
  if ((target ? target.kind === "dialogue" : term) && planner?.receipts && !planner.disableDialogue) {
    for (const d of dots.values()) {
      if (owner && d.id !== owner) continue;
      check();
      const log = planner.receipts.dialogue(token, d.id, { sessionId: d.sessionId, contextGeneration: d.generation }, deps.experiences);
      for (const msg of log.list()) {
        if (target && msg.id !== target.id) continue;
        const match = [msg.text, msg.answer].find(t => t && (!term || matches(t)));
        if (!match) continue;
        const text = planner.redact(match);
        if (text !== match) continue;
        const start = Math.max(0, folded(text).indexOf(term) - 25);
        const excerpt = text.slice(start, start + 96);
        add({ kind: "dialogue", id: msg.id, dotId: d.id, title: planner.redact(msg.text).slice(0, 80),
          match: "dialogue", snippet: excerpt, bucket: ["queued", "answering"].includes(msg.state) ? "running" : "done",
          status: msg.state, updatedAt: new Date(msg.updatedAt).toISOString(), next: "在当前主控会话查看原问答。", sourceDotId: d.id,
          sourceSessionId: d.sessionId ?? undefined, sourceContextGeneration: d.generation });
      }
      if (dots.size > 1 && !owner) await pause();
    }
  }
  return { dots, items };
}

const rank = (item: ActivityItem) => item.kind === "request" && item.status === "pending" ? -1 : activityBuckets.indexOf(item.bucket);
function pageOf(input: Query, items: ActivityItem[], sequence: number, checkedAt: string): ActivityPage {
  const counts = { attention: 0, running: 0, watching: 0, done: 0 };
  for (const item of items) counts[item.bucket]++;
  const matched = input.bucket ? items.filter(i => i.bucket === input.bucket) : items;
  matched.sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt) || a.kind.localeCompare(b.kind) ||
    a.id.localeCompare(b.id) || (a.dotId ?? "").localeCompare(b.dotId ?? ""));
  const offset = input.cursor ? Number(input.cursor.split(".")[0]) : 0;
  const end = offset + input.limit;
  let nextCursor = null;
  if (offset || end < matched.length) {
    // Exclude unrelated event traffic, but invalidate when a visible version,
    // filter or ordering changes. Cursors authorize neither reads nor actions.
    const tag = digest([input.dotId, input.all, input.q, input.bucket, input.limit, matched.map(i =>
      [i.kind, i.id, i.dotId, i.status, i.bucket, i.updatedAt, i.revision])]);
    if (offset && (input.cursor !== offset + "." + tag || offset >= matched.length || offset % input.limit)) throw stale();
    if (end < matched.length) nextCursor = end + "." + tag;
  }
  return { items: matched.slice(offset, end), nextCursor, counts, sequence, checkedAt };
}

export function registerActivity(app: Hono, deps: HttpAppDeps) {
  async function handle(c: Context, resolving: boolean) {
    c.header("Cache-Control", "no-store");
    if (clientOf(c)) throw new HttpError("web_only", "请在主控网页查看活动。");
    const db = deps.activityDb;
    if (!db) throw new HttpError("maintenance", "活动视图暂未开启，请使用原收件箱或任务单。");
    const token = readSessionToken(c.req.header("cookie"));
    if (!token) throw missing();
    const check = () => {
      if (c.req.raw.signal.aborted || (deps.gate?.() ?? "open") !== "open" || !verifyWebSession(deps.sessions, deps.clock, token))
        throw new HttpError("forbidden", "主控会话已不可用。");
    };
    const body = await readJsonObject(c);
    const target = resolving ? resolve.safeParse(body) : undefined;
    const parsed = query.safeParse(target?.success ? { dotId: target.data.dotId, all: target.data.all } : body);
    if (target?.success === false || !parsed.success || (!parsed.data.dotId && !parsed.data.all))
      throw badRequest("请核对活动范围、类别或分页位置。");
    const input = parsed.data;
    const ref = target?.data;
    for (let attempt = 0; attempt < 2; attempt++) {
      check();
      const seq = deps.store.lastSequence();
      const { items, dots } = await collect(db, deps, token, input, ref, check);
      check();
      if (seq !== deps.store.lastSequence()) continue;
      const enrich = (item: ActivityItem) => {
        if (!item.orderId || !item.revision) return item;
        const order = deps.store.get("workOrders", item.orderId);
        const origin = order?.managed?.coordination?.origin;
        const source = origin && dots.get(origin.dotId);
        if (source && origin.sessionId && source.sessionId === origin.sessionId && (input.all || source.id === input.dotId))
          return { ...item, sourceDotId: source.id, sourceSessionId: source.sessionId, sourceContextGeneration: source.generation };
        return item;
      };
      if (ref) {
        if (items.length !== 1 || items[0]!.kind !== ref.kind || items[0]!.id !== ref.id) throw missing();
        return c.json({ item: enrich(items[0]!) });
      }
      const page = pageOf(input, items, seq, deps.clock.now());
      return c.json({ ...page, items: page.items.map(enrich) });
    }
    throw stale();
  }
  app.post(API_PREFIX + "/activity/query", c => handle(c, false));
  app.post(API_PREFIX + "/activity/resolve", c => handle(c, true));
}
