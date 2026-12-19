// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 C 块：花费落盘和上限（m5-spec 6.2～6.7，第 15 节不变量 16～18）。
// 钱的事：seq 重放、替换不累加、正好 80%/100%（浮点数的和）、几个 Agent 一起跨过上限只打断一次、cost_cap 排队再放出、
// 暂停、放行、下一个周期自动恢复（你手动暂停的不恢复、月的比日的管得久）、没设上限时一次查询都不做、任务单预算。
import { CLAUDE_RUNTIME_ID, ids, type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import {
  BUDGET_PLATFORM,
  budgetNeeds,
  budgetPeriodVersion,
  capReport,
  capStatus,
  dotCostInRange,
  localDate,
  localDayRange,
  localMonth,
  localMonthRange,
  reachedUsd,
  totalCapStatus,
  unpricedAgentTurns,
  type StateView,
} from "../src/index.ts";
import type { CoreSim } from "../src/testing.ts";
import { openOrder } from "./m2-a-helpers.ts";
import { mutate } from "./m2-d-helpers.ts";
import { DAY_MS, claudeAgent, codexAgent, fire, interrupts, lastTurn, notes, record, run, setBudgetSettings, setDotBudget, world } from "./m5-c-helpers.ts";
import { endTurn } from "./regress/helpers.ts";

const today = (s: CoreSim) => localDayRange(Date.parse(s.now));
const spentToday = (s: CoreSim, dotId: string) => dotCostInRange(s.state, dotId, today(s));

/** 数一数 StateView.sum、find 被调了几次（不变量 16：没设上限时一次查询都不做）。 */
function counting(view: StateView) {
  const n = { sum: 0, find: 0 };
  const proxy = new Proxy(view, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (k === "sum") n.sum++;
        if (k === "find") n.find++;
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
  return { view: proxy, n };
}

describe("比钱（reachedUsd）", () => {
  it("浮点数的和正好到上限、提醒线时算到了；差一点不算；很小的上限没花钱不算到", () => {
    expect(0.1 + 0.7).not.toBe(0.8);
    expect(reachedUsd(0.1 + 0.7, 0.8)).toBe(true);
    expect(reachedUsd(0.1 + 0.7 + 0.2, 1)).toBe(true);
    expect(reachedUsd(0.7999, 0.8)).toBe(false);
    expect(reachedUsd(0, 1e-9)).toBe(false);
    expect(reachedUsd(0, 0.01)).toBe(false);
    expect(reachedUsd(0.01, 0.01)).toBe(true);
  });
});

describe("agent.spend.record（m5-spec 6.2）", () => {
  it("只有平台能记；轮次不是这个 Agent 的拒绝", () => {
    const { s, dotId, rootWs } = world();
    const a = claudeAgent(s, dotId, rootWs);
    const b = claudeAgent(s, dotId, rootWs);
    run(s, a);
    run(s, b);
    const turnId = lastTurn(s, a).id;
    const r = s.try("user", { type: "agent.spend.record", payload: { agentId: a, turnId, spend: { seq: 1, requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: null, costUsd: 1, source: "proxy_estimate", priceRef: null, complete: false } } } as CommandBodyInput);
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    expect(record(s, b, 1, 0.1, { turnId })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("记的是累计值：替换不累加；seq 不比已记的大就忽略（重放、晚到的旧值），和不变", () => {
    const { s, dotId, rootWs } = world();
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    expect(record(s, a, 1, 0.3)).toMatchObject({ ok: true, result: { seq: 1 } });
    expect(record(s, a, 2, 0.5)).toMatchObject({ ok: true, result: { seq: 2 } });
    expect(spentToday(s, dotId)).toBeCloseTo(0.5, 12);
    // 同一条命令重放（编号相同，总线去重之前也只记一次）、晚到的旧值（seq 1，钱更多）都不改。
    expect(record(s, a, 2, 0.5)).toMatchObject({ ok: true, result: { ignored: true, seq: 2 } });
    expect(record(s, a, 1, 0.9)).toMatchObject({ ok: true, result: { ignored: true, seq: 2 } });
    expect(lastTurn(s, a).spend).toMatchObject({ seq: 2, costUsd: 0.5 });
    expect(spentToday(s, dotId)).toBeCloseTo(0.5, 12);
    // 一轮结束时那一次（complete）照样替换。
    expect(record(s, a, 3, 0.6, { complete: true })).toMatchObject({ ok: true });
    expect(lastTurn(s, a).spend).toMatchObject({ seq: 3, costUsd: 0.6, complete: true });
    expect(spentToday(s, dotId)).toBeCloseTo(0.6, 12);
  });

  it("不计量的来源（订阅、登录方式不明）只记 token，美元数不计入；单价未知的（null）也不计入", () => {
    const { s, dotId, rootWs } = world();
    const a = claudeAgent(s, dotId, rootWs);
    const b = claudeAgent(s, dotId, rootWs);
    run(s, a);
    run(s, b);
    record(s, a, 1, 5, { source: "unmetered" });
    record(s, b, 1, null);
    expect(lastTurn(s, a).spend).toMatchObject({ source: "unmetered", costUsd: null, inputTokens: 100 });
    expect(spentToday(s, dotId)).toBe(0);
  });

  it("设了上限时，单价未知的模型通知你一次（每个条目加模型一次）", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 5 } });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, null, { model: "mystery-1" });
    record(s, a, 2, null, { model: "mystery-1" });
    expect(notes(s, "price_unknown")).toHaveLength(1);
    record(s, a, 3, null, { model: "mystery-2" });
    expect(notes(s, "price_unknown")).toHaveLength(2);
  });

  it("同一轮里有的模型有单价、有的没有（审查 C-MONEY-3）：有单价的照常计入上限，没单价的每个模型通知一次，这一轮算单价未知的轮次", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    const b = claudeAgent(s, dotId, rootWs);
    run(s, a);
    run(s, b);
    // 都查到了单价的不算单价未知的轮次。
    record(s, b, 1, 0.1);
    expect(unpricedAgentTurns(s.state, today(s), dotId)).toBe(0);
    record(s, a, 1, 0.5, { model: "mystery-small", unpricedModels: ["mystery-small"] });
    expect(spentToday(s, dotId)).toBeCloseTo(0.6, 12);
    expect(notes(s, "price_unknown").map((x) => x.id)).toEqual([expect.stringContaining("mystery-small")]);
    expect(unpricedAgentTurns(s.state, today(s), dotId)).toBe(1);
    // 再记一次：不重复通知；新出现的没单价的模型再通知一次；有单价的部分照样能跨过上限。
    record(s, a, 2, 1.1, { model: "claude-sonnet-4-5", unpricedModels: ["mystery-small", "mystery-big"] });
    expect(notes(s, "price_unknown")).toHaveLength(2);
    expect(spentToday(s, dotId)).toBeCloseTo(1.2, 12);
    expect(interrupts(s, a)).toHaveLength(1);
    expect(unpricedAgentTurns(s.state, today(s), dotId)).toBe(1);
  });
});

