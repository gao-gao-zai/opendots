// SPDX-License-Identifier: GPL-3.0-or-later
// 花费求和和花费上限（m1-spec 3.7，m2-spec 3.7，m5-spec 6.3～6.5）：只有这一份算法（第 15 节不变量 17）。
// DotRuntime、ExternalDotRuntime、代理、调度、巡检、HTTP 都只调这里。
// 只查那个周期开始的行：Dot 轮次走 dot_turns(dot_id, started_at, dot_turn_id)（004_history_indexes.sql），信息搜集走
// info_tasks(dot_id, started_at, cost_usd)（005_info_task_cost.sql），外部智能体走 agent_turns(dot_id, started_at, cost_usd)
// （010_budget_schedules.sql），读的行数只和那个周期的量有关，不随几个月的历史变慢（D-03）。
// 只要和：用 StateView.sum，SQLite 只读花费那一列，不把整行读出来解析（第三轮审查 storage-1）。
// 单价未知的（costUsd 为 null）不计入（m5-spec 6.8）；不计量的（订阅、登录方式不明）记的是 null，也不计入（spend.ts 保证）。
import type { Agent, AgentRuntime, AgentTurn, Dot, DotTurn, Settings } from "@opendots/contracts";
import { builtinRuntime } from "./handlers/runtime-records.ts";
import { matches, numberAt, type StateView, type Where } from "./state.ts";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地日期 `YYYY-MM-DD`：日花费按本地的"今天"算，时区是平台进程的时区。 */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本地月份 `YYYY-MM`（m5-spec 6.3）。 */
export function localMonth(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/** 一段时间范围 [from, to)，两头都是 ISO 8601 的 UTC 时间。 */
export interface DayRange {
  from: string;
  to: string;
}

/**
 * ms 所在的本地这一天，换成 UTC 的 ISO 时间范围 [from, to)：本地 0 点到次日本地 0 点（夏令时那天不一定是 24 小时，
 * 0 点不存在的那天从那天最早的时刻算起）。
 * 时间戳都是 Clock.now() 写的 `toISOString()` 形式（UTC、毫秒精度、定长），按字符串比较和按时间比较一样，
 * 所以 `from ≤ t < to` 和 `localDate(Date.parse(t)) === localDate(ms)` 是同一个条件，查询能走 (…, started_at) 索引。
 * 决策函数里用命令的时间（d.now）换算，不读时钟。
 */
export function localDayRange(ms: number): DayRange {
  const d = new Date(ms);
  return {
    from: new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString(),
    to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).toISOString(),
  };
}

/** ms 所在的本地这个月：本地 1 号 0 点到下个月 1 号 0 点（m5-spec 6.3）。 */
export function localMonthRange(ms: number): DayRange {
  const d = new Date(ms);
  return {
    from: new Date(d.getFullYear(), d.getMonth(), 1).toISOString(),
    to: new Date(d.getFullYear(), d.getMonth() + 1, 1).toISOString(),
  };
}

/** 上限的周期：日、月。 */
export type CapPeriodKind = "daily" | "monthly";

/** ms 所在的周期的写法："2026-11-19"（日）或 "2026-11"（月）。Dot.pausedPeriod、capOverride、通知编号都用它。 */
export function periodKey(kind: CapPeriodKind, ms: number): string {
  return kind === "daily" ? localDate(ms) : localMonth(ms);
}

export function periodRange(kind: CapPeriodKind, ms: number): DayRange {
  return kind === "daily" ? localDayRange(ms) : localMonthRange(ms);
}

/** 周期的写法是日还是月；都不像返回 null。 */
export function periodKindOf(period: string | null | undefined): CapPeriodKind | null {
  if (!period) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(period)) return "daily";
  if (/^\d{4}-\d{2}$/.test(period)) return "monthly";
  return null;
}

/**
 * 浮点数求和有误差：0.1 + 0.7 算出 0.7999…，"正好到 80%"也要算到了。比钱的时候差不到上限的十亿分之一的当作相等
 * （按上限的比例，不是固定的数：上限本身很小时，比如测试里的 1e-9 美元，没花钱不能算到了）。
 */
