// SPDX-License-Identifier: GPL-3.0-or-later
// 机器连不上时动作怎么办（m7-spec 4.8）：MachineUnavailableError 重排、不算尝试次数、10 分钟后再试，
// wakeMachine 提到现在，队列键 machine:<编号> 一台卡住不挡别的，机器删了记失败。
import { describe, expect, it } from "vitest";
import { effectQueueKey, Machine, machineQueueKey, type EffectBody, type EffectRecord, type EventBody } from "@opendots/contracts";
import { MACHINE_UNAVAILABLE_RETRY_MS, MachineUnavailableError, isMachineUnavailableError } from "../remote/errors.ts";
import type { EffectHandlers } from "../types.ts";
import { EffectExecutor, STOPPED_MESSAGE } from "./executor.ts";
import { silentLogger } from "./logger.ts";
import { FakeSink, FakeTime, createTestEffectStore, flush } from "./testing.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
const TEN_MIN = 10 * 60_000;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setup(
  handlers: Partial<EffectHandlers>,
  opts: { maxAttempts?: number; machineOf?: (e: EffectRecord) => string | null } = {},
) {
  const time = new FakeTime(T0);
  const { db, store } = createTestEffectStore();
  const sink = new FakeSink();
  const exec = new EffectExecutor({
    effects: store,
    sink,
    handlers,
    clock: time,
    maxAttempts: () => opts.maxAttempts ?? 2,
    scheduler: time,
    logger: silentLogger,
    ...(opts.machineOf ? { machineOf: opts.machineOf } : {}),
  });
  let n = 0;
  /** queueKey 不给就照 effectQueueKey；machine.* 动作还没进 EffectBody，测试里借别的动作排进机器队列。 */
  function add(body: EffectBody, o: { queueKey?: string; availableAt?: string } = {}): string {
    const effectId = `eff:${++n}`;
    store.insert({
      effectId,
      commandId: "cmd:test",
      queueKey: o.queueKey ?? effectQueueKey(body, effectId),
      body,
      availableAt: o.availableAt ?? time.now(),
      createdAt: time.now(),
    });
    return effectId;
  }
  const results = () => sink.ofType("effect.result").map((c) => c.body.payload);
  return { time, db, store, sink, exec, add, results };
}

const probe: EffectBody = { type: "system.probe", payload: {} };
const checkpoint = (agentId = "ag_r", workspaceId = "ws_r"): EffectBody => ({
  type: "checkpoint.commit",
  payload: { agentId, workspaceId, turnId: "trn_1", turnOrdinal: 1, marker: "stop" },
});

function machineEvent(id: string, state: string, name = "gpu1"): EventBody {
  return {
    type: "machine.updated",
    payload: Machine.parse({
      id,
      name,
      sshAlias: name,
      port: null,
      singleUserAck: true,
      enabled: true,
      hostKeys: [],
      pendingHostKeys: null,
      link: { state, reason: null, since: T0 },
      facts: null,
      identity: null,
      pendingIdentity: null,
      pendingCleanup: null,
      settings: {},
      createdAt: T0,
      updatedAt: T0,
    }),
  };
}

describe("MachineUnavailableError", () => {
  it("带机器编号；同名、带 machineId 的别处副本也认", () => {
    const e = new MachineUnavailableError("mch_1");
    expect(e.machineId).toBe("mch_1");
    expect(e.name).toBe("MachineUnavailableError");
    expect(isMachineUnavailableError(e)).toBe(true);
    const copy = Object.assign(new Error("x"), { name: "MachineUnavailableError", machineId: "mch_2" });
    expect(isMachineUnavailableError(copy)).toBe(true);
    expect(isMachineUnavailableError(Object.assign(new Error("x"), { name: "MachineUnavailableError" }))).toBe(false);
    expect(isMachineUnavailableError(new Error("MachineUnavailableError"))).toBe(false);
    expect(() => new MachineUnavailableError("")).toThrow();
    expect(MACHINE_UNAVAILABLE_RETRY_MS).toBe(TEN_MIN);
  });
});