describe("上限和提醒线正好到（m5-spec 6.5）", () => {
  it("两个 Agent 0.1 + 0.7 正好是 1 美元的 80%：到了提醒线、没到上限；再加 0.2 正好到上限", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    const b = claudeAgent(s, dotId, rootWs);
    run(s, a);
    run(s, b);
    record(s, a, 1, 0.1);
    record(s, b, 1, 0.7);
    const nowMs = Date.parse(s.now);
    expect(capReport(s.state, dotId, nowMs)).toEqual([
      expect.objectContaining({ scope: "dot", periodKind: "daily", limitUsd: 1, warned: true, reached: false, overridden: false }),
    ]);
    expect(capStatus(s.state, dotId, nowMs)).toBeNull();
    expect(interrupts(s)).toHaveLength(0);
    record(s, a, 2, 0.1 + 0.2);
    expect(capStatus(s.state, dotId, Date.parse(s.now))).toMatchObject({ cap: "daily", reason: "daily_cost", period: localDate(nowMs), limitUsd: 1, scope: "dot" });
  });

  it("几个有计量的 Agent 一起跨过上限：每个只打断一次；不计量的（Codex）不打断；之后再记钱也不重复打断", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    const b = claudeAgent(s, dotId, rootWs);
    const c = codexAgent(s, dotId, rootWs);
    run(s, a);
    run(s, b);
    run(s, c);
    record(s, a, 1, 0.6);
    record(s, b, 1, 0.3);
    expect(interrupts(s)).toHaveLength(0);
    // b 的这一次让两个人的和过了上限：a、b 都打断，各一次。
    record(s, b, 2, 0.45);
    expect(interrupts(s, a)).toHaveLength(1);
    expect(interrupts(s, b)).toHaveLength(1);
    expect(interrupts(s, c)).toHaveLength(0);
    expect(s.get("agents", a).interruptRequested).toBe(true);
    record(s, a, 2, 0.7);
    record(s, b, 3, 0.5);
    expect(interrupts(s)).toHaveLength(2);
    // 钱没变的（seq 大、costUsd 一样）不再检查。
    record(s, a, 3, 0.7);
    expect(interrupts(s)).toHaveLength(2);
  });

  it("关掉 interruptMetered 时到上限也不打断正在跑的", () => {
    const { s, dotId, rootWs } = world();
    setBudgetSettings(s, { interruptMetered: false });
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, 2);
    expect(interrupts(s)).toHaveLength(0);
  });

  it("到上限后有计量的新派出排队（cost_cap，不丢、不转 failed），不计量的照常；放行后排着的启动", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, 1);
    const queued = claudeAgent(s, dotId, rootWs);
    expect(s.get("agents", queued)).toMatchObject({ status: "queued", queuedReason: "cost_cap" });
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === queued)).toHaveLength(0);
    const free = codexAgent(s, dotId, rootWs);
    expect(s.get("agents", free).status).not.toBe("queued");
    // 别的命令之后照样挡着。
    s.advance(60_000);
    s.run("user", { type: "settings.update", payload: { patch: { budget: { warnPercent: 70 } } } } as CommandBodyInput);
    expect(s.get("agents", queued)).toMatchObject({ status: "queued", queuedReason: "cost_cap" });
    // 今天放行：Dot 没暂停也能放行，排着的接着启动。
    const r = s.run("user", { type: "dot.resume", payload: { dotId, overCap: "daily" } });
    expect(r.result).toMatchObject({ capOverride: { daily: localDate(Date.parse(s.now)) } });
    expect(capStatus(s.state, dotId, Date.parse(s.now))).toBeNull();
    expect(s.get("agents", queued).queuedReason).not.toBe("cost_cap");
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === queued)).toHaveLength(1);
  });

  it("平台总上限：不属于任何 Dot 的花费也算；到了打断所有到上限的有计量 Agent", () => {
    const { s, dotId, rootWs } = world();
    setBudgetSettings(s, { totalDailyUsd: 1 });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, 0.5);
    expect(totalCapStatus(s.state, Date.parse(s.now))).toBeNull();
    record(s, a, 2, 1);
    expect(totalCapStatus(s.state, Date.parse(s.now))).toMatchObject({ cap: "total", reason: "total_cost", scope: "total" });
    expect(capStatus(s.state, dotId, Date.parse(s.now))).toMatchObject({ scope: "total" });
    expect(interrupts(s, a)).toHaveLength(1);
  });

  it("按轮次开始的那天算：昨天开始、今天才记的钱算昨天的", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    const yesterday = today(s);
    s.advance(DAY_MS);
    record(s, a, 1, 5);
    expect(dotCostInRange(s.state, dotId, yesterday)).toBe(5);
    expect(spentToday(s, dotId)).toBe(0);
    expect(capStatus(s.state, dotId, Date.parse(s.now))).toBeNull();
    // 月的照样算进去。
    expect(dotCostInRange(s.state, dotId, localMonthRange(Date.parse(s.now)))).toBe(5);
  });
});

