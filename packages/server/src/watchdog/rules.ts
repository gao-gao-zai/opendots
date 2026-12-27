// SPDX-License-Identifier: GPL-3.0-or-later
// 看门狗的规则（m1-spec 5.6）：纯函数，读读模型和内存里的最后活动时间，算出这一次要提交的 watchdog.fire。
// 去重靠命令编号（5.2）：编号里带对象版本，同一个状态只触发一次；审批提醒再带提醒序号，按间隔重复。
// 里程碑 2 加了模型巡检、截止时间、一直没接受三条（m2-spec 5.2、5.4），要读整份设置和 Dot、任务单。
// 里程碑 5 加定时任务到点、花费周期翻过（C 块，m5-spec 7.4、6.6）和令牌快到期（D 块，rules-api-token.ts，5.11）：骨架只留入口。
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { WORK_ORDER_TERMINAL, WorkOrderStatus, ids, type Agent, type Command, type CommandPayload, type Settings } from "@opendots/contracts";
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
import type { WatchdogAgent, WatchdogOrder, WatchdogPage, WatchdogView } from "./view.ts";
export type { WatchdogView } from "./view.ts";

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
// SQLite supplies scalar orders and batch costs; memory views use find/sum.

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
export function lastActivityMs(agent: Pick<Agent, "id" | "lastActivityAt" | "updatedAt">, activity: ActivityTracker): number | null {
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
function workOrderFires(openOrders: readonly WatchdogOrder[], input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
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
function budgetPeriodFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void): void {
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
}

function workOrderBudgetFires(view: WatchdogView, input: WatchdogInput, fire: (f: WatchdogFire) => void, openOrders: readonly WatchdogOrder[]): void {
  const orders = openOrders.filter(wo => wo.budget.costUsd !== null && !(wo.budget.warned && wo.budget.reached));
  const costs = view.watchdogWorkOrderCosts?.(orders.map(wo => wo.id));
  for (const wo of orders) {
    const parts = costs?.get(wo.id);
    // Keep the core addition and threshold rules. No second implementation of money comparisons.
    const costView: Pick<StateView, "sum"> = parts ? { sum: collection => {
      if (collection === "agentTurns") return parts.agents;
      if (collection === "infoTasks") return parts.info;
      if (collection === "requests") return parts.review;
      throw new Error("看门狗任务费用来源无效");
    } } : view;
    const need = workOrderBudgetNeeds(costView, wo);
    if (!need.warn && !need.reached) continue;
    const at = parseMs(wo.updatedAt) ?? input.nowMs;
    fire({ rule: "budget_period", objectId: wo.id, version: Math.floor(at / 1000), repeat: need.reached ? 2 : 1 });
  }
}

function withOrderFires(base: { out: WatchdogFire[]; deadlineIndex: number; budgetIndex: number }, deadlines: WatchdogFire[], budgets: WatchdogFire[]): WatchdogFire[] {
  return base.out.slice(0, base.deadlineIndex).concat(deadlines,
    base.out.slice(base.deadlineIndex, base.budgetIndex), budgets, base.out.slice(base.budgetIndex));
}

/** Synchronous compatibility entry; SQLite still reads only the scalar projection. */
export function evaluateWatchdog(view: WatchdogView, input: WatchdogInput): WatchdogFire[] {
  const base = evaluateOtherRules(view, input);
  const orders = view.watchdogWorkOrders?.() ?? view.find("workOrders", { status: [...OPEN_WORK_ORDER] });
  const deadlines: WatchdogFire[] = [], budgets: WatchdogFire[] = [];
  workOrderFires(orders, input, f => deadlines.push(f));
  workOrderBudgetFires(view, input, f => budgets.push(f), orders);
  return withOrderFires(base, deadlines, budgets);
}

/** Production path yields between bounded pages and holds no SQLite transaction
 * across a yield. Commands always recheck current state in their own transaction.
 * Changes during a tick are observed by their page or by the following tick.
 */
export async function evaluateWatchdogAsync(view: WatchdogView, input: WatchdogInput,
  yieldControl: () => Promise<unknown> = yieldToLoop): Promise<WatchdogFire[]> {
  const out: WatchdogFire[] = [];
  for await (const fire of iterateWatchdogFires(view, input, yieldControl)) out.push(fire);
  return out;
}

/** Backpressure reaches the scanner: the production consumer awaits each submit
 * before requesting another fire. Rule groups and primary-key order stay fixed.
 * No SQLite transaction spans a yield; command handlers recheck current state. */
export async function* iterateWatchdogFires(view: WatchdogView, input: WatchdogInput,
  yieldControl: () => Promise<unknown> = yieldToLoop): AsyncGenerator<WatchdogFire> {
  if (!view.watchdogWorkOrders || !view.watchdogWorkOrderCosts || !view.watchdogWorkOrderLastId ||
      !view.watchdogScanLastId || !view.watchdogAgentPage || !view.watchdogRequestPage) {
    yield* evaluateWatchdog(view, input);
    return;
  }
  // Capture all high watermarks before the first await. Newly appended keys do
  // not extend this tick; edits behind the cursor are reconsidered next tick.
  const orderThrough = view.watchdogWorkOrderLastId();
  const agentThrough = view.watchdogScanLastId("agents");
  const requestThrough = view.watchdogScanLastId("requests");
  const s = input.settings.watchdog;
  if (agentThrough !== null) {
    for (const statuses of [["running"], ["stopping"], ["finishing"], ["idle", "completed", "limited"]] as const) {
      for await (const agents of scanPages(options => view.watchdogAgentPage!(statuses, options), agentThrough, yieldControl)) {
        for (const agent of agents) yield* agentFires(agent, input);
      }
    }
  }
  if (requestThrough !== null) {
    const firstMs = s.approvalRemindMin * MINUTE_MS, repeatMs = s.approvalRepeatMin * MINUTE_MS;
    for (const kind of ["agent_approval", "agent_question"] as const) {
      const earliest = kind === "agent_approval" ? firstMs : Math.min(s.blockingQuestionMin, s.asyncQuestionMin) * MINUTE_MS;
      const through = new Date(input.nowMs - earliest).toISOString();
      for await (const requests of scanPages(options => view.watchdogRequestPage!(kind, through, options), requestThrough, yieldControl)) {
        for (const request of requests) {
          const created = parseMs(request.createdAt);
          if (created === null) continue;
          const age = input.nowMs - created;
          if (kind === "agent_approval") {
            if (age >= firstMs) yield { rule: "approval_waiting", objectId: request.id, version: 0, repeat: 1 + Math.floor((age - firstMs) / repeatMs) };
          } else if (age >= (request.isBlocking ? s.blockingQuestionMin : s.asyncQuestionMin) * MINUTE_MS) {
            yield { rule: "question_waiting", objectId: request.id, version: 0, repeat: null };
          }
        }
      }
    }
  }
  if (agentThrough !== null) {
    const dots = view.find("dots", { status: ["idle", "running"] });
    const dotsById = new Map(dots.map(dot => [dot.id, dot]));
    const patrols = new Map(dots.map(dot => [dot.id, {
      due: false, observed: undefined as number | undefined, activity: {} as Record<string, string>,
    }]));
    // Physical pages cover the global primary-key range. Scan it once, rather
    // than once per Dot (including Dots with no eligible agents).
    for await (const page of scanPages(options => view.watchdogAgentPage!(["starting", "running", "finishing"], options), agentThrough, yieldControl)) {
      const groups = new Map<string, WatchdogAgent[]>();
      for (const agent of page) {
        if (agent.dotId === null || agent.patrolManaged || !patrols.has(agent.dotId)) continue;
        const agents = groups.get(agent.dotId);
        if (agents) agents.push(agent);
        else groups.set(agent.dotId, [agent]);
      }
      for (const [dotId, agents] of groups) {
        const dot = dotsById.get(dotId)!;
        const patrol = patrols.get(dotId)!;
        // The minimum start over all pages is due iff any page's minimum is
        // due. Keep the core timing/role predicate and only aggregate its
        // result, observed interval and activity; never retain Agent bodies.
        const patrolView = { find: () => agents, get: () => null } as unknown as Pick<StateView, "find" | "get">;
        const result = patrolDueAt(patrolView, dot, input.nowMs, input.settings.patrol.intervalMin, ms => { patrol.observed = ms; });
        if (typeof result !== "string") patrol.due = true;
        for (const agent of agents) {
          let last = input.activity.lastActivity(agent.id);
          const recorded = parseMs(agent.lastActivityAt);
          if (recorded !== null && (last === null || recorded > last)) last = recorded;
          if (last !== null) patrol.activity[agent.id] = new Date(last).toISOString();
        }
      }
    }
    let scannedDots = 0;
    for (const dot of dots) {
      if (++scannedDots % 16 === 0) await yieldControl();
      const patrol = patrols.get(dot.id)!;
      if (patrol.observed !== undefined) input.onPatrolCheck?.(dot.id, patrol.observed / MINUTE_MS, dot.patrolIntervalMin == null);
      if (patrol.due) yield { rule: "model_patrol", objectId: dot.id, version: dot.patrol?.seq ?? 0, repeat: null, extra: { activity: patrol.activity } };
    }
  }
  // Budget candidates retain the original single cost read per order page and
  // core money comparisons. Only this later rule group needs a holding buffer.
  const budgets: WatchdogFire[] = [];
  if (orderThrough !== null) {
    let afterId: string | undefined;
    for (;;) {
      await yieldControl();
      const orders = view.watchdogWorkOrders({ afterId, throughId: orderThrough, limit: 128 });
      const deadlines: WatchdogFire[] = [];
      workOrderFires(orders, input, fire => deadlines.push(fire));
      workOrderBudgetFires(view, input, fire => budgets.push(fire), orders);
      yield* deadlines;
      if (orders.length < 128) break;
      afterId = orders.at(-1)!.id;
    }
  }
  const tail: WatchdogFire[] = [];
  scheduleFires(view, input, fire => tail.push(fire));
  budgetPeriodFires(view, input, fire => tail.push(fire));
  yield* tail;
  yield* budgets;
  const tokens: WatchdogFire[] = [];
  apiTokenFires(view, input, fire => tokens.push(fire));
  yield* tokens;
}

async function* scanPages<T>(read: (options: { afterId?: string; throughId: string; limit: number }) => WatchdogPage<T>,
  throughId: string, yieldControl: () => Promise<unknown>): AsyncGenerator<T[]> {
  let afterId: string | undefined;
  for (;;) {
    // A single short page must not defer an ordinary patrol by another
    // scheduling tick per rule and Dot. Yield between bounded pages instead.
    if (afterId !== undefined) await yieldControl();
    const page = read({ afterId, throughId, limit: 128 });
    if (afterId === undefined && !page.done) await yieldControl();
    yield page.items;
    if (page.done) return;
    if (page.afterId === undefined || page.afterId === afterId) throw new Error("看门狗分页游标未前进");
    afterId = page.afterId;
  }
}

function* agentFires(agent: Pick<Agent, "id" | "status" | "version" | "updatedAt" | "lastActivityAt" | "stopping" | "finishing" | "sessionLoaded" | "idleSince">,
  input: WatchdogInput): Generator<WatchdogFire> {
  const s = input.settings.watchdog;
  const fire = (rule: WatchdogRule): WatchdogFire => ({ rule, objectId: agent.id, version: agent.version, repeat: null });
  if (agent.status === "running") {
    const last = lastActivityMs(agent, input.activity);
    if (last !== null && input.nowMs - last >= s.runningSilentMin * MINUTE_MS) yield fire("running_silent");
  } else if (agent.status === "stopping" && agent.stopping && !agent.stopping.timedOut) {
    const started = parseMs(agent.stopping.terminateIssuedAt);
    if (started !== null && input.nowMs - started >= s.stoppingTimeoutMin * MINUTE_MS) yield fire("stopping_timeout");
  } else if (agent.status === "finishing" && agent.finishing) {
    const started = parseMs(agent.finishing.startedAt);
    if (started !== null) {
      const age = input.nowMs - started;
      if (agent.finishing.step === 1 && !agent.finishing.drainForced && age >= s.drainCommandsMin * MINUTE_MS) yield fire("drain_commands");
      if (age >= s.finishingStuckMin * MINUTE_MS) yield fire("finishing_stuck");
    }
  } else if (["idle", "completed", "limited"].includes(agent.status) && agent.sessionLoaded) {
    const started = parseMs(agent.idleSince);
    if (started !== null && input.nowMs - started >= s.idleCloseMin * MINUTE_MS) yield fire("idle_close");
  }
}

function evaluateOtherRules(view: WatchdogView, input: WatchdogInput): { out: WatchdogFire[]; deadlineIndex: number; budgetIndex: number } {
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
  const approvals = view.watchdogPendingRequests?.("agent_approval", new Date(nowMs - firstMs).toISOString()) ??
    view.find("requests", { kind: "agent_approval", status: "pending" });
  for (const r of approvals) {
    const age = ageOf(r.createdAt);
    if (age === null || age < firstMs) continue;
    fire("approval_waiting", r.id, 0, 1 + Math.floor((age - firstMs) / repeatMs));
  }

  // 提问没人回答：阻塞式和异步式的时限不同
  const earliestQuestionMs = Math.min(s.blockingQuestionMin, s.asyncQuestionMin) * MINUTE_MS;
  const questions = view.watchdogPendingRequests?.("agent_question", new Date(nowMs - earliestQuestionMs).toISOString()) ??
    view.find("requests", { kind: "agent_question", status: "pending" });
  for (const r of questions) {
    const age = ageOf(r.createdAt);
    const limit = (r.isBlocking ? s.blockingQuestionMin : s.asyncQuestionMin) * MINUTE_MS;
    if (age !== null && age >= limit) fire("question_waiting", r.id, 0);
  }

  patrolFires(view, input, (f) => out.push(f));
  const deadlineIndex = out.length;
  // 里程碑 5（m5-spec 第 14 节"文件冲突"）
  scheduleFires(view, input, (f) => out.push(f));
  budgetPeriodFires(view, input, (f) => out.push(f));
  const budgetIndex = out.length;
  apiTokenFires(view, input, (f) => out.push(f));
  return { out, deadlineIndex, budgetIndex };
}

export function watchdogCommand(f: WatchdogFire, issuedAt: string): Command {
  return {
    commandId: ids.watchdog(f.rule, f.objectId, f.version, f.repeat ?? undefined),
    actor: "watchdog",
    issuedAt,
    body: { type: "watchdog.fire", payload: f },
  };
}