const REL_EPS = 1e-9;
export function reachedUsd(spent: number, limit: number): boolean {
  return spent >= limit - Math.abs(limit) * REL_EPS;
}

type CostView = Pick<StateView, "sum" | "get">;
type ListView = Pick<StateView, "sum" | "get" | "find" | "settings">;

/**
 * 一个 Dot 某一天的信息搜集花费（3.7）：按 InfoTask.startedAt 算是哪一天，结束的取最终用量，在跑的取最新一次 info.usage 带的值，
 * 中断的取最后一次的。没开始的（startedAt 为 null）不算。只对这一天开始的求和，不把任务连结果一起读出来。
 */
export function infoCostOf(view: Pick<StateView, "sum">, dotId: string, day: DayRange): number {
  return view.sum("infoTasks", "usage.costUsd", { dotId, startedAt: { gte: day.from, lt: day.to } });
}

/** 一个 Dot 的花费拆开：它自己的对话、信息搜集、有计量的 Agent 和请求自动审核。 */
export interface CostParts {
  self: number;
  info: number;
  agents: number;
  review: number;
}

/** 审核独立计费，归请求的 Dot；未开始、未记录用量或单价未知的记录不算金额。 */
export function reviewCostInRange(view: Pick<StateView, "sum">, range: DayRange, dotId?: string | null): number {
  return view.sum("requests", "autoReview.usage.costUsd", {
    ...(dotId === undefined ? {} : { dotId }),
    "autoReview.startedAt": { gte: range.from, lt: range.to },
  });
}

export interface CostOptions {
  /** 调用方另算的、还没记下的花费（DotRuntime 在跑的这一轮手上的值）。 */
  extraUsd?: number;
  /** 调用方另算的那一轮 Dot 轮次：存下的那一版跳过（只读这一行）。 */
  skipTurnId?: string | null;
}

export function dotCostParts(view: CostView, dotId: string, range: DayRange, opts: { skipTurnId?: string | null } = {}): CostParts {
  const where: Where<DotTurn> = { dotId, startedAt: { gte: range.from, lt: range.to } };
  let self = view.sum("dotTurns", "costUsd", where);
  if (opts.skipTurnId) {
    const skipped = view.get("dotTurns", opts.skipTurnId);
    if (skipped && matches(skipped, where)) self -= numberAt(skipped, "costUsd") ?? 0;
  }
  const info = infoCostOf(view, dotId, range);
  const agents = view.sum("agentTurns", "spend.costUsd", { dotId, startedAt: { gte: range.from, lt: range.to } } as Where<AgentTurn>);
  const review = reviewCostInRange(view, range, dotId);
  return { self, info, agents, review };
}

/**
 * 一个 Dot 在 range 里花的钱：那段时间开始的 Dot 轮次、信息搜集、Agent 轮次和请求审核，
 * 加上调用方另算的 extraUsd（在跑的那一轮还没记下的）。
 */
export function dotCostInRange(view: CostView, dotId: string, range: DayRange, opts: CostOptions = {}): number {
  const p = dotCostParts(view, dotId, range, { skipTurnId: opts.skipTurnId ?? null });
  return p.self + p.info + p.agents + p.review + (opts.extraUsd ?? 0);
}

/**
 * 一个 Dot 在 day 这一天已经花的钱（m2-spec 3.7 的老名字，改成调 dotCostInRange）。
 * 结果和"读出这个 Dot 的全部轮次、全部信息搜集再按本地日期筛"一样（store/day-cost.test.ts 拿随机的多天历史核对）。
 */
export function dotCostOnDay(view: CostView, dotId: string, day: DayRange, opts: { skipTurnId?: string | null } = {}): number {
  return dotCostInRange(view, dotId, day, { skipTurnId: opts.skipTurnId ?? null });
}

/** 不属于任何 Dot 的 Agent（你直接派的）在 range 里花的钱。 */
export function unownedAgentCost(view: Pick<StateView, "sum">, range: DayRange): number {
  return view.sum("agentTurns", "spend.costUsd", { dotId: null, startedAt: { gte: range.from, lt: range.to } } as Where<AgentTurn>);
}

