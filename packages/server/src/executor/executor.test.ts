// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { effectQueueKey, type EffectBody, type EffectRecord } from "@opendots/contracts";
import { EffectFatalError, type EffectContext, type EffectHandlers } from "../types.ts";
import { EffectExecutor, STOPPED_MESSAGE } from "./executor.ts";
import { silentLogger, type Logger } from "./logger.ts";
import { FakeSink, FakeTime, createTestEffectStore, flush } from "./testing.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 等信号中止后拒绝。 */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new Error("aborted"));
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

function setup(handlers: Partial<EffectHandlers>, opts: { maxAttempts?: number; logger?: Logger; canStart?: (e: EffectRecord) => boolean } = {}) {
  const time = new FakeTime(T0);
  const { db, store } = createTestEffectStore();
  const sink = new FakeSink();
  const exec = new EffectExecutor({
    effects: store,
    sink,
    handlers,
    clock: time,
    maxAttempts: () => opts.maxAttempts ?? 5,
    scheduler: time,
    logger: opts.logger ?? silentLogger,
    canStart: opts.canStart,
  });
  let n = 0;
  function add(body: EffectBody, o: { availableAt?: string; createdAt?: string } = {}): string {
    const effectId = `eff:${++n}`;
    store.insert({
      effectId,
      commandId: "cmd:test",
      queueKey: effectQueueKey(body, effectId),
      body,
      availableAt: o.availableAt ?? time.now(),
      createdAt: o.createdAt ?? time.now(),
    });
    return effectId;
  }
  const results = () => sink.ofType("effect.result").map((c) => c.body.payload);
  return { time, db, store, sink, exec, add, results };
}

const send = (agentId: string, text = "hi"): EffectBody => ({
  type: "agent.send",
  payload: { agentId, turnId: "agt_1", text, outboxIds: [] },
});
const steer = (text: string, outboxIds: string[], turnId = "agt_1"): EffectBody => ({
  type: "agent.steer",
  payload: { agentId: "ag_a", turnId, text, outboxIds },
});
const wsRemove = (workspaceId = "ws_1"): EffectBody => ({ type: "workspace.remove", payload: { workspaceId } });

