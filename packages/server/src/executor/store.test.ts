// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { EffectBody } from "@opendots/contracts";
import { mergeSteers, takeSteerBatch } from "./steer.ts";
import { createTestEffectStore } from "./testing.ts";
import { defaultBackoff } from "./backoff.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = "2026-01-01T00:00:01.000Z";
const body: EffectBody = { type: "workspace.remove", payload: { workspaceId: "ws_1" } };

function seeded() {
  const h = createTestEffectStore();
  const add = (effectId: string, createdAt = T0, b: EffectBody = body) =>
    h.store.insert({ effectId, commandId: "cmd:x", queueKey: "workspace:ws_1", body: b, availableAt: T0, createdAt });
  return { ...h, add };
}

describe("SqliteEffectStore", () => {
  it("listOpen 只给 pending / running，按 created_at、rowid 排序", () => {
    const h = seeded();
    h.add("eff:b", T1);
    h.add("eff:a", T0);
    h.add("eff:c", T0);
    h.add("eff:done", T0);
    h.store.finish("eff:done", "succeeded", null, T0);
    expect(h.store.listOpen().map((r) => r.effectId)).toEqual(["eff:a", "eff:c", "eff:b"]);
    expect(h.store.get("eff:a")).toEqual({
      effectId: "eff:a",
      commandId: "cmd:x",
      queueKey: "workspace:ws_1",
      body,
      status: "pending",
      attemptCount: 0,
      stopRequested: false,
      availableAt: T0,
      lastError: null,
      createdAt: T0,
      updatedAt: T0,
      completedAt: null,
    });
  });

  it("payload_json 存整条 body 时也能读回", () => {
    const h = seeded();
    h.db
      .prepare(
        "INSERT INTO effects (effect_id, command_id, queue_key, effect_type, payload_json, status, available_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
      )
      .run("eff:whole", "cmd:x", "workspace:ws_1", "workspace.remove", JSON.stringify(body), T0, T0, T0);
    expect(h.store.get("eff:whole")!.body).toEqual(body);
  });

  it("claim 只认领 pending，attempt_count 加一", () => {
    const h = seeded();
    h.add("eff:a");
    expect(h.store.claim("eff:a", T1)).toMatchObject({ status: "running", attemptCount: 1, updatedAt: T1 });
    expect(h.store.claim("eff:a", T1)).toBeNull();
    h.store.requeue("eff:a", T1, "boom", T1);
    expect(h.store.get("eff:a")).toMatchObject({ status: "pending", availableAt: T1, lastError: "boom" });
    expect(h.store.claim("eff:a", T1)!.attemptCount).toBe(2);
  });

  it("finish 不覆盖总线已经取消的；last_error 为空时保留旧的", () => {
    const h = seeded();
    h.add("eff:a");
    h.add("eff:b");
    h.store.claim("eff:a", T0);
    h.store.requeue("eff:a", T0, "first", T0);
    h.store.claim("eff:a", T0);
    h.store.finish("eff:a", "succeeded", null, T1);
    expect(h.store.get("eff:a")).toMatchObject({ status: "succeeded", lastError: "first", completedAt: T1 });
    h.store.cancelPending(["eff:b"], T0);
    h.store.finish("eff:b", "failed", "late", T1);
    expect(h.store.get("eff:b")).toMatchObject({ status: "cancelled", lastError: null, completedAt: T0 });
  });

  it("requestStop 标记 stop_requested；cancelPending 不动 running 的", () => {
    const h = seeded();
    h.add("eff:a");
    h.store.claim("eff:a", T0);
    h.store.cancelPending(["eff:a"], T1);
    h.store.requestStop(["eff:a"], T1);
    expect(h.store.get("eff:a")).toMatchObject({ status: "running", stopRequested: true });
  });
});