/**
 * 平台总的花费：所有 Dot（对话、信息搜集、Agent、请求审核），加上不属于任何 Dot 的 Agent 和请求审核。
 * 按 Dot 逐个走 (dot_id, started_at) 索引，不扫整张表。skipTurnId、extraUsd 同 dotCostInRange（只对那一轮所属的 Dot 生效）。
 */
export function totalCostInRange(view: Pick<StateView, "sum" | "get" | "find">, range: DayRange, opts: CostOptions = {}): number {
  let sum = unownedAgentCost(view, range) + reviewCostInRange(view, range, null) + (opts.extraUsd ?? 0);
  for (const dot of view.find("dots", {})) sum += dotCostInRange(view, dot.id, range, { skipTurnId: opts.skipTurnId ?? null });
  return sum;
}

/** 任务单的花费拆开：Agent 轮次、信息搜集、自动审核和合计，均按开始时的任务单归属。 */
export interface WorkOrderCostParts {
  agents: number;
  info: number;
  review: number;
  total: number;
}

export function workOrderCostParts(view: Pick<StateView, "sum">, workOrderId: string): WorkOrderCostParts {
  const agents = view.sum("agentTurns", "spend.costUsd", { workOrderId } as Where<AgentTurn>);
  const info = view.sum("infoTasks", "usage.costUsd", { workOrderId });
  const review = view.sum("requests", "autoReview.usage.costUsd", { "autoReview.workOrderId": workOrderId, "autoReview.startedAt": {} });
  return { agents, info, review, total: agents + info + review };
}

/** 任务单的花费：Agent 轮次、信息搜集和自动审核，不含 Dot 自己的对话。 */
export function workOrderCost(view: Pick<StateView, "sum">, workOrderId: string): number {
  return workOrderCostParts(view, workOrderId).total;
}

// ---------- 有没有计量（m5-spec 6.1、6.5） ----------

/** 有计量的花费来源：花的是按量计费的钱，上限对它生效。 */
const METERED_SOURCES = new Set(["measured", "proxy_estimate", "token_estimate", "agent_reported"]);

function runtimeFor(view: Pick<StateView, "get">, id: string, nowIso: string): AgentRuntime | null {
  return view.get("agentRuntimes", id) ?? builtinRuntime(id, nowIso);
}

/**
 * Agent 有没有计量（m5-spec 6.5）：最近记过花费的那一轮的来源说了算（订阅、登录方式不明的不计量）；
 * 还没记过的按条目的配置猜：Claude 用 API 密钥、ACP 条目配了模型接口的算有计量，Codex 在 A 块报上来源之前算不计量
 * （"登录方式不明"不受上限影响，第 6.5 节的表）。
 */
export function agentMetered(view: Pick<StateView, "get" | "find">, a: Pick<Agent, "id" | "runtimeId">, nowIso: string): boolean {
  const recent = view.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true, limit: 3 });
  const withSpend = recent.find((t) => t.spend !== null);
  if (withSpend?.spend) return METERED_SOURCES.has(withSpend.spend.source);
  const rt = runtimeFor(view, a.runtimeId, nowIso);
  if (!rt) return false;
  if (rt.kind === "claude") return rt.claude?.auth === "api_key";
  if (rt.kind === "antigravity") return rt.antigravity?.auth === "api_key" && rt.modelApi?.useProxy === true;
  if (rt.kind === "acp") return rt.modelApi !== null;
  if (rt.kind === "builtin") return true;
  return false;
}

/**
 * Dot 有没有计量：API 大脑一律有；外部大脑看最近一轮记的 costSource（订阅、登录方式不明的不计量），
 * 还没有记过来源的按有计量算（宁可挡住，不多花钱）。
 */
export function dotMetered(view: Pick<StateView, "find">, dot: Pick<Dot, "id" | "brain">): boolean {
  if (dot.brain.kind === "api") return true;
  const recent = view.find("dotTurns", { dotId: dot.id }, { orderBy: "startedAt", desc: true, limit: 5 });
  const src = recent.find((t) => t.costSource !== null)?.costSource ?? null;
  return src === null || METERED_SOURCES.has(src);
}