describe("EffectExecutor：机器连不上（m7-spec 4.8）", () => {
  it("重排、不算尝试次数、10 分钟后再试；连不上多久都不会被记失败", async () => {
    const attempts: number[] = [];
    let up = false;
    const h = setup({
      "system.probe": async (_r, ctx) => {
        attempts.push(ctx.attempt);
        if (!up) throw new MachineUnavailableError("mch_1");
        return { ok: true } as never;
      },
    }, { maxAttempts: 2 });
    const id = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "pending", attemptCount: 0, availableAt: at(TEN_MIN) });
    expect(h.store.get(id)?.lastError).toContain("mch_1");
    // 远远超过 maxAttempts 次也不记失败。
    for (let i = 0; i < 5; i++) {
      await h.time.advance(TEN_MIN);
      await h.exec.drain();
    }
    expect(attempts).toEqual([1, 1, 1, 1, 1, 1]);
    expect(h.store.get(id)).toMatchObject({ status: "pending", attemptCount: 0 });
    expect(h.results()).toEqual([]);
    up = true;
    await h.time.advance(TEN_MIN);
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "succeeded", attemptCount: 1 });
    expect(h.results()).toHaveLength(1);
    await h.exec.stop();
    h.db.close();
  });

  it("普通错误照旧算尝试次数；机器错误不吃掉之前已经用掉的次数", async () => {
    const attempts: number[] = [];
    let n = 0;
    const h = setup({
      "system.probe": async (_r, ctx) => {
        attempts.push(ctx.attempt);
        n++;
        if (n === 1) throw new Error("transient");
        if (n === 2) throw new MachineUnavailableError("mch_1");
        throw new Error("again");
      },
    }, { maxAttempts: 2 });
    const id = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "pending", attemptCount: 1, availableAt: at(1000) });
    await h.time.advance(1000);
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "pending", attemptCount: 1, availableAt: at(1000 + TEN_MIN) });
    await h.time.advance(TEN_MIN);
    await h.exec.drain();
    // 第 2 次真正的尝试失败，用尽 maxAttempts=2。
    expect(attempts).toEqual([1, 2, 2]);
    expect(h.store.get(id)).toMatchObject({ status: "failed", attemptCount: 2 });
    expect(h.results()).toEqual([
      { effectId: id, effectType: "system.probe", outcome: "failed", result: { failureKind: "other", message: "again" }, error: "again" },
    ]);
  });

  it("wakeMachine 把这台机器的动作提到现在；别的机器、本机的不动", async () => {
    const ups = new Set<string>();
    const seen: string[] = [];
    const h = setup({
      "system.probe": async (r) => {
        const m = r.queueKey.slice("machine:".length);
        seen.push(m);
        if (!ups.has(m)) throw new MachineUnavailableError(m);
        return {} as never;
      },
      "workspace.remove": async () => {
        throw new Error("local transient");
      },
    });
    const a = h.add(probe, { queueKey: machineQueueKey("mch_a") });
    const b = h.add(probe, { queueKey: machineQueueKey("mch_b") });
    const local = h.add({ type: "workspace.remove", payload: { workspaceId: "ws_l" } });
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(a)?.availableAt).toBe(at(TEN_MIN));
    expect(h.store.get(b)?.availableAt).toBe(at(TEN_MIN));
    expect(h.store.get(local)?.availableAt).toBe(at(1000));
    await h.time.advance(30_000);
    await h.exec.drain();
    ups.add("mch_a");
    expect(h.exec.wakeMachine("mch_a")).toBe(1);
    await h.exec.drain();
    expect(h.store.get(a)?.status).toBe("succeeded");
    expect(h.store.get(b)).toMatchObject({ status: "pending", availableAt: at(TEN_MIN) });
    // 本机那条在 30 秒里照普通退避重试，wakeMachine 不碰它。
    expect(h.store.get(local)?.attemptCount).toBeGreaterThan(1);
    expect(seen.filter((m) => m === "mch_a")).toHaveLength(2);
    expect(seen.filter((m) => m === "mch_b")).toHaveLength(1);
    // 没有要提前的：返回 0。
    expect(h.exec.wakeMachine("mch_a")).toBe(0);
  });

  it("队列键 machine:<编号>：一台机器卡住不挡别的机器，也不挡同一台机器以外的队列", async () => {
    const order: string[] = [];
    const h = setup({
      "system.probe": async (r) => {
        order.push(r.queueKey);
        if (r.queueKey === "machine:mch_a") throw new MachineUnavailableError("mch_a");
        return {} as never;
      },
    });
    const a1 = h.add(probe, { queueKey: machineQueueKey("mch_a") });
    const a2 = h.add(probe, { queueKey: machineQueueKey("mch_a") });
    const b1 = h.add(probe, { queueKey: machineQueueKey("mch_b") });
    const sys = h.add(probe);
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(b1)?.status).toBe("succeeded");
    expect(h.store.get(sys)?.status).toBe("succeeded");
    // 同一台机器的队列照旧严格按顺序：挪后的队头挡住后面的。
    expect(h.store.get(a1)?.status).toBe("pending");
    expect(h.store.get(a2)).toMatchObject({ status: "pending", attemptCount: 0 });
    expect(order).toEqual(["machine:mch_a", "machine:mch_b", "system"]);
  });

  it("排在别的队列里的动作抛了机器错误：wakeMachine 也认得（内存里记着）", async () => {
    let up = false;
    const h = setup({
      "checkpoint.commit": async () => {
        if (!up) throw new MachineUnavailableError("mch_1", "工作区还有没确认清掉的进程");
        return { commit: null } as never;
      },
    });
    const id = h.add(checkpoint());
    expect(h.store.get(id)?.queueKey).toBe("agent:ag_r");
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "pending", attemptCount: 0, availableAt: at(TEN_MIN), lastError: "工作区还有没确认清掉的进程" });
    up = true;
    expect(h.exec.wakeMachine("mch_other")).toBe(0);
    expect(h.exec.wakeMachine("mch_1")).toBe(1);
    await h.exec.drain();
    expect(h.store.get(id)?.status).toBe("succeeded");
  });

  it("重启后（内存里没记着）靠 machineOf 认出这台机器的动作", async () => {
    const h = setup(
      { "checkpoint.commit": async () => ({ commit: null }) as never },
      { machineOf: (e) => (e.body.type === "checkpoint.commit" && e.body.payload.workspaceId === "ws_r" ? "mch_1" : null) },
    );
    const remote = h.add(checkpoint("ag_r", "ws_r"), { availableAt: at(TEN_MIN) });
    const local = h.add(checkpoint("ag_l", "ws_l"), { availableAt: at(TEN_MIN) });
    h.exec.start();
    await h.exec.drain();
    expect(h.exec.wakeMachine("mch_1")).toBe(1);
    await h.exec.drain();
    expect(h.store.get(remote)?.status).toBe("succeeded");
    expect(h.store.get(local)).toMatchObject({ status: "pending", availableAt: at(TEN_MIN) });
  });

  it("跑的时候机器连上了：抛的机器错误不再挪到 10 分钟后，马上再试", async () => {
    const gate = deferred<void>();
    let calls = 0;
    const h = setup({
      "system.probe": async () => {
        calls++;
        if (calls === 1) {
          await gate.promise;
          throw new MachineUnavailableError("mch_1");
        }
        return {} as never;
      },
    });
    const id = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    h.exec.start();
    await flush();
    expect(h.exec.wakeMachine("mch_1")).toBe(0);
    gate.resolve();
    await h.exec.drain();
    expect(calls).toBe(2);
    expect(h.store.get(id)).toMatchObject({ status: "succeeded", attemptCount: 1 });
  });

  it("notifyCommitted 看到 machine.updated 变成 ready 时唤醒；一直是 ready 的再更新不重复唤醒", async () => {
    let up = false;
    let calls = 0;
    const h = setup({
      "system.probe": async () => {
        calls++;
        if (!up) throw new MachineUnavailableError("mch_1");
        throw new Error("transient");
      },
    }, { maxAttempts: 10 });
    const id = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    h.exec.start();
    await h.exec.drain();
    h.exec.notifyCommitted({ events: [{ body: machineEvent("mch_1", "connecting") }] });
    await h.exec.drain();
    expect(calls).toBe(1);
    up = true;
    h.exec.notifyCommitted({ events: [{ body: machineEvent("mch_1", "ready") }] });
    await h.exec.drain();
    expect(calls).toBe(2);
    // 普通错误退避 1 秒；机器还是 ready 的更新不把退避提前。
    expect(h.store.get(id)).toMatchObject({ status: "pending", availableAt: at(1000) });
    h.exec.notifyCommitted({ events: [{ body: machineEvent("mch_1", "ready") }] });
    await h.exec.drain();
    expect(calls).toBe(2);
    // 掉线再连上：又唤醒一次。
    h.exec.notifyCommitted({ events: [{ body: machineEvent("mch_1", "offline") }] });
    h.exec.notifyCommitted({ events: [{ body: machineEvent("mch_1", "ready") }] });
    await h.exec.drain();
    expect(calls).toBe(3);
  });

  it("G2：服务器上的进程记录结束了（process.updated 不是 running）就唤醒那台机器推迟着的动作；还在跑的、本机的不唤醒", async () => {
    let left = true;
    let calls = 0;
    const h = setup({
      "checkpoint.commit": async () => {
        calls++;
        if (left) throw new MachineUnavailableError("mch_1");
        return {} as never;
      },
    });
    const id = h.add(checkpoint());
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "pending", availableAt: at(TEN_MIN) });
    const proc = (status: string, machineId: string | null): EventBody =>
      ({ type: "process.updated", payload: { id: "prc_1", status, machineId } }) as unknown as EventBody;
    h.exec.notifyCommitted({ events: [{ body: proc("running", "mch_1") }, { body: proc("exited", null) }] });
    await h.exec.drain();
    expect(calls).toBe(1);
    left = false;
    h.exec.notifyCommitted({ events: [{ body: proc("exited", "mch_1") }] });
    await h.exec.drain();
    expect(calls).toBe(2);
    expect(h.store.get(id)).toMatchObject({ status: "succeeded" });
  });

  it("机器删了：这台机器上还没做的动作记失败，说明写原因；别的机器不动", async () => {
    const seen: string[] = [];
    const h = setup({
      "system.probe": async (r) => {
        seen.push(r.queueKey);
        throw new MachineUnavailableError(r.queueKey.slice("machine:".length));
      },
      "checkpoint.commit": async () => {
        throw new MachineUnavailableError("mch_1");
      },
    });
    const a1 = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    const a2 = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    const cp = h.add(checkpoint());
    const b = h.add(probe, { queueKey: machineQueueKey("mch_2") });
    h.exec.start();
    await h.exec.drain();
    h.exec.notifyCommitted({ events: [{ body: machineEvent("mch_1", "offline", "gpu1") }] });
    h.exec.notifyCommitted({ events: [{ body: { type: "machine.deleted", payload: { id: "mch_1" } } }] });
    await h.exec.drain();
    const msg = "机器 gpu1 已删除，这个动作没做";
    for (const id of [a1, a2, cp]) expect(h.store.get(id)).toMatchObject({ status: "failed", lastError: msg });
    expect(h.store.get(b)).toMatchObject({ status: "pending", availableAt: at(TEN_MIN) });
    // a2 没跑过处理函数就记失败。
    expect(seen).toEqual(["machine:mch_1", "machine:mch_2"]);
    expect(h.results().filter((r) => r.outcome === "failed").map((r) => r.effectId).sort()).toEqual([a1, a2, cp].sort());
    expect(h.results().find((r) => r.effectId === a1)).toMatchObject({ result: { failureKind: "other", message: msg }, error: msg });
  });

  it("删机器同一次提交里排的断开照常做（删机器的清理），别的照样记失败（N1 复核 LIFE-3）", async () => {
    const ran: string[] = [];
    const h = setup({
      "machine.connect": async (r) => {
        ran.push(r.body.payload.action);
        return {};
      },
    });
    const connect = h.add({ type: "machine.connect", payload: { machineId: "mch_1", action: "connect" } }, { queueKey: machineQueueKey("mch_1") });
    const disconnect = h.add({ type: "machine.connect", payload: { machineId: "mch_1", action: "disconnect" } }, { queueKey: machineQueueKey("mch_1") });
    h.exec.notifyCommitted({ events: [{ body: { type: "machine.deleted", payload: { id: "mch_1" } } }] });
    h.exec.start();
    await h.exec.drain();
    expect(h.store.get(connect)).toMatchObject({ status: "failed" });
    expect(h.store.get(disconnect)).toMatchObject({ status: "succeeded" });
    expect(ran).toEqual(["disconnect"]);
  });

  it("机器删的时候还在跑的：跑完再抛机器错误就记失败，不再重排", async () => {
    const gate = deferred<void>();
    const h = setup({
      "system.probe": async () => {
        await gate.promise;
        throw new MachineUnavailableError("mch_1");
      },
    });
    const id = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    h.exec.start();
    await flush();
    h.exec.failMachine("mch_1", "机器 mch_1 已删除，这个动作没做");
    expect(h.store.get(id)?.status).toBe("running");
    gate.resolve();
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "failed", lastError: "机器 mch_1 已删除，这个动作没做" });
  });

  it("挪后的动作被停止：照旧以已取消提交", async () => {
    const h = setup({
      "system.probe": async () => {
        throw new MachineUnavailableError("mch_1");
      },
    });
    const id = h.add(probe, { queueKey: machineQueueKey("mch_1") });
    h.exec.start();
    await h.exec.drain();
    h.store.requestStop([id], h.time.now());
    h.exec.wakeMachine("mch_1");
    await h.exec.drain();
    expect(h.store.get(id)).toMatchObject({ status: "cancelled", lastError: STOPPED_MESSAGE });
  });
});
