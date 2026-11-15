// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { silentLogger } from "../executor/logger.ts";
import { FakeSink, FakeTime } from "../executor/testing.ts";
import { Timers } from "./timers.ts";
import { FakeWorld, MIN, T0, atMs, makeAccount, makeAgent } from "./testing.ts";

function setup() {
  const time = new FakeTime(T0);
  const world = new FakeWorld();
  const sink = new FakeSink();
  const timers = new Timers({
    store: world.state,
    sink,
    clock: time,
    feed: world,
    scheduler: time,
    logger: silentLogger,
    retryMs: 1000,
  });
  return { time, world, sink, timers, ids: () => sink.commands.map((c) => c.commandId) };
}

const limitedAgent = (resumeAt: string | null, sinceSequence = 42, over = {}) =>
  makeAgent({ status: "limited", limited: { sinceSequence, resumeAt }, ...over });

describe("Timers", () => {
  it("受限的 Agent 到 resumeAt 时提交 limit.resume_due", async () => {
    const h = setup();
    h.world.putAgent(limitedAgent(atMs(10 * MIN)));
    h.timers.start();
    expect(h.timers.armedTimers()).toEqual([{ key: "agent:ag_a", commandId: "cmd:limit:ag_a:42", at: atMs(10 * MIN) }]);
    await h.time.advance(10 * MIN - 1);
    expect(h.sink.commands).toEqual([]);
    await h.time.advance(1);
    expect(h.sink.commands).toEqual([
      {
        commandId: "cmd:limit:ag_a:42",
        actor: "timer",
        issuedAt: atMs(10 * MIN),
        body: { type: "limit.resume_due", payload: { agentId: "ag_a", sinceSequence: 42 } },
      },
    ]);
    expect(h.timers.armedTimers()).toEqual([]);
  });

  it("账号受限到期时提交 account.limit_expired，带着当初的时间", async () => {
    const h = setup();
    h.world.putAccount(makeAccount({ limitedUntil: atMs(5 * MIN) }));
    h.timers.start();
    await h.time.advance(5 * MIN);
    expect(h.sink.commands).toEqual([
      {
        commandId: `cmd:acclimit:acc_1:${atMs(5 * MIN)}`,
        actor: "timer",
        issuedAt: atMs(5 * MIN),
        body: { type: "account.limit_expired", payload: { accountId: "acc_1", limitedUntil: atMs(5 * MIN) } },
      },
    ]);
  });

  it("重启时到期时间已过的立即提交；没有 resumeAt 的不设", async () => {
    const h = setup();
    h.time.set(Date.parse(T0) + 60 * MIN);
    h.world.putAgent(limitedAgent(atMs(10 * MIN)));
    h.world.putAgent(limitedAgent(null, 7, { id: "ag_manual" }));
    h.world.putAccount(makeAccount({ limitedUntil: atMs(30 * MIN) }));
    h.world.putAccount(makeAccount({ id: "acc_free", limitedUntil: null }));
    h.timers.start();
    await h.time.advance(0);
    expect(h.ids().sort()).toEqual([`cmd:acclimit:acc_1:${atMs(30 * MIN)}`, "cmd:limit:ag_a:42"]);
    expect(h.timers.armedTimers()).toEqual([]);
  });

  it("跟着 agent.updated 重新设定：不再受限就撤掉，再次受限按新的序号设定", async () => {
    const h = setup();
    h.timers.start();
    h.world.putAgent(limitedAgent(atMs(10 * MIN), 42));
    expect(h.timers.armedTimers().map((t) => t.commandId)).toEqual(["cmd:limit:ag_a:42"]);
    // 手动续跑：撤销自动续跑
    h.world.putAgent(makeAgent({ status: "running", limited: null }));
    expect(h.timers.armedTimers()).toEqual([]);
    expect(h.time.pending()).toBe(0);
    h.world.putAgent(limitedAgent(atMs(20 * MIN), 50));
    await h.time.advance(20 * MIN);
    expect(h.ids()).toEqual(["cmd:limit:ag_a:50"]);
  });

  it("账号的受限时间被改晚：撤掉旧的，按新的时间设定", async () => {
    const h = setup();
    h.timers.start();
    h.world.putAccount(makeAccount({ limitedUntil: atMs(5 * MIN) }));
    h.world.putAccount(makeAccount({ limitedUntil: atMs(15 * MIN) }));
    await h.time.advance(15 * MIN);
    expect(h.ids()).toEqual([`cmd:acclimit:acc_1:${atMs(15 * MIN)}`]);
  });

  it("同一个快照再来不重复设定；已经提交过的不再提交", async () => {
    const h = setup();
    h.timers.start();
    const a = limitedAgent(atMs(MIN));
    h.world.putAgent(a);
    h.world.putAgent({ ...a, version: a.version + 1 });
    expect(h.time.pending()).toBe(1);
    await h.time.advance(MIN);
    // 决策函数写了 timer.skipped，Agent 还是同一次受限；再收到快照也不再提交
    h.world.putAgent({ ...a, version: a.version + 2 });
    h.timers.rearm();
    await h.time.advance(MIN);
    expect(h.ids()).toEqual(["cmd:limit:ag_a:42"]);
  });

  it("提交抛错时隔一会儿再试", async () => {
    const h = setup();
    let fail = true;
    h.sink.onSubmit = () => {
      if (fail) {
        fail = false;
        throw new Error("busy");
      }
    };
    h.world.putAgent(limitedAgent(atMs(MIN)));
    h.timers.start();
    await h.time.advance(MIN);
    expect(h.sink.commands).toEqual([]);
    await h.time.advance(1000);
    expect(h.ids()).toEqual(["cmd:limit:ag_a:42"]);
  });

  it("rearm() 撤掉读模型里已经不存在的定时器；stop() 清掉全部并退订", async () => {
    const h = setup();
    h.world.putAgent(limitedAgent(atMs(MIN)));
    h.timers.start();
    expect(h.world.listenerCount()).toBe(1);
    // 读模型直接变了（没有经过事件）
    h.world.state.applyEvent({ type: "agent.updated", payload: makeAgent({ status: "queued" }) });
    h.timers.rearm();
    expect(h.timers.armedTimers()).toEqual([]);
    h.world.putAccount(makeAccount({ limitedUntil: atMs(MIN) }));
    expect(h.time.pending()).toBe(1);
    h.timers.stop();
    expect(h.time.pending()).toBe(0);
    expect(h.world.listenerCount()).toBe(0);
    await h.time.advance(10 * MIN);
    expect(h.sink.commands).toEqual([]);
  });
});
