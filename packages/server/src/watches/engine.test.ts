// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import type { WatchRule } from "@opendots/contracts";
import { evaluate, type WatchEvaluationInput, type WatchObservation, type WatchState } from "./engine.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const quotaRule: WatchRule = { kind: "quota", sourceId: "account:synthetic:g1", window: "5h", unit: "percent", threshold: 20 };
function quota(remaining: number | null, at = T0): Extract<WatchObservation, { kind: "quota" }> {
  return { kind: "quota", sourceId: "account:synthetic:g1", status: "ok", at,
    windows: [{ label: "5h", remaining, unit: "percent", resetsAt: null }] };
}
function input(patch: Partial<WatchEvaluationInput> = {}): WatchEvaluationInput {
  return { id: "watch-synthetic", revision: 1, createdAt: T0, timeZone: "Asia/Shanghai", expiresAt: T0 + 40 * DAY,
    status: "active", rule: quotaRule, state: null, now: T0, authorized: true, observe: () => quota(10), ...patch };
}
function events(watermark: number, entries: { sequence: number; text: string; projectId?: string; origin?: "source" | "watch" | "rebuild" }[] = [],
    complete = true): Extract<WatchObservation, { kind: "event" }> {
  return { kind: "event", watermark, complete, events: entries.map(e => ({ at: T0, projectId: "p1", filter: "changes" as const, ...e })) };
}
const eventRule: WatchRule = { kind: "event", projectId: "p1", filter: "changes" };
const dailyRule: WatchRule = { kind: "daily", hour: 9, minute: 0 };
const summary = (): WatchObservation => ({ kind: "summary", text: "本地项目有两项待核实；未调用上游。", complete: true });
const restart = (state: WatchState) => JSON.parse(JSON.stringify(state)) as WatchState;

describe("S5 notification-only watch engine: authorization and persisted state", () => {
  it.each(["paused", "revoked", "expired"] as const)("%s never observes or notifies", status => {
    const observe = vi.fn(() => quota(1));
    const result = evaluate(input({ status, observe }));
    expect(result.status).toBe(status);
    expect(result.notice).toBeUndefined();
    expect(result.state.nextCheckAt).toBeNull();
    expect(observe).not.toHaveBeenCalled();
  });

  it("checks authorization and exact expiry before any local read", () => {
    const observe = vi.fn(() => quota(1));
    expect(evaluate(input({ authorized: false, observe })).status).toBe("revoked");
    expect(evaluate(input({ expiresAt: T0, observe })).status).toBe("expired");
    expect(evaluate(input({ expiresAt: Number.NaN, observe })).status).toBe("expired");
    expect(observe).not.toHaveBeenCalled();
  });

  it("does not mutate input state, observation or known gap", () => {
    const before = evaluate(input()).state;
    before.gap = { from: T0 - MIN, to: T0, reason: "合成缺口" };
    const saved = restart(before);
    const observed = quota(80, T0 + MIN);
    const snapshot = structuredClone(observed);
    const result = evaluate(input({ state: before, now: T0 + MIN, observe: () => observed }));
    expect(before).toEqual(saved);
    expect(observed).toEqual(snapshot);
    expect(result.state).not.toBe(before);
    expect(result.state.gap).not.toBe(before.gap);
  });

  it("rejects an older revision without a read or duplicate proposal", () => {
    const state = evaluate(input({ revision: 3 })).state;
    const observe = vi.fn(() => quota(1, T0 + MIN));
    const result = evaluate(input({ state, revision: 2, now: T0 + MIN, observe }));
    expect(result.state.revision).toBe(3);
    expect(result.notice).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
  });

  it("turns a failed local read into an explicit gap without exposing its error", () => {
    const result = evaluate(input({ observe: () => { throw new Error("synthetic private diagnostic"); } }));
    expect(result.notice).toBeUndefined();
    expect(result.state.gap).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain("private diagnostic");
    expect(result.state.lastCheckAt).toBe(T0);
  });
});