// ---------- 花费上限（m5-spec 6.3～6.5） ----------

/** 这个 Dot 的日、月上限（美元），没设为 null：inherit 用全局默认（日：runaway.dailyCostUsd；月：budget.dotMonthlyUsd）。 */
export function dotCapLimit(dot: Pick<Dot, "budget">, settings: Settings, kind: CapPeriodKind): number | null {
  const cap = kind === "daily" ? dot.budget.daily : dot.budget.monthly;
  if (cap.kind === "none") return null;
  if (cap.kind === "usd") return cap.usd;
  return kind === "daily" ? settings.runaway.dailyCostUsd : settings.budget.dotMonthlyUsd;
}

export function totalCapLimit(settings: Settings, kind: CapPeriodKind): number | null {
  return kind === "daily" ? settings.budget.totalDailyUsd : settings.budget.totalMonthlyUsd;
}

/** 有没有任何一种上限生效（没有时 capStatus 一次查询都不做，和里程碑 4 一样，不变量 16）。 */
export function anyCapConfigured(settings: Settings, dot: Pick<Dot, "budget"> | null): boolean {
  if (settings.budget.totalDailyUsd !== null || settings.budget.totalMonthlyUsd !== null) return true;
  if (!dot) return false;
  return dotCapLimit(dot, settings, "daily") !== null || dotCapLimit(dot, settings, "monthly") !== null;
}

/** 到了哪一种上限。 */
export interface CapHit {
  cap: "daily" | "monthly" | "total";
  /** 暂停用的原因（dot.pause 的 reason）。 */
  reason: "daily_cost" | "monthly_cost" | "total_cost";
  /** 到上限的周期："2026-11-19"（日）或 "2026-11"（月），dot.pause 带上它，Dot 记下 pausedPeriod。 */
  period: string | null;
  spentUsd: number;
  limitUsd: number;
  /** 这个 Dot 自己的上限，还是平台总的。 */
  scope: "dot" | "total";
  periodKind: CapPeriodKind;
}

export type CapStatusOptions = CostOptions;

/** 一种上限的现状（GET /api/dots/:id/costs、提醒、HTTP 用）。 */
export interface CapLine {
  scope: "dot" | "total";
  periodKind: CapPeriodKind;
  period: string;
  limitUsd: number | null;
  spentUsd: number;
  /** 这个周期放行了（capOverride），不按它挡。 */
  overridden: boolean;
  /** 到了上限而且没有放行。 */
  reached: boolean;
  /** 到了提醒线（warnPercent）。 */
  warned: boolean;
}

/**
 * 这个 Dot（dotId 为 null 时：不属于任何 Dot 的 Agent）生效的各种上限的现状，没设的不列。
 * 求和只在用到时做：只算设了上限的那几种，同一个周期的 Dot 花费算一次。
 */
export function capReport(view: ListView, dotId: string | null, nowMs: number, opts: CapStatusOptions = {}): CapLine[] {
  const settings = view.settings();
  const dot = dotId ? view.get("dots", dotId) : null;
  if (dotId && !dot) return [];
  const out: CapLine[] = [];
  const warnFrac = settings.budget.warnPercent / 100;
  for (const kind of ["monthly", "daily"] as const) {
    const period = periodKey(kind, nowMs);
    const overridden = dot ? dot.capOverride[kind] === period : false;
    const dotLimit = dot ? dotCapLimit(dot, settings, kind) : null;
    const totalLimit = totalCapLimit(settings, kind);
    if (dotLimit === null && totalLimit === null) continue;
    const range = periodRange(kind, nowMs);
    if (dot && dotLimit !== null) {
      const spent = dotCostInRange(view, dot.id, range, opts);
      out.push(line("dot", kind, period, dotLimit, spent, overridden, warnFrac));
    }
    if (totalLimit !== null) {
      const spent = totalCostInRange(view, range, opts);
      out.push(line("total", kind, period, totalLimit, spent, overridden, warnFrac));
    }
  }
  return out;
}

