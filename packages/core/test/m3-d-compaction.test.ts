// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩的决策函数（m3-spec 2.4、7.1～7.12、8.2）：发起、阶段推进、换会话、失败、各种上限、重启对账、巡检跳过。
import { describe, expect, it } from "vitest";
import { upcastEntity } from "../src/index.ts";
import { patrolDueAt } from "../src/patrol.ts";
import { CoreSim, createDot, notificationsOf } from "./m2-a-helpers.ts";

function setup(toolsetVersion?: number) {
  const s = new CoreSim();
  const dotId = createDot(s, { name: "前端", charter: "做前端" }, toolsetVersion);
  return { s, dotId };
}

const sessionOf = (s: CoreSim, dotId: string) => s.get("dotSessions", s.get("dots", dotId).currentSessionId!);

function compact(s: CoreSim, dotId: string, trigger: "threshold" | "emergency" | "manual", extra: Record<string, unknown> = {}) {
  const actor = trigger === "manual" ? "user" : "runtime";
  return s.try(actor, { type: "dot.compact", payload: { dotId, trigger, ...extra } as never });
}

function idOf(r: ReturnType<typeof compact>): string {
  if (!r.ok) throw new Error(`被拒绝：${r.code} ${r.message}`);
  return (r.result as { compactionId: string }).compactionId;
}

function swap(s: CoreSim, compactionId: string, messages = 2) {
  return s.try("runtime", {
    type: "dot.session.compacted",
    payload: {
      compactionId,
      newSession: { systemPrompt: "新系统提示词", tools: [], board: null, toolsetVersion: 3, profileRev: 0, contextTokens: 1234 },
      messages: Array.from({ length: messages }, (_, i) => ({ role: i === 0 ? "user" : "assistant", message: { n: i }, board: null })),
      seedCount: 1,
      cutOrdinal: 5,
    },
  });
}

function turn(s: CoreSim, dotId: string, id: string, purpose: string, end: Record<string, unknown> = {}) {
  const sessionId = s.get("dots", dotId).currentSessionId!;
  s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: id, phase: "start", purpose } as never });
  s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: id, phase: "end", purpose, ...end } as never });
}

describe("发起压缩（dot.compact）", () => {
  it("手动压缩：先存记忆；排 dot.compact；compacting=true、status 不变；再点一次、新开会话都是 409", () => {
    const { s, dotId } = setup();
    const r = compact(s, dotId, "manual");
    const id = idOf(r);
    expect(r.ok && r.result).toEqual({ compactionId: id, status: "saving_memory" });
    const c = s.get("dotCompactions", id);
    expect(c).toMatchObject({ trigger: "manual", status: "saving_memory", memoryFlush: "pending", resume: false, sessionId: sessionOf(s, dotId).id, costUsd: 0 });
    expect(s.get("dots", dotId)).toMatchObject({ compacting: true, status: "idle" });
    expect(s.one("dot.compact").body.payload).toEqual({ dotId, compactionId: id });
    expect(s.one("dot.compact").queueKey).toBe(`dot:${dotId}`);
    expect(compact(s, dotId, "manual")).toMatchObject({ ok: false, code: "conflict", message: "已经在压缩了" });
    expect(s.try("user", { type: "dot.session.start_new", payload: { dotId } })).toMatchObject({ ok: false, code: "conflict" });
    // 你暂停照收（m3-spec 7.7）。
    s.run("user", { type: "dot.pause", payload: { dotId } });
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", compacting: true });
  });

  it("你只能发 manual、resume=false", () => {
    const { s, dotId } = setup();
    expect(compact(s, dotId, "manual", { resume: true })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "dot.compact", payload: { dotId, trigger: "emergency" } })).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("跳过存记忆：紧急压缩、第 2 版工具集、paused / error / context_full", () => {
    const a = setup();
    expect(s(a, "emergency")).toBe("skipped");
    const b = setup(2);
    expect(s(b, "threshold")).toBe("skipped");
    const c = setup();
    c.s.run("user", { type: "dot.pause", payload: { dotId: c.dotId } });
    expect(s(c, "manual")).toBe("skipped");
    function s(x: ReturnType<typeof setup>, trigger: "threshold" | "emergency" | "manual"): string {
      const id = idOf(compact(x.s, x.dotId, trigger, { resume: trigger !== "manual" }));
      expect(x.s.get("dotCompactions", id).status).toBe("summarizing");
      return x.s.get("dotCompactions", id).memoryFlush;
    }
  });

  it("tokensBefore 用负载里的估算，没有时用会话的 lastContextTokens", () => {
    const { s, dotId } = setup();
    turn(s, dotId, "dtn_1", "batch", { contextTokens: 777 });
    const id = idOf(compact(s, dotId, "manual"));
    expect(s.get("dotCompactions", id).tokensBefore).toBe(777);
  });

  it("换会话时拒绝", () => {
    const { s, dotId } = setup();
    s.run("user", { type: "dot.session.start_new", payload: { dotId } });
    expect(compact(s, dotId, "manual")).toMatchObject({ ok: false, code: "conflict", message: "正在换会话" });
  });
});

