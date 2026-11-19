// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 A 块对抗审查之后的修复（决策函数这边）：外部大脑的压缩因为暂停停在某个阶段，恢复后接着做（A-COMPACT-STALL，
// m5-spec 2.12）；重启时这样的压缩留着。登录方式不明的外部大脑 Dot 设了上限时通知一次（场景 159，m5-spec 2.15）。
import { CODEX_RUNTIME_ID, TOOLSET_VERSION, type CommandBodyInput, type DotSession } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { CoreSim } from "./m2-a-helpers.ts";
import { ensureBuiltin, probeResult } from "./m4-a-helpers.ts";

const CODEX = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null } as const;

function codexReady(s: CoreSim) {
  ensureBuiltin(s);
  probeResult(s, CODEX_RUNTIME_ID, {
    version: "0.169.0",
    dotToolCheck: { version: "0.169.0", model: "gpt-5.5", configFingerprint: "sha256:x", ok: true, visibleTools: ["mcp__opendots_dot/capabilities"], message: null, checkedAt: "2026-11-19T00:00:00.000Z" },
  });
}

let nonces = 0;

function createCodexDot(s: CoreSim, extra: Record<string, unknown> = {}): string {
  const r = s.run("user", { type: "dot.create", payload: { name: "codex 总管", charter: "统筹", role: "chief", model: null, brain: CODEX, ...extra } as never });
  const dotId = (r.result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
  s.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: null, newSession: { nonce: `nr${String(++nonces).padStart(5, "0")}`, systemPrompt: "sys", tools: [], toolsetVersion: TOOLSET_VERSION } },
  });
  s.succeed(rot);
  return dotId;
}

const sessionOf = (s: CoreSim, dotId: string): DotSession => s.get("dotSessions", s.get("dots", dotId).currentSessionId!);

/** 开一次阈值压缩，它的 dot.compact 动作做完了（运行时因为暂停停在了某个阶段，动作照常返回）。 */
function stalledCompaction(s: CoreSim, dotId: string): string {
  const r = s.run("runtime", { type: "dot.compact", payload: { dotId, trigger: "threshold", tokensEstimate: 160_000 } } as CommandBodyInput);
  const id = (r.result as { compactionId: string }).compactionId;
  s.run("user", { type: "dot.pause", payload: { dotId } } as CommandBodyInput);
  s.succeed(s.one("dot.compact", (e) => (e.body.payload as { compactionId: string }).compactionId === id));
  return id;
}

const compactEffects = (s: CoreSim, id: string) => s.pending("dot.compact", (e) => (e.body.payload as { compactionId: string }).compactionId === id);

describe("外部大脑的压缩因为暂停停在某个阶段（A-COMPACT-STALL，m5-spec 2.12）", () => {
  it("你恢复：再排一个 dot.compact，从停下的阶段接着做", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const id = stalledCompaction(s, dotId);
    expect(compactEffects(s, id)).toHaveLength(0);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", compacting: true });
    s.run("user", { type: "dot.resume", payload: { dotId } } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", compacting: true });
    expect(compactEffects(s, id)).toHaveLength(1);
    expect(s.get("dotCompactions", id).status).toBe("saving_memory");
  });

  it("额度到点自动恢复（dot.limit_resume_due）也接着做", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const r = s.run("runtime", { type: "dot.compact", payload: { dotId, trigger: "threshold", tokensEstimate: 160_000 } } as CommandBodyInput);
    const id = (r.result as { compactionId: string }).compactionId;
    const at = new Date(Date.parse(s.now) + 60 * 60 * 1000).toISOString();
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: at } } as CommandBodyInput);
    s.succeed(s.one("dot.compact"));
    s.advance(61 * 60 * 1000);
    s.run("timer", { type: "dot.limit_resume_due", payload: { dotId, pausedUntil: at } } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", compacting: true });
    expect(compactEffects(s, id)).toHaveLength(1);
  });

  it("重启时留着（不记失败），恢复后接着做", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const id = stalledCompaction(s, dotId);
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expect(s.get("dotCompactions", id).status).toBe("saving_memory");
    expect(s.get("dots", dotId)).toMatchObject({ compacting: true, status: "paused" });
    s.run("user", { type: "dot.resume", payload: { dotId } } as CommandBodyInput);
    expect(compactEffects(s, id)).toHaveLength(1);
    expect(sessionOf(s, dotId).compactFailures).toBe(0);
  });
});

