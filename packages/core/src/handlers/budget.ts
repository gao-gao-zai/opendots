// SPDX-License-Identifier: GPL-3.0-or-later
// 花费上限的暂停、放行、自动恢复、提醒和任务单预算（m5-spec 6.4～6.7）。C 块的文件。
// dot.ts（A 块）里的 dot.pause、dot.resume、dot.create、dot.update 转调这里，A 不碰这几个函数的内容，C 不碰 dot.ts（m5-spec 第 14 节"文件冲突"）。
// 求和只在 core/src/cost.ts（不变量 17）；这里只决定"到了以后做什么"。所有通知用固定编号，每个周期每种一次（第 6.5 节）。
import { WORK_ORDER_TERMINAL, ids, type Agent, type CommandOf, type Dot, type DotBudget, type DotBudgetPatch, type WorkOrder } from "@opendots/contracts";
import {
  agentMetered,
  capReport,
  capStatus,
  dotMetered,
  localDate,
  localMonth,
  periodKey,
  periodKindOf,
  reachedUsd,
  totalCapStatus,
  workOrderCost,
  type CapHit,
  type CapLine,
  type CapPeriodKind,
} from "../cost.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { resumeStalledCompaction } from "./compaction.ts";
import { deliver, must, notify, oneLine, reject, setAgent } from "./helpers.ts";
import { holdAutoResumeForPlatformPause } from "./platform.ts";
import { noteDotHealthChange } from "./workorder-health.ts";

type H = Pick<HandlerMap, "work_order.set_budget">;

type PausePayload = CommandOf<"dot.pause">["payload"];
type ResumePayload = CommandOf<"dot.resume">["payload"];
type WatchdogPayload = CommandOf<"watchdog.fire">["payload"];

/** 新 Dot 的上限：都按全局（m5-spec 6.4）。 */
export const DEFAULT_DOT_BUDGET: DotBudget = { daily: { kind: "inherit" }, monthly: { kind: "inherit" } };

/** 花费上限的暂停原因。 */
export const COST_PAUSE_REASONS = ["daily_cost", "monthly_cost", "total_cost"] as const;
type CostReason = (typeof COST_PAUSE_REASONS)[number];

function isCostReason(r: string | null | undefined): r is CostReason {
  return (COST_PAUSE_REASONS as readonly string[]).includes(r ?? "");
}