describe("阶段推进（dot.compaction.update）", () => {
  it("只能往前走；turnIds 合并；花费按轮次加总", () => {
    const { s, dotId } = setup();
    const id = idOf(compact(s, dotId, "threshold", { resume: true, tokensEstimate: 9000 }));
    turn(s, dotId, "dtn_f", "memory_flush", { costUsd: 0.25 });
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "saving_memory", flushFromOrdinal: 3, turnIds: ["dtn_f"] } });
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "summarizing", memoryFlush: "done", turnIds: ["dtn_f"] } });
    turn(s, dotId, "dtn_s", "compaction_summary", { costUsd: 0.5 });
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping", method: "in_prefix", summary: "## Goal", turnIds: ["dtn_s"] } });
    expect(s.get("dotCompactions", id)).toMatchObject({
      status: "swapping",
      memoryFlush: "done",
      flushFromOrdinal: 3,
      method: "in_prefix",
      summary: "## Goal",
      turnIds: ["dtn_f", "dtn_s"],
      costUsd: 0.75,
      tokensBefore: 9000,
    });
    expect(s.try("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "summarizing" } })).toMatchObject({ ok: false, code: "conflict" });
    // 不是 batch 的轮次不改状态
    expect(s.get("dots", dotId).status).toBe("idle");
  });
});

describe("换会话（dot.session.compacted）", () => {
  it("旧会话 ended；新会话沿用信封标记、指回来、种子数、估算标记；序号从 0 排；压缩 completed；唤醒", () => {
    const { s, dotId } = setup();
    const old = sessionOf(s, dotId);
    const id = idOf(compact(s, dotId, "threshold", { resume: true }));
    const wakes = s.pending("dot.wake").length;
    expect(swap(s, id)).toMatchObject({ ok: false, code: "invalid_state" });
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping", summary: "x", method: "in_prefix" } });
    const r = swap(s, id, 3);
    expect(r.ok).toBe(true);
    const sid = (r.ok && (r.result as { sessionId: string }).sessionId) as string;
    expect(s.get("dotSessions", old.id)).toMatchObject({ status: "ended" });
    expect(s.get("dotSessions", sid)).toMatchObject({
      status: "active",
      nonce: old.nonce,
      systemPrompt: "新系统提示词",
      parentSessionId: old.id,
      compactionId: id,
      seedCount: 1,
      contextTokensEstimated: true,
      lastContextTokens: 1234,
      compactFailures: 0,
      toolsetVersion: 3,
    });
    const msgs = s.state.find("dotMessages", { sessionId: sid }, { orderBy: "ordinal" });
    expect(msgs.map((m) => [m.ordinal, m.role, m.excluded, m.board])).toEqual([
      [0, "user", false, null],
      [1, "assistant", false, null],
      [2, "assistant", false, null],
    ]);
    expect(s.get("dotCompactions", id)).toMatchObject({ status: "completed", newSessionId: sid, tokensAfter: 1234, cutOrdinal: 5 });
    expect(s.get("dots", dotId)).toMatchObject({ compacting: false, currentSessionId: sid, status: "idle" });
    expect(s.pending("dot.wake")).toHaveLength(wakes + 1);
    // 重放同一条：已经结束
    expect(swap(s, id)).toMatchObject({ ok: false, code: "conflict" });
  });

  it("暂停的保持 paused、不唤醒；context_full 的回到 idle", () => {
    const { s, dotId } = setup();
    const id = idOf(compact(s, dotId, "manual"));
    s.run("user", { type: "dot.pause", payload: { dotId } });
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping", summary: "x" } });
    s.run("user", { type: "dot.message.send", payload: { dotId, text: "在吗" } });
    const wakes = s.pending("dot.wake").length;
    expect(swap(s, id).ok).toBe(true);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "user", compacting: false });
    expect(s.pending("dot.wake")).toHaveLength(wakes);

    const b = setup();
    const e = idOf(compact(b.s, b.dotId, "emergency", { resume: true }));
    b.s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: e, error: "坏了", toContextFull: true } });
    expect(b.s.get("dots", b.dotId).status).toBe("context_full");
    const m = idOf(compact(b.s, b.dotId, "manual"));
    expect(b.s.get("dotCompactions", m).memoryFlush).toBe("skipped");
    b.s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: m, status: "swapping", summary: "x" } });
    expect(swap(b.s, m).ok).toBe(true);
    expect(b.s.get("dots", b.dotId)).toMatchObject({ status: "idle", compacting: false });
  });
});

