// SPDX-License-Identifier: GPL-3.0-or-later
// C 块：看门狗的三条新规则（m2-spec 5.2、5.4）——模型巡检、过了截止时间、一直没接受。
// 读模型用 CoreSim 造：规则算出的 watchdog.fire 原样提交给决策函数，核对两边对"到点"的判断一致。
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "@opendots/contracts";
import { CoreSim } from "@opendots/core/testing";
import { InMemoryActivityTracker } from "./activity.ts";
import { evaluateWatchdog, watchdogCommand, type WatchdogFire } from "./rules.ts";

const MIN = 60_000;
const MODEL = { provider: "faux", modelId: "faux-1" };

function world() {
  const s = new CoreSim();
  const prj = s.run("user", { type: "project.create", payload: { name: "demo", rootPath: "/tmp/demo", isGitRepo: true, defaultBranch: "main" } }).result as {
    projectId: string;
    workspaceId: string;
  };
  const newDot = (name: string, nonce: string) => {
    const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name, model: MODEL, projectIds: [prj.projectId] } }).result as { dotId: string }).dotId;
    const rot = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
    s.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce, systemPrompt: "sys", tools: [] } } });
    s.succeed(rot);
    return dotId;
  };
  const dotId = newDot("小点", "abcd1234");
  const startAgent = (extra: Record<string, unknown> = {}) => {
    const { agentId } = s.run("user", {
      type: "agent.spawn",
      payload: { dotId, workspaceId: prj.workspaceId, title: "写代码", brief: "b", preset: "read_only", ...extra },
    }).result as { agentId: string };
    s.succeed(s.one("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === agentId), { nativeThreadId: "thr", processId: "prc", headCommit: null });
    const a = s.get("agents", agentId);
    s.ingest(agentId, { type: "turn.updated", turnId: a.currentTurnId!, status: "running", nativeTurnId: "t1" });
    return agentId;
  };
  return { s, dotId, projectId: prj.projectId, newDot, startAgent };
}

function evalNow(s: CoreSim, activity = new InMemoryActivityTracker(), settings: Settings = DEFAULT_SETTINGS): WatchdogFire[] {
  return evaluateWatchdog(s.state, { nowMs: Date.parse(s.now), settings, activity });
}

const only = (fires: WatchdogFire[], rule: WatchdogFire["rule"]) => fires.filter((f) => f.rule === rule);

/** 规则算出的命令原样交给决策函数。 */
function submit(s: CoreSim, f: WatchdogFire) {
  const c = watchdogCommand(f, s.now);
  return s.run(c.actor, c.body, c.commandId);
}

describe("C 块：看门狗的模型巡检规则", () => {
  it("运行满一个间隔才触发，编号用 patrol.seq；提交后 core 也认为到点了；下一次按上次巡检算", () => {
    const { s, dotId, startAgent } = world();
    const agentId = startAgent();
    s.advance(15 * MIN - 1);
    expect(only(evalNow(s), "model_patrol")).toEqual([]);
    s.advance(1);
    const act = new InMemoryActivityTracker();
    act.touch(agentId, Date.parse(s.now) - 2 * MIN);
    const [f] = only(evalNow(s, act), "model_patrol");
    expect(f).toEqual({ rule: "model_patrol", objectId: dotId, version: 0, repeat: null, extra: { activity: { [agentId]: new Date(Date.parse(s.now) - 2 * MIN).toISOString() } } });
    expect(watchdogCommand(f!, s.now).commandId).toBe(`cmd:wd:model_patrol:${dotId}:0`);
    const r = submit(s, f!);
    expect(r.events.map((e) => e.type)).toContain("watchdog.fired");
    const patrol = s.state.find("deliveries", { dotId, kind: "patrol" });
    expect(patrol).toHaveLength(1);
    expect(patrol[0]!.text).toContain("最后一次动静在 2 分钟前");
    // 刚巡检过：不再触发；再过一个间隔触发下一个编号
    expect(only(evalNow(s), "model_patrol")).toEqual([]);
    s.advance(15 * MIN);
    expect(only(evalNow(s), "model_patrol").map((x) => x.version)).toEqual([1]);
  });

  it("带不进活动时间时 activity 为空，不拿 updatedAt 充数；Dot 自己的间隔优先", () => {
    const { s, dotId, startAgent } = world();
    startAgent();
    s.run("user", { type: "dot.update", payload: { dotId, patrolIntervalMin: 20 } });
    s.advance(15 * MIN);
    expect(only(evalNow(s), "model_patrol")).toEqual([]);
    s.advance(5 * MIN);
    expect(only(evalNow(s), "model_patrol")).toEqual([{ rule: "model_patrol", objectId: dotId, version: 0, repeat: null, extra: { activity: {} } }]);
  });

  it("暂停的 Dot、没有运行中 Agent 的 Dot 不触发；等审批的不算运行中", () => {
    const { s, dotId, startAgent } = world();
    const agentId = startAgent();
    s.advance(20 * MIN);
    s.run("user", { type: "dot.pause", payload: { dotId } });
    expect(only(evalNow(s), "model_patrol")).toEqual([]);
    s.run("user", { type: "dot.resume", payload: { dotId } });
    expect(only(evalNow(s), "model_patrol")).toHaveLength(1);
    const a = s.get("agents", agentId);
    s.ingest(agentId, {
      type: "request.updated",
      turnId: a.currentTurnId,
      request: { id: "req:codex:x:1:1", kind: "agent_approval", status: "pending", nativeMethod: "m", nativeParams: {}, title: "t", body: "b", hasFullText: true, isBlocking: true, options: [], itemNativeId: null },
    });
    expect(s.get("agents", agentId).status).toBe("waiting");
    expect(only(evalNow(s), "model_patrol")).toEqual([]);
  });

  it("总 Dot 名下就算有运行中的 Agent 也不触发", () => {
    const { s, dotId, startAgent } = world();
    startAgent();
    s.advance(20 * MIN);
    expect(only(evalNow(s), "model_patrol")).toHaveLength(1);
    // 总 Dot 不派 Agent；这里直接改读模型，只核对规则按身份跳过
    s.state.applyEvent({ type: "dot.updated", payload: { ...s.get("dots", dotId), role: "chief" } }, null);
    expect(only(evalNow(s), "model_patrol")).toEqual([]);
  });

  it("从 M1 升级上来没有 runningSince：先回退到当前一轮的开始时间，再回退到 updatedAt", () => {
    const { s, startAgent } = world();
    const agentId = startAgent();
    s.advance(10 * MIN);
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", agentId), runningSince: null, updatedAt: s.now } }, null);
    s.advance(5 * MIN);
    expect(only(evalNow(s), "model_patrol")).toHaveLength(1);
    s.state.applyEvent({ type: "agent.updated", payload: { ...s.get("agents", agentId), currentTurnId: null } }, null);
    expect(only(evalNow(s), "model_patrol")).toEqual([]);
    s.advance(10 * MIN);
    expect(only(evalNow(s), "model_patrol")).toHaveLength(1);
  });
});

describe("C 块：过了截止时间、一直没接受", () => {
  it("过了截止时间的单触发一次（版本 0）；提醒过、结束了的不触发", () => {
    const { s, dotId } = world();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事" } }).result as { workOrderId: string }).workOrderId;
    expect(only(evalNow(s), "work_order_deadline")).toEqual([]);
    // 截止时间要由 A 块的 work_order.create 写进来；这里直接改读模型
    const cur = s.get("workOrders", wo);
    s.state.applyEvent({ type: "work_order.updated", payload: { ...cur, deadline: new Date(Date.parse(s.now) + 30 * MIN).toISOString() } }, null);
    s.advance(30 * MIN - 1);
    expect(only(evalNow(s), "work_order_deadline")).toEqual([]);
    s.advance(1);
    const [f] = only(evalNow(s), "work_order_deadline");
    expect(f).toEqual({ rule: "work_order_deadline", objectId: wo, version: 0, repeat: null });
    expect(watchdogCommand(f!, s.now).commandId).toBe(`cmd:wd:work_order_deadline:${wo}:0`);
    submit(s, f!);
    expect(s.get("workOrders", wo).deadlineWarned).toBe(true);
    expect(only(evalNow(s), "work_order_deadline")).toEqual([]);

    // 已经结束的单不触发
    const done = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做完了的" } }).result as { workOrderId: string }).workOrderId;
    const d0 = s.get("workOrders", done);
    s.state.applyEvent({ type: "work_order.updated", payload: { ...d0, status: "completed", result: "好了", deadline: new Date(Date.parse(s.now) - MIN).toISOString() } }, null);
    expect(only(evalNow(s), "work_order_deadline")).toEqual([]);
  });

  it("总 Dot 下的单在 submitted 超过 unacceptedHours 触发一次；你交代的单、已经接受的不触发", () => {
    const { s, dotId, newDot } = world();
    const chief = newDot("总管", "efgh5678");
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "做事" } }).result as { workOrderId: string }).workOrderId;
    const cur = s.get("workOrders", wo);
    s.state.applyEvent({ type: "work_order.updated", payload: { ...cur, status: "submitted", origin: "dot", issuerDotId: chief } }, null);
    const settings: Settings = { ...DEFAULT_SETTINGS, rules: { ...DEFAULT_SETTINGS.rules, unacceptedHours: 1 } };
    s.advance(60 * MIN - 1);
    expect(only(evalNow(s, undefined, settings), "work_order_unaccepted")).toEqual([]);
    s.advance(1);
    const [f] = only(evalNow(s, undefined, settings), "work_order_unaccepted");
    expect(f).toEqual({ rule: "work_order_unaccepted", objectId: wo, version: 0, repeat: null });
    submit(s, f!);
    expect(s.get("workOrders", wo).unacceptedWarned).toBe(true);
    expect(only(evalNow(s, undefined, settings), "work_order_unaccepted")).toEqual([]);

    const mine = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "你交代的" } }).result as { workOrderId: string }).workOrderId;
    const m = s.get("workOrders", mine);
    s.state.applyEvent({ type: "work_order.updated", payload: { ...m, status: "submitted", createdAt: "2025-01-01T00:00:00.000Z" } }, null);
    expect(only(evalNow(s, undefined, settings), "work_order_unaccepted")).toEqual([]);
  });
});