/** 钱的写法：一般两位小数，不到一分的多给几位。 */
export function usd(x: number): string {
  return x > 0 && x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`;
}

const PERIOD_WORD: Record<CapPeriodKind, string> = { daily: "今天", monthly: "这个月" };
const OVERRIDE_WORD: Record<CapPeriodKind, string> = { daily: "今天放行", monthly: "本月放行" };
const NEXT_WORD: Record<CapPeriodKind, string> = { daily: "明天 0 点", monthly: "下个月 1 号 0 点" };

/**
 * 这次暂停归花费上限管（m5-spec 6.5）：三种花费原因（含里程碑 4 的 daily_cost），或者带了周期。dot.ts 据此转调 budgetOnPause。
 * daily_cost 也在这里：暂停要记下周期（pausedPeriod），第二天 budget_period 才能按周期自动恢复（第 6.6 节）。
 */
export function isBudgetPause(p: PausePayload): boolean {
  return isCostReason(p.reason) || (p.period ?? null) !== null;
}

/** 这次暂停的周期种类：带了周期的看写法，没带的按原因（total_cost 没带周期时按日算）。 */
function pauseKind(p: Pick<PausePayload, "reason" | "period">): CapPeriodKind {
  return periodKindOf(p.period) ?? (p.reason === "monthly_cost" ? "monthly" : "daily");
}

function notificationScope(reason: CostReason, dotId: string): string {
  return reason === "total_cost" ? "total" : dotId;
}

/**
 * 花费上限的暂停（m5-spec 6.5）：整条 dot.pause 由这里处理（isBudgetPause 为真时 dot.ts 直接转调，不再往下走）。
 * 改成 paused、记下 pausedPeriod、budget_reached 通知（固定编号）、打断有计量的 Agent（interruptMetered）。
 * - 带的周期已经不是现在的周期（0 点前算的、0 点后才处理）：不暂停，新的周期从零算；
 * - 已经因为别的原因暂停（你暂停的、失控保护）、出错、上下文满：状态不动，原因不覆盖；
 * - 已经因花费暂停：换成新的原因和周期，但不把月的换成日的（月的管得更久）。
 */
export function budgetOnPause(d: Draft, dot: Dot, p: PausePayload): void {
  const nowMs = Date.parse(d.now);
  const kind = pauseKind(p);
  const current = periodKey(kind, nowMs);
  const period = p.period ?? current;
  const reason: CostReason = isCostReason(p.reason) ? p.reason : kind === "monthly" ? "monthly_cost" : "daily_cost";
  if (period !== current) {
    d.put("dots", dot);
    d.result = { dotId: dot.id, status: dot.status, stalePeriod: period };
    return;
  }
  let next = dot;
  if (dot.status === "idle" || dot.status === "running") {
    next = d.update("dots", dot.id, { status: "paused", pauseReason: reason, pausedPeriod: period });
    noteDotHealthChange(d, dot, next);
  } else if (dot.status === "paused" && dot.pauseReason === "platform") {
    // 全局暂停着又到了花费上限（m6-spec 4.7）：记上花费的原因和周期，照常通知；platform.resume 不再把它一起恢复，等周期翻过或你放行。
    next = d.update("dots", dot.id, { pauseReason: reason, pausedPeriod: period, platformHeldFrom: null });
    // 总 Dot 没收到过"暂停了"（全局暂停不告诉它）：按从正常进入异常告诉它（同 dot.ts 里盖过全局暂停的自动暂停）。
    noteDotHealthChange(d, dot.platformHeldFrom ? dot : { ...dot, status: "idle" }, next);
  } else if (dot.status === "paused" && (isCostReason(dot.pauseReason) || dot.pausedPeriod !== null)) {
    const keepMonthly = periodKindOf(dot.pausedPeriod) === "monthly" && dot.pausedPeriod === localMonth(nowMs) && kind === "daily";
    if (!keepMonthly && (dot.pauseReason !== reason || dot.pausedPeriod !== period)) {
      next = d.update("dots", dot.id, { pauseReason: reason, pausedPeriod: period });
    } else d.put("dots", dot);
  } else {
    d.put("dots", dot);
  }
  const scopeId = reason === "total_cost" ? null : dot.id;
  const interrupted = budgetInterrupted(d, scopeId, interruptMeteredAgents(d, scopeId));
  const hit = capStatus(d, dot.id, nowMs);
  noteReached(d, next, reason, kind, period, interrupted, hit);
  d.result = { dotId: dot.id, status: next.status };
}

/** budget_reached 通知（固定编号，每个周期每种一次）：写明暂停了哪个 Dot、打断了哪些 Agent、怎么放行。 */
function noteReached(d: Draft, dot: Dot | null, reason: CostReason, kind: CapPeriodKind, period: string, interrupted: Agent[], hit: CapHit | null): void {
  const scope = dot ? notificationScope(reason, dot.id) : "total";
  const id = ids.budgetNotification(scope, kind, period, "reached");
  if (d.get("notifications", id)) return;
  const s = d.settings().budget;
  const money = hit && hit.periodKind === kind ? `已花 ${usd(hit.spentUsd)}，上限 ${usd(hit.limitUsd)}。` : "";
  const who = scope === "total" ? `平台总的${PERIOD_WORD[kind]}花费到了上限` : `「${oneLine(dot!.name, 60)}」${PERIOD_WORD[kind]}的花费到了上限`;
  const parts = [`${who}。${money}`];
  if (scope !== "total" && dot && dot.status === "paused" && isCostReason(dot.pauseReason)) parts.push(`已暂停 ${dot.id}，发给它的消息会留着，恢复后送达。`);
  else if (scope !== "total" && dot) parts.push(`${dot.id} 不按量计费或者已经暂停，没有再暂停它。`);
  if (scope === "total") parts.push("有计量的 Dot 和 Agent 都停在当前这一步：Dot 暂停，Agent 的新一轮、新派出排队。");
  else parts.push("它派出的有计量的 Agent，新一轮、新派出都排队（不计量的不受影响）。");
  if (interrupted.length > 0) parts.push(`打断了正在跑的：${interrupted.map((a) => `${a.id}「${oneLine(a.title, 60)}」`).join("、")}（这一轮照常收尾）。`);
  const resume =
    scope === "total"
      ? `要继续：把平台总上限调高，或者在各个 Dot 上点"${OVERRIDE_WORD[kind]}"。`
      : `要继续：在 Dot 页点"${OVERRIDE_WORD[kind]}"，或者把上限调高后恢复。`;
  parts.push(s.autoResume ? `${resume}不处理的话${NEXT_WORD[kind]}（平台本地时间）自动恢复。` : `${resume}已关掉自动恢复，不会自己恢复。`);
  notify(d, "budget_reached", scope === "total" ? "平台总花费到了上限" : `${oneLine(dot!.name, 60)} 的花费到了上限`, parts.join(""), {
    dotId: scope === "total" ? null : dot!.id,
    id,
  });
}

/**
 * budget_reached 通知里写的"打断了哪些 Agent"（m5-spec 6.5）：这次打断的，加上已经要求打断、这一轮还没收尾的有计量的 Agent。
 * 跨过上限的通常是 Agent 的一次记账（agent.spend.record），那时就打断了；之后服务端补的 dot.pause 再打断时它们已经要求过打断，
 * interruptMeteredAgents 不再算它们，通知里就漏了（场景 138 查出来的）。
 */
function budgetInterrupted(d: Draft, dotId: string | null, fresh: Agent[]): Agent[] {
  if (!d.settings().budget.interruptMetered) return fresh;
  const seen = new Set(fresh.map((a) => a.id));
  const running = dotId === null ? d.find("agents", { status: "running" }) : d.find("agents", { dotId, status: "running" });
  const earlier = running.filter((a) => a.interruptRequested && !!a.currentTurnId && !seen.has(a.id) && agentMetered(d, a, d.now));
  return [...fresh, ...earlier];
}

/**
 * 打断正在跑的、有计量的 Agent（m5-spec 6.5，budget.interruptMetered）：这一轮照常收尾，平台 worktree 里提交检查点，下一轮排队。
 * dotId 为 null 时是平台总上限：所有到了上限的有计量 Agent（各自按所属 Dot 算，放行过的不打断）。已经要求打断的不再发。
 */
export function interruptMeteredAgents(d: Draft, dotId: string | null): Agent[] {
  if (!d.settings().budget.interruptMetered) return [];
  const nowMs = Date.parse(d.now);
  const running = dotId === null ? d.find("agents", { status: "running" }) : d.find("agents", { dotId, status: "running" });
  const capped = new Map<string, boolean>();
  const isCapped = (owner: string | null): boolean => {
    const key = owner ?? "";
    let v = capped.get(key);
    if (v === undefined) {
      v = owner ? capStatus(d, owner, nowMs) !== null : totalCapStatus(d, nowMs) !== null;
      capped.set(key, v);
    }
    return v;
  };
  const out: Agent[] = [];
  for (const a of running) {
    if (dotId === null && !isCapped(a.dotId)) continue;
    if (interruptMeteredAgent(d, a)) out.push(a);
  }
  return out;
}

/** 打断一个正在跑的、有计量的 Agent（检查点照常提交）。已经要求过打断的、没在跑一轮的、不计量的不动。返回发没发。 */
export function interruptMeteredAgent(d: Draft, a: Agent): boolean {
  if (!d.settings().budget.interruptMetered) return false;
  if (a.status !== "running" || !a.currentTurnId || a.interruptRequested) return false;
  if (!agentMetered(d, a, d.now)) return false;
  setAgent(d, a.id, { interruptRequested: true });
  if (a.sessionLoaded) d.effect({ type: "agent.interrupt", payload: { agentId: a.id, turnId: a.currentTurnId } });
  return true;
}

/** 这次恢复归花费上限管（m5-spec 6.6）：带了 overCap（放行），或者 Dot 是因花费上限暂停的（pausedPeriod 有值）。 */
export function isBudgetResume(dot: Dot, p: ResumePayload): boolean {
  return p.overCap !== undefined || dot.pausedPeriod !== null;
}

/**
 * 花费上限的放行和恢复（m5-spec 6.6）：整条 dot.resume 由这里处理。overCap 记下 capOverride（这个周期里不再按这种上限挡），
 * 暂停着的清掉 pausedPeriod、恢复成 idle、唤醒。没暂停的只记放行（还没到上限时先放行也行）。
 * 和里程碑 4 一样，恢复时还在上限也照样恢复：下一次模型请求前查到就再暂停。
 */
export function budgetOnResume(d: Draft, dot: Dot, p: ResumePayload): void {
  const nowMs = Date.parse(d.now);
  const patch: Partial<Dot> = {};
  if (p.overCap) patch.capOverride = { ...dot.capOverride, [p.overCap]: periodKey(p.overCap, nowMs) };
  if (dot.status !== "paused") {
    if (!p.overCap) reject("invalid_state", "Dot 没有暂停");
    d.update("dots", dot.id, patch);
    d.result = { dotId: dot.id, status: dot.status, capOverride: patch.capOverride };
    return;
  }
  const next = d.update("dots", dot.id, { ...patch, status: "idle", pauseReason: null, pausedPeriod: null });
  noteDotHealthChange(d, dot, next);
  d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
  // 外部大脑的压缩停在了某个阶段：从那里接着做（m5-spec 2.12）。
  resumeStalledCompaction(d, dot.id);
  d.result = { dotId: dot.id, status: "idle", ...(patch.capOverride ? { capOverride: patch.capOverride } : {}) };
}

/** dot.create、dot.update 的 budget 字段（m5-spec 6.4）：核对并返回新的上限。只有你能改（dot.update 只收你的命令），Dot 不能改。 */
export function validateBudgetPatch(_d: Draft, current: DotBudget, patch: DotBudgetPatch): DotBudget {
  const out: DotBudget = { daily: patch.daily ?? current.daily, monthly: patch.monthly ?? current.monthly };
  for (const cap of [out.daily, out.monthly]) {
    if (cap.kind === "usd" && !(Number.isFinite(cap.usd) && cap.usd >= 0.01)) reject("bad_request", "花费上限最小 0.01 美元");
  }
  return out;
}

// ---------- 看门狗的 budget_period（m5-spec 6.6） ----------

/** budget_period 的 version：本地日期写成整数 YYYYMMDD（watchdog.fire 的 version 是整数）。 */
export function budgetPeriodVersion(ms: number): number {
  return Number(localDate(ms).replaceAll("-", ""));
}

/**
 * budget_period 检查的对象（看门狗 server/src/watchdog/rules.ts 按同样的规则提交）：
 * - "platform"：周期翻过：自动恢复、清掉过期的放行、调度重跑（第 6.6 节）；
 * - Dot 编号或 "total"：这个范围的花费到了提醒线、到了上限，发 budget_warning / budget_reached（repeat 是要发的那几种，见 budgetNeeds）；
 * - 任务单编号：任务单预算到了 80%、100%（第 6.7 节）。
 */
export const BUDGET_PLATFORM = "platform";
export const BUDGET_TOTAL = "total";

/** 看门狗的 budget_period（m5-spec 6.6）：watchdog.ts 转调。总是记一条 watchdog.fired（每条命令至少一个事件）。 */
export function budgetPeriodFired(d: Draft, p: WatchdogPayload): void {
  d.emit({ type: "watchdog.fired", payload: { rule: p.rule, objectId: p.objectId, version: p.version, repeat: p.repeat } });
  if (p.objectId === BUDGET_PLATFORM) return rollover(d);
  if (p.objectId.startsWith("wo_") || p.objectId.startsWith("wo:")) {
    const wo = d.get("workOrders", p.objectId);
    if (wo) checkWorkOrderBudget(d, wo);
    return;
  }
  noteBudgetLevels(d, p.objectId === BUDGET_TOTAL ? null : p.objectId);
}

/** 因花费暂停的 Dot，它记下的周期翻过去了没有（老数据没记周期的当作翻过了）。 */
export function budgetPauseStale(dot: Pick<Dot, "status" | "pauseReason" | "pausedPeriod">, nowMs: number): boolean {
  if (dot.status !== "paused" || !(isCostReason(dot.pauseReason) || dot.pausedPeriod !== null)) return false;
  const kind = periodKindOf(dot.pausedPeriod);
  if (kind === null) return true;
  return dot.pausedPeriod !== periodKey(kind, nowMs);
}

/** 过期的放行。 */
export function staleOverride(dot: Pick<Dot, "capOverride">, nowMs: number): boolean {
  const o = dot.capOverride;
  return (o.daily !== undefined && o.daily !== localDate(nowMs)) || (o.monthly !== undefined && o.monthly !== localMonth(nowMs));
}

function rollover(d: Draft): void {
  const nowMs = Date.parse(d.now);
  const today = localDate(nowMs);
  const month = localMonth(nowMs);
  // 过期的放行先清掉（第 6.6 节）。
  for (const dot of d.find("dots", {})) {
    if (!staleOverride(dot, nowMs)) continue;
    const o: Dot["capOverride"] = {};
    if (dot.capOverride.daily === today) o.daily = today;
    if (dot.capOverride.monthly === month) o.monthly = month;
    d.update("dots", dot.id, { capOverride: o });
  }
  if (!d.settings().budget.autoResume) return;
  for (const dot0 of d.find("dots", { status: "paused" })) {
    const dot = d.get("dots", dot0.id)!;
    // 你手动暂停的（reason user）永远不自动恢复；别的原因（失控保护、额度）不归这里管。
    if (!budgetPauseStale(dot, nowMs)) continue;
    const hit = dotMetered(d, dot) ? capStatus(d, dot.id, nowMs) : null;
    if (hit) {
      // 新的周期一开始就还在另一种上限上（比如日翻过了，月还到着）：换成新的原因和周期，不恢复。
      const next = d.update("dots", dot.id, { pauseReason: hit.reason, pausedPeriod: hit.period });
      noteReached(d, next, hit.reason, hit.periodKind, hit.period!, [], hit);
      continue;
    }
    // 全局暂停期间翻过周期（m6-spec 4.7）：不恢复，改成因 platform 暂停，等 platform.resume 一起恢复。
    if (holdAutoResumeForPlatformPause(d, dot, dot.pauseReason ?? "daily_cost")) continue;
    const was = dot.pauseReason;
    const next = d.update("dots", dot.id, { status: "idle", pauseReason: null, pausedPeriod: null });
    noteDotHealthChange(d, dot, next);
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    resumeStalledCompaction(d, dot.id);
    const word = was === "monthly_cost" ? "新的一个月" : "新的一天";
    notify(d, "budget_resumed", `${oneLine(dot.name, 60)} 已自动恢复`, `${word}开始了，花费从零算，「${oneLine(dot.name, 60)}」（${dot.id}）已恢复，留着的消息会送达。`, {
      dotId: dot.id,
      id: `ntf:budget:${dot.id}:resumed:${today}`,
    });
  }
  // 之后 decide 照常跑 schedule：cost_cap 排队的 Agent、排着的信息搜集按先来先启动。
}

/** 这个范围（Dot 或平台总的）现在缺哪几种通知：提醒线、上限，日、月。看门狗和决策函数用同一份。 */
export interface BudgetNeed {
  line: CapLine;
  level: "warn" | "reached";
}

/**
 * 缺的通知：到了提醒线还没提醒过的、到了上限还没通知过的。Dot 范围里，有计量、还在跑（idle 或 running）的 Dot 到上限的
 * 通知由暂停（budgetOnPause）写，这里不抢先写；不计量的、已经暂停的，这里补上。
 */
export function budgetNeeds(view: Parameters<typeof capReport>[0], dotId: string | null, nowMs: number): BudgetNeed[] {
  const dot = dotId ? view.get("dots", dotId) : null;
  if (dotId && !dot) return [];
  const pausesItself = dot ? (dot.status === "idle" || dot.status === "running") && dotMetered(view, dot) : false;
  const out: BudgetNeed[] = [];
  for (const line of capReport(view, dotId, nowMs)) {
    if (dotId !== null && line.scope !== "dot") continue;
    if (dotId === null && line.scope !== "total") continue;
    const scope = dotId ?? BUDGET_TOTAL;
    if (line.reached) {
      if (!(pausesItself && line.scope === "dot") && !view.get("notifications", ids.budgetNotification(scope, line.periodKind, line.period, "reached"))) {
        out.push({ line, level: "reached" });
      }
      continue;
    }
    if (line.warned && !line.overridden && !view.get("notifications", ids.budgetNotification(scope, line.periodKind, line.period, "warn"))) {
      out.push({ line, level: "warn" });
    }
  }
  return out;
}

/** budget_period 的 repeat：要发的通知种类的位：日提醒 1、月提醒 2、日上限 4、月上限 8。 */
export function budgetNeedMask(needs: readonly BudgetNeed[]): number {
  let m = 0;
  for (const n of needs) m |= (n.level === "warn" ? 1 : 4) * (n.line.periodKind === "daily" ? 1 : 2);
  return m;
}

function noteBudgetLevels(d: Draft, dotId: string | null): void {
  const nowMs = Date.parse(d.now);
  const dot = dotId ? d.get("dots", dotId) : null;
  if (dotId && !dot) return;
  const pct = d.settings().budget.warnPercent;
  for (const { line, level } of budgetNeeds(d, dotId, nowMs)) {
    const scope = dotId ?? BUDGET_TOTAL;
    if (level === "reached") {
      const reason: CostReason = line.scope === "total" ? "total_cost" : line.periodKind === "daily" ? "daily_cost" : "monthly_cost";
      const hit: CapHit = { cap: line.scope === "total" ? "total" : line.periodKind, reason, period: line.period, spentUsd: line.spentUsd, limitUsd: line.limitUsd!, scope: line.scope, periodKind: line.periodKind };
      noteReached(d, dot, reason, line.periodKind, line.period, budgetInterrupted(d, dotId, interruptMeteredAgents(d, dotId)), hit);
      continue;
    }
    const word = PERIOD_WORD[line.periodKind];
    const money = `已花 ${usd(line.spentUsd)}，上限 ${usd(line.limitUsd!)}`;
    const title = dot ? `${oneLine(dot.name, 60)} ${word}的花费到了上限的 ${pct}%` : `平台总花费${word}到了上限的 ${pct}%`;
    notify(d, "budget_warning", title, `${money}。到上限时${dot ? "会暂停这个 Dot，" : "有计量的 Dot 会暂停，"}有计量的 Agent 的新一轮、新派出排队。`, {
      dotId: dot?.id ?? null,
      id: ids.budgetNotification(scope, line.periodKind, line.period, "warn"),
    });
    if (dot) {
      // 给 Dot 投一条 held 的平台消息，不唤醒它（第 6.5 节）。
      deliver(d, {
        dotId: dot.id,
        kind: "budget_notice",
        source: "platform",
        text: `${word}的花费已到上限的 ${pct}%（${money}，含你的信息搜集和你派出的有计量的 Agent）。到上限时你会被暂停，派出的有计量的 Agent 会被打断、排队。能省的先省，必要时在汇报里请用户调高上限。`,
        attrs: { budget: line.periodKind, period: line.period },
        held: true,
      });
    }
  }
}

// ---------- 任务单预算（m5-spec 6.7） ----------

/** 任务单预算缺的提醒：到 80% 没提醒过、到 100% 没通知过（每个任务单一次，调预算后重新算）。 */
export function workOrderBudgetNeeds(view: Parameters<typeof workOrderCost>[0], wo: Pick<WorkOrder, "id" | "status" | "budget">): { warn: boolean; reached: boolean; spent: number } {
  const limit = wo.budget.costUsd;
  if (limit === null || WORK_ORDER_TERMINAL.includes(wo.status)) return { warn: false, reached: false, spent: 0 };
  const spent = workOrderCost(view, wo.id);
  const reached = !wo.budget.reached && reachedUsd(spent, limit);
  const warn = !wo.budget.warned && !reachedUsd(spent, limit) && reachedUsd(spent, limit * 0.8);
  return { warn, reached, spent };
}

/** 任务单到了 80%、100% 时提醒（固定编号，每个任务单一次）。agent.spend.record、看门狗、调预算之后都调它。 */
export function checkWorkOrderBudget(d: Draft, wo: WorkOrder): void {
  const need = workOrderBudgetNeeds(d, wo);
  const limit = wo.budget.costUsd;
  if (limit === null || (!need.warn && !need.reached)) return;
  const title = oneLine(wo.title, 120);
  const money = `已花 ${usd(need.spent)}，预算 ${usd(limit)}`;
  if (need.warn) {
    d.update("workOrders", wo.id, { budget: { ...wo.budget, warned: true } });
    deliver(d, {
      dotId: wo.dotId,
      kind: "budget_notice",
      source: "platform",
      text: `任务单 ${wo.id}「${title}」的花费到了预算的 80%（${money}，只算这张单下有计量的 Agent 和信息搜集）。到 100% 时这张单下有计量的 Agent 的新一轮、新派出会排队。能省的先省，不够的话在汇报里说明，请用户调高预算。`,
      attrs: { work_order: wo.id },
    });
    return;
  }
  d.update("workOrders", wo.id, { budget: { ...wo.budget, warned: true, reached: true } });
  notify(d, "work_order_budget_reached", `任务单花费到了预算：${title}`, `${money}。这张单下有计量的 Agent 的新一轮、新派出排队，正在跑的这一轮不打断；任务单不作废。调高或清掉预算后接着跑。`, {
    dotId: wo.dotId,
    workOrderId: wo.id,
    id: `ntf:wobudget:${wo.id}:${Math.round(limit * 100)}`,
  });
  const text = `任务单 ${wo.id}「${title}」的花费到了预算（${money}）。这张单下有计量的 Agent 的新一轮、新派出都排队了，正在跑的这一轮照常做完。要继续得请用户调高预算。`;
  deliver(d, { dotId: wo.dotId, kind: "budget_notice", source: "platform", text, attrs: { work_order: wo.id } });
  if (wo.issuerDotId && wo.issuerDotId !== wo.dotId && d.get("dots", wo.issuerDotId)) {
    deliver(d, { dotId: wo.issuerDotId, kind: "budget_notice", source: "platform", text, attrs: { work_order: wo.id } });
  }
}

/** 这个任务单的预算到了没有（调度的 work_order_budget）。 */
export function workOrderBudgetReached(d: Pick<Draft, "get" | "sum">, workOrderId: string | null): boolean {
  if (!workOrderId) return false;
  const wo = d.get("workOrders", workOrderId);
  if (!wo || wo.budget.costUsd === null || WORK_ORDER_TERMINAL.includes(wo.status)) return false;
  return reachedUsd(workOrderCost(d, wo.id), wo.budget.costUsd);
}

export const budgetHandlers: H = {
  // 任务单预算（m5-spec 6.7）：只有你能调高调低（管理档令牌也行，USER_ONLY_COMMANDS）；Dot 只能在建单时设。
  "work_order.set_budget"(d, cmd) {
    const p = cmd.body.payload;
    const wo = must(d, "workOrders", p.workOrderId, "任务单");
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    const costUsd = p.costUsd ?? null;
    // 改了预算：提醒重新算（调高后到 80% 还会再提醒一次），调度重跑，排着的接着走。
    const next = d.update("workOrders", wo.id, { budget: { costUsd, warned: false, reached: false } });
    checkWorkOrderBudget(d, next);
    d.result = { workOrderId: wo.id, budgetUsd: costUsd };
  },
};