describe("失败（dot.compaction.fail）", () => {
  it("自动压缩失败：compactFailures 加一、compaction_failed 通知、唤醒；到 autoFailuresMax 后不再自动压缩，手动照样行", () => {
    const { s, dotId } = setup();
    s.run("user", { type: "settings.update", payload: { patch: { compaction: { autoFailuresMax: 2 } } } });
    for (let i = 0; i < 2; i++) {
      const id = idOf(compact(s, dotId, "threshold", { resume: true }));
      s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: id, error: "摘要请求调用了工具" } });
      expect(s.get("dotCompactions", id)).toMatchObject({ status: "failed", error: "摘要请求调用了工具" });
    }
    expect(sessionOf(s, dotId).compactFailures).toBe(2);
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false });
    expect(notificationsOf(s, "compaction_failed")[0]!.body).toBe("前端 压缩失败：摘要请求调用了工具。它会在原来的会话上继续。");
    expect(s.pending("dot.wake").length).toBeGreaterThan(0);
    expect(compact(s, dotId, "threshold")).toMatchObject({ ok: false, code: "limit_exceeded" });
    const m = idOf(compact(s, dotId, "manual"));
    s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: m, error: "x" } });
    expect(sessionOf(s, dotId).compactFailures).toBe(2);
    // 紧急压缩不受 autoFailuresMax 限制
    expect(compact(s, dotId, "emergency").ok).toBe(true);
  });

  it("紧急压缩失败进 context_full 并通知；手动从 context_full 重试失败仍是 context_full", () => {
    const { s, dotId } = setup();
    const id = idOf(compact(s, dotId, "emergency", { resume: true }));
    s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: id, error: "窗口 2000 token，放不下摘要请求", toContextFull: true } });
    expect(s.get("dots", dotId)).toMatchObject({ status: "context_full", compacting: false });
    expect(notificationsOf(s, "context_full")).toHaveLength(1);
    const m = idOf(compact(s, dotId, "manual"));
    s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: m, error: "又坏了" } });
    expect(s.get("dots", dotId).status).toBe("context_full");
    expect(notificationsOf(s, "compaction_failed")).toHaveLength(1);
    // 通知按失败时的状态说接下来会怎样，不说"在原来的会话上继续"
    expect(notificationsOf(s, "compaction_failed")[0]!.body).toBe('前端 压缩失败：又坏了。上下文还是满的，可以再点"重试压缩"，或者"新开会话"从头开始。');
  });

  it("手动压缩在暂停时失败：通知说恢复后接着做", () => {
    const { s, dotId } = setup();
    s.run("user", { type: "dot.pause", payload: { dotId } });
    const m = idOf(compact(s, dotId, "manual"));
    s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: m, error: "超时" } });
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", compacting: false });
    expect(notificationsOf(s, "compaction_failed")[0]!.body).toBe("前端 压缩失败：超时。它还暂停着，恢复后在原来的会话上继续。");
  });

  it("dot.compact 动作本身失败、压缩没结束的记失败（紧急的进 context_full）", () => {
    const { s, dotId } = setup();
    const id = idOf(compact(s, dotId, "emergency", { resume: true }));
    s.fail(s.one("dot.compact"), "DotRuntime 已经停止");
    expect(s.get("dotCompactions", id)).toMatchObject({ status: "failed" });
    expect(s.get("dotCompactions", id).error).toContain("DotRuntime 已经停止");
    expect(s.get("dots", dotId)).toMatchObject({ status: "context_full", compacting: false });
  });
});