describe("S5 A37 quota threshold crossings", () => {
  it("reminds once while low, persists across restart, and rearms only after fresh recovery", () => {
    const first = evaluate(input());
    expect(first.notice?.text).toContain("低于 20 percent");
    const repeated = evaluate(input({ state: restart(first.state), now: T0 + MIN, observe: () => quota(8, T0 + MIN) }));
    expect(repeated.notice).toBeUndefined();
    const recovered = evaluate(input({ state: repeated.state, now: T0 + 2 * MIN, observe: () => quota(20, T0 + 2 * MIN) }));
    expect(recovered.notice).toBeUndefined();
    expect(recovered.state.quotaCondition).toBe("recovered");
    const again = evaluate(input({ state: recovered.state, now: T0 + 3 * MIN, observe: () => quota(19, T0 + 3 * MIN) }));
    expect(again.notice).toBeDefined();
    expect(again.notice!.id).not.toBe(first.notice!.id);
    expect(again.state.transition).toBe(2);
  });

  it.each([
    ["stale status", (now: number) => ({ ...quota(80, now), status: "stale" as const })],
    ["20-minute-old sample", (now: number) => quota(80, now - 20 * MIN)],
    ["future sample", (now: number) => quota(80, now + 1)],
    ["unknown remaining", (now: number) => quota(null, now)],
    ["wrong account", (now: number) => ({ ...quota(80, now), sourceId: "account:other:g2" })],
    ["wrong unit", (now: number) => ({ ...quota(80, now), windows: [{ ...quota(80).windows[0]!, unit: "USD" as const }] })],
    ["ambiguous window", (now: number) => ({ ...quota(80, now), windows: [...quota(80).windows, ...quota(80).windows] })],
    ["reset already due", (now: number) => ({ ...quota(80, now), windows: [{ ...quota(80).windows[0]!, resetsAt: new Date(now).toISOString() }] })],
  ] as const)("%s does not alert or clear the low latch", (_label, observation) => {
    const first = evaluate(input());
    const now = T0 + 21 * MIN;
    const unknown = evaluate(input({ state: first.state, now, observe: () => observation(now) }));
    expect(unknown.notice).toBeUndefined();
    expect(unknown.state.quotaCondition).toBe("low");
    expect(unknown.state.gap).not.toBeNull();
    const lowAgain = evaluate(input({ state: unknown.state, now: now + MIN, observe: () => quota(5, now + MIN) }));
    expect(lowAgain.notice).toBeUndefined();
  });

  it("an unchanged or older timestamp cannot manufacture a recovery", () => {
    const first = evaluate(input());
    const same = evaluate(input({ state: first.state, now: T0 + MIN, observe: () => quota(80, T0) }));
    const older = evaluate(input({ state: same.state, now: T0 + 2 * MIN, observe: () => quota(80, T0 - 1) }));
    expect(older.state.quotaCondition).toBe("low");
    expect(older.state.lastSampleAt).toBe(T0);
    expect(evaluate(input({ state: older.state, now: T0 + 3 * MIN, observe: () => quota(5, T0 + 3 * MIN) })).notice).toBeUndefined();
  });

  it("a revision and pause/resume retain the same threshold latch", () => {
    const first = evaluate(input());
    const paused = evaluate(input({ state: first.state, status: "paused", revision: 2, now: T0 + MIN }));
    const resumed = evaluate(input({ state: restart(paused.state), revision: 3, now: T0 + 2 * MIN,
      observe: () => quota(5, T0 + 2 * MIN) }));
    expect(resumed.notice).toBeUndefined();
    expect(resumed.state.quotaCondition).toBe("low");
    expect(resumed.state.transition).toBe(1);
  });

  it("an approved change of the quota condition starts that new condition, including while paused", () => {
    const first = evaluate(input());
    const rule: WatchRule = { ...quotaRule, kind: "quota", threshold: 15 };
    const paused = evaluate(input({ state: first.state, status: "paused", revision: 2, rule }));
    const resumed = evaluate(input({ state: paused.state, revision: 2, rule, now: T0 + MIN,
      observe: () => quota(5, T0 + MIN) }));
    expect(resumed.notice).toBeDefined();
    expect(resumed.state.transition).toBe(2);
  });

  it("a fresh explicitly unlimited window can rearm the threshold", () => {
    const first = evaluate(input());
    const unlimited = { ...quota(null, T0 + MIN), windows: [{ ...quota(null).windows[0]!, unlimited: true }] };
    const recovered = evaluate(input({ state: first.state, now: T0 + MIN, observe: () => unlimited }));
    expect(recovered.state.quotaCondition).toBe("recovered");
    expect(evaluate(input({ state: recovered.state, now: T0 + 2 * MIN, observe: () => quota(1, T0 + 2 * MIN) })).notice).toBeDefined();
  });
});

