// SPDX-License-Identifier: GPL-3.0-or-later
import type { PlatformQuota, QuotaWindow, WatchRule } from "@opendots/contracts";
import { localParts, localToUtc, nextOccurrence } from "@opendots/core";

export type WatchStatus = "active" | "paused" | "revoked" | "expired";
export type WatchGap = { from: number; to: number; reason: string };
export type WatchState = {
  revision: number;
  ruleKey: string;
  suspended: boolean;
  lastCheckAt: number | null;
  nextCheckAt: number | null;
  gap: WatchGap | null;
  explanation: string;
  eventWatermark: number | null;
  quotaCondition: "unknown" | "low" | "recovered";
  lastSampleAt: number | null;
  lastNoticeKey: string | null;
  transition: number;
  lastLocalSlot: string | null;
  lastScheduledAt: number | null;
};

export type WatchObservation =
  | { kind: "quota"; sourceId: string; at: number | null; status: PlatformQuota["status"];
      windows: readonly QuotaWindow[]; gap?: WatchGap | null }
  | { kind: "event"; watermark: number; complete: boolean;
      events: readonly { sequence: number; at: number; projectId: string | null;
        filter: "issues" | "changes"; text: string; origin?: "source" | "watch" | "rebuild" }[];
      gap?: WatchGap | null }
  | { kind: "summary"; text: string; complete: boolean; gap?: WatchGap | null };

export type WatchEvaluationInput = {
  id: string;
  revision: number;
  createdAt: number;
  timeZone: string;
  expiresAt: number;
  status: WatchStatus;
  rule: WatchRule;
  /** Preserve this JSON across restart, editing, pausing and resuming. */
  state: WatchState | null;
  now: number;
  authorized: boolean;
  /** A passive local read only. The caller must recheck permission before reading and committing. */
  observe: () => WatchObservation;
};
export type WatchEvaluation = {
  status: WatchStatus;
  state: WatchState;
  notice?: { id: string; text: string; at: number };
};

