// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的日花费（m1-spec 3.7，m2-spec 3.7）：DotRuntime 的日花费上限和 schedule 启动排着的信息搜集共用这一个口径。
import type { DotTurn, InfoTask } from "@opendots/contracts";
import type { StateView } from "./state.ts";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * 本地日期 `YYYY-MM-DD`：日花费按本地的"今天"算，时区是平台进程的时区（server 的 dot/batch.ts 也用它）。
 * 决策函数里用命令的时间（d.now）换算，不读时钟。
 */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const dayOf = (iso: string): string => localDate(Date.parse(iso));

/** 分批取的第一批多少条，之后每批翻四倍。 */
const FIRST_BATCH = 16;

/**
 * 按开始时间从新到旧分批取，直到最后一条已经早于要的那天（done 返回 true），或者取完了。
 * 只读到那一天为止：读的条数跟那一天的量有关，不随全部历史增长。
 */
function newestUntil<T>(fetch: (limit: number) => T[], done: (oldest: T) => boolean): T[] {
  for (let limit = FIRST_BATCH; ; limit *= 4) {
    const rows = fetch(limit);
    if (rows.length < limit || done(rows[rows.length - 1]!)) return rows;
  }
}

/**
 * 一个 Dot 在本地日期 day 开始的轮次（dotTurns）。会话一个接一个（同一时间只有一个当前会话）：
 * 从最新的会话往回找，找到一个在 day 之前就结束了的，更早的会话也都在那之前结束，里面的轮次不可能在 day 开始。
 * 每个会话里的轮次同样从新到旧取，取到 day 之前开始的就停。
 */
function dotTurnsOnDay(view: Pick<StateView, "find">, dotId: string, day: string): DotTurn[] {
  const endedBefore = (s: { endedAt: string | null }) => s.endedAt !== null && dayOf(s.endedAt) < day;
  const sessions = newestUntil((limit) => view.find("dotSessions", { dotId }, { orderBy: "startedAt", desc: true, limit }), endedBefore);
  const out: DotTurn[] = [];
  for (const s of sessions) {
    if (endedBefore(s)) continue;
    const turns = newestUntil(
      (limit) => view.find("dotTurns", { sessionId: s.id }, { orderBy: "startedAt", desc: true, limit }),
      (t) => dayOf(t.startedAt) < day,
    );
    for (const t of turns) if (t.dotId === dotId && dayOf(t.startedAt) === day) out.push(t);
  }
  return out;
}

/**
 * 一个 Dot 在本地日期 day 开始的信息搜集任务（3.7，和 infoCostOf 同一个口径：按 startedAt 算哪一天，没开始的不算）。
 * startedAt 为 null 的排在从新到旧的最后，取到它们就说明开始过的都取完了。
 */
function infoTasksOnDay(view: Pick<StateView, "find">, dotId: string, day: string): InfoTask[] {
  const rows = newestUntil(
    (limit) => view.find("infoTasks", { dotId }, { orderBy: "startedAt", desc: true, limit }),
    (t) => t.startedAt === null || dayOf(t.startedAt) < day,
  );
  return rows.filter((t) => t.startedAt !== null && dayOf(t.startedAt) === day);
}

/**
 * 一个 Dot 在本地日期 day 已经花的钱：那天开始的轮次的 costUsd（还没记花费的不算），加上那天开始的信息搜集的花费
 * （结束的取最终用量，在跑的取最新一次 info.usage 带的值，m2-spec 3.7）。
 * skipTurnId：DotRuntime 在跑的这一轮自己另算（它手上的值比存下的新），这里跳过。
 * 结果和"读出这个 Dot 的全部轮次、全部信息搜集再按日期筛"一样，只是只读那一天的（审查 F2 的那种全表读取）。
 */
export function dotCostOnDay(view: Pick<StateView, "find">, dotId: string, day: string, opts: { skipTurnId?: string | null } = {}): number {
  let sum = 0;
  for (const t of dotTurnsOnDay(view, dotId, day)) {
    if (t.id === opts.skipTurnId || t.costUsd === null) continue;
    sum += t.costUsd;
  }
  for (const t of infoTasksOnDay(view, dotId, day)) sum += t.usage.costUsd;
  return sum;
}
