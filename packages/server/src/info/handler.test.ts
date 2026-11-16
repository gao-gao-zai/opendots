// SPDX-License-Identifier: GPL-3.0-or-later
// info.run 放进真的执行器里跑（m2-spec 4.1 第 4 条）：每种结局都只结算一次，不重试。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { effectQueueKey, type EffectBody, type InfoTask } from "@opendots/contracts";
import { createFaux, Gate, gated, ManualTimers } from "../dot/testing/faux.ts";
import { EffectExecutor, STOPPED_MESSAGE } from "../executor/executor.ts";
import { silentLogger } from "../executor/logger.ts";
import { FakeSink, FakeTime, createTestEffectStore, flush } from "../executor/testing.ts";
import type { InfoEffectDeps } from "./deps.ts";
import { createInfoRunHandler } from "./index.ts";
import { deterministicBytes, FakeInfoStore, makeInfoTask, StepClock, T0 } from "./testing/fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(o: { task?: Partial<InfoTask>; steps?: FauxResponseStep[]; deps?: Partial<InfoEffectDeps>; noDeps?: boolean } = {}) {
  const data = mkdtempSync(join(tmpdir(), "od-info-exec-"));
  dirs.push(data);
  const time = new FakeTime(T0);
  const { store: effects } = createTestEffectStore();
  const sink = new FakeSink();
  const { faux, streamSimple } = createFaux();
  faux.setResponses(o.steps ?? []);
  const store = new FakeInfoStore({});
  store.put("infoTasks", makeInfoTask(o.task));
  let resolveCalls = 0;
  const deps: InfoEffectDeps = {
    store,
    sink,
    clock: new StepClock(),
    dataDir: data,
    randomBytes: deterministicBytes(),
    resolveModel: async () => {
      resolveCalls++;
      return { model: faux.getModel() };
    },
    streamSimple,
    redact: (t) => t,
    revealSecret: () => null,
    env: {},
    ssrf: { localAddresses: () => [] },
    timers: new ManualTimers(),
    retryDelaysMs: [10],
    ...o.deps,
  };
  const exec = new EffectExecutor({
    effects,
    sink,
    handlers: { "info.run": createInfoRunHandler(o.noDeps ? undefined : deps) },
    clock: time,
    maxAttempts: () => 5,
    scheduler: time,
    logger: silentLogger,
  });
  const body: EffectBody = { type: "info.run", payload: { infoTaskId: "inf_test1" } };
  const effectId = "eff:1";
  effects.insert({ effectId, commandId: "cmd:test", queueKey: effectQueueKey(body, effectId), body, availableAt: time.now(), createdAt: time.now() });
  const results = () => sink.ofType("effect.result").map((c) => c.body.payload);
  return { time, effects, sink, exec, effectId, results, faux, resolveCalls: () => resolveCalls };
}