const MINUTE = 60_000;
const MAX_SAMPLE_AGE = 20 * MINUTE;
const LATE_GRACE = 2 * MINUTE;
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 600);
const pad = (n: number) => String(n).padStart(2, "0");
const dayOf = (at: number, zone: string) => {
  const p = localParts(at, zone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
};

function ruleKey(rule: WatchRule, timeZone: string): string {
  switch (rule.kind) {
    case "quota": return JSON.stringify([rule.kind, rule.sourceId, rule.window, rule.unit, rule.threshold]);
    case "daily": return JSON.stringify([rule.kind, rule.hour, rule.minute, timeZone]);
    case "event": return JSON.stringify([rule.kind, rule.projectId, rule.filter]);
    case "once": return JSON.stringify([rule.kind, rule.at]);
  }
}

function initial(input: WatchEvaluationInput, key: string): WatchState {
  return { revision: input.revision, ruleKey: key, suspended: false, lastCheckAt: null, nextCheckAt: null,
    gap: null, explanation: "尚未检查。", eventWatermark: null, quotaCondition: "unknown", lastSampleAt: null,
    lastNoticeKey: null, transition: 0, lastLocalSlot: null, lastScheduledAt: null };
}

function recordGap(state: WatchState, gap: WatchGap): void {
  if (!Number.isFinite(gap.from) || !Number.isFinite(gap.to) || gap.to < gap.from) return;
  state.gap = { from: Math.min(state.gap?.from ?? gap.from, gap.from),
    to: Math.max(state.gap?.to ?? gap.to, gap.to), reason: plain(gap.reason) || "部分时间没有完整检查依据。" };
}

/** Undefined retains a known historical gap. Only an explicit null clears one. */
function sourceGap(state: WatchState, observation: WatchObservation): void {
  if (observation.gap === null) state.gap = null;
  else if (observation.gap) recordGap(state, observation.gap);
}

function readObservation(input: WatchEvaluationInput): WatchObservation {
  try { return input.observe(); }
  catch { return { kind: "summary", text: "本次本地来源暂不可读取，等待核实。", complete: false }; }
}

function gapSuffix(state: WatchState): string {
  return state.gap ? ` 时间缺口：${state.gap.reason}` : "";
}

function notice(input: WatchEvaluationInput, state: WatchState, key: string, text: string): WatchEvaluation {
  state.lastNoticeKey = key;
  // The caller atomically persists this state and inserts the same unique notice id.
  return { status: "active", state,
    notice: { id: `watch:${encodeURIComponent(input.id)}:${input.revision}:${encodeURIComponent(key)}`,
      text: `${plain(text)}${gapSuffix(state)}`, at: input.now } };
}

function nextDaily(input: WatchEvaluationInput): number | null {
  const rule = input.rule;
  if (rule.kind !== "daily") return null;
  return nextOccurrence({ kind: "daily", times: [`${pad(rule.hour)}:${pad(rule.minute)}`] }, input.timeZone, input.now);
}

/** Coalesce an overdue daily plan to its latest still-relevant local occurrence. */
function latestDaily(input: WatchEvaluationInput): number | null {
  const rule = input.rule;
  if (rule.kind !== "daily") return null;
  const p = localParts(input.now, input.timeZone);
  let latest: number | null = null;
  for (let offset = -2; offset <= 0; offset++) {
    const date = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
    const at = localToUtc(input.timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), rule.hour, rule.minute);
    if (at <= input.now && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

function evaluateQuota(input: WatchEvaluationInput, state: WatchState): WatchEvaluation {
  const rule = input.rule;
  if (rule.kind !== "quota") return { status: "active", state };
  const observed = readObservation(input);
  sourceGap(state, observed);
  state.lastCheckAt = input.now;
  state.nextCheckAt = Math.min(input.now + MINUTE, input.expiresAt);
  const unknown = (reason: string): WatchEvaluation => {
    recordGap(state, { from: state.lastSampleAt ?? input.createdAt, to: input.now, reason });
    state.explanation = `${reason} 低位提醒状态保持，等待新的有效读数。`;
    return { status: "active", state };
  };
  if (observed.kind !== "quota") return unknown("本地额度快照暂不可读取。");
  if (observed.sourceId !== rule.sourceId)
    return unknown("当前额度来源不匹配，未根据其他账户判断。");
  if (observed.status !== "ok" || observed.at === null || !Number.isFinite(observed.at) || observed.at > input.now
      || input.now - observed.at >= MAX_SAMPLE_AGE)
    return unknown("额度样本未知或已过期，未推断额度恢复。");
  const windows = observed.windows.filter(w => w.label === rule.window && w.unit === rule.unit);
  if (windows.length !== 1) return unknown("额度窗口缺失或不唯一，未合并不同窗口。");
  const window = windows[0]!;
  if (window.resetsAt !== null && (!Number.isFinite(Date.parse(window.resetsAt)) || Date.parse(window.resetsAt) <= input.now))
    return unknown("额度窗口已到重置时间，等待重置后的新样本。");
  if (!window.unlimited && (window.remaining === null || !Number.isFinite(window.remaining)))
    return unknown("额度窗口没有有效剩余值。");
  if (state.lastSampleAt !== null && observed.at <= state.lastSampleAt) {
    state.explanation = "读数没有更新，未据此重新触发或推断恢复。";
    return { status: "active", state };
  }
  state.lastSampleAt = observed.at;
  const low = !window.unlimited && window.remaining! < rule.threshold;
  if (!low) {
    state.quotaCondition = "recovered";
    state.explanation = "新的有效读数已恢复到阈值以上；下次再次低于阈值时可提醒。";
    return { status: "active", state };
  }
  if (state.quotaCondition === "low") {
    state.explanation = "额度持续低于阈值，本轮不重复提醒。";
    return { status: "active", state };
  }
  state.quotaCondition = "low";
  state.transition++;
  state.explanation = "有效额度读数低于阈值，已生成一次提醒。";
  return notice(input, state, `quota:${state.transition}`,
    `额度关注：${plain(rule.window)} 剩余 ${window.remaining} ${rule.unit}，低于 ${rule.threshold} ${rule.unit}。仅依据本地已有快照。`);
}

function evaluateEvents(input: WatchEvaluationInput, state: WatchState, baseline: boolean): WatchEvaluation {
  const rule = input.rule;
  if (rule.kind !== "event") return { status: "active", state };
  const observed = readObservation(input);
  sourceGap(state, observed);
  const previousCheck = state.lastCheckAt;
  state.lastCheckAt = input.now;
  state.nextCheckAt = Math.min(input.now + MINUTE, input.expiresAt);
  if (observed.kind !== "event" || !Number.isSafeInteger(observed.watermark) || observed.watermark < 0) {
    recordGap(state, { from: previousCheck ?? input.createdAt, to: input.now, reason: "无法取得可靠的本地事件水位。" });
    state.explanation = "事件来源不可核实，未声称期间没有变化。";
    return { status: "active", state };
  }
  if (!observed.complete) recordGap(state, { from: previousCheck ?? input.createdAt, to: input.now,
    reason: "本地事件范围不完整，部分变化可能没有检查到。" });
  if (baseline || state.eventWatermark === null) {
    state.eventWatermark = observed.watermark;
    state.explanation = `从当前事件水位 ${observed.watermark} 开始关注，之前的变化不补发。${gapSuffix(state)}`;
    return { status: "active", state };
  }
  if (observed.watermark < state.eventWatermark) {
    recordGap(state, { from: previousCheck ?? input.createdAt, to: input.now, reason: "事件水位倒退，旧快照不作为重放依据。" });
    state.explanation = "事件水位倒退，等待核实。";
    return { status: "active", state };
  }
  const seen = new Set<number>();
  const changed = observed.events.filter(event => {
    if (!Number.isSafeInteger(event.sequence) || event.sequence <= state.eventWatermark! || event.sequence > observed.watermark
        || seen.has(event.sequence) || !Number.isFinite(event.at) || event.at < input.createdAt || event.at > input.now
        || (event.origin && event.origin !== "source") || event.filter !== rule.filter
        || (rule.projectId !== null && event.projectId !== rule.projectId)) return false;
    seen.add(event.sequence);
    return true;
  }).sort((a, b) => a.sequence - b.sequence);
  state.eventWatermark = observed.watermark;
  if (!changed.length) {
    state.explanation = observed.complete ? `已检查至事件水位 ${observed.watermark}，没有新的匹配变化。${gapSuffix(state)}`
      : `已检查至事件水位 ${observed.watermark}，存在时间缺口，不能确认没有遗漏。`;
    return { status: "active", state };
  }
  const latest = changed.at(-1)!;
  state.explanation = `已合并 ${changed.length} 项本地变化，提醒至事件 ${latest.sequence}。`;
  return notice(input, state, `event:${latest.sequence}`,
    `持续关注：${changed.length > 1 ? `合并 ${changed.length} 项变化；最近一项：` : ""}${plain(latest.text) || "本地来源记录了新的变化。"}`);
}

function evaluateScheduled(input: WatchEvaluationInput, state: WatchState, reset: boolean): WatchEvaluation {
  const rule = input.rule;
  if (rule.kind !== "daily" && rule.kind !== "once") return { status: "active", state };
  if (reset) {
    state.lastCheckAt = input.now;
    state.nextCheckAt = rule.kind === "daily" ? nextDaily(input) : rule.at;
    if (rule.kind === "daily") {
      state.explanation = "定时关注从下一个本地计划时点开始，不补发创建或暂停之前的摘要。";
      return { status: "active", state };
    }
    if (rule.at < input.createdAt || (input.state?.suspended && rule.at <= input.now)) {
      state.nextCheckAt = null;
      state.explanation = "一次性时点已经错过，未在恢复时补发。";
      return { status: "expired", state };
    }
  }
  if (state.nextCheckAt === null || state.nextCheckAt > input.now) {
    state.explanation = state.nextCheckAt === null ? "没有后续计划时点。" : "尚未到下次本地计划时点。";
    return { status: "active", state };
  }
  const expected = state.nextCheckAt;
  const due = rule.kind === "daily" ? latestDaily(input) : rule.at;
  if (due === null || due < expected || due < input.createdAt) {
    state.nextCheckAt = rule.kind === "daily" ? nextDaily(input) : null;
    state.explanation = "旧计划时点已失效，重新计算后续时点。";
    return { status: "active", state };
  }
  const slot = dayOf(due, input.timeZone);
  // Editing the clock time or zone and resuming do not erase the day already delivered.
  const alreadyDaily = rule.kind === "daily" && (state.lastScheduledAt !== null
    ? dayOf(state.lastScheduledAt, input.timeZone) === slot : state.lastLocalSlot === slot);
  const key = `${rule.kind}:${due}`;
  if (alreadyDaily || state.lastNoticeKey === key) {
    state.nextCheckAt = rule.kind === "daily" ? nextDaily(input) : null;
    state.explanation = "同一本地日期或一次性时点已提醒，不重复读取或通知。";
    return { status: rule.kind === "once" ? "expired" : "active", state };
  }
  const observed = readObservation(input);
  sourceGap(state, observed);
  state.lastCheckAt = input.now;
  state.nextCheckAt = rule.kind === "daily" ? nextDaily(input) : null;
  if (input.now - expected > LATE_GRACE) recordGap(state, { from: expected, to: input.now,
    reason: "主控离线或未按时检查，积压已合并为最近一次检查，期间变化无法完整确认。" });
  if (observed.kind !== "summary" || !observed.complete) recordGap(state, { from: expected, to: input.now,
    reason: "本次本地汇总不完整，不能确认期间没有遗漏。" });
  state.lastScheduledAt = due;
  if (rule.kind === "daily") state.lastLocalSlot = slot;
  const actual = localParts(due, input.timeZone);
  const adjusted = rule.kind === "daily" && (actual.hour !== rule.hour || actual.minute !== rule.minute)
    ? ` 原计划 ${pad(rule.hour)}:${pad(rule.minute)} 因时区跳时顺延至 ${pad(actual.hour)}:${pad(actual.minute)}。` : "";
  state.explanation = `已按 ${slot} ${pad(actual.hour)}:${pad(actual.minute)}（${input.timeZone}）生成本地提醒。${adjusted}`;
  const result = notice(input, state, key,
    `${rule.kind === "daily" ? "每日关注" : "定时关注"}：${observed.kind === "summary" ? plain(observed.text) || "本次没有可展示的本地摘要。" : "无法取得本次本地摘要。"}${adjusted}`);
  if (rule.kind === "once") result.status = "expired";
  return result;
}

/**
 * Deterministic, notification-only state machine. It never dispatches a Dot, a
 * model, a command or an upstream quota refresh. Persist state + notice together;
 * use revision/status/authorization checks in that same commit transaction.
 */
export function evaluate(input: WatchEvaluationInput): WatchEvaluation {
  const key = ruleKey(input.rule, input.timeZone);
  const state = input.state ? { ...input.state, gap: input.state.gap ? { ...input.state.gap } : null } : initial(input, key);
  if (input.state && input.revision < input.state.revision) {
    state.explanation = "订阅版本已经更新，旧检查已跳过。";
    return { status: input.status, state };
  }
  const changed = state.ruleKey !== key;
  const resumed = state.suspended;
  state.revision = input.revision;
  state.ruleKey = key;
  if (changed && input.rule.kind === "quota") {
    state.quotaCondition = "unknown";
    state.lastSampleAt = null;
  }
  if (input.status === "revoked" || !input.authorized) {
    state.suspended = true;
    state.nextCheckAt = null;
    state.explanation = "关注授权已失效，不再读取来源或发送提醒。";
    return { status: "revoked", state };
  }
  if (input.status === "expired" || !Number.isFinite(input.now) || !Number.isFinite(input.expiresAt) || input.now >= input.expiresAt) {
    state.nextCheckAt = null;
    state.explanation = "关注已到期，不再读取来源或发送提醒。";
    return { status: "expired", state };
  }
  if (input.status === "paused") {
    state.suspended = true;
    state.nextCheckAt = null;
    state.explanation = "关注已暂停，不再读取来源或发送提醒；恢复后不补发暂停期间的计划。";
    return { status: "paused", state };
  }
  state.suspended = false;
  const invalidRule = !Number.isFinite(input.createdAt)
    || (input.rule.kind === "quota" && !Number.isFinite(input.rule.threshold))
    || (input.rule.kind === "once" && !Number.isFinite(input.rule.at))
    || (input.rule.kind === "daily" && (!Number.isInteger(input.rule.hour) || input.rule.hour < 0 || input.rule.hour > 23
      || !Number.isInteger(input.rule.minute) || input.rule.minute < 0 || input.rule.minute > 59));
  let invalidZone = false;
  if (input.rule.kind === "daily" || input.rule.kind === "once") {
    try { localParts(input.now, input.timeZone); } catch { invalidZone = true; }
  }
  if (invalidRule || invalidZone) {
    state.nextCheckAt = null;
    state.explanation = "关注条件或时区无效，请修改后继续；未读取来源。";
    return { status: "active", state };
  }
  if (input.now < input.createdAt) {
    state.nextCheckAt = input.createdAt;
    state.explanation = "尚未到关注生效时间。";
    return { status: "active", state };
  }
  if (input.rule.kind === "quota") return evaluateQuota(input, state);
  if (input.rule.kind === "event") return evaluateEvents(input, state, changed || resumed || input.state === null);
  return evaluateScheduled(input, state, changed || resumed || input.state === null);
}
