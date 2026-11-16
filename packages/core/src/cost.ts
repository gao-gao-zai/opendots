// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的日花费（m1-spec 3.7，m2-spec 3.7）：schedule 启动排着的信息搜集前核对，口径和 server 的 DotRuntime.costToday 一样
// （那边另外加上在跑的这一轮手上的花费）。
import type { DotTurn, InfoTask } from "@opendots/contracts";
import type { StateView } from "./state.ts";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * 本地日期 `YYYY-MM-DD`：日花费按本地的"今天"算，时区是平台进程的时区（和 server 的 dot/batch.ts 的 localDate 同一个写法）。
 * 决策函数里用命令的时间（d.now）换算，不读时钟。
 */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const dayOf = (iso: string): string => localDate(Date.parse(iso));

/**
 * 每种分批取的第一批多少条，之后每批翻四倍。会话和信息搜集的行很大（系统提示词、工具定义、最多 20 万字的结果），
 * 每条命令都可能算一次（schedule），第一批只取通常够用的几条：一天里一般只有当前会话、最多再加上今天换下来的那个；
 * 一个 Dot 排着和在跑的信息搜集最多 5 个。轮次的行小，一批多取些。
 */
const FIRST_BATCH = { sessions: 2, turns: 16, infoTasks: 4 } as const;

/**
 * 按开始时间从新到旧分批取，直到最后一条满足 done（再往前的都不用看了），或者取完了。
 * 只读到那一天为止：读的条数跟那一天的量有关，不随全部历史增长。
 */
function newestUntil<T>(first: number, fetch: (limit: number) => T[], done: (oldest: T) => boolean): T[] {
  for (let limit = first; ; limit *= 4) {
    const rows = fetch(limit);
    if (rows.length < limit || done(rows[rows.length - 1]!)) return rows;
  }
}

/**
 * 一个 Dot 在本地日期 day 开始的轮次（dotTurns）。轮次只在 Dot 的当前会话里开始（dot.turn.record 核对 currentSessionId），
 * 换会话时当前会话只往新的换：一个会话在 day 之前开始，比它早的会话都只在它开始之前当过当前会话，里面的轮次都在 day 之前开始。
 * 所以会话从新到旧取到一个 day 之前开始的就停；每个会话里的轮次同样从新到旧取，取到 day 之前开始的就停。
 */
function dotTurnsOnDay(view: Pick<StateView, "find">, dotId: string, day: string): DotTurn[] {
  const sessions = newestUntil(
    FIRST_BATCH.sessions,
    (limit) => view.find("dotSessions", { dotId }, { orderBy: "startedAt", desc: true, limit }),
    (s) => dayOf(s.startedAt) < day,
  );
  const out: DotTurn[] = [];
  for (const s of sessions) {
    // day 之前就结束了的会话，里面的轮次不可能在 day 开始。
    if (s.endedAt !== null && dayOf(s.endedAt) < day) continue;
    const turns = newestUntil(
      FIRST_BATCH.turns,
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
    FIRST_BATCH.infoTasks,
    (limit) => view.find("infoTasks", { dotId }, { orderBy: "startedAt", desc: true, limit }),
    (t) => t.startedAt === null || dayOf(t.startedAt) < day,
  );
  return rows.filter((t) => t.startedAt !== null && dayOf(t.startedAt) === day);
}

/**
 * 一个 Dot 在本地日期 day 已经花的钱：那天开始的轮次的 costUsd（还没记花费的不算），加上那天开始的信息搜集的花费
 * （结束的取最终用量，在跑的取最新一次 info.usage 带的值，m2-spec 3.7）。
 * skipTurnId：调用方另算的那一轮（比如 DotRuntime 在跑的这一轮，它手上的值比存下的新），这里跳过。
 * 结果和"读出这个 Dot 的全部轮次、全部信息搜集再按日期筛"（DotRuntime.costToday 的算法）一样，只是只读那一天的
 * （审查 F2 的那种全表读取）。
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