describe("上限", () => {
  it("一次输入只试一次：紧急压缩的新会话还没成功过一次请求，再紧急压缩直接 context_full；成功一次后照常压缩", () => {
    const { s, dotId } = setup();
    const id = idOf(compact(s, dotId, "emergency", { resume: true }));
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping", summary: "x", method: "serialized" } });
    expect(swap(s, id).ok).toBe(true);
    const r = compact(s, dotId, "emergency", { resume: true, tokensEstimate: 5000, contextWindow: 4000 });
    expect(r).toMatchObject({ ok: true, result: { compactionId: null, status: "context_full" } });
    expect(s.get("dots", dotId)).toMatchObject({ status: "context_full", compacting: false });
    expect(notificationsOf(s, "context_full")[0]!.body).toBe('前端 紧急压缩后仍然放不下这一批（约 5000 token，窗口 4000）。可以点"重试压缩"，或者"新开会话"从头开始。');
    expect(s.state.find("dotCompactions", { dotId })).toHaveLength(1);
    // 新开会话后恢复
    s.run("user", { type: "dot.session.start_new", payload: { dotId } });
    expect(s.get("dots", dotId).rotating).toBe(true);

    // 另一个：成功过一次请求（有了读数）以后照常紧急压缩
    const b = setup();
    const e = idOf(compact(b.s, b.dotId, "emergency", { resume: true }));
    b.s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: e, status: "swapping", summary: "x" } });
    swap(b.s, e);
    turn(b.s, b.dotId, "dtn_ok", "batch", { contextTokens: 3000 });
    expect(sessionOf(b.s, b.dotId).contextTokensEstimated).toBe(false);
    expect(idOf(compact(b.s, b.dotId, "emergency", { resume: true }))).toBeTruthy();
  });

  it("每小时次数上限：到了以后 threshold 拒绝，emergency 直接 context_full；手动的不算；过了一小时恢复", () => {
    const { s, dotId } = setup();
    s.run("user", { type: "settings.update", payload: { patch: { compaction: { maxPerHour: 2 } } } });
    for (let i = 0; i < 2; i++) {
      const id = idOf(compact(s, dotId, "threshold"));
      s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: id, error: "x" } });
    }
    const m = idOf(compact(s, dotId, "manual"));
    s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: m, error: "x" } });
    expect(compact(s, dotId, "threshold")).toMatchObject({ ok: false, code: "limit_exceeded" });
    const r = compact(s, dotId, "emergency", { resume: true });
    expect(r).toMatchObject({ ok: true, result: { compactionId: null, status: "context_full" } });
    expect(notificationsOf(s, "context_full")[0]!.body).toContain("一小时内已经压缩了 2 次");
    s.advance(61 * 60 * 1000);
    expect(compact(s, dotId, "manual").ok).toBe(true);
  });

  it("日花费上限：自动、紧急压缩不开始，Dot 自动暂停并通知；手动照样开始", () => {
    const { s, dotId } = setup();
    s.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: 1 } } } });
    turn(s, dotId, "dtn_1", "batch", { costUsd: 1.5 });
    expect(compact(s, dotId, "threshold", { resume: true })).toMatchObject({ ok: true, result: { compactionId: null, status: "paused" } });
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost", compacting: false });
    expect(notificationsOf(s, "dot_auto_paused")).toHaveLength(1);
    expect(compact(s, dotId, "emergency", { resume: true })).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(notificationsOf(s, "dot_auto_paused")).toHaveLength(1);
    expect(compact(s, dotId, "manual").ok).toBe(true);
  });
});