function line(scope: "dot" | "total", periodKind: CapPeriodKind, period: string, limit: number, spent: number, overridden: boolean, warnFrac: number): CapLine {
  return {
    scope,
    periodKind,
    period,
    limitUsd: limit,
    spentUsd: spent,
    overridden,
    reached: !overridden && reachedUsd(spent, limit),
    warned: reachedUsd(spent, limit * warnFrac),
  };
}

function hitOf(l: CapLine): CapHit {
  const reason = l.scope === "total" ? "total_cost" : l.periodKind === "daily" ? "daily_cost" : "monthly_cost";
  const cap = l.scope === "total" ? "total" : l.periodKind;
  return { cap, reason, period: l.period, spentUsd: l.spentUsd, limitUsd: l.limitUsd!, scope: l.scope, periodKind: l.periodKind };
}

/**
 * 这个 Dot 到了哪一种花费上限（日、月、总），没到为 null（m5-spec 6.3、6.5）。"到上限"指本周期花费 ≥ 上限，而且这个周期没有放行。
 * 几种同时到了时先报周期长的（月比日先，同一周期 Dot 自己的比总的先）：暂停记下的周期长，周期翻过时才不会早恢复。
 * 没设任何上限时不做查询（和里程碑 4 一样）。
 */
export function capStatus(view: ListView, dotId: string, nowMs: number, opts: CapStatusOptions = {}): CapHit | null {
  const dot = view.get("dots", dotId);
  if (!dot || !anyCapConfigured(view.settings(), dot)) return null;
  const hit = capReport(view, dotId, nowMs, opts).find((l) => l.reached);
  return hit ? hitOf(hit) : null;
}

/** 不属于任何 Dot 的 Agent 看的上限：只有平台总的。 */
export function totalCapStatus(view: ListView, nowMs: number, opts: CapStatusOptions = {}): CapHit | null {
  if (!anyCapConfigured(view.settings(), null)) return null;
  const hit = capReport(view, null, nowMs, opts).find((l) => l.reached);
  return hit ? hitOf(hit) : null;
}

// ---------- 按来源拆分（GET /api/dots/:id/costs、GET /api/costs，m5-spec 6.1、11.1） ----------

/** 花费的来源（m5-spec 6.1）。Dot 轮次没记来源的（里程碑 4 及以前的 API Dot）算 measured。 */
export const COST_SOURCES = ["measured", "proxy_estimate", "token_estimate", "agent_reported", "unmetered", "unknown_auth"] as const;
export type CostSourceName = (typeof COST_SOURCES)[number];

/** 每种来源的花费，按"它自己 / 信息搜集 / Agent / 自动审核"拆开。 */
export type SourceCosts = Record<CostSourceName, CostParts>;

/**
 * range 里按来源的花费。dotId 为字符串时只算这个 Dot，为 null 时只算不属于任何 Dot 的 Agent 和审核，不给时算全部。
 * 信息搜集、自动审核由平台自己发请求、自己计算，记在 measured 下。
 */
export function costBySource(view: Pick<StateView, "sum" | "find">, range: DayRange, dotId?: string | null): SourceCosts {
  const out = Object.fromEntries(COST_SOURCES.map((s) => [s, { self: 0, info: 0, agents: 0, review: 0 }])) as SourceCosts;
  out.measured.review = reviewCostInRange(view, range, dotId);
  const when = { startedAt: { gte: range.from, lt: range.to } };
  const dotWhere = dotId === undefined ? {} : { dotId };
  if (dotId !== null) {
    for (const s of COST_SOURCES) {
      out[s].self = view.sum("dotTurns", "costUsd", { ...when, ...dotWhere, costSource: s } as Where<DotTurn>);
    }
    out.measured.self += view.sum("dotTurns", "costUsd", { ...when, ...dotWhere, costSource: null } as Where<DotTurn>);
    out.measured.info = view.sum("infoTasks", "usage.costUsd", { ...when, ...(dotId === undefined ? {} : { dotId }) });
  }
  // Agent 的来源在 spend 里面（没有单独的列，Where 也不认嵌套的字段）：取出那段时间开始的轮次按来源加。只给读接口用，不在热路径上。
  const known = new Set<string>(COST_SOURCES);
  for (const t of view.find("agentTurns", { ...when, ...dotWhere } as Where<AgentTurn>)) {
    const sp = t.spend;
    if (!sp || sp.costUsd === null || !known.has(sp.source)) continue;
    out[sp.source as CostSourceName].agents += sp.costUsd;
  }
  return out;
}