describe("外部大脑越过硬线的紧急压缩失败也记次数（A-COMPACT-4，m5-spec 2.12 第二层兜底）", () => {
  it("失败记进 compactFailures；到两倍上限再越线进 context_full", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const max = s.state.settings().compaction.autoFailuresMax;
    for (let i = 0; i < 2 * max; i++) {
      s.advance(61 * 60 * 1000);
      const r = s.run("runtime", { type: "dot.compact", payload: { dotId, trigger: "emergency", tokensEstimate: 175_000 } } as CommandBodyInput);
      const id = (r.result as { compactionId: string }).compactionId;
      expect(id).toEqual(expect.any(String));
      s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: id, error: "对方的压缩没有成功" } } as CommandBodyInput);
      expect(sessionOf(s, dotId).compactFailures).toBe(i + 1);
    }
    s.advance(61 * 60 * 1000);
    const r = s.run("runtime", { type: "dot.compact", payload: { dotId, trigger: "emergency", tokensEstimate: 175_000 } } as CommandBodyInput);
    expect(r.result).toEqual({ compactionId: null, status: "context_full" });
    expect(s.get("dots", dotId).status).toBe("context_full");
  });

  it("紧急压缩后第一条真实读数仍 ≥ 触发点：算效果不好；你点的手动压缩不算", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const sessionId = sessionOf(s, dotId).id;
    const done = (trigger: "emergency" | "manual") => {
      const r = s.run(trigger === "manual" ? "user" : "runtime", { type: "dot.compact", payload: { dotId, trigger, tokensEstimate: 175_000 } } as CommandBodyInput);
      const id = (r.result as { compactionId: string }).compactionId;
      s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "summarizing", method: "native" } } as CommandBodyInput);
      s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping" } } as CommandBodyInput);
      s.run("runtime", { type: "dot.session.usage", payload: { dotId, sessionId, contextTokens: 160_000, quality: "exact" } } as CommandBodyInput);
      return id;
    };
    const a = done("emergency");
    expect(s.get("dotCompactions", a).tokensAfter).toBe(160_000);
    expect(sessionOf(s, dotId).compactFailures).toBe(1);
    s.advance(61 * 60 * 1000);
    done("manual");
    expect(sessionOf(s, dotId).compactFailures).toBe(1);
  });
});

describe("登录方式不明的外部大脑 Dot（场景 159，m5-spec 2.15、6.1）", () => {
  let turnNo = 0;
  function turn(s: CoreSim, dotId: string): void {
    const sessionId = sessionOf(s, dotId).id;
    const dotTurnId = `dtn_ua${String(++turnNo).padStart(4, "0")}`;
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId, phase: "start", purpose: "batch", costSource: "unknown_auth" } } as CommandBodyInput);
    s.run("runtime", {
      type: "dot.turn.record",
      payload: { dotId, sessionId, dotTurnId, phase: "end", errorKind: null, errorMessage: null, inputTokens: 2_000, outputTokens: 50, costUsd: null, contextTokens: 2_000, purpose: "batch", costSource: "unknown_auth" },
    } as CommandBodyInput);
  }
  const untracked = (s: CoreSim) => s.state.find("notifications", { kind: "cost_untracked" });

  it("这个 Dot 设了上限：cost_untracked 通知一次（每个条目一次），挂在这个 Dot 上", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s, { budget: { daily: { kind: "usd", usd: 5 } } });
    turn(s, dotId);
    turn(s, dotId);
    expect(untracked(s)).toEqual([expect.objectContaining({ id: `ntf:cost_untracked:${CODEX_RUNTIME_ID}`, dotId })]);
  });

  it("没设上限：不通知", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    turn(s, dotId);
    expect(untracked(s)).toHaveLength(0);
  });
});
