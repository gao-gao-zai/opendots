// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗的规则（m1-spec 5.6）：纯函数，读读模型和内存里的最后活动时间，算出这一次要提交的 watchdog.fire。
// 去重靠命令编号（5.2）：编号里带对象版本，同一个状态只触发一次；审批提醒再带提醒序号，按间隔重复。
// 里程碑 2 加了模型巡检、截止时间、一直没接受三条（m2-spec 5.2、5.4），要读整份设置和 Dot、任务单。
// 里程碑 5 加定时任务到点、花费周期翻过（C 块，m5-spec 7.4、6.6）和令牌快到期（D 块，rules-api-token.ts，5.11）：骨架只留入口。
import { WORK_ORDER_TERMINAL, WorkOrderStatus, ids, type Agent, type Command, type CommandPayload, type Settings } from "@opendots/contracts";
import { patrolDueAt, type StateView } from "@opendots/core";
import type { ActivityTracker } from "../types.ts";
import { apiTokenFires } from "./rules-api-token.ts";

export type WatchdogFire = CommandPayload<"watchdog.fire">;
export type WatchdogRule = WatchdogFire["rule"];
export type WatchdogSettings = Settings["watchdog"];

export interface WatchdogInput {
  nowMs: number;
  /** 整份设置：M1 的规则用 watchdog，巡检用 patrol，截止时间和一直没接受用 rules（m2-spec 5.2）。 */
  settings: Settings;
  activity: ActivityTracker;
}

/** 看门狗要读的读模型：M1 的规则只用 find，巡检要按编号读 Dot 和轮次。 */
export type WatchdogView = Pick<StateView, "find" | "get">;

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
    const due = patrolDueAt(view, dot, input.nowMs, input.settings.patrol.intervalMin);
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
function workOrderFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
  const unacceptedMs = input.settings.rules.unacceptedHours * 60 * MINUTE_MS;
  for (const wo of view.find("workOrders", { status: [...OPEN_WORK_ORDER] })) {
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
 * C 块实现；骨架什么也不发。
 */
function scheduleFires(_view: WatchdogView, _input: WatchdogInput, _fire: (f: WatchdogFire) => void): void {
  // C 块实现。
}

/**
 * 花费周期翻过（m5-spec 6.6）：因月、日上限暂停的 Dot 到了新周期、过期的放行，提交 {rule: "budget_period"}。
 * C 块实现；骨架什么也不发。
 */
function budgetPeriodFires(_view: WatchdogView, _input: WatchdogInput, _fire: (f: WatchdogFire) => void): void {
  // C 块实现。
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
  workOrderFires(view, input, (f) => out.push(f));
  // 里程碑 5（m5-spec 第 14 节"文件冲突"）
  scheduleFires(view, input, (f) => out.push(f));
  budgetPeriodFires(view, input, (f) => out.push(f));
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
