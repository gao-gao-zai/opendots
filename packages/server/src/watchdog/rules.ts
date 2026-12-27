// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗的规则（m1-spec 5.6）：纯函数，读读模型和内存里的最后活动时间，算出这一次要提交的 watchdog.fire。
// 去重靠命令编号（5.2）：编号里带对象版本，同一个状态只触发一次；审批提醒再带提醒序号，按间隔重复。
// 里程碑 2 加了模型巡检、截止时间、一直没接受三条（m2-spec 5.2、5.4），要读整份设置和 Dot、任务单。
// 里程碑 5 加定时任务到点、花费周期翻过（C 块，m5-spec 7.4、6.6）和令牌快到期（D 块，rules-api-token.ts，5.11）：骨架只留入口。
import { WORK_ORDER_TERMINAL, WorkOrderStatus, ids, type Agent, type Command, type CommandPayload, type Settings, type WorkOrder } from "@opendots/contracts";
import {
  BUDGET_PLATFORM,
  BUDGET_TOTAL,
  anyCapConfigured,
  budgetNeedMask,
  budgetNeeds,
  budgetPauseStale,
  budgetPeriodVersion,
  patrolDueAt,
  staleOverride,
  workOrderBudgetNeeds,
  type StateView,
} from "@opendots/core";
import type { ActivityTracker } from "../types.ts";
import { apiTokenFires } from "./rules-api-token.ts";

export type WatchdogFire = CommandPayload<"watchdog.fire">;
export type WatchdogRule = WatchdogFire["rule"];
export type WatchdogSettings = Settings["watchdog"];

export interface WatchdogInput {
  onPatrolCheck?: (dotId: string, minutes: number, inherited: boolean) => void;
  nowMs: number;
  /** 整份设置：M1 的规则用 watchdog，巡检用 patrol，截止时间和一直没接受用 rules（m2-spec 5.2）。 */
  settings: Settings;
  activity: ActivityTracker;
}

/**
 * 看门狗要读的读模型：M1 的规则只用 find，巡检要按编号读 Dot 和轮次；
 * 里程碑 5 的花费检查（budget_period）要对花费求和（sum，只读花费那一列，D-03）。
 */
export type WatchdogView = Pick<StateView, "find" | "get" | "sum">;

const MINUTE_MS = 60_000;

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * 最后一次有动静的时间：内存里的追踪器、快照里的 lastActivityAt、updatedAt 取最晚的。
 * 带上 updatedAt，是为了刚进入 running 的 Agent 不会因为上一轮留下的旧时间立即误报。
 */
export function lastActivityMs(agent: Agent, activity: ActivityTracker): number | null {
  let best: number | null = null;
  for (const t of [activity.lastActivity(agent.id), parseMs(agent.lastActivityAt), parseMs(agent.updatedAt)]) {
    if (t !== null && (best === null || t > best)) best = t;
  }
  return best;
}

/**
 * 模型巡检（m2-spec 5.2）：到没到点调 @opendots/core 的 patrolDueAt，和 core 处理 model_patrol 时的复核是同一份规则
 * （专业 Dot、idle 或 running、名下有 starting/running/finishing 的 Agent，现在减基线不小于间隔）。
 * 命令编号用 patrol.seq，复核不通过 core 也会推进它。
 * 顺带把内存里的活动时间带进去（extra.activity），摘要里写"最后一次动静"；带不进来就不写，不用 updatedAt 充数。
 */
function patrolFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
  for (const dot of view.find("dots", { status: ["idle", "running"] })) {
    const due = patrolDueAt(view, dot, input.nowMs, input.settings.patrol.intervalMin,
      ms => input.onPatrolCheck?.(dot.id, ms / 60_000, dot.patrolIntervalMin == null));
    if (typeof due === "string") continue;
    const activity: Record<string, string> = {};
    for (const a of due.agents) {
      let last: number | null = null;
      for (const t of [input.activity.lastActivity(a.id), parseMs(a.lastActivityAt)]) if (t !== null && (last === null || t > last)) last = t;
      if (last !== null) activity[a.id] = new Date(last).toISOString();
    }
    fire({ rule: "model_patrol", objectId: dot.id, version: dot.patrol?.seq ?? 0, repeat: null, extra: { activity } });
  }
}

/** 没结束的任务单状态。 */
const OPEN_WORK_ORDER = WorkOrderStatus.options.filter((st) => !WORK_ORDER_TERMINAL.includes(st));

/**
 * 过了截止时间、一直没接受（m2-spec 5.4）：都只提醒一次，版本固定是 0，靠 deadlineWarned、unacceptedWarned 不再重复。
 * 一直没接受只看总 Dot 下的单：你交代的单直接是 working，不会停在 submitted。
 */