describe("插话合并", () => {
  const steer = (id: string, text: string, outboxIds: string[], availableAt = T0) => ({
    effectId: id,
    commandId: "cmd:x",
    queueKey: "agent:ag_a",
    body: { type: "agent.steer" as const, payload: { agentId: "ag_a", turnId: `agt_${id}`, text, outboxIds } },
    status: "pending" as const,
    attemptCount: 0,
    stopRequested: false,
    availableAt,
    lastError: null,
    createdAt: T0,
    updatedAt: T0,
    completedAt: null,
  });
  const now = Date.parse(T0);

  it("只取紧跟在队头后面、到时间、没被停止的 agent.steer", () => {
    const rows = [steer("1", "a", []), steer("2", "b", []), { ...steer("3", "c", []), stopRequested: true }, steer("4", "d", [])];
    expect(takeSteerBatch(rows, now).map((r) => r.effectId)).toEqual(["1", "2"]);
    expect(takeSteerBatch([steer("1", "a", []), steer("2", "b", [], T1)], now).map((r) => r.effectId)).toEqual(["1"]);
    expect(takeSteerBatch([], now)).toEqual([]);
  });

  it("只有一条时原样返回；多条时拼接文本和 outboxIds", () => {
    const one = steer("1", "a", ["o1"]);
    expect(mergeSteers([one])).toBe(one);
    expect(mergeSteers([one, steer("2", "b", ["o2"])]).body).toEqual({
      type: "agent.steer",
      payload: { agentId: "ag_a", turnId: "agt_1", text: "a\n\nb", outboxIds: ["o1", "o2"] },
    });
  });
});

describe("SqliteEffectStore：机器连不上（m7-spec 4.8）", () => {
  it("requeue 带 refundAttempt 时退回这次认领的尝试，不低于 0", () => {
    const h = seeded();
    h.add("eff:a");
    h.store.claim("eff:a", T0);
    h.store.requeue("eff:a", T1, "machine down", T0, { refundAttempt: true });
    expect(h.store.get("eff:a")).toMatchObject({ status: "pending", attemptCount: 0, availableAt: T1, lastError: "machine down" });
    h.store.claim("eff:a", T0);
    h.store.requeue("eff:a", T1, "boom", T0);
    expect(h.store.get("eff:a")).toMatchObject({ attemptCount: 1 });
    h.db.exec("UPDATE effects SET status = 'running', attempt_count = 0 WHERE effect_id = 'eff:a'");
    h.store.requeue("eff:a", T1, "x", T0, { refundAttempt: true });
    expect(h.store.get("eff:a")).toMatchObject({ status: "pending", attemptCount: 0 });
  });

  it("bringForward 只提前还在 pending、时间更晚的", () => {
    const h = seeded();
    const T2 = "2026-01-01T00:10:00.000Z";
    h.store.insert({ effectId: "eff:later", commandId: "cmd:x", queueKey: "machine:mch_1", body, availableAt: T2, createdAt: T0 });
    h.store.insert({ effectId: "eff:due", commandId: "cmd:x", queueKey: "machine:mch_1", body, availableAt: T0, createdAt: T0 });
    h.store.insert({ effectId: "eff:run", commandId: "cmd:x", queueKey: "machine:mch_1", body, availableAt: T2, createdAt: T0 });
    h.store.claim("eff:run", T0);
    expect(h.store.bringForward("eff:later", T1, T1)).toBe(true);
    expect(h.store.get("eff:later")).toMatchObject({ availableAt: T1, updatedAt: T1 });
    expect(h.store.bringForward("eff:due", T1, T1)).toBe(false);
    expect(h.store.get("eff:due")?.availableAt).toBe(T0);
    expect(h.store.bringForward("eff:run", T1, T1)).toBe(false);
    expect(h.store.get("eff:run")?.availableAt).toBe(T2);
  });
});

describe("defaultBackoff", () => {
  it("1、2、4 秒……最多 60 秒", () => {
    expect([1, 2, 3, 4, 6, 7, 20].map(defaultBackoff)).toEqual([1000, 2000, 4000, 8000, 32000, 60000, 60000]);
  });
});