describe("S5 A38 local event consumption and backlog", () => {
  it("initializes at the latest watermark without replaying historical changes", () => {
    const result = evaluate(input({ rule: eventRule, observe: () => events(100, [{ sequence: 99, text: "旧变化" }]) }));
    expect(result.notice).toBeUndefined();
    expect(result.state.eventWatermark).toBe(100);
  });

  it("coalesces current backlog and consumes each source sequence at most once across restart and revision", () => {
    const baseline = evaluate(input({ rule: eventRule, observe: () => events(100) })).state;
    const observation = events(104, [{ sequence: 101, text: "第一项" }, { sequence: 103, text: "最新项" },
      { sequence: 103, text: "重复投递" }, { sequence: 104, text: "其他项目", projectId: "p2" }]);
    const first = evaluate(input({ rule: eventRule, state: baseline, now: T0 + MIN, observe: () => observation }));
    expect(first.notice?.text).toContain("合并 2 项变化");
    expect(first.notice?.text).toContain("最新项");
    expect(first.notice?.text).not.toContain("其他项目");
    expect(first.state.eventWatermark).toBe(104);
    const repeated = evaluate(input({ rule: eventRule, revision: 2, state: restart(first.state), now: T0 + 2 * MIN,
      observe: () => observation }));
    expect(repeated.notice).toBeUndefined();
  });

  it("filters its own notifications and reconstruction records to prevent loops", () => {
    const baseline = evaluate(input({ rule: eventRule, observe: () => events(10) })).state;
    const result = evaluate(input({ rule: eventRule, state: baseline, now: T0 + MIN,
      observe: () => events(12, [{ sequence: 11, text: "自身通知", origin: "watch" }, { sequence: 12, text: "重建", origin: "rebuild" }]) }));
    expect(result.notice).toBeUndefined();
    expect(result.state.eventWatermark).toBe(12);
  });

  it("keeps an incomplete range visible even after a later complete current snapshot", () => {
    const baseline = evaluate(input({ rule: eventRule, observe: () => events(10) })).state;
    const partial = evaluate(input({ rule: eventRule, state: baseline, now: T0 + DAY,
      observe: () => events(30, [{ sequence: 29, text: "最近可见变化" }], false) }));
    expect(partial.notice?.text).toContain("时间缺口");
    expect(partial.state.gap).not.toBeNull();
    const current = evaluate(input({ rule: eventRule, state: restart(partial.state), now: T0 + DAY + MIN,
      observe: () => events(31) }));
    expect(current.notice).toBeUndefined();
    expect(current.state.gap).toEqual(partial.state.gap);
    expect(current.state.explanation).toContain("时间缺口");
    const repaired = evaluate(input({ rule: eventRule, state: current.state, now: T0 + DAY + 2 * MIN,
      observe: () => ({ ...events(31), gap: null }) }));
    expect(repaired.state.gap).toBeNull();
  });

  it("does not lower the watermark or replay from an older snapshot", () => {
    const baseline = evaluate(input({ rule: eventRule, observe: () => events(50) })).state;
    const result = evaluate(input({ rule: eventRule, state: baseline, now: T0 + MIN, observe: () => events(20) }));
    expect(result.state.eventWatermark).toBe(50);
    expect(result.state.gap?.reason).toContain("倒退");
    expect(result.notice).toBeUndefined();
  });

  it("resumes at the current event watermark without sending the intentionally paused backlog", () => {
    const baseline = evaluate(input({ rule: eventRule, observe: () => events(10) })).state;
    const paused = evaluate(input({ rule: eventRule, state: baseline, status: "paused" })).state;
    const result = evaluate(input({ rule: eventRule, state: restart(paused), now: T0 + DAY,
      observe: () => events(50, [{ sequence: 49, text: "暂停期间变化" }]) }));
    expect(result.notice).toBeUndefined();
    expect(result.state.eventWatermark).toBe(50);
  });
});