describe("没设上限（不变量 16）", () => {
  it("capStatus、capReport 一次查询都不做；记了很多钱也不打断、不通知、不排队", () => {
    const { s, dotId, rootWs } = world();
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, 1000);
    const c = counting(s.state);
    expect(capStatus(c.view, dotId, Date.parse(s.now))).toBeNull();
    expect(totalCapStatus(c.view, Date.parse(s.now))).toBeNull();
    expect(capReport(c.view, dotId, Date.parse(s.now))).toEqual([]);
    expect(c.n.sum).toBe(0);
    expect(interrupts(s)).toHaveLength(0);
    expect(s.state.find("notifications", {}).filter((n) => n.kind.startsWith("budget"))).toHaveLength(0);
    const b = claudeAgent(s, dotId, rootWs);
    expect(s.get("agents", b).status).not.toBe("queued");
  });
});

describe("暂停、放行、自动恢复（m5-spec 6.5、6.6）", () => {
  function capped() {
    const x = world();
    setDotBudget(x.s, x.dotId, { daily: { kind: "usd", usd: 1 }, monthly: { kind: "usd", usd: 1.5 } });
    const a = claudeAgent(x.s, x.dotId, x.rootWs);
    run(x.s, a);
    record(x.s, a, 1, 1.2);
    return { ...x, a };
  }
  const pause = (s: CoreSim, dotId: string, reason: string, period: string | null, commandId?: string) =>
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason, dotTurnId: null, period } } as CommandBodyInput, commandId);

  it("因花费暂停：记下周期，budget_reached 通知固定编号、每个周期一次；重复提交不再通知", () => {
    const { s, dotId } = capped();
    const day = localDate(Date.parse(s.now));
    pause(s, dotId, "daily_cost", day, ids.dotPause(`budget:${dotId}:${day}:1`));
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost", pausedPeriod: day });
    const id = ids.budgetNotification(dotId, "daily", day, "reached");
    expect(notes(s, "budget_reached").map((n) => n.id)).toEqual([id]);
    pause(s, dotId, "daily_cost", day, ids.dotPause(`budget:${dotId}:${day}:2`));
    expect(notes(s, "budget_reached")).toHaveLength(1);
    // 里程碑 4 的 dot_auto_paused 不再发（日上限也走这条路，见交接说明）。
    expect(notes(s, "dot_auto_paused")).toHaveLength(0);
  });

  it("带的周期已经过去（0 点前算的、0 点后才处理）：不暂停", () => {
    const { s, dotId } = capped();
    const day = localDate(Date.parse(s.now));
    s.advance(DAY_MS);
    const r = pause(s, dotId, "daily_cost", day);
    expect(r.result).toMatchObject({ stalePeriod: day });
    expect(s.get("dots", dotId).status).toBe("idle");
  });

  it("已经因为月上限暂停的，再报日上限不换成日的（月的管得久）；你手动暂停的不覆盖原因", () => {
    const { s, dotId } = capped();
    const month = localMonth(Date.parse(s.now));
    const day = localDate(Date.parse(s.now));
    pause(s, dotId, "monthly_cost", month);
    pause(s, dotId, "daily_cost", day);
    expect(s.get("dots", dotId)).toMatchObject({ pauseReason: "monthly_cost", pausedPeriod: month });
    s.run("user", { type: "dot.resume", payload: { dotId } });
    s.run("user", { type: "dot.pause", payload: { dotId, reason: "user" } } as CommandBodyInput);
    pause(s, dotId, "daily_cost", day);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "user", pausedPeriod: null });
  });

  it("第二天 budget_period 自动恢复并通知；你手动暂停的 Dot 不恢复；关掉自动恢复的不恢复", () => {
    const { s, dotId, projectId } = capped();
    const other = (s.run("user", { type: "dot.create", payload: { name: "我停的", model: { provider: "faux", modelId: "faux-1" }, projectIds: [projectId] } }).result as { dotId: string }).dotId;
    s.run("user", { type: "dot.pause", payload: { dotId: other, reason: "user" } } as CommandBodyInput);
    pause(s, dotId, "daily_cost", localDate(Date.parse(s.now)));
    // 同一天巡检：不恢复。
    fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(s.now)));
    expect(s.get("dots", dotId).status).toBe("paused");
    s.advance(DAY_MS);
    const nowMs = Date.parse(s.now);
    const r = fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(nowMs));
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null, pausedPeriod: null });
    expect(r.effects.filter((e) => e.body.type === "dot.wake")).toHaveLength(1);
    expect(notes(s, "budget_resumed").map((n) => n.id)).toEqual([`ntf:budget:${dotId}:resumed:${localDate(nowMs)}`]);
    expect(s.get("dots", other)).toMatchObject({ status: "paused", pauseReason: "user" });
    // 再过一天、再巡检：你停的仍不恢复。
    s.advance(DAY_MS);
    fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(s.now)));
    expect(s.get("dots", other)).toMatchObject({ status: "paused", pauseReason: "user" });

    const y = capped();
    setBudgetSettings(y.s, { autoResume: false });
    pause(y.s, y.dotId, "daily_cost", localDate(Date.parse(y.s.now)));
    y.s.advance(DAY_MS);
    fire(y.s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(y.s.now)));
    expect(y.s.get("dots", y.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  });

  it("日的翻过了、月的还到着：不恢复，换成月的原因和周期，通知一次", () => {
    const { s, dotId, a } = capped();
    pause(s, dotId, "daily_cost", localDate(Date.parse(s.now)));
    // 这一轮还在收尾，又记了钱：本月也到了。
    record(s, a, 2, 1.6);
    s.advance(DAY_MS);
    fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(s.now)));
    const month = localMonth(Date.parse(s.now));
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "monthly_cost", pausedPeriod: month });
    expect(notes(s, "budget_reached").map((n) => n.id)).toContain(ids.budgetNotification(dotId, "monthly", month, "reached"));
    expect(notes(s, "budget_resumed")).toHaveLength(0);
  });

  it("今天放行：恢复、这个周期不再按日上限挡；第二天放行过期、清掉", () => {
    const { s, dotId, rootWs } = capped();
    const day = localDate(Date.parse(s.now));
    pause(s, dotId, "daily_cost", day);
    const r = s.run("user", { type: "dot.resume", payload: { dotId, overCap: "daily" } });
    expect(r.effects.filter((e) => e.body.type === "dot.wake")).toHaveLength(1);
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", capOverride: { daily: day }, pausedPeriod: null });
    expect(capStatus(s.state, dotId, Date.parse(s.now))).toBeNull();
    // 放行了日的，月的（1.5）还没到：新派出照常。
    const b = claudeAgent(s, dotId, rootWs);
    expect(s.get("agents", b).queuedReason).not.toBe("cost_cap");
    s.advance(DAY_MS);
    fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(s.now)));
    expect(s.get("dots", dotId).capOverride).toEqual({});
  });

  it("没暂停、没放行的 dot.resume 拒绝", () => {
    const { s, dotId } = capped();
    expect(s.try("user", { type: "dot.resume", payload: { dotId } })).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("上限最小 0.01 美元；Dot 自己改不了上限（dot.update 只收你的）", () => {
    const { s, dotId } = world();
    // 契约就挡住了（命令解析不过）。
    expect(() => s.try("user", { type: "dot.update", payload: { dotId, budget: { daily: { kind: "usd", usd: 0.001 } } } } as CommandBodyInput)).toThrow(/0\.01/);
    expect(s.try("dot", { type: "dot.update", payload: { dotId, budget: { daily: { kind: "usd", usd: 100 } } } } as CommandBodyInput)).toMatchObject({ ok: false });
  });
});