describe("dot.turn.record 的 purpose（m3-spec 7.14 第 4 条）", () => {
  it("不是 batch 的：start 不改成 running；end 出错不进 error、不通知", () => {
    const { s, dotId } = setup();
    const sessionId = sessionOf(s, dotId).id;
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: "dtn_f", phase: "start", purpose: "memory_flush" } });
    expect(s.get("dots", dotId).status).toBe("idle");
    expect(s.get("dotTurns", "dtn_f").purpose).toBe("memory_flush");
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: "dtn_f", phase: "end", purpose: "memory_flush", errorKind: "other", errorMessage: "x" } });
    turn(s, dotId, "dtn_s", "compaction_summary", { errorKind: "retry_exhausted" });
    expect(s.get("dots", dotId).status).toBe("idle");
    expect(notificationsOf(s, "dot_error")).toHaveLength(0);
  });

  it("batch 的上下文超长：running 回到 idle，不进 context_full、不发 usage_warning", () => {
    const { s, dotId } = setup();
    turn(s, dotId, "dtn_1", "batch", { errorKind: "context_overflow", contextTokens: 999_999 });
    expect(s.get("dots", dotId).status).toBe("idle");
    expect(notificationsOf(s, "context_full")).toHaveLength(0);
    expect(notificationsOf(s, "usage_warning")).toHaveLength(0);
  });
});

describe("压缩期间", () => {
  it("Dot 的工具调用不因 compacting 被拒（callerDot）", () => {
    const { s, dotId } = setup();
    idOf(compact(s, dotId, "manual"));
    const r = s.try("dot", {
      type: "memory.create",
      payload: { dotId, type: "fact", title: "t", description: "d", body: "b", origin: "self", originRef: null, reason: "r", by: "dot" } as never,
    });
    expect(r.ok).toBe(true);
  });

  it("巡检跳过，理由是正在压缩", () => {
    const { s, dotId } = setup();
    idOf(compact(s, dotId, "manual"));
    expect(patrolDueAt(s.state, s.get("dots", dotId), Date.parse(s.now), 10)).toBe("正在压缩");
  });
});

describe("重启对账（m3-spec 7.10、8.8 第 2 条）", () => {
  it("有排着的 dot.compact 的照常接着做，重启摘要里写一行；compacting 却没有动作的记失败", () => {
    const { s, dotId } = setup();
    const b = createDot(s, { name: "后端", charter: "做后端" });
    idOf(compact(s, dotId, "manual"));
    const orphan = idOf(compact(s, b, "threshold"));
    // 模拟"数据被手动改过"：b 的动作已经没了
    s.state.setEffectStatus(s.one("dot.compact", (e) => (e.body.payload as { dotId: string }).dotId === b).effectId, "succeeded", s.now);
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expect(s.get("dots", dotId).compacting).toBe(true);
    expect(s.get("dots", b).compacting).toBe(false);
    expect(s.get("dotCompactions", orphan)).toMatchObject({ status: "failed", error: "重启时没有找到进行中的压缩" });
    expect(notificationsOf(s, "restart_summary")[0]!.body).toContain("1 个 Dot 的压缩在重启后接着做。");
  });
});

describe("摘要覆盖的起点（整体审查 restart-emergency-coveredfrom-lost）", () => {
  it("发起时为 null；推进到 swapping 时和摘要一起存下，没给的不动；旧事件里没有这个字段的补 null", () => {
    const { s, dotId } = setup();
    const id = idOf(compact(s, dotId, "emergency", { resume: true }));
    expect(s.get("dotCompactions", id).coveredFrom).toBeNull();
    s.run("runtime", {
      type: "dot.compaction.update",
      payload: { compactionId: id, status: "swapping", summary: "## 摘要", method: "serialized", coveredFrom: "2026-11-17T10:00:00+08:00" },
    });
    expect(s.get("dotCompactions", id)).toMatchObject({ status: "swapping", coveredFrom: "2026-11-17T10:00:00+08:00" });
    const { coveredFrom: _drop, ...old } = s.get("dotCompactions", id);
    expect(upcastEntity("dotCompactions", old as never).coveredFrom).toBeNull();
  });
});