function workOrderFires(openOrders: readonly WorkOrder[], input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
  const unacceptedMs = input.settings.rules.unacceptedHours * 60 * MINUTE_MS;
  for (const wo of openOrders) {
    const deadline = parseMs(wo.deadline);
    if (!wo.deadlineWarned && deadline !== null && input.nowMs >= deadline) {
      fire({ rule: "work_order_deadline", objectId: wo.id, version: 0, repeat: null });
    }
    const created = parseMs(wo.createdAt);
    if (wo.status === "submitted" && wo.origin === "dot" && !wo.unacceptedWarned && created !== null && input.nowMs - created >= unacceptedMs) {
      fire({ rule: "work_order_unaccepted", objectId: wo.id, version: 0, repeat: null });
    }
  }
}

/**
 * 定时任务到点（m5-spec 7.4）：status 为 active 且 nextRunAt 不晚于现在的，提交 {rule: "schedule_due", objectId: schId, version: seq}。
 * 命令编号固定（cmd:wd:schedule_due:<sch>:<seq>）：同一次到点重复提交、重启后再提交都只投一次。
 * 不用长 setTimeout：系统睡眠会让它推迟；每次检查比墙上时间，醒来后第一次检查就能补上（精度是检查间隔）。
 * 按 scheduled_tasks(status, next_run_at) 索引只读到点的。
 */
function scheduleFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
  // 范围条件的 lt 不含等于：上界取现在加 1 毫秒，正好到点的那一毫秒也算到了。时间戳是定长的 ISO 写法，按字符串比较即按时间比较。
  const upTo = new Date(input.nowMs + 1).toISOString();
  for (const t of view.find("scheduledTasks", { status: "active", nextRunAt: { lt: upTo } })) {
    fire({ rule: "schedule_due", objectId: t.id, version: t.seq, repeat: null });
  }
}

/** budget_period 的检查要读的：花费求和，加上设置（capStatus 读 settings()）。 */
function budgetView(view: WatchdogView, settings: Settings): Pick<StateView, "find" | "get" | "sum" | "settings"> {
  return { find: view.find.bind(view), get: view.get.bind(view), sum: view.sum.bind(view), settings: () => settings };
}

/**
 * 花费周期翻过和花费提醒（m5-spec 6.5～6.7）。都提交 {rule: "budget_period"}，version 是当前本地日期（YYYYMMDD）：
 * - objectId "platform"：新的一天第一次检查时有要处理的（因花费暂停、周期已过的 Dot，过期的放行，cost_cap 排队的 Agent，
 *   排着的信息搜集），repeat 为 null。没有要处理的不提交：不配预算时没有任何新事件（不变量 16）。
 *   停机跨过 0 点、月初的，重启后第一次检查就提交：它看的是 pausedPeriod，不看是否到过 0 点；
 * - objectId 为 Dot 编号或 "total"：到了提醒线（warnPercent）、到了上限还没通知过的，repeat 是要发的那几种（budgetNeedMask），
 *   发过的通知编号固定，条件不再成立就不再提交；
 * - objectId 为任务单编号：预算到 80%、100% 还没提醒过的；version 用任务单的更新时间（秒），调过预算后能再提醒。
 * 只在设了上限、预算时求和。
 */
function budgetPeriodFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void, openOrders: readonly WorkOrder[]): void {
  const version = budgetPeriodVersion(input.nowMs);
  const settings = input.settings;
  const bv = budgetView(view, settings);
  const dots = view.find("dots", {}).filter((d) => !d.archivedAt);
  let rollover = false;
  for (const dot of dots) {
    if (staleOverride(dot, input.nowMs) || (settings.budget.autoResume && budgetPauseStale(dot, input.nowMs))) rollover = true;
  }
  if (!rollover && view.find("agents", { status: "queued", queuedReason: "cost_cap" }, { limit: 1 }).length > 0) rollover = true;
  if (!rollover && anyCapConfigured(settings, null) && view.find("infoTasks", { status: "queued" }, { limit: 1 }).length > 0) rollover = true;
  if (rollover) fire({ rule: "budget_period", objectId: BUDGET_PLATFORM, version, repeat: null });

  for (const dot of dots) {
    if (!anyCapConfigured({ ...settings, budget: { ...settings.budget, totalDailyUsd: null, totalMonthlyUsd: null } }, dot)) continue;
    const mask = budgetNeedMask(budgetNeeds(bv, dot.id, input.nowMs));
    if (mask > 0) fire({ rule: "budget_period", objectId: dot.id, version, repeat: mask });
  }
  if (anyCapConfigured(settings, null)) {
    const mask = budgetNeedMask(budgetNeeds(bv, null, input.nowMs));
    if (mask > 0) fire({ rule: "budget_period", objectId: BUDGET_TOTAL, version, repeat: mask });
  }
  for (const wo of openOrders) {
    if (wo.budget.costUsd === null) continue;
    const need = workOrderBudgetNeeds(view, wo);
    if (!need.warn && !need.reached) continue;
    const at = parseMs(wo.updatedAt) ?? input.nowMs;
    fire({ rule: "budget_period", objectId: wo.id, version: Math.floor(at / 1000), repeat: need.reached ? 2 : 1 });
  }
}