/** 不计量的来源（订阅额度、登录方式不明）：花费是 0，只能看用量（m5-spec 2.15、6.1，design 6.6）。 */
export const UNMETERED_SOURCES = ["unmetered", "unknown_auth"] as const;
export type UnmeteredSourceName = (typeof UNMETERED_SOURCES)[number];

/** 一种不计量来源在一段时间里的用量：Dot 自己的轮数、Agent 的轮数、合计的输入和输出 token（两边加在一起）。 */
export interface UnmeteredUsage {
  selfTurns: number;
  agentTurns: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * range 里不计量的用量（审查 SPEND-1）：订阅额度、登录方式不明的轮次花费记 0，网页照"只显示它自己上报的用量"写 token 和轮数。
 * dotId 同 costBySource（字符串只算这个 Dot：它自己的对话和它派出的 Agent）。求和只在这里（不变量 17）。
 */
export function unmeteredUsage(view: Pick<StateView, "find">, range: DayRange, dotId?: string | null): Record<UnmeteredSourceName, UnmeteredUsage> {
  const out = Object.fromEntries(UNMETERED_SOURCES.map((s) => [s, { selfTurns: 0, agentTurns: 0, inputTokens: 0, outputTokens: 0 }])) as Record<
    UnmeteredSourceName,
    UnmeteredUsage
  >;
  const when = { startedAt: { gte: range.from, lt: range.to } };
  const dotWhere = dotId === undefined ? {} : { dotId };
  if (dotId !== null) {
    for (const s of UNMETERED_SOURCES) {
      for (const t of view.find("dotTurns", { ...when, ...dotWhere, costSource: s } as Where<DotTurn>)) {
        out[s].selfTurns++;
        out[s].inputTokens += t.inputTokens ?? 0;
        out[s].outputTokens += t.outputTokens ?? 0;
      }
    }
  }
  for (const t of view.find("agentTurns", { ...when, ...dotWhere } as Where<AgentTurn>)) {
    const sp = t.spend;
    if (!sp || (sp.source !== "unmetered" && sp.source !== "unknown_auth")) continue;
    out[sp.source].agentTurns++;
    out[sp.source].inputTokens += sp.inputTokens;
    out[sp.source].outputTokens += sp.outputTokens;
  }
  return out;
}

/** range 里单价未知（记了用量、没算出钱）的 Agent 轮次有几轮（网页上标"单价未知"，m5-spec 6.8）。dotId 同 costBySource。 */
export function unpricedAgentTurns(view: Pick<StateView, "find">, range: DayRange, dotId?: string | null): number {
  const where = { startedAt: { gte: range.from, lt: range.to }, ...(dotId === undefined ? {} : { dotId }) } as Where<AgentTurn>;
  let n = 0;
  for (const t of view.find("agentTurns", where)) {
    if (!t.spend || (t.spend.source !== "measured" && t.spend.source !== "proxy_estimate" && t.spend.source !== "token_estimate")) continue;
    // 整轮没单价，或者这一轮里有的模型没单价（只算了有单价的部分）。
    if (t.spend.costUsd === null || (t.spend.unpricedModels?.length ?? 0) > 0) n++;
  }
  return n;
}

/** 已开始且有用量、但单价未知的审核次数；不混入 Agent 轮次。 */
export function unpricedReviews(view: Pick<StateView, "find">, range: DayRange, dotId?: string | null): number {
  return view.find("requests", {
    ...(dotId === undefined ? {} : { dotId }),
    "autoReview.startedAt": { gte: range.from, lt: range.to },
  }).filter((request) => request.autoReview?.usage?.costUsd === null).length;
}