describe("info.run 在执行器里", () => {
  it("正常跑完：一条 succeeded 的 effect.result，结果是 completed", async () => {
    const h = setup({ steps: [fauxAssistantMessage(fauxToolCall("submit_result", { summary: "答案" }))] });
    h.exec.start();
    await h.exec.drain();
    const r = h.results();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ effectId: h.effectId, outcome: "succeeded", result: { status: "completed", result: { summary: "答案", submitted: true } }, error: null });
    expect(h.effects.get(h.effectId)).toMatchObject({ status: "succeeded", attemptCount: 1 });
    expect(h.sink.ofType("info.usage")).toHaveLength(1);
  });

  it("执行中被停止：中止模型请求，只结算一次（cancelled，带 stopped 的结果），之后不重试", async () => {
    const gate = new Gate();
    const h = setup({ steps: [gated(gate, fauxAssistantMessage("迟到"))] });
    h.exec.start();
    await gate.entered;
    h.effects.requestStop([h.effectId], h.time.now());
    h.exec.notifyCommitted({ stopRequestedEffectIds: [h.effectId] });
    await h.exec.drain();
    expect(gate.aborted).toBe(true);
    expect(h.results()).toEqual([
      {
        effectId: h.effectId,
        effectType: "info.run",
        outcome: "cancelled",
        result: expect.objectContaining({ status: "stopped", failure: { kind: "stopped", message: "已停止" } }),
        error: STOPPED_MESSAGE,
      },
    ]);
    await h.time.advance(120_000);
    await h.exec.drain({ includeDelayed: true });
    expect(h.results()).toHaveLength(1);
    expect(h.resolveCalls()).toBe(1);
    expect(h.faux.state.callCount).toBe(1);
  });

  it("模型配置抛错、模型调用失败：以 succeeded 结算、结果是 failed，只跑一次", async () => {
    const a = setup({ deps: { resolveModel: async () => Promise.reject(new Error("没有密钥")) } });
    a.exec.start();
    await a.exec.drain({ includeDelayed: true });
    expect(a.results()).toEqual([expect.objectContaining({ outcome: "succeeded", result: expect.objectContaining({ status: "failed", failure: { kind: "model", message: "信息搜集模型用不了：没有密钥" } }) })]);
    expect(a.effects.get(a.effectId)).toMatchObject({ attemptCount: 1 });

    const b = setup({ steps: [fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 unauthorized" })] });
    b.exec.start();
    await b.exec.drain({ includeDelayed: true });
    expect(b.results()).toEqual([expect.objectContaining({ outcome: "succeeded", result: expect.objectContaining({ status: "failed", failure: expect.objectContaining({ kind: "model" }) }) })]);
    expect(b.faux.state.callCount).toBe(1);
  });

  it("内部意外抛错（读状态出错）：收住，以 failed 结算，不重试", async () => {
    let calls = 0;
    const h = setup({
      deps: {
        store: {
          get: (() => {
            calls++;
            throw new Error("数据库坏了");
          }) as never,
          settings: () => {
            throw new Error("数据库坏了");
          },
        },
      },
    });
    h.exec.start();
    await h.exec.drain({ includeDelayed: true });
    await h.time.advance(120_000);
    await h.exec.drain({ includeDelayed: true });
    expect(h.results()).toEqual([expect.objectContaining({ outcome: "succeeded", result: expect.objectContaining({ status: "failed", failure: { kind: "other", message: "信息搜集出错：数据库坏了" } }) })]);
    expect(calls).toBe(1);
  });

  it("settings() 在运行中抛错：同样收住", async () => {
    const store = new FakeInfoStore({});
    store.put("infoTasks", makeInfoTask());
    const h = setup({
      deps: {
        store: {
          get: store.get,
          settings: () => {
            throw new Error("设置读不出来");
          },
        },
      },
    });
    h.exec.start();
    await h.exec.drain({ includeDelayed: true });
    expect(h.results()).toEqual([expect.objectContaining({ outcome: "succeeded", result: expect.objectContaining({ status: "failed", failure: { kind: "other", message: "信息搜集出错：设置读不出来" } }) })]);
  });

  it("没接上运行器、任务不存在、任务已结束或还没开始：直接结算", async () => {
    const none = setup({ noDeps: true });
    none.exec.start();
    await none.exec.drain();
    expect(none.results()[0]).toMatchObject({ outcome: "succeeded", result: { status: "failed", failure: { kind: "other", message: "未实现" } } });

    const missing = setup({ deps: { store: new FakeInfoStore({}) } });
    missing.exec.start();
    await missing.exec.drain();
    expect(missing.results()[0]).toMatchObject({ result: { status: "failed", failure: { kind: "other", message: "找不到信息搜集任务 inf_test1" } } });

    const ended = setup({ task: { status: "stopped" } });
    ended.exec.start();
    await ended.exec.drain();
    expect(ended.results()[0]).toMatchObject({ result: { status: "stopped", failure: { kind: "stopped" } } });
    expect(ended.resolveCalls()).toBe(0);

    const early = setup({ task: { status: "queued" } });
    early.exec.start();
    await early.exec.drain();
    expect(early.results()[0]).toMatchObject({ result: { status: "failed", failure: { kind: "other" } } });
  });

  it("认领前已经标了停止：不跑", async () => {
    const h = setup({ steps: [fauxAssistantMessage("x")] });
    h.effects.requestStop([h.effectId], h.time.now());
    h.exec.start();
    await flush();
    await h.exec.drain();
    expect(h.results().map((r) => r.outcome)).toEqual(["cancelled"]);
    expect(h.resolveCalls()).toBe(0);
  });
});