describe("提醒线（budget_period 的 Dot 范围）", () => {
  it("到 80%：budget_warning 通知一次、给 Dot 一条 held 的平台消息；再巡检不重复", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, 0.85);
    const nowMs = Date.parse(s.now);
    expect(budgetNeeds(s.state, dotId, nowMs)).toEqual([expect.objectContaining({ level: "warn" })]);
    fire(s, "budget_period", dotId, budgetPeriodVersion(nowMs), 1);
    expect(notes(s, "budget_warning").map((n) => n.id)).toEqual([ids.budgetNotification(dotId, "daily", localDate(nowMs), "warn")]);
    const held = s.state.find("deliveries", { dotId }).filter((x) => x.kind === "budget_notice");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ status: "held", source: "platform" });
    expect(budgetNeeds(s.state, dotId, nowMs)).toEqual([]);
    fire(s, "budget_period", dotId, budgetPeriodVersion(nowMs), 1);
    expect(notes(s, "budget_warning")).toHaveLength(1);
  });

  it("有计量、空闲的 Dot 到上限的通知由暂停写，巡检不抢先写；已经暂停的、不计量的由巡检补上", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, 1.5);
    const nowMs = Date.parse(s.now);
    expect(budgetNeeds(s.state, dotId, nowMs)).toEqual([]);
    s.run("user", { type: "dot.pause", payload: { dotId, reason: "user" } } as CommandBodyInput);
    expect(budgetNeeds(s.state, dotId, nowMs)).toEqual([expect.objectContaining({ level: "reached" })]);
    fire(s, "budget_period", dotId, budgetPeriodVersion(nowMs), 4);
    expect(notes(s, "budget_reached")).toHaveLength(1);
    expect(budgetNeeds(s.state, dotId, nowMs)).toEqual([]);
  });
});

