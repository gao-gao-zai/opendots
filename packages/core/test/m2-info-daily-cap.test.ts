// SPDX-License-Identifier: GPL-3.0-or-later
// 加固（3.7）：设了日花费上限、这个 Dot 今天已经花到上限的，schedule 不启动它排着的信息搜集，留在 queued。
// 自动暂停要等 DotRuntime 提交（崩溃前没来得及、或者 Dot 正在跑一轮），这里先挡住。"今天"按命令的时间、本地日期算，
// 花费和 DotRuntime.costToday 用同一个 dotCostOnDay（它和全量算法的对照见 server 的 store/day-cost.test.ts）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { dotCostOnDay, localDate, localDayRange } from "../src/cost.ts";
import { CoreSim, addDot, infoSetup, infoStart, result, runEffect, settle, task, usage } from "./m2-d-helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

let turns = 0;
/** 这个 Dot 跑完一轮，花了 costUsd（null：没记花费）。 */
function spend(s: CoreSim, dotId: string, costUsd: number | null): void {
  const sessionId = s.get("dots", dotId).currentSessionId!;
  const dotTurnId = `dtn_cap_${++turns}`;
  s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId, phase: "start" } });
  s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId, phase: "end", costUsd } });
}

function setCap(s: CoreSim, dailyCostUsd: number | null): void {
  s.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd } } } });
}

/** 命令时间所在的本地这一天。 */
const today = (s: CoreSim) => localDayRange(Date.parse(s.now));

/** 往后拨到下一个本地日期（不管时区、夏令时）。 */
function nextDay(s: CoreSim): void {
  const before = localDate(Date.parse(s.now));
  s.advance(12 * 3600_000);
  while (localDate(Date.parse(s.now)) === before) s.advance(3600_000);
}

