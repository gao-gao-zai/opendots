// SPDX-License-Identifier: MIT
// 轮次边界状态机（m4-spec 5.8）：录下的夹具覆盖了常见路径，这里补几种夹具里没有的。
import { describe, expect, it } from "vitest";
import type { TurnOutcome } from "../src/map.ts";
import type { SdkMessage, SdkResultMessage } from "../src/sdk-types.ts";
import { TurnTracker, type TrackerAction } from "../src/turns.ts";

const ok: TurnOutcome = { status: "completed", failure: null, limit: null };
const lifecycle = (uuid: string, state: string): SdkMessage => ({ type: "command_lifecycle", command_uuid: uuid, state });
const result = (uuids: string[] = []): SdkResultMessage => ({ type: "result", subtype: "success", is_error: false, user_message_uuids: uuids });
const terminal = (as: TrackerAction[]) => as.find((a): a is Extract<TrackerAction, { type: "terminal" }> => a.type === "terminal");

describe("TurnTracker", () => {
  it("正常一轮：开始 → result 且推入的消息处理完 → 结束", () => {
    const t = new TurnTracker();
    t.startTurn("turn-1", "u1", "hi");
    expect(t.observe(lifecycle("u1", "started"))).toEqual([]);
    expect(t.isBusy).toBe(true);
    expect(t.turnIdForItems()).toBe("turn-1");
    const as = t.onResult(result(["u1"]), ok);
    expect(as[0]).toEqual({ type: "clear_interrupt_timer" });
    expect(terminal(as)).toEqual({ type: "terminal", turnId: "turn-1", nativeTurnId: "u1", status: "completed", failure: null, limit: null, dropped: [] });
    expect(t.activeTurnId).toBeNull();
  });

  it("已有进行中的轮次时不能再开", () => {
    const t = new TurnTracker();
    t.startTurn("turn-1", "u1", "hi");
    expect(() => t.startTurn("turn-2", "u2", "again")).toThrow();
  });

  it("插话：没有进行中的轮次、轮次编号不对 → no_active_turn；正在中断 → not_steerable", () => {
    const t = new TurnTracker();
    expect(t.steer("turn-1", "s1", "x")).toBe("no_active_turn");
    t.startTurn("turn-1", "u1", "hi");
    expect(t.steer("turn-0", "s1", "x")).toBe("no_active_turn");
    expect(t.steer("turn-1", "s1", "x")).toBe("steered");
    expect(t.requestInterrupt("turn-1")).toBe(true);
    expect(t.steer("turn-1", "s2", "y")).toBe("not_steerable");
    expect(t.requestInterrupt("turn-9")).toBe(false);
  });

  it("result 时插话还没处理：不结束，等 CLI 拿插话开的那段也跑完；结果用最后一段的", () => {
    const t = new TurnTracker();
    t.startTurn("turn-1", "u1", "hi");
    t.observe(lifecycle("u1", "started"));
    t.steer("turn-1", "s1", "late");
    expect(terminal(t.onResult(result(["u1"]), ok))).toBeUndefined();
    expect(t.activeTurnId).toBe("turn-1");
    expect(t.observe(lifecycle("s1", "started"))).toEqual([]);
    expect(t.turnIdForItems()).toBe("turn-1");
    const failed: TurnOutcome = { status: "failed", failure: { kind: "usage_limit", message: "额度" }, limit: { resetsAt: null, message: "额度" } };
    expect(terminal(t.onResult(result(["s1"]), failed))).toMatchObject({ status: "failed", failure: failed.failure, limit: failed.limit });
  });

  it("CLI 自己开的轮次：中断、记日志，消息不记到任何轮次，result 不结束核心的轮次", () => {
    const t = new TurnTracker();
    const as = t.observe({ type: "system", subtype: "init" });
    expect(as.map((a) => a.type)).toEqual(["interrupt", "log"]);
    expect(as[0]).toEqual({ type: "interrupt", reason: "foreign_turn" });
    expect(t.isForeign).toBe(true);
    expect(t.turnIdForItems()).toBeNull();
    expect(t.onResult(result(), ok)).toEqual([]);
    expect(t.isForeign).toBe(false);
    // 进行中的轮次里，CLI 拿不认识的命令开一段，也算外来的。
    t.startTurn("turn-1", "u1", "hi");
    t.observe(lifecycle("u1", "started"));
    expect(terminal(t.onResult(result(["u1"]), ok))).toBeDefined();
    t.startTurn("turn-2", "u2", "hi");
    t.observe(lifecycle("u2", "completed"));
    expect(t.observe(lifecycle("zzz", "started"))[0]).toEqual({ type: "interrupt", reason: "foreign_turn" });
    expect(t.turnIdForItems()).toBeNull();
  });

  it("中断时推入的消息还没开跑就被取消：没有 result 也结束，状态 interrupted，列出丢掉的插话", () => {
    const t = new TurnTracker();
    t.startTurn("turn-1", "u1", "hi");
    t.steer("turn-1", "s1", "STEER");
    expect(t.requestInterrupt("turn-1")).toBe(true);
    expect(t.interruptReceipt(["u1", "s1", "not-ours"])).toEqual([]);
    expect(t.observe(lifecycle("u1", "cancelled"))).toEqual([]);
    const as = t.observe(lifecycle("s1", "cancelled"));
    expect(terminal(as)).toEqual({ type: "terminal", turnId: "turn-1", nativeTurnId: "u1", status: "interrupted", failure: null, limit: null, dropped: ["STEER"] });
  });

  it("中断后 CLI 拿还在队列里的插话开新一段：再中断一次；那段的 result 之后才结束", () => {
    const t = new TurnTracker();
    t.startTurn("turn-1", "u1", "hi");
    t.observe(lifecycle("u1", "started"));
    t.steer("turn-1", "s1", "Q");
    t.requestInterrupt("turn-1");
    expect(t.interruptReceipt(["s1"])).toEqual([]);
    expect(terminal(t.onResult({ ...result(["u1"]), subtype: "error_during_execution" }, { status: "interrupted", failure: null, limit: null }))).toBeUndefined();
    expect(t.observe(lifecycle("s1", "started"))).toEqual([{ type: "interrupt", reason: "queued_after_interrupt" }]);
    const as = t.onResult(result(["s1"]), ok);
    expect(terminal(as)).toMatchObject({ status: "interrupted", dropped: ["Q"] });
  });

  it("压缩推入的消息开的那段不算外来的，也不结束轮次", () => {
    const t = new TurnTracker();
    t.startCompact("c1");
    expect(t.observe(lifecycle("c1", "started"))).toEqual([]);
    expect(t.isForeign).toBe(false);
    expect(t.onResult(result(["c1"]), ok)).toEqual([]);
    // 压缩结束后再来的不认识的轮次就是外来的。
    expect(t.observe({ type: "system", subtype: "init" })[0]).toEqual({ type: "interrupt", reason: "foreign_turn" });
  });

  it("reset 丢掉进行中的轮次", () => {
    const t = new TurnTracker();
    t.startTurn("turn-1", "u1", "hi");
    t.observe(lifecycle("u1", "started"));
    t.reset();
    expect(t.activeTurnId).toBeNull();
    expect(t.isBusy).toBe(false);
  });
});
