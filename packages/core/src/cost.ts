// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的日花费（m1-spec 3.7，m2-spec 3.7）：只有这一份算法。server 的 DotRuntime.costToday（每次模型请求前、信息搜集用量更新时，
// 另外加上在跑的这一轮手上的值）和 schedule 的 startInfoTasks（启动排着的信息搜集前核对上限）都用它。
// 只查那一天开始的行：Dot 轮次走 dot_turns(dot_id, started_at, dot_turn_id)（004_history_indexes.sql），信息搜集走
// info_tasks(dot_id, started_at, cost_usd)（005_info_task_cost.sql），读的行数只和那一天的量有关，不随几个月的历史变慢（D-03）。
// 只要和：用 StateView.sum，SQLite 只读花费那一列，不把整行（信息搜集带着最多 20 万字的结果）读出来解析（第三轮审查 storage-1）。
import type { DotTurn } from "@opendots/contracts";
import { matches, numberAt, type StateView, type Where } from "./state.ts";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地日期 `YYYY-MM-DD`：日花费按本地的"今天"算，时区是平台进程的时区。 */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 一天的时间范围 [from, to)，两头都是 ISO 8601 的 UTC 时间。 */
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

/**
 * 一个 Dot 某一天的信息搜集花费（3.7）：按 InfoTask.startedAt 算是哪一天，结束的取最终用量，在跑的取最新一次 info.usage 带的值，
 * 中断的取最后一次的。没开始的（startedAt 为 null）不算。只对这一天开始的求和，不把任务连结果一起读出来。
 */
export function infoCostOf(view: Pick<StateView, "sum">, dotId: string, day: DayRange): number {
  return view.sum("infoTasks", "usage.costUsd", { dotId, startedAt: { gte: day.from, lt: day.to } });
}

/**
 * 一个 Dot 在 day 这一天已经花的钱：那天开始的 Dot 轮次的 costUsd（还没记花费的不算），加上那天开始的信息搜集的花费（infoCostOf）。
 * skipTurnId：调用方另算的那一轮（DotRuntime 在跑的这一轮，它手上的值比存下的新），这里减掉它存下的那一版（只读这一行）。
 * 结果和"读出这个 Dot 的全部轮次、全部信息搜集再按本地日期筛"一样（store/day-cost.test.ts 拿随机的多天历史核对）。
 */
export function dotCostOnDay(view: Pick<StateView, "sum" | "get">, dotId: string, day: DayRange, opts: { skipTurnId?: string | null } = {}): number {
  const where: Where<DotTurn> = { dotId, startedAt: { gte: day.from, lt: day.to } };
  let sum = view.sum("dotTurns", "costUsd", where);
  if (opts.skipTurnId) {
    const skipped = view.get("dotTurns", opts.skipTurnId);
    if (skipped && matches(skipped, where)) sum -= numberAt(skipped, "costUsd") ?? 0;
  }
  return sum + infoCostOf(view, dotId, day);
}

// ---------- 花费上限（m5-spec 6.3、6.5） ----------

/** 到了哪一种上限。 */
export interface CapHit {
  cap: "daily" | "monthly" | "total";
  /** 暂停用的原因（dot.pause 的 reason）。 */
  reason: "daily_cost" | "monthly_cost" | "total_cost";
  /**
   * 到上限的周期："2026-11-19"（日）或 "2026-11"（月），dot.pause 带上它，Dot 记下 pausedPeriod。
   * 骨架里为 null：只有里程碑 4 的日花费保护，暂停不记周期（C 块填上）。
   */
  period: string | null;
  spentUsd: number;
  limitUsd: number;
}

export interface CapStatusOptions {
  /** 调用方另算的、还没记下的花费（DotRuntime 在跑的这一轮手上的值）。 */
  extraUsd?: number;
  /** 调用方另算的那一轮（存下的那一版跳过，见 dotCostOnDay）。 */
  skipTurnId?: string | null;
}

/**
 * 这个 Dot 到了哪一种花费上限（日、月、总），没到为 null（m5-spec 6.3）。DotRuntime、ExternalDotRuntime、代理、调度、巡检都只调这里。
 * 骨架：只看里程碑 4 的日花费保护（settings.runaway.dailyCostUsd，Dot 自己加信息搜集），和原来的 checkBeforeRequest 一样。
 * C 块：扩成日、月、总三种，加上 Dot 的 budget、放行（capOverride）、有计量的 Agent 的花费（agent_turns.cost_usd）。
 */
export function capStatus(
  view: Pick<StateView, "sum" | "get" | "settings">,
  dotId: string,
  nowMs: number,
  opts: CapStatusOptions = {},
): CapHit | null {
  const daily = view.settings().runaway.dailyCostUsd;
  if (daily === null) return null;
  const spent = (opts.extraUsd ?? 0) + dotCostOnDay(view, dotId, localDayRange(nowMs), { skipTurnId: opts.skipTurnId ?? null });
  if (spent < daily) return null;
  return { cap: "daily", reason: "daily_cost", period: null, spentUsd: spent, limitUsd: daily };
}