describe("日花费到上限：排着的信息搜集不启动（3.7）", () => {
  it("今天的轮次花到上限的 Dot 新登记的留在 queued，不发 info.run；别的 Dot 照常；调高上限后启动", () => {
    const { s, dotId, projectId } = infoSetup();
    const other = addDot(s, { projectIds: [projectId] });
    setCap(s, 1);
    spend(s, dotId, 0.4);
    spend(s, dotId, null);
    spend(s, dotId, 0.6);
    expect(dotCostOnDay(s.state, dotId, today(s))).toBeCloseTo(1, 10);
    // Dot 没有暂停（还没等到 DotRuntime 提交 dot.pause），照样挡住。
    expect(s.get("dots", dotId).status).toBe("idle");
    const mine = infoStart(s, dotId, { question: "我的" });
    expect(mine.status).toBe("queued");
    expect(s.pending("info.run")).toHaveLength(0);
    const theirs = infoStart(s, other, { question: "别人的" });
    expect(theirs.status).toBe("running");
    settle(s, runEffect(s, theirs.infoTaskId), "succeeded", { status: "completed", result: result(), usage: usage() });
    expect(task(s, mine.infoTaskId)).toMatchObject({ status: "queued", startedAt: null });
    setCap(s, 1.5);
    expect(task(s, mine.infoTaskId).status).toBe("running");
    expect(runEffect(s, mine.infoTaskId)).toBeDefined();
  });

  it("没到上限照常启动；没设上限的花多少都照常启动", () => {
    const { s, dotId } = infoSetup();
    setCap(s, 1);
    spend(s, dotId, 0.99);
    expect(infoStart(s, dotId, { question: "1" }).status).toBe("running");
    setCap(s, null);
    spend(s, dotId, 100);
    expect(infoStart(s, dotId, { question: "2" }).status).toBe("running");
  });

  it("口径和 DotRuntime 的 costToday 一样：信息搜集今天的用量（在跑的按最新一次 info.usage）也算", () => {
    const { s, dotId } = infoSetup({ maxConcurrent: 1 });
    setCap(s, 1);
    spend(s, dotId, 0.5);
    const first = infoStart(s, dotId, { question: "1" });
    const second = infoStart(s, dotId, { question: "2" });
    expect([first.status, second.status]).toEqual(["running", "queued"]);
    s.run("runtime", { type: "info.usage", payload: { infoTaskId: first.infoTaskId, usage: usage({ costUsd: 0.3 }) } });
    expect(dotCostOnDay(s.state, dotId, today(s))).toBeCloseTo(0.8, 10);
    // 结束时的最终用量：0.5 + 0.5 到了上限，名额空出来也不启动第二个。
    settle(s, runEffect(s, first.infoTaskId), "succeeded", { status: "completed", result: result(), usage: usage({ costUsd: 0.5 }) });
    expect(task(s, first.infoTaskId).status).toBe("completed");
    expect(task(s, second.infoTaskId).status).toBe("queued");
  });

  it("按命令的时间算今天：第二天的命令就启动；昨天的花费不算；不读时钟", () => {
    // 时钟拨到很远的另一天：读了 Date.now 的话，"今天"的花费是 0，排着的会被启动。
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2031-07-01T12:00:00.000Z"));
    const { s, dotId, projectId } = infoSetup();
    const other = addDot(s, { projectIds: [projectId] });
    setCap(s, 1);
    spend(s, dotId, 2);
    const mine = infoStart(s, dotId, { question: "我的" });
    expect(mine.status).toBe("queued");
    s.advance(60_000);
    infoStart(s, other, { question: "同一天别人的" });
    expect(task(s, mine.infoTaskId).status).toBe("queued");
    nextDay(s);
    // 第二天的随便一条命令之后 schedule 再看一遍：昨天的 2 美元不算了。
    infoStart(s, other, { question: "第二天别人的" });
    expect(task(s, mine.infoTaskId)).toMatchObject({ status: "running", startedAt: s.now });
    expect(dotCostOnDay(s.state, dotId, today(s))).toBe(0);
  });

  it("你暂停、自动暂停照旧挡住；恢复之后今天仍到上限的仍留在 queued，第二天再启动", () => {
    const { s, dotId } = infoSetup();
    setCap(s, 1);
    spend(s, dotId, 1);
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "daily_cost" } });
    const mine = infoStart(s, dotId, { question: "我的" });
    expect(mine.status).toBe("queued");
    s.run("user", { type: "dot.resume", payload: { dotId } });
    expect(s.get("dots", dotId).status).not.toBe("paused");
    expect(task(s, mine.infoTaskId).status).toBe("queued");
    nextDay(s);
    s.run("user", { type: "dot.pause", payload: { dotId, reason: "user" } });
    expect(task(s, mine.infoTaskId).status).toBe("queued");
    s.run("user", { type: "dot.resume", payload: { dotId } });
    expect(task(s, mine.infoTaskId).status).toBe("running");
  });

  it("先看暂停：已经暂停了的 Dot 排着的任务跳过时不算它的花费；只对花费求和，不读出轮次和信息搜集（第三轮审查 storage-1）", () => {
    const { s, dotId, projectId } = infoSetup();
    const other = addDot(s, { projectIds: [projectId] });
    setCap(s, 1);
    spend(s, dotId, 1);
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "daily_cost" } });
    const mine = infoStart(s, dotId, { question: "我的" });
    expect(mine.status).toBe("queued");
    const sum = vi.spyOn(s.state, "sum");
    const find = vi.spyOn(s.state, "find");
    const theirs = infoStart(s, other, { question: "别人的" });
    expect(theirs.status).toBe("running");
    expect(task(s, mine.infoTaskId).status).toBe("queued");
    // 只算了启动的那个 Dot 的：对话、信息搜集、Agent 和自动审核各求一次和。
    expect(sum.mock.calls.map(([c, field, where]) => [c, field, (where as { dotId?: string }).dotId])).toEqual([
      ["dotTurns", "costUsd", other],
      ["infoTasks", "usage.costUsd", other],
      ["agentTurns", "spend.costUsd", other],
      ["requests", "autoReview.usage.costUsd", other],
    ]);
    expect(find.mock.calls.filter(([c]) => c === "dotTurns")).toEqual([]);
  });
});