export function evaluateWatchdog(view: WatchdogView, input: WatchdogInput): WatchdogFire[] {
  const { nowMs } = input;
  const s = input.settings.watchdog;
  const out: WatchdogFire[] = [];
  const fire = (rule: WatchdogRule, objectId: string, version: number, repeat: number | null = null) =>
    out.push({ rule, objectId, version, repeat });
  const ageOf = (iso: string | null | undefined): number | null => {
    const t = parseMs(iso);
    return t === null ? null : nowMs - t;
  };

  // running 下多久没有动静
  for (const a of view.find("agents", { status: "running" })) {
    const last = lastActivityMs(a, input.activity);
    if (last !== null && nowMs - last >= s.runningSilentMin * MINUTE_MS) fire("running_silent", a.id, a.version);
  }

  // stopping 超时，从结束进程那一步开始算（4.5）
  for (const a of view.find("agents", { status: "stopping" })) {
    if (!a.stopping || a.stopping.timedOut) continue;
    const age = ageOf(a.stopping.terminateIssuedAt);
    if (age !== null && age >= s.stoppingTimeoutMin * MINUTE_MS) fire("stopping_timeout", a.id, a.version);
  }

  // finishing：第 1 步等命令结束（4.8），以及整个收尾卡住
  for (const a of view.find("agents", { status: "finishing" })) {
    if (!a.finishing) continue;
    const age = ageOf(a.finishing.startedAt);
    if (age === null) continue;
    // 已经强制结束过进程树（drainForced）的不再触发
    if (a.finishing.step === 1 && !a.finishing.drainForced && age >= s.drainCommandsMin * MINUTE_MS) {
      fire("drain_commands", a.id, a.version);
    }
    if (age >= s.finishingStuckMin * MINUTE_MS) fire("finishing_stuck", a.id, a.version);
  }

  // 空闲进程（D-150）
  for (const a of view.find("agents", { status: ["idle", "completed", "limited"] })) {
    if (!a.sessionLoaded) continue;
    const age = ageOf(a.idleSince);
    if (age !== null && age >= s.idleCloseMin * MINUTE_MS) fire("idle_close", a.id, a.version);
  }

  // 审批没人回复：第一次之后按间隔重复，提醒序号从 1 开始
  const firstMs = s.approvalRemindMin * MINUTE_MS;
  const repeatMs = s.approvalRepeatMin * MINUTE_MS;
  for (const r of view.find("requests", { kind: "agent_approval", status: "pending" })) {
    const age = ageOf(r.createdAt);
    if (age === null || age < firstMs) continue;
    fire("approval_waiting", r.id, 0, 1 + Math.floor((age - firstMs) / repeatMs));
  }

  // 提问没人回答：阻塞式和异步式的时限不同
  for (const r of view.find("requests", { kind: "agent_question", status: "pending" })) {
    const age = ageOf(r.createdAt);
    const limit = (r.isBlocking ? s.blockingQuestionMin : s.asyncQuestionMin) * MINUTE_MS;
    if (age !== null && age >= limit) fire("question_waiting", r.id, 0);
  }

  patrolFires(view, input, (f) => out.push(f));
  // These pure rules inspect the same synchronous evaluation snapshot. Reuse
  // the full bodies once per tick, never across ticks or command transactions.
  const openOrders = view.find("workOrders", { status: [...OPEN_WORK_ORDER] });
  workOrderFires(openOrders, input, (f) => out.push(f));
  // 里程碑 5（m5-spec 第 14 节"文件冲突"）
  scheduleFires(view, input, (f) => out.push(f));
  budgetPeriodFires(view, input, (f) => out.push(f), openOrders);
  apiTokenFires(view, input, (f) => out.push(f));
  return out;
}

export function watchdogCommand(f: WatchdogFire, issuedAt: string): Command {
  return {
    commandId: ids.watchdog(f.rule, f.objectId, f.version, f.repeat ?? undefined),
    actor: "watchdog",
    issuedAt,
    body: { type: "watchdog.fire", payload: f },
  };
}
