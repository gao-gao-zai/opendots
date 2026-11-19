// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 A 块对抗审查之后的修复（决策函数这边）：外部大脑的压缩因为暂停停在某个阶段，恢复后接着做（A-COMPACT-STALL，
// m5-spec 2.12）；重启时这样的压缩留着。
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

function createCodexDot(s: CoreSim): string {
  const r = s.run("user", { type: "dot.create", payload: { name: "codex 总管", charter: "统筹", role: "chief", model: null, brain: CODEX } as never });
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