describe("重启补账先于首次调度", () => {
  it.each(["dot", "platform", "order"])("两笔自报花费合计才达到 %s 预算，不在中间启动排队的 Agent", (scope) => {
    const { s, dotId, rootWs } = world({ maxAgents: 2 });
    mutate(s, (d) => {
      const rt = s.get("agentRuntimes", CLAUDE_RUNTIME_ID);
      d.put("agentRuntimes", { ...rt, modelApi: { ...rt.modelApi!, useProxy: false } });
    });
    const workOrderId = openOrder(s, dotId);
    if (scope === "order") s.run("user", { type: "work_order.set_budget", payload: { workOrderId, costUsd: 1 } });
    if (scope === "dot") setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    if (scope === "platform") setBudgetSettings(s, { totalDailyUsd: 1 });
    const start = () => claudeAgent(s, dotId, rootWs, { workOrderId });
    const first = start();
    run(s, first);
    const second = start();
    run(s, second);
    const waiting = start();
    expect(s.get("agents", waiting)).toMatchObject({ status: "queued", queuedReason: "concurrency" });
    for (const id of [first, second]) {
      s.ingest(id, { type: "usage.updated", costUsd: 0.5, contextTokens: null, isEstimate: true, totalTokens: null, window: null });
    }
    expect(spentToday(s, dotId)).toBe(0);
    for (let attempt = 0; attempt < 2; attempt++) {
      s.advance(1000);
      const rec = s.run("runtime", { type: "runtime.reconcile", payload: { startedAt: s.now } });
      expect(rec.effects.some((e) => e.body.type === "agent.start")).toBe(false);
      expect(s.get("agents", waiting)).toMatchObject({
        status: "queued", queuedReason: scope === "order" ? "work_order_budget" : "cost_cap", currentTurnId: null,
      });
      expect(spentToday(s, dotId)).toBe(1);
      for (const id of [first, second]) {
        expect(lastTurn(s, id)).toMatchObject({ status: "interrupted", spend: { seq: 1, complete: false, costUsd: 0.5 } });
        expect(lastTurn(s, id).reportedCost).toBeUndefined();
      }
      expect(notes(s, scope === "order" ? "work_order_budget_reached" : "budget_reached")).toHaveLength(1);
    }
    // 服务端旧记账命令晚到仍然按 seq 忽略。调高预算后可以正常启动。
    expect(record(s, first, 1, 3)).toMatchObject({ ok: true, result: { ignored: true } });
    expect(spentToday(s, dotId)).toBe(1);
    if (scope === "order") s.run("user", { type: "work_order.set_budget", payload: { workOrderId, costUsd: 2 } });
    else s.run("user", { type: "dot.resume", payload: { dotId, overCap: "daily" } });
    expect(s.get("agents", waiting).status).toBe("starting");
  });
});