describe("S5 A38 local daily plans, DST and once", () => {
  it("starts a newly created daily plan in the future without reading a summary", () => {
    const observe = vi.fn(summary);
    const result = evaluate(input({ rule: dailyRule, observe }));
    expect(result.notice).toBeUndefined();
    expect(result.state.nextCheckAt).toBe(T0 + 60 * MIN);
    expect(observe).not.toHaveBeenCalled();
  });

  it("executes one local slot, preserves it across restart and revision, and allows the next date", () => {
    const state = evaluate(input({ rule: dailyRule })).state;
    const observe = vi.fn(summary);
    const first = evaluate(input({ rule: dailyRule, state, now: T0 + 60 * MIN, observe }));
    expect(first.notice?.text).toContain("本地项目有两项待核实");
    const repeated = evaluate(input({ rule: dailyRule, state: restart(first.state), revision: 2, now: T0 + 61 * MIN, observe }));
    expect(repeated.notice).toBeUndefined();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(evaluate(input({ rule: dailyRule, state: repeated.state, revision: 2, now: T0 + DAY + 60 * MIN, observe })).notice).toBeDefined();
  });

  it("coalesces several offline days to one current summary and retains the gap", () => {
    const state = evaluate(input({ rule: dailyRule })).state;
    const observe = vi.fn(summary);
    const result = evaluate(input({ rule: dailyRule, state: restart(state), now: T0 + 5 * DAY + 120 * MIN, observe }));
    expect(result.notice?.text).toContain("积压已合并");
    expect(result.state.lastScheduledAt).toBe(T0 + 5 * DAY + 60 * MIN);
    expect(result.state.nextCheckAt).toBe(T0 + 6 * DAY + 60 * MIN);
    expect(result.state.gap?.from).toBe(T0 + 60 * MIN);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("does not reset the day's delivery when the hour is edited or a paused watch resumes", () => {
    const firstState = evaluate(input({ rule: dailyRule })).state;
    const first = evaluate(input({ rule: dailyRule, state: firstState, now: T0 + 60 * MIN, observe: summary }));
    const changedRule: WatchRule = { kind: "daily", hour: 11, minute: 0 };
    const changed = evaluate(input({ rule: changedRule, state: first.state, revision: 2, now: T0 + 90 * MIN }));
    const observe = vi.fn(summary);
    const sameDay = evaluate(input({ rule: changedRule, state: changed.state, revision: 2, now: T0 + 180 * MIN, observe }));
    expect(sameDay.notice).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
    const paused = evaluate(input({ rule: changedRule, state: sameDay.state, status: "paused", revision: 3, now: T0 + 200 * MIN }));
    const resumed = evaluate(input({ rule: changedRule, state: restart(paused.state), revision: 4, now: T0 + DAY + 200 * MIN, observe }));
    expect(resumed.notice).toBeUndefined();
    expect(resumed.state.nextCheckAt).toBe(T0 + 2 * DAY + 180 * MIN);
    expect(observe).not.toHaveBeenCalled();
  });

  it("moving to another timezone keeps a reminder already delivered on that local date", () => {
    const state = evaluate(input({ rule: dailyRule })).state;
    const first = evaluate(input({ rule: dailyRule, state, now: T0 + 60 * MIN, observe: summary }));
    const zone = "UTC";
    const edited = evaluate(input({ rule: dailyRule, state: first.state, timeZone: zone, revision: 2, now: T0 + 120 * MIN }));
    const observe = vi.fn(summary);
    const repeated = evaluate(input({ rule: dailyRule, state: edited.state, timeZone: zone, revision: 2, now: T0 + 9 * 60 * MIN, observe }));
    expect(repeated.notice).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
  });

  it("does not suppress the next new-zone date merely because the old zone used that date label", () => {
    const createdAt = Date.parse("2026-01-01T14:00:00Z");
    const rule: WatchRule = { kind: "daily", hour: 0, minute: 0 };
    const patch = { rule, createdAt, timeZone: "Asia/Tokyo", expiresAt: createdAt + 5 * DAY };
    const initial = evaluate(input({ ...patch, now: createdAt }));
    const fired = evaluate(input({ ...patch, state: initial.state, now: Date.parse("2026-01-01T15:00:00Z"), observe: summary }));
    expect(fired.state.lastLocalSlot).toBe("2026-01-02");
    const edited = evaluate(input({ ...patch, timeZone: "America/New_York", revision: 2, state: fired.state,
      now: Date.parse("2026-01-01T16:00:00Z") }));
    const nextDate = evaluate(input({ ...patch, timeZone: "America/New_York", revision: 2, state: edited.state,
      now: Date.parse("2026-01-02T05:00:00Z"), observe: summary }));
    expect(nextDate.notice).toBeDefined();
  });

  it("an invalid timezone does not fall back to the machine's zone or read a source", () => {
    const observe = vi.fn(summary);
    const result = evaluate(input({ rule: dailyRule, timeZone: "Invalid/Synthetic", observe }));
    expect(result.notice).toBeUndefined();
    expect(result.state.explanation).toContain("时区无效");
    expect(observe).not.toHaveBeenCalled();
  });

  it("DST fall-back fires only the earlier instance of the repeated local time", () => {
    const createdAt = Date.parse("2026-11-01T04:00:00Z");
    const rule: WatchRule = { kind: "daily", hour: 1, minute: 30 };
    const patch = { rule, timeZone: "America/New_York", createdAt, expiresAt: createdAt + 5 * DAY };
    const initial = evaluate(input({ ...patch, now: createdAt }));
    expect(initial.state.nextCheckAt).toBe(Date.parse("2026-11-01T05:30:00Z"));
    const observe = vi.fn(summary);
    const first = evaluate(input({ ...patch, state: initial.state, now: Date.parse("2026-11-01T05:30:00Z"), observe }));
    const repeated = evaluate(input({ ...patch, state: restart(first.state), now: Date.parse("2026-11-01T06:30:00Z"), observe }));
    expect(first.notice).toBeDefined();
    expect(repeated.notice).toBeUndefined();
    expect(repeated.state.nextCheckAt).toBe(Date.parse("2026-11-02T06:30:00Z"));
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("DST spring-forward moves a nonexistent local slot forward and explains the adjustment", () => {
    const createdAt = Date.parse("2026-03-08T05:00:00Z");
    const rule: WatchRule = { kind: "daily", hour: 2, minute: 30 };
    const patch = { rule, timeZone: "America/New_York", createdAt, expiresAt: createdAt + 5 * DAY };
    const state = evaluate(input({ ...patch, now: createdAt })).state;
    expect(state.nextCheckAt).toBe(Date.parse("2026-03-08T07:30:00Z"));
    const result = evaluate(input({ ...patch, state, now: state.nextCheckAt!, observe: summary }));
    expect(result.notice?.text).toContain("02:30 因时区跳时顺延至 03:30");
    expect(result.state.nextCheckAt).toBe(Date.parse("2026-03-09T06:30:00Z"));
  });

  it("an incomplete summary is labelled as a gap instead of claiming no changes", () => {
    const state = evaluate(input({ rule: dailyRule })).state;
    const result = evaluate(input({ rule: dailyRule, state, now: state.nextCheckAt!,
      observe: () => ({ kind: "summary", text: "部分本地资料不可读。", complete: false }) }));
    expect(result.notice?.text).toContain("时间缺口");
    expect(result.notice?.text).toContain("部分本地资料不可读");
    expect(result.state.gap).not.toBeNull();
  });

  it("a one-time reminder completes once, including a restart with the persisted state", () => {
    const rule: WatchRule = { kind: "once", at: T0 + MIN };
    const initial = evaluate(input({ rule }));
    const observe = vi.fn(summary);
    const fired = evaluate(input({ rule, state: initial.state, now: T0 + MIN, observe }));
    expect(fired.notice).toBeDefined();
    expect(fired.status).toBe("expired");
    const repeated = evaluate(input({ rule, status: fired.status, state: restart(fired.state), now: T0 + 2 * MIN, observe }));
    expect(repeated.notice).toBeUndefined();
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("resuming a one-time reminder after its slot does not replay it", () => {
    const rule: WatchRule = { kind: "once", at: T0 + MIN };
    const paused = evaluate(input({ rule, status: "paused" }));
    const observe = vi.fn(summary);
    const result = evaluate(input({ rule, state: paused.state, now: T0 + 2 * MIN, observe }));
    expect(result.status).toBe("expired");
    expect(result.notice).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
  });
});
