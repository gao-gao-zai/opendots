// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { InMemoryActivityTracker } from "./activity.ts";
import { evaluateWatchdog, watchdogCommand, type WatchdogFire } from "./rules.ts";
import { FakeWorld, MIN, T0, atMs, makeAgent, makeRequest } from "./testing.ts";

const settings = DEFAULT_SETTINGS.watchdog;

function evalAt(world: FakeWorld, ms: number, activity = new InMemoryActivityTracker()): WatchdogFire[] {
  return evaluateWatchdog(world.state, { nowMs: Date.parse(T0) + ms, settings, activity });
}

describe("evaluateWatchdog", () => {
  it("running_silent：10 分钟没有动静才触发，版本用 agent.version", () => {
    const w = new FakeWorld();
    w.putAgent(makeAgent({ status: "running", version: 7 }));
    expect(evalAt(w, 10 * MIN - 1)).toEqual([]);
    expect(evalAt(w, 10 * MIN)).toEqual([{ rule: "running_silent", objectId: "ag_a", version: 7, repeat: null }]);
  });

  it("running_silent：追踪器和 lastActivityAt 里更晚的动静会推迟触发", () => {
    const w = new FakeWorld();
    w.putAgent(makeAgent({ status: "running", lastActivityAt: atMs(2 * MIN) }));
    expect(evalAt(w, 11 * MIN)).toEqual([]);
    expect(evalAt(w, 12 * MIN)).toHaveLength(1);
    const act = new InMemoryActivityTracker();
    act.touch("ag_a", Date.parse(T0) + 5 * MIN);
    expect(evalAt(w, 12 * MIN, act)).toEqual([]);
    expect(evalAt(w, 15 * MIN, act)).toHaveLength(1);
  });

  it("running_silent：刚进入 running（updatedAt 新）时，追踪器里的旧时间不算", () => {
    const w = new FakeWorld();
    w.putAgent(makeAgent({ status: "running", updatedAt: atMs(20 * MIN) }));
    const act = new InMemoryActivityTracker();
    act.touch("ag_a", Date.parse(T0));
    expect(evalAt(w, 21 * MIN, act)).toEqual([]);
  });

  it("stopping_timeout：从 terminateIssuedAt 算 2 分钟；已经超时的不再触发", () => {
    const w = new FakeWorld();
    const stopping = {
      requestedAt: T0,
      by: "user" as const,
      terminateIssuedAt: atMs(MIN),
      timedOut: false,
      droppedMessages: [],
      checkpointEffectId: null,
      turnIdAtStop: null,
    };
    w.putAgent(makeAgent({ status: "stopping", stopping, version: 4 }));
    expect(evalAt(w, 3 * MIN - 1)).toEqual([]);
    expect(evalAt(w, 3 * MIN)).toEqual([{ rule: "stopping_timeout", objectId: "ag_a", version: 4, repeat: null }]);
    w.putAgent(makeAgent({ status: "stopping", stopping: { ...stopping, timedOut: true }, version: 5 }));
    expect(evalAt(w, 10 * MIN)).toEqual([]);
    w.putAgent(makeAgent({ status: "stopping", stopping: { ...stopping, terminateIssuedAt: null }, version: 6 }));
    expect(evalAt(w, 10 * MIN)).toEqual([]);
  });

  it("drain_commands 只在第 1 步；finishing_stuck 30 分钟", () => {
    const w = new FakeWorld();
    const finishing = {
      turnId: "agt_1",
      endKind: "normal" as const,
      step: 1,
      followupAsked: false,
      followupSkippedReason: null,
      failureMessage: null,
      checkpointEffectId: null,
      checkRunId: null,
      scopeEffectId: null,
      drainForced: false,
      startedAt: T0,
    };
    w.putAgent(makeAgent({ status: "finishing", finishing, version: 9 }));
    expect(evalAt(w, 2 * MIN - 1)).toEqual([]);
    expect(evalAt(w, 2 * MIN)).toEqual([{ rule: "drain_commands", objectId: "ag_a", version: 9, repeat: null }]);
    w.putAgent(makeAgent({ status: "finishing", finishing: { ...finishing, drainForced: true }, version: 10 }));
    expect(evalAt(w, 5 * MIN)).toEqual([]);
    w.putAgent(makeAgent({ status: "finishing", finishing: { ...finishing, step: 4 }, version: 11 }));
    expect(evalAt(w, 29 * MIN)).toEqual([]);
    expect(evalAt(w, 30 * MIN)).toEqual([{ rule: "finishing_stuck", objectId: "ag_a", version: 11, repeat: null }]);
  });

  it("idle_close：idle、completed、limited 且进程在，空闲 10 分钟", () => {
    const w = new FakeWorld();
    w.putAgent(makeAgent({ id: "ag_idle", status: "idle", idleSince: T0, version: 1 }));
    w.putAgent(makeAgent({ id: "ag_done", status: "completed", idleSince: atMs(MIN), version: 2 }));
    w.putAgent(makeAgent({ id: "ag_lim", status: "limited", idleSince: T0, version: 3 }));
    w.putAgent(makeAgent({ id: "ag_unloaded", status: "idle", idleSince: T0, sessionLoaded: false }));
    w.putAgent(makeAgent({ id: "ag_nosince", status: "idle", idleSince: null }));
    w.putAgent(makeAgent({ id: "ag_failed", status: "failed", idleSince: T0 }));
    expect(evalAt(w, 10 * MIN).map((f) => [f.rule, f.objectId, f.version])).toEqual([
      ["idle_close", "ag_idle", 1],
      ["idle_close", "ag_lim", 3],
    ]);
    expect(evalAt(w, 11 * MIN).map((f) => f.objectId)).toEqual(["ag_done", "ag_idle", "ag_lim"]);
  });

  it("approval_waiting：15 分钟第一次，之后每 30 分钟一次", () => {
    const w = new FakeWorld();
    w.putRequest(makeRequest({ id: "req_a", kind: "agent_approval" }));
    w.putRequest(makeRequest({ id: "req_done", kind: "agent_approval", status: "resolved" }));
    const repeats = (ms: number) => evalAt(w, ms).map((f) => [f.rule, f.objectId, f.version, f.repeat]);
    expect(repeats(15 * MIN - 1)).toEqual([]);
    expect(repeats(15 * MIN)).toEqual([["approval_waiting", "req_a", 0, 1]]);
    expect(repeats(45 * MIN - 1)).toEqual([["approval_waiting", "req_a", 0, 1]]);
    expect(repeats(45 * MIN)).toEqual([["approval_waiting", "req_a", 0, 2]]);
    expect(repeats(75 * MIN)).toEqual([["approval_waiting", "req_a", 0, 3]]);
  });

  it("question_waiting：阻塞式 10 分钟，异步式 30 分钟；已回答的不算", () => {
    const w = new FakeWorld();
    w.putRequest(makeRequest({ id: "req_block", kind: "agent_question", isBlocking: true }));
    w.putRequest(makeRequest({ id: "req_async", kind: "agent_question", isBlocking: false }));
    w.putRequest(makeRequest({ id: "req_answered", kind: "agent_question", status: "answered" }));
    expect(evalAt(w, 10 * MIN)).toEqual([{ rule: "question_waiting", objectId: "req_block", version: 0, repeat: null }]);
    expect(evalAt(w, 30 * MIN).map((f) => f.objectId)).toEqual(["req_async", "req_block"]);
  });

  it("watchdogCommand 按 5.2 拼命令编号", () => {
    expect(watchdogCommand({ rule: "running_silent", objectId: "ag_a", version: 7, repeat: null }, T0)).toEqual({
      commandId: "cmd:wd:running_silent:ag_a:7",
      actor: "watchdog",
      issuedAt: T0,
      body: { type: "watchdog.fire", payload: { rule: "running_silent", objectId: "ag_a", version: 7, repeat: null } },
    });
    expect(watchdogCommand({ rule: "approval_waiting", objectId: "req_a", version: 0, repeat: 2 }, T0).commandId).toBe(
      "cmd:wd:approval_waiting:req_a:0:2",
    );
  });
});
