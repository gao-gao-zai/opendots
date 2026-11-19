// SPDX-License-Identifier: GPL-3.0-or-later
// C 块对抗审查的复现（C-MONEY-1、C-MONEY-2）：跨过午夜的 Agent 轮次照样按开始那天的上限打断；花费暂停中你手动暂停的不再自动恢复。
import { type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { BUDGET_PLATFORM, budgetPeriodVersion, capStatus, dotCostInRange, localDate, localDayRange } from "../src/index.ts";
import { DAY_MS, claudeAgent, fire, interrupts, lastTurn, record, run, setDotBudget, world } from "./m5-c-helpers.ts";

describe("review-c: daily cap vs an Agent turn that started before local midnight", () => {
  it("control: same turn without crossing midnight interrupts", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    record(s, a, 1, 0.5);
    expect(interrupts(s, a)).toHaveLength(0);
    record(s, a, 2, 50);
    expect(interrupts(s, a)).toHaveLength(1);
  });
  it("spend recorded after midnight on a turn started yesterday is never checked against any cap", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const end = Date.parse(localDayRange(Date.parse(s.now)).to);
    s.advance(end - Date.parse(s.now) - 60_000);
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    const turnId = lastTurn(s, a).id;
    record(s, a, 1, 0.5);
    expect(interrupts(s, a)).toHaveLength(0);
    s.advance(120_000);
    expect(localDate(Date.parse(s.now))).not.toBe(localDate(end - 1));
    record(s, a, 2, 50, { turnId });
    expect(dotCostInRange(s.state, dotId, localDayRange(end - 1))).toBe(50);
    expect(capStatus(s.state, dotId, Date.parse(s.now))).toBeNull();
    expect(interrupts(s, a)).toHaveLength(1);
  });

  it("...and it keeps running unbounded: no cap status, no pause, no interrupt even at $500", () => {
    const { s, dotId, rootWs } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const end = Date.parse(localDayRange(Date.parse(s.now)).to);
    s.advance(end - Date.parse(s.now) - 60_000);
    const a = claudeAgent(s, dotId, rootWs);
    run(s, a);
    s.advance(3_600_000);
    for (let i = 1; i <= 10; i++) record(s, a, i, 50 * i);
    expect(dotCostInRange(s.state, dotId, localDayRange(end - 1))).toBe(500);
    expect(capStatus(s.state, dotId, Date.parse(s.now))).toBeNull(); // today's period sees $0
    expect(interrupts(s, a)).toHaveLength(1); // fails: $500 on a $1/day cap, never interrupted
  });
});

describe("review-c: a user pause on a Dot already paused by a budget cap", () => {
  it("the user's explicit pause is lost and the Dot is auto-resumed next day", () => {
    const { s, dotId } = world();
    setDotBudget(s, dotId, { daily: { kind: "usd", usd: 1 } });
    const day = localDate(Date.parse(s.now));
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "daily_cost", dotTurnId: null, period: day } } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    s.run("user", { type: "dot.pause", payload: { dotId, reason: "user" } } as CommandBodyInput);
    s.advance(DAY_MS);
    fire(s, "budget_period", BUDGET_PLATFORM, budgetPeriodVersion(Date.parse(s.now)));
    expect(s.get("dots", dotId).status).toBe("paused");
  });
});