describe("任务单预算（m5-spec 6.7）", () => {
  it("到 80% 给 Dot 一条消息，到 100% 通知你、单下有计量的新派出排队；调高预算后接着跑", () => {
    const { s, dotId, rootWs } = world();
    const woId = openOrder(s, dotId);
    s.run("user", { type: "work_order.set_budget", payload: { workOrderId: woId, costUsd: 1 } });
    const a = claudeAgent(s, dotId, rootWs, { workOrderId: woId });
    run(s, a);
    record(s, a, 1, 0.8);
    expect(s.get("workOrders", woId).budget).toEqual({ costUsd: 1, warned: true, reached: false });
    const msgs = () => s.state.find("deliveries", { dotId }).filter((x) => x.kind === "budget_notice" && x.attrs.work_order === woId);
    expect(msgs()).toHaveLength(1);
    record(s, a, 2, 0.9);
    expect(msgs()).toHaveLength(1);
    record(s, a, 3, 1);
    expect(s.get("workOrders", woId).budget).toEqual({ costUsd: 1, warned: true, reached: true });
    expect(notes(s, "work_order_budget_reached")).toHaveLength(1);
    expect(msgs()).toHaveLength(2);
    // 正在跑的这一轮不打断。
    expect(interrupts(s)).toHaveLength(0);
    endTurn(s, a);
    const b = claudeAgent(s, dotId, rootWs, { workOrderId: woId });
    expect(s.get("agents", b)).toMatchObject({ status: "queued", queuedReason: "work_order_budget" });
    // 不在这张单上的照常。
    const c = claudeAgent(s, dotId, rootWs);
    expect(s.get("agents", c).queuedReason).toBeNull();
    s.run("user", { type: "work_order.set_budget", payload: { workOrderId: woId, costUsd: 3 } });
    expect(s.get("agents", b).queuedReason).not.toBe("work_order_budget");
    expect(s.get("workOrders", woId).budget).toEqual({ costUsd: 3, warned: false, reached: false });
  });
});

