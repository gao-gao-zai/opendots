// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗的规则（m1-spec 5.6）：纯函数，读读模型和内存里的最后活动时间，算出这一次要提交的 watchdog.fire。
// 去重靠命令编号（5.2）：编号里带对象版本，同一个状态只触发一次；审批提醒再带提醒序号，按间隔重复。
// 里程碑 2 加了模型巡检、截止时间、一直没接受三条（m2-spec 5.2、5.4），要读整份设置和 Dot、任务单。
import { WORK_ORDER_TERMINAL, WorkOrderStatus, ids, type Agent, type Command, type CommandPayload, type Settings } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import type { ActivityTracker } from "../types.ts";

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

/** 运行中：starting、running、finishing（m2-spec 5.2）。waiting、queued、limited 不算。 */
const PATROL_RUNNING = ["starting", "running", "finishing"] as const;

/**
 * Agent 这次开始运行的时间：runningSince，从 M1 升级上来还没有的回退到当前一轮的开始时间，再没有就用 updatedAt（m2-spec 5.2）。
 * 和 core/src/patrol.ts 的 runStartOf 是同一个规则，改的时候两边一起改：core 处理 model_patrol 时还要再核对一遍。
 * @opendots/core 的 index.ts 还没导出 patrol.ts（第 0 步的文件）：导出 runStartOf、patrolIntervalMs 之后，这里和下面的到点判断改成调用它们。
 */
function runStartMs(view: WatchdogView, a: Agent): number | null {
  if (a.runningSince) return parseMs(a.runningSince);
  const t = a.currentTurnId ? view.get("agentTurns", a.currentTurnId) : null;
  return parseMs(t?.startedAt ?? a.updatedAt);
}

/**
 * 模型巡检（m2-spec 5.2）：专业 Dot、idle 或 running、名下有运行中的 Agent；基线是上次巡检和这些 Agent 里
 * 最早开始运行的时间中较晚的那个，现在减基线不小于间隔就触发。命令编号用 patrol.seq，复核不通过 core 也会推进它。
 * 顺带把内存里的活动时间带进去（extra.activity），摘要里写"最后一次动静"；带不进来就不写，不用 updatedAt 充数。
 */
function patrolFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
  const byDot = new Map<string, Agent[]>();
  for (const a of view.find("agents", { status: [...PATROL_RUNNING] })) {
    if (!a.dotId) continue;
    const list = byDot.get(a.dotId) ?? [];
    list.push(a);
    byDot.set(a.dotId, list);
  }
  for (const [dotId, agents] of byDot) {
    const dot = view.get("dots", dotId);
    if (!dot || (dot.role ?? "specialist") !== "specialist") continue; // 总 Dot 不巡检
    if (dot.status !== "idle" && dot.status !== "running") continue;
    const starts = agents.map((a) => runStartMs(view, a)).filter((t): t is number => t !== null);
    if (starts.length === 0) continue;
    const lastAt = parseMs(dot.patrol?.lastAt);
    const earliest = Math.min(...starts);
    const base = lastAt === null ? earliest : Math.max(lastAt, earliest);
    const interval = (dot.patrolIntervalMin ?? input.settings.patrol.intervalMin) * MINUTE_MS;
    if (input.nowMs - base < interval) continue;
    const activity: Record<string, string> = {};
    for (const a of agents) {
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
