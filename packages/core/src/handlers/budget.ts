// SPDX-License-Identifier: GPL-3.0-or-later
// 花费上限的暂停、放行、自动恢复和任务单预算（m5-spec 6.4～6.7）。C 块的文件；骨架只留入口。
// dot.ts（A 块）里的 dot.pause、dot.resume、dot.create、dot.update 转调这里，A 不碰这几个函数的内容，C 不碰 dot.ts（m5-spec 第 14 节"文件冲突"）。
import type { CommandOf, Dot, DotBudget, DotBudgetPatch } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { notImplemented } from "./helpers.ts";

type H = Pick<HandlerMap, "work_order.set_budget">;

type PausePayload = CommandOf<"dot.pause">["payload"];
type ResumePayload = CommandOf<"dot.resume">["payload"];
type WatchdogPayload = CommandOf<"watchdog.fire">["payload"];

/** 新 Dot 的上限：都按全局（m5-spec 6.4）。 */
export const DEFAULT_DOT_BUDGET: DotBudget = { daily: { kind: "inherit" }, monthly: { kind: "inherit" } };

/** 这次暂停归花费上限管（m5-spec 6.5）：新原因 monthly_cost、total_cost，或者带了周期。dot.ts 据此转调 budgetOnPause。 */
export function isBudgetPause(p: PausePayload): boolean {
  return p.reason === "monthly_cost" || p.reason === "total_cost" || (p.period ?? null) !== null;
}

/**
 * 花费上限的暂停（m5-spec 6.5）：整条 dot.pause 由这里处理（isBudgetPause 为真时 dot.ts 直接转调，不再往下走）。
 * 改成 paused、记下 pausedPeriod、budget_reached 通知（固定编号）、打断有计量的 Agent。
 * 骨架里走不到：capStatus 的骨架不给周期，里程碑 4 的日花费保护照旧走 dot.ts 原来的路。
 */
export function budgetOnPause(_d: Draft, _dot: Dot, _p: PausePayload): void {
  notImplemented("花费上限的暂停（C 块，core/src/handlers/budget.ts 的 budgetOnPause）");
}

/** 这次恢复归花费上限管（m5-spec 6.6）：带了 overCap（放行），或者 Dot 是因花费上限暂停的（pausedPeriod 有值）。 */
export function isBudgetResume(dot: Dot, p: ResumePayload): boolean {
  return p.overCap !== undefined || dot.pausedPeriod !== null;
}

/** 花费上限的放行和恢复（m5-spec 6.6）：整条 dot.resume 由这里处理。记下 capOverride、清掉 pausedPeriod、恢复成 idle、唤醒。 */
export function budgetOnResume(_d: Draft, _dot: Dot, _p: ResumePayload): void {
  notImplemented("花费上限的放行（C 块，core/src/handlers/budget.ts 的 budgetOnResume）");
}

/** dot.create、dot.update 的 budget 字段（m5-spec 6.4）：核对并返回新的上限。只有你能改，Dot 不能改。 */
export function validateBudgetPatch(_d: Draft, _current: DotBudget, _patch: DotBudgetPatch): DotBudget {
  return notImplemented("Dot 的花费上限（C 块，core/src/handlers/budget.ts 的 validateBudgetPatch）");
}

/** 看门狗的 budget_period（m5-spec 6.6）：周期翻过，自动恢复、清掉过期的放行。watchdog.ts 转调。 */
export function budgetPeriodFired(_d: Draft, _p: WatchdogPayload): void {
  notImplemented("budget_period（C 块，core/src/handlers/budget.ts）");
}

export const budgetHandlers: H = {
  // 任务单预算（m5-spec 6.7）：只有你能调高（管理档令牌也行）。
  "work_order.set_budget"() {
    notImplemented("work_order.set_budget（C 块）");
  },
};