describe("条目单价（m5-spec 6.1）", () => {
  const PRICE = { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.2, cacheWritePerM: 2.5, cacheWrite1hPerM: 4 };
  it("runtime.update 填上、清掉单价（不重新检测，不动别的字段）；runtime.create 能带单价", () => {
    const { s } = world();
    const before = s.get("agentRuntimes", CLAUDE_RUNTIME_ID);
    const out = s.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, price: PRICE } } as CommandBodyInput);
    expect(out.result).toMatchObject({ probing: false });
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID)).toMatchObject({ price: PRICE, modelApi: before.modelApi, enabled: before.enabled, claude: before.claude });
    // 不给 price 的改动不碰单价。
    s.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, defaultModel: "claude-opus-5-5" } } as CommandBodyInput);
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID).price).toEqual(PRICE);
    s.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, price: null } } as CommandBodyInput);
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID).price).toBeNull();
    const made = s.run("user", { type: "runtime.create", payload: { kind: "claude", source: "local", name: "claude-2", price: PRICE } } as CommandBodyInput);
    expect(s.get("agentRuntimes", (made.result as { runtimeId: string }).runtimeId).price).toEqual(PRICE);
    const plain = s.run("user", { type: "runtime.create", payload: { kind: "claude", source: "local", name: "claude-3" } } as CommandBodyInput);
    expect(s.get("agentRuntimes", (plain.result as { runtimeId: string }).runtimeId).price).toBeUndefined();
    // 负数被合同挡住（命令解析不过）。
    expect(() => s.try("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, price: { ...PRICE, inputPerM: -1 } } } as CommandBodyInput)).toThrow();
  });
});