describe("EffectExecutor", () => {
  it("写入资源尚未放行时保留 pending、不消耗重试，停止动作仍可运行，提交变化后重试认领", async () => {
    let allowed = false;
    const seen: string[] = [];
    const h = setup({
      "workspace.remove": async () => { seen.push("write"); return {}; },
      "process.terminate": async () => { seen.push("stop"); return { terminated: [] }; },
    }, { canStart: (e) => e.body.type !== "workspace.remove" || allowed });
    const write = h.add(wsRemove());
    h.add({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: "ag_1", reason: "stop" } });
    h.exec.start();
    await flush();
    expect(seen).toEqual(["stop"]);
    expect(h.store.get(write)).toMatchObject({ status: "pending", attemptCount: 0 });
    allowed = true;
    h.exec.notifyCommitted();
    await h.exec.drain();
    expect(seen).toEqual(["stop", "write"]);
    expect(h.store.get(write)).toMatchObject({ status: "succeeded", attemptCount: 1 });
    await h.exec.stop();
    h.db.close();
  });

  it("跨队列检查与认领保持同步，前一个写入效果 running 期间不能被第二个越过", async () => {
    const firstDone = deferred<{}>();
    const seen: string[] = [];
    let h: ReturnType<typeof setup>;
    h = setup({ "workspace.remove": async (e) => {
      seen.push(e.body.payload.workspaceId);
      return seen.length === 1 ? firstDone.promise : {};
    } }, { canStart: () => !h.store.listOpen().some((e) => e.status === "running") });
    h.add(wsRemove("ws_a"));
    const second = h.add(wsRemove("ws_b"));
    h.exec.start();
    await flush();
    expect(seen).toEqual(["ws_a"]);
    expect(h.store.get(second)?.status).toBe("pending");
    firstDone.resolve({});
    await h.exec.drain();
    expect(seen).toEqual(["ws_a", "ws_b"]);
    await h.exec.stop();
    h.db.close();
  });

  it("执行动作并提交成功结果，然后标为 succeeded", async () => {
    const seen: { record: EffectRecord; ctx: EffectContext }[] = [];
    const h = setup({
      "workspace.remove": async (record, ctx) => {
        seen.push({ record, ctx });
        return {};
      },
    });
    const id = h.add(wsRemove());
    h.exec.start();
    await h.exec.drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.ctx.attempt).toBe(1);
    expect(seen[0]!.record.body).toEqual(wsRemove());
    expect(h.sink.commands).toEqual([
      {
        commandId: `cmd:eff:${id}`,
        actor: "executor",
        issuedAt: T0,
        body: {
          type: "effect.result",
          payload: { effectId: id, effectType: "workspace.remove", outcome: "succeeded", result: {}, error: null },
        },
      },
    ]);
    expect(h.store.get(id)).toMatchObject({ status: "succeeded", attemptCount: 1, completedAt: T0 });
  });

  it("同一队列严格按顺序、一次一个；不同队列并发", async () => {
    const log: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const gated = (name: string) => {
      log.push(`start ${name}`);
      const d = deferred<void>();
      gates.set(name, d);
      return d.promise.then(() => {
        log.push(`end ${name}`);
        return {};
      });
    };
    const h = setup({
      "agent.send": (r) => gated(`send:${r.body.payload.agentId}:${r.body.payload.text}`),
      "agent.interrupt": (r) => gated(`interrupt:${r.body.payload.agentId}`),
    });
    h.add(send("ag_a", "1"));
    h.add({ type: "agent.interrupt", payload: { agentId: "ag_a", turnId: "agt_1" } });
    h.add(send("ag_b", "1"));
    h.exec.start();
    await flush();
    expect(log).toEqual(["start send:ag_a:1", "start send:ag_b:1"]);
    gates.get("send:ag_a:1")!.resolve();
    await flush();
    expect(log).toEqual(["start send:ag_a:1", "start send:ag_b:1", "end send:ag_a:1", "start interrupt:ag_a"]);
    gates.get("interrupt:ag_a")!.resolve();
    gates.get("send:ag_b:1")!.resolve();
    await h.exec.drain();
    expect(h.results().map((r) => r.outcome)).toEqual(["succeeded", "succeeded", "succeeded"]);
  });

  it("组内按 created_at 再按 rowid 排序", async () => {
    const order: string[] = [];
    const h = setup({
      "agent.send": async (r) => {
        order.push(r.body.payload.text);
        return {};
      },
    });
    h.add(send("ag_a", "later"), { createdAt: at(1000) });
    h.add(send("ag_a", "first"), { createdAt: at(0) });
    h.add(send("ag_a", "second"), { createdAt: at(0) });
    h.time.set(at(1000));
    h.exec.start();
    await h.exec.drain();
    expect(order).toEqual(["first", "second", "later"]);
  });

  it("还没到 available_at 的不跑；drain 不等它；到点由定时器唤醒，不轮询", async () => {
    const ran: string[] = [];
    const h = setup({
      "workspace.remove": async (r) => {
        ran.push(r.effectId);
        return {};
      },
    });
    const id = h.add(wsRemove(), { availableAt: at(5000) });
    h.exec.start();
    await h.exec.drain();
    expect(ran).toEqual([]);
    expect(h.time.nextAt()).toBe(Date.parse(at(5000)));
    expect(h.time.pending()).toBe(1);
    await h.time.advance(4999);
    expect(ran).toEqual([]);
    await h.time.advance(1);
    await h.exec.drain();
    expect(ran).toEqual([id]);
    expect(h.time.pending()).toBe(0);
  });

  it("drain({ includeDelayed }) 等到还没到时间的也跑完", async () => {
    const h = setup({ "workspace.remove": async () => ({}) });
    h.add(wsRemove(), { availableAt: at(2000) });
    h.exec.start();
    let done = false;
    const p = h.exec.drain({ includeDelayed: true }).then(() => {
      done = true;
    });
    await flush();
    expect(done).toBe(false);
    await h.time.advance(2000);
    await p;
    expect(h.results()).toHaveLength(1);
  });

  it("提交后 notifyCommitted 唤醒调度", async () => {
    const h = setup({ "workspace.remove": async () => ({}) });
    h.exec.start();
    await h.exec.drain();
    const id = h.add(wsRemove());
    await flush();
    expect(h.store.get(id)!.status).toBe("pending");
    h.exec.notifyCommitted({ effects: [{ effectId: id }] });
    await h.exec.drain();
    expect(h.store.get(id)!.status).toBe("succeeded");
  });

  it("失败按指数退避重试，成功后只提交一次结果", async () => {
    const attempts: number[] = [];
    const h = setup({
      "workspace.remove": async (_r, ctx) => {
        attempts.push(ctx.attempt);
        if (ctx.attempt < 3) throw new Error(`boom ${ctx.attempt}`);
        return {};
      },
    });
    const id = h.add(wsRemove());
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "pending", attemptCount: 1, lastError: "boom 1", availableAt: at(1000) });
    await h.time.advance(1000);
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "pending", attemptCount: 2, lastError: "boom 2", availableAt: at(3000) });
    await h.time.advance(2000);
    await h.exec.drain();
    expect(attempts).toEqual([1, 2, 3]);
    expect(h.store.get(id)).toMatchObject({ status: "succeeded", attemptCount: 3 });
    expect(h.results()).toEqual([
      { effectId: id, effectType: "workspace.remove", outcome: "succeeded", result: {}, error: null },
    ]);
  });

  it("退避中的队头挡住同一队列后面的动作", async () => {
    const order: string[] = [];
    const h = setup({
      "agent.send": async (r, ctx) => {
        order.push(`${r.body.payload.text}#${ctx.attempt}`);
        if (r.body.payload.text === "a" && ctx.attempt === 1) throw new Error("transient");
        return {};
      },
    });
    h.add(send("ag_a", "a"));
    h.add(send("ag_a", "b"));
    h.exec.start();
    await h.exec.drain();
    expect(order).toEqual(["a#1"]);
    await h.time.advance(1000);
    await h.exec.drain();
    expect(order).toEqual(["a#1", "a#2", "b#1"]);
  });

  it("重试用尽后以失败提交", async () => {
    const h = setup(
      {
        "workspace.remove": async () => {
          throw new Error("boom");
        },
      },
      { maxAttempts: 2 },
    );
    const id = h.add(wsRemove());
    h.exec.start();
    await h.exec.drain();
    // 第一次失败后在等退避
    expect(h.results()).toEqual([]);
    await h.time.advance(1000);
    await h.exec.drain();
    expect(h.results()).toEqual([
      {
        effectId: id,
        effectType: "workspace.remove",
        outcome: "failed",
        result: { failureKind: "other", message: "boom" },
        error: "boom",
      },
    ]);
    expect(h.store.get(id)).toMatchObject({ status: "failed", attemptCount: 2, lastError: "boom" });
  });

  it("EffectFatalError 不重试，直接失败并带上分类", async () => {
    let calls = 0;
    const h = setup({
      "agent.start": async () => {
        calls++;
        throw new EffectFatalError("config_mismatch", "sandbox mismatch");
      },
    });
    const id = h.add({ type: "agent.start", payload: { agentId: "ag_a", generation: 1, turnId: "agt_1", text: "go" } });
    h.exec.start();
    await h.exec.drain();
    expect(calls).toBe(1);
    expect(h.results()).toEqual([
      {
        effectId: id,
        effectType: "agent.start",
        outcome: "failed",
        result: { failureKind: "config_mismatch", message: "sandbox mismatch" },
        error: "sandbox mismatch",
      },
    ]);
    expect(h.store.get(id)!.status).toBe("failed");
  });

  it("没有处理函数时以失败提交", async () => {
    const h = setup({});
    const id = h.add(wsRemove());
    h.exec.start();
    await h.exec.drain();
    expect(h.results()).toEqual([
      {
        effectId: id,
        effectType: "workspace.remove",
        outcome: "failed",
        result: { failureKind: "other", message: "no handler for workspace.remove" },
        error: "no handler for workspace.remove",
      },
    ]);
  });

  it("执行中被停止：中止信号，以已取消提交，不重试", async () => {
    let calls = 0;
    let signal: AbortSignal | null = null;
    const h = setup({
      "check_run.execute": (_r, ctx) => {
        calls++;
        signal = ctx.signal;
        return untilAborted(ctx.signal);
      },
    });
    const id = h.add({
      type: "check_run.execute",
      payload: { checkRunId: "chk_1", agentId: "ag_a", workspaceId: "ws_1", kind: "check" },
    });
    h.exec.start();
    await flush();
    expect(h.exec.runningEffectIds()).toEqual([id]);
    // 总线：提交 agent.stop，标记 stop_requested，然后通知执行器
    h.store.requestStop([id], h.time.now());
    h.exec.notifyCommitted({ stopRequestedEffectIds: [id] });
    await h.exec.drain();
    expect(signal!.aborted).toBe(true);
    expect(calls).toBe(1);
    expect(h.results()).toEqual([
      { effectId: id, effectType: "check_run.execute", outcome: "cancelled", result: null, error: STOPPED_MESSAGE },
    ]);
    expect(h.store.get(id)).toMatchObject({ status: "cancelled", stopRequested: true });
    await h.time.advance(120_000);
    expect(calls).toBe(1);
  });

  it("表里标了已被停止，处理函数随后成功返回：仍以已取消提交，并带上它的结果", async () => {
    const gate = deferred<void>();
    const h = setup({
      "check_run.execute": async () => {
        await gate.promise;
        return { status: "cancelled", results: [], artifacts: [] };
      },
    });
    const id = h.add({
      type: "check_run.execute",
      payload: { checkRunId: "chk_1", agentId: "ag_a", workspaceId: "ws_1", kind: "check" },
    });
    h.exec.start();
    await flush();
    h.store.requestStop([id], h.time.now());
    gate.resolve();
    await h.exec.drain();
    expect(h.results()).toEqual([
      {
        effectId: id,
        effectType: "check_run.execute",
        outcome: "cancelled",
        result: { status: "cancelled", results: [], artifacts: [] },
        error: STOPPED_MESSAGE,
      },
    ]);
  });

  it("执行中失败但已被停止：不重试，以已取消提交", async () => {
    const gate = deferred<void>();
    const h = setup({
      "workspace.init": async () => {
        await gate.promise;
        throw new Error("killed");
      },
    });
    const id = h.add({ type: "workspace.init", payload: { workspaceId: "ws_1", checkRunId: "chk_1" } });
    h.exec.start();
    await flush();
    h.store.requestStop([id], h.time.now());
    h.exec.notifyCommitted({ stopRequestedEffectIds: [id] });
    gate.resolve();
    await h.exec.drain({ includeDelayed: true });
    expect(h.results().map((r) => r.outcome)).toEqual(["cancelled"]);
    expect(h.store.get(id)!.status).toBe("cancelled");
  });

  it("S7 取消等待仍保留明确未发凭据，状态为取消且不重试", async () => {
    let calls = 0;
    const h = setup({ "agent.send": async (_r, ctx) => {
      calls++;
      try { return await untilAborted(ctx.signal); }
      catch { throw new EffectFatalError("managed_not_sent", "private detail"); }
    } });
    const id = h.add(send("ag_a"));
    h.exec.start();
    await flush();
    h.store.requestStop([id], h.time.now());
    h.exec.notifyCommitted({ stopRequestedEffectIds: [id] });
    await h.exec.drain({ includeDelayed: true });
    expect(calls).toBe(1);
    expect(h.results()).toMatchObject([{ effectId: id, outcome: "cancelled", result: { failureKind: "managed_not_sent" } }]);
    expect(JSON.stringify(h.results())).not.toContain("private detail");
  });

  it("执行中的动作被 cancelEffectIds 取消：同样中止并以已取消提交", async () => {
    const h = setup({ "agent.send": (_r, ctx) => untilAborted(ctx.signal) });
    const id = h.add(send("ag_a"));
    h.exec.start();
    await flush();
    h.exec.notifyCommitted({ cancelEffectIds: [id] });
    await h.exec.drain();
    expect(h.results().map((r) => [r.effectId, r.outcome])).toEqual([[id, "cancelled"]]);
  });

  it("认领时已经标了 stop_requested 的不执行，直接以已取消提交", async () => {
    let calls = 0;
    const h = setup({
      "workspace.remove": async () => {
        calls++;
        return {};
      },
    });
    const id = h.add(wsRemove());
    h.store.requestStop([id], h.time.now());
    h.exec.start();
    await h.exec.drain();
    expect(calls).toBe(0);
    expect(h.results().map((r) => r.outcome)).toEqual(["cancelled"]);
  });

  it("总线取消的 pending 动作不执行、不提交结果", async () => {
    const ran: string[] = [];
    const h = setup({
      "agent.send": async (r) => {
        ran.push(r.body.payload.text);
        return {};
      },
    });
    h.add(send("ag_a", "keep"));
    const dropped = h.add(send("ag_a", "drop"));
    h.store.cancelPending([dropped], h.time.now());
    h.exec.start();
    await h.exec.drain();
    expect(ran).toEqual(["keep"]);
    expect(h.results().map((r) => r.effectId)).not.toContain(dropped);
  });

  it("插话合并：连着的、到时间的 agent.steer 合成一次调用，每条都提交同样的结果", async () => {
    const calls: EffectRecord[] = [];
    const order: string[] = [];
    const h = setup({
      "agent.steer": async (r) => {
        calls.push(r);
        order.push(`steer:${r.body.payload.text}`);
        return { steerResult: "steered", outboxIds: r.body.payload.outboxIds };
      },
      "agent.interrupt": async () => {
        order.push("interrupt");
        return {};
      },
    });
    const s1 = h.add(steer("a", ["o1"]));
    const s2 = h.add(steer("b", ["o2", "o3"], "agt_other"));
    const s3 = h.add(steer("c", ["o4"]));
    const i1 = h.add({ type: "agent.interrupt", payload: { agentId: "ag_a", turnId: "agt_1" } });
    const s4 = h.add(steer("d", ["o5"]));
    h.exec.start();
    await h.exec.drain();
    expect(order).toEqual(["steer:a\n\nb\n\nc", "interrupt", "steer:d"]);
    expect(calls[0]).toMatchObject({
      effectId: s1,
      body: { type: "agent.steer", payload: { agentId: "ag_a", turnId: "agt_1", text: "a\n\nb\n\nc", outboxIds: ["o1", "o2", "o3", "o4"] } },
    });
    const merged = { steerResult: "steered", outboxIds: ["o1", "o2", "o3", "o4"] };
    expect(h.results()).toEqual([
      { effectId: s1, effectType: "agent.steer", outcome: "succeeded", result: merged, error: null },
      { effectId: s2, effectType: "agent.steer", outcome: "succeeded", result: merged, error: null },
      { effectId: s3, effectType: "agent.steer", outcome: "succeeded", result: merged, error: null },
      { effectId: i1, effectType: "agent.interrupt", outcome: "succeeded", result: {}, error: null },
      { effectId: s4, effectType: "agent.steer", outcome: "succeeded", result: { steerResult: "steered", outboxIds: ["o5"] }, error: null },
    ]);
    for (const id of [s1, s2, s3, i1, s4]) expect(h.store.get(id)!.status).toBe("succeeded");
  });

  it("插话合并只取已经到时间的", async () => {
    const texts: string[] = [];
    const h = setup({
      "agent.steer": async (r) => {
        texts.push(r.body.payload.text);
        return { steerResult: "steered", outboxIds: r.body.payload.outboxIds };
      },
    });
    h.add(steer("a", ["o1"]), { availableAt: at(300) });
    h.add(steer("b", ["o2"]), { availableAt: at(400) });
    h.add(steer("c", ["o3"]), { availableAt: at(300) });
    h.exec.start();
    await h.time.advance(300);
    await h.exec.drain();
    expect(texts).toEqual(["a"]);
    await h.time.advance(100);
    await h.exec.drain();
    expect(texts).toEqual(["a", "b\n\nc"]);
  });

  it("合并的插话失败时一起退避重试，再一起合并", async () => {
    const calls: { text: string; attempt: number }[] = [];
    const h = setup({
      "agent.steer": async (r, ctx) => {
        calls.push({ text: r.body.payload.text, attempt: ctx.attempt });
        if (ctx.attempt === 1) throw new Error("busy");
        return { steerResult: "no_active_turn", outboxIds: r.body.payload.outboxIds };
      },
    });
    const s1 = h.add(steer("a", ["o1"]));
    const s2 = h.add(steer("b", ["o2"]));
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(s1)).toMatchObject({ status: "pending", attemptCount: 1, availableAt: at(1000) });
    expect(h.store.get(s2)).toMatchObject({ status: "pending", attemptCount: 1, availableAt: at(1000) });
    await h.time.advance(1000);
    await h.exec.drain();
    expect(calls).toEqual([
      { text: "a\n\nb", attempt: 1 },
      { text: "a\n\nb", attempt: 2 },
    ]);
    expect(h.results().map((r) => [r.effectId, r.outcome])).toEqual([
      [s1, "succeeded"],
      [s2, "succeeded"],
    ]);
  });

  it("立即执行的 process.terminate 不等 Agent 队列", async () => {
    const gate = deferred<void>();
    const ran: string[] = [];
    const h = setup({
      "agent.send": async () => {
        ran.push("send");
        await gate.promise;
        return {};
      },
      "process.terminate": async () => {
        ran.push("terminate");
        return { terminated: ["prc_1"] };
      },
    });
    h.add(send("ag_a"));
    const t = h.add({
      type: "process.terminate",
      payload: { processId: null, ownerKind: "agent", ownerId: "ag_a", reason: "stop" },
    });
    expect(h.store.get(t)!.queueKey).toBe(`immediate:${t}`);
    h.exec.start();
    await flush();
    expect(ran).toEqual(["send", "terminate"]);
    expect(h.store.get(t)!.status).toBe("succeeded");
    gate.resolve();
    await h.exec.drain();
  });

  it("提交结果抛错：退避后只重新提交，不重跑处理函数", async () => {
    let calls = 0;
    const h = setup({
      "workspace.remove": async () => {
        calls++;
        return {};
      },
    });
    let failures = 1;
    h.sink.onSubmit = () => {
      if (failures-- > 0) throw new Error("db busy");
    };
    const id = h.add(wsRemove());
    h.exec.start();
    await flush();
    expect(h.store.get(id)!.status).toBe("running");
    expect(h.results()).toEqual([]);
    await h.time.advance(1000);
    await h.exec.drain();
    expect(calls).toBe(1);
    expect(h.results()).toHaveLength(1);
    expect(h.store.get(id)!.status).toBe("succeeded");
  });

  it("结果被拒绝也标为结束，并记一条警告", async () => {
    const warnings: string[] = [];
    const h = setup(
      { "workspace.remove": async () => ({}) },
      { logger: { warn: (m) => warnings.push(m), error: () => {} } },
    );
    h.sink.onSubmit = (cmd) => ({ status: "rejected", commandId: cmd.commandId, code: "conflict", message: "nope", duplicate: false });
    const id = h.add(wsRemove());
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(id)!.status).toBe("succeeded");
    expect(warnings).toHaveLength(1);
  });

  it("recoverOnStart：已被停止的以已取消提交，其余退回 pending 再执行", async () => {
    const ran: string[] = [];
    const h = setup({
      "workspace.remove": async (r) => {
        ran.push(r.effectId);
        return {};
      },
      "workspace.init": async () => ({ status: "passed", results: [], message: null }),
    });
    const stopped = h.add({ type: "workspace.init", payload: { workspaceId: "ws_2", checkRunId: "chk_1" } });
    const resumed = h.add(wsRemove("ws_1"));
    const behind = h.add(wsRemove("ws_1"));
    h.db.prepare("UPDATE effects SET status = 'running', attempt_count = 1 WHERE effect_id IN (?, ?)").run(stopped, resumed);
    h.db.prepare("UPDATE effects SET stop_requested = 1 WHERE effect_id = ?").run(stopped);
    // 恢复之前：上次留下的 running 挡住它的队列
    h.exec.start();
    await h.exec.drain();
    expect(ran).toEqual([]);
    await h.exec.recoverOnStart();
    await h.exec.drain();
    expect(h.results()[0]).toEqual({
      effectId: stopped,
      effectType: "workspace.init",
      outcome: "cancelled",
      result: null,
      error: STOPPED_MESSAGE,
    });
    expect(h.store.get(stopped)!.status).toBe("cancelled");
    expect(ran).toEqual([resumed, behind]);
    expect(h.store.get(resumed)).toMatchObject({ status: "succeeded", attemptCount: 2 });
  });

  it("stop({ abort: true })：中止的动作不提交、保持 running，留给重启恢复", async () => {
    const h = setup({ "workspace.remove": (_r, ctx) => untilAborted(ctx.signal) });
    const id = h.add(wsRemove());
    h.exec.start();
    await flush();
    await h.exec.stop({ abort: true });
    expect(h.results()).toEqual([]);
    expect(h.store.get(id)!.status).toBe("running");
    expect(h.time.pending()).toBe(0);
  });

  it("stop() 之后不再认领新的动作", async () => {
    const h = setup({ "workspace.remove": async () => ({}) });
    h.exec.start();
    await h.exec.stop();
    const id = h.add(wsRemove());
    h.exec.notifyCommitted({ effects: [{ effectId: id }] });
    await h.exec.drain();
    expect(h.store.get(id)!.status).toBe("pending");
  });
});
