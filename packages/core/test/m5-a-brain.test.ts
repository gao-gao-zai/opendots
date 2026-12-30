// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 A 块的决策函数（m5-spec 2.1、2.2、2.11、2.12、13.1）：外部大脑的 Dot（建、改、换大脑的接替）、会话绑定和代数、
// 不在轮次里的读数、主动压缩（native）的收尾和补发、对方自己压缩、压缩后第一条真实读数、接替出来的新会话。
import { CLIENT_COMMAND_SCOPE, CODEX_RUNTIME_ID, TOOLSET_VERSION, ids, type CommandBodyInput, type CommandType, type DotSession } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { Draft } from "../src/draft.ts";
import { brainNeedsHandover } from "../src/handlers/dot.ts";
import { dotWakeLimited } from "../src/handlers/dotmail-deliver.ts";
import { deliver } from "../src/handlers/helpers.ts";
import { externalUsageLimits, windowOverrideOf } from "../src/handlers/compaction.ts";
import { CoreSim, MODEL, createDot, notificationsOf, setupA } from "./m2-a-helpers.ts";
import { enableClaude, ensureBuiltin, probeResult } from "./m4-a-helpers.ts";

const CODEX = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null } as const;

function toolCheck(over: Record<string, unknown> = {}) {
  return { version: "0.169.0", model: "gpt-5.5", configFingerprint: "sha256:x", ok: true, visibleTools: ["mcp__opendots_dot/capabilities"], message: null, checkedAt: "2026-11-19T00:00:00.000Z", ...over };
}

/** Codex 条目检测为可用、dotToolCheck 通过（或者照 check 给的）。 */
function codexReady(s: CoreSim, check: Record<string, unknown> | null = toolCheck()) {
  ensureBuiltin(s);
  probeResult(s, CODEX_RUNTIME_ID, { version: "0.169.0", ...(check ? { dotToolCheck: check } : {}) });
}

let nonces = 0;

/** 建一个外部大脑的 Dot 并开好第一个会话（会话的 brain 是决策函数从 Dot 上抄的快照）。 */
function createCodexDot(s: CoreSim, extra: Record<string, unknown> = {}): string {
  const r = s.run("user", { type: "dot.create", payload: { name: "codex 总管", charter: "统筹", role: "chief", model: null, brain: CODEX, ...extra } as never });
  const dotId = (r.result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
  s.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: null, newSession: { nonce: `nx${String(++nonces).padStart(5, "0")}`, systemPrompt: "sys", tools: [], toolsetVersion: TOOLSET_VERSION } },
  });
  s.succeed(rot);
  return dotId;
}

const sessionOf = (s: CoreSim, dotId: string): DotSession => s.get("dotSessions", s.get("dots", dotId).currentSessionId!);

function bind(s: CoreSim, dotId: string, payload: Record<string, unknown>) {
  return s.try("runtime", { type: "dot.session.bind", payload: { dotId, sessionId: sessionOf(s, dotId).id, ...payload } } as CommandBodyInput);
}

function usage(s: CoreSim, dotId: string, contextTokens: number, quality: "exact" | "estimate", extra: Record<string, unknown> = {}) {
  return s.run("runtime", { type: "dot.session.usage", payload: { dotId, sessionId: sessionOf(s, dotId).id, contextTokens, quality, ...extra } } as CommandBodyInput);
}

function compactId(r: ReturnType<CoreSim["try"]>): string {
  if (!r.ok) throw new Error(`被拒绝：${r.code} ${r.message}`);
  return (r.result as { compactionId: string }).compactionId;
}

describe("建外部大脑的 Dot（dot.create）", () => {
  it("Codex 条目核对通过：Dot.model 为空、brain 照存；第一个会话的 brain 是快照", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    expect(s.get("dots", dotId)).toMatchObject({ model: null, brain: { kind: "codex", runtimeId: CODEX_RUNTIME_ID } });
    expect(sessionOf(s, dotId)).toMatchObject({ brain: { kind: "codex", runtimeId: CODEX_RUNTIME_ID }, brainGeneration: 0, nativeThreadId: null });
  });

  it("dotToolCheck 没核对过、版本对不上、没通过的条目不能选（失败即关闭，m5-spec 3.3）", () => {
    const payload = { name: "x", charter: "y", role: "chief", model: null, brain: CODEX } as never;
    const a = new CoreSim();
    codexReady(a, null);
    expect(a.try("user", { type: "dot.create", payload })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("还没有核对过") });
    const b = new CoreSim();
    codexReady(b, toolCheck({ version: "0.168.0" }));
    expect(b.try("user", { type: "dot.create", payload })).toMatchObject({ ok: false, code: "invalid_state" });
    const c = new CoreSim();
    codexReady(c, toolCheck({ ok: false, visibleTools: ["apply_patch"], message: "多出来的工具：apply_patch" }));
    expect(c.try("user", { type: "dot.create", payload })).toMatchObject({
      ok: false,
      code: "invalid_state",
      message: "Codex 0.169.0 的自带工具关不干净：多出来的工具：apply_patch",
    });
  });

  it("D-308 的退路：勾了\"我知道它可能执行只读命令\"时核对没通过的 Codex 也能选；没核对过、版本对不上的照样不能选", () => {
    const bad = toolCheck({ ok: false, visibleTools: ["apply_patch"], message: "多出来的工具：apply_patch" });
    const ack = { ...CODEX, readOnlyCommandsAck: true };
    const payload = (brain: unknown) => ({ name: "x", charter: "y", role: "chief", model: null, brain }) as never;
    const a = new CoreSim();
    codexReady(a, bad);
    // 没勾：照样拒绝。
    expect(a.try("user", { type: "dot.create", payload: payload(CODEX) })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("关不干净") });
    const r = a.try("user", { type: "dot.create", payload: payload(ack) });
    expect(r.ok).toBe(true);
    expect(a.get("dots", (r as { result: { dotId: string } }).result.dotId).brain).toMatchObject({ kind: "codex", readOnlyCommandsAck: true });
    const b = new CoreSim();
    codexReady(b, null);
    expect(b.try("user", { type: "dot.create", payload: payload(ack) })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("还没有核对过") });
    const c = new CoreSim();
    codexReady(c, toolCheck({ version: "0.168.0", ok: false }));
    expect(c.try("user", { type: "dot.create", payload: payload(ack) })).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("退路只放行多出了自带工具的结论；核对没跑成、Dot 的工具不对的勾了也不行，要先重新核对（网页审查 F-04）", () => {
    const ack = { ...CODEX, readOnlyCommandsAck: true };
    const payload = (brain: unknown) => ({ name: "x", charter: "y", role: "chief", model: null, brain }) as never;
    const extra = new CoreSim();
    codexReady(extra, toolCheck({ ok: false, visibleTools: ["exec"], message: "多出来的工具：exec", failure: "extra_tools", extraTools: ["exec"] }));
    // 没勾：照第 3.3 节写"Codex <版本> 的自带工具关不干净：<多出来的工具>"
    expect(extra.try("user", { type: "dot.create", payload: payload(CODEX) })).toMatchObject({ ok: false, message: "Codex 0.169.0 的自带工具关不干净：exec" });
    expect(extra.try("user", { type: "dot.create", payload: payload(ack) }).ok).toBe(true);
    const timeout = new CoreSim();
    codexReady(timeout, toolCheck({ ok: false, message: "核对超时（120000 毫秒）", failure: "not_run" }));
    for (const brain of [CODEX, ack]) {
      expect(timeout.try("user", { type: "dot.create", payload: payload(brain) })).toMatchObject({
        ok: false,
        code: "invalid_state",
        message: 'Codex 0.169.0 的自带工具没核对成：核对超时（120000 毫秒），请先在条目页"重新核对"',
      });
    }
    const dotTools = new CoreSim();
    codexReady(dotTools, toolCheck({ ok: false, message: "关掉自带工具以后，Dot 的 MCP 工具 capabilities 调不通", failure: "dot_tools" }));
    expect(dotTools.try("user", { type: "dot.create", payload: payload(ack) })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("Dot 的工具不对") });
  });

  it("D-308 的勾选：勾上、收回都不接替；核对不过时收回照样可以，别的改动照样要核对", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    // 条目重新核对，没通过。
    probeResult(s, CODEX_RUNTIME_ID, { version: "0.169.0", dotToolCheck: toolCheck({ ok: false, message: "多出来的工具：exec" }) });
    const ack = { ...CODEX, readOnlyCommandsAck: true };
    expect(s.try("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX, contextWindow: 100_000 } } } as CommandBodyInput)).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.run("user", { type: "dot.update", payload: { dotId, brain: ack } } as CommandBodyInput).result).toEqual({ dotId });
    expect(s.get("dots", dotId)).toMatchObject({ compacting: false, brain: { readOnlyCommandsAck: true } });
    // 勾着的时候改窗口覆盖：照样过。
    s.run("user", { type: "dot.update", payload: { dotId, brain: { ...ack, contextWindow: 100_000 } } } as CommandBodyInput);
    // 收回（别的一字不差）：核对不过也过，不接替。
    expect(s.run("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX, contextWindow: 100_000 } } } as CommandBodyInput).result).toEqual({ dotId });
    expect(s.get("dots", dotId)).toMatchObject({ compacting: false, brain: { readOnlyCommandsAck: false, contextWindow: 100_000 } });
    // 收回的同时改别的：要核对，不过。
    s.run("user", { type: "dot.update", payload: { dotId, brain: { ...ack, contextWindow: 100_000 } } } as CommandBodyInput);
    expect(s.try("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX, contextWindow: 120_000 } } } as CommandBodyInput)).toMatchObject({ ok: false, code: "invalid_state" });
    expect(brainNeedsHandover(ack, { ...ack, readOnlyCommandsAck: false })).toBe(false);
  });

  it("外部大脑时 model 必须为空；条目种类对不上、ACP、停用的都拒绝", () => {
    const s = new CoreSim();
    codexReady(s);
    expect(s.try("user", { type: "dot.create", payload: { name: "x", charter: "y", model: MODEL, brain: CODEX } as never })).toMatchObject({ ok: false, code: "bad_request" });
    expect(
      s.try("user", { type: "dot.create", payload: { name: "x", charter: "y", model: null, brain: { ...CODEX, kind: "claude" } } as never }),
    ).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("不是 claude") });
    expect(
      s.try("user", { type: "dot.create", payload: { name: "x", charter: "y", model: null, brain: { ...CODEX, runtimeId: "rt:acp:deepseek-harness" } } as never }),
    ).toMatchObject({ ok: false, code: "bad_request", message: "ACP 条目不能当 Dot 的大脑" });
    expect(
      s.try("user", { type: "dot.create", payload: { name: "x", charter: "y", model: null, brain: { ...CODEX, runtimeId: "rt_nope" } } as never }),
    ).toMatchObject({ ok: false, code: "not_found" });
    s.run("user", { type: "runtime.update", payload: { runtimeId: CODEX_RUNTIME_ID, enabled: false } } as CommandBodyInput);
    expect(s.try("user", { type: "dot.create", payload: { name: "x", charter: "y", model: null, brain: CODEX } as never })).toMatchObject({
      ok: false,
      code: "invalid_state",
      message: expect.stringContaining("已停用"),
    });
  });

  it("巡检间隔按大脑核对：Codex 不看缓存；Claude 按 1 小时缓存（m5-spec 2.15）", () => {
    const s = new CoreSim();
    codexReady(s);
    const prj = s.run("user", { type: "project.create", payload: { name: "demo", rootPath: "/tmp/demo", isGitRepo: true, defaultBranch: "main" } })
      .result as { projectId: string };
    const spec = { name: "专员", charter: "做事", projectIds: [prj.projectId], model: null };
    expect(s.try("user", { type: "dot.create", payload: { ...spec, brain: CODEX, patrolIntervalMin: 240 } as never }).ok).toBe(true);
    expect(s.try("user", { type: "dot.create", payload: { ...spec, name: "专员2", brain: CODEX, patrolIntervalMin: 3 } as never })).toMatchObject({ ok: false });
    enableClaude(s);
    const claude = { ...CODEX, kind: "claude", runtimeId: "rt:claude" };
    expect(s.try("user", { type: "dot.create", payload: { ...spec, name: "专员3", brain: claude, patrolIntervalMin: 56 } as never })).toMatchObject({
      ok: false,
      code: "bad_request",
      message: expect.stringContaining("55 分钟"),
    });
    expect(s.try("user", { type: "dot.create", payload: { ...spec, name: "专员4", brain: claude, patrolIntervalMin: 55 } as never }).ok).toBe(true);
  });

  it("老事件没有 brain：读出来是 API 大脑", () => {
    const s = new CoreSim();
    const dotId = createDot(s, { name: "前端", charter: "做前端" });
    expect(s.get("dots", dotId).brain).toEqual({ kind: "api" });
    expect(sessionOf(s, dotId).brain).toEqual({ kind: "api" });
  });
});

describe("探测结果和存着的 dotToolCheck（runtime.probe_result，m5-spec 3.1、3.3：版本变了才重跑）", () => {
  const payload = { name: "x", charter: "y", role: "chief", model: null, brain: CODEX } as never;
  const checkOf = (s: CoreSim) => s.get("agentRuntimes", CODEX_RUNTIME_ID).status.dotToolCheck ?? null;

  it("版本没变、是 ready、探测结果没带：留着存着的结论，Codex 照样能选（不等服务重跑核对）", () => {
    const s = new CoreSim();
    codexReady(s);
    const before = checkOf(s);
    probeResult(s, CODEX_RUNTIME_ID, { version: "0.169.0", models: ["gpt-5.5"] });
    expect(checkOf(s)).toEqual(before);
    expect(s.get("agentRuntimes", CODEX_RUNTIME_ID).status).toMatchObject({ state: "ready", version: "0.169.0", models: ["gpt-5.5"] });
    expect(s.try("user", { type: "dot.create", payload })).toMatchObject({ ok: true });
  });

  it("没通过的结论也一样留着（换了 Codex 的配置由开线程时的配置指纹管）", () => {
    const s = new CoreSim();
    codexReady(s, toolCheck({ ok: false, failure: "extra_tools", extraTools: ["exec"], message: "多出来的工具：exec" }));
    probeResult(s, CODEX_RUNTIME_ID, { version: "0.169.0" });
    expect(checkOf(s)).toMatchObject({ ok: false, failure: "extra_tools", version: "0.169.0" });
  });

  it("版本变了、没探测出版本：清掉（下一次 ready 的探测以后服务重跑）", () => {
    const a = new CoreSim();
    codexReady(a);
    probeResult(a, CODEX_RUNTIME_ID, { version: "0.170.0" });
    expect(checkOf(a)).toBeNull();
    expect(a.try("user", { type: "dot.create", payload })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("还没有核对过") });
    const b = new CoreSim();
    codexReady(b);
    probeResult(b, CODEX_RUNTIME_ID, { state: "not_installed", version: null });
    expect(checkOf(b)).toBeNull();
  });

  it("不是 ready（没登录、探测本身出错，版本照旧）：清掉，失败即关闭", () => {
    for (const state of ["needs_auth", "error", "unknown"] as const) {
      const s = new CoreSim();
      codexReady(s);
      probeResult(s, CODEX_RUNTIME_ID, { state, version: "0.169.0", message: "x" });
      expect(checkOf(s), state).toBeNull();
      // 回到 ready 也不会凭空回来：要服务重跑
      probeResult(s, CODEX_RUNTIME_ID, { version: "0.169.0" });
      expect(checkOf(s), state).toBeNull();
    }
  });

  it("探测结果自己带了（服务跑完核对提交的）：用新的，不管存着的；带 null 就是清掉", () => {
    const s = new CoreSim();
    codexReady(s);
    const fresh = toolCheck({ model: "gpt-5.4", configFingerprint: "sha256:y", checkedAt: "2026-11-20T00:00:00.000Z" });
    probeResult(s, CODEX_RUNTIME_ID, { version: "0.169.0", dotToolCheck: fresh });
    expect(checkOf(s)).toEqual(fresh);
    probeResult(s, CODEX_RUNTIME_ID, { version: "0.169.0", dotToolCheck: null });
    expect(checkOf(s)).toBeNull();
  });
});

describe("会话绑定（dot.session.bind）", () => {
  it("brainGeneration 只增不减：相等、更小都拒绝（m5-spec 2.2、12.2）", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    expect(bind(s, dotId, { brainGeneration: 1, pending: true })).toMatchObject({ ok: true, result: { brainGeneration: 1 } });
    expect(sessionOf(s, dotId)).toMatchObject({ brainGeneration: 1, nativeThreadPending: true, nativeThreadId: null });
    expect(bind(s, dotId, { brainGeneration: 1 })).toMatchObject({ ok: false, code: "conflict" });
    expect(bind(s, dotId, { brainGeneration: 0 })).toMatchObject({ ok: false, code: "conflict" });
    expect(bind(s, dotId, { brainGeneration: 3 }).ok).toBe(true);
    expect(sessionOf(s, dotId).brainGeneration).toBe(3);
  });

  it("线程编号绑定后不能换成别的；同一个照收；pending 清掉", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    expect(bind(s, dotId, { nativeThreadId: "thr_1", pending: false }).ok).toBe(true);
    expect(sessionOf(s, dotId)).toMatchObject({ nativeThreadId: "thr_1", nativeThreadPending: false });
    expect(bind(s, dotId, { nativeThreadId: "thr_1" }).ok).toBe(true);
    expect(bind(s, dotId, { nativeThreadId: "thr_2" })).toMatchObject({ ok: false, code: "conflict" });
  });

  it("固定开销 baseOverheadTokens（m5-spec 2.11）：落到会话上，只记第一次，后来的不改", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    expect(sessionOf(s, dotId).baseOverheadTokens).toBeNull();
    expect(bind(s, dotId, { baseOverheadTokens: 14_200 })).toMatchObject({ ok: true, result: { baseOverheadTokens: 14_200 } });
    expect(sessionOf(s, dotId).baseOverheadTokens).toBe(14_200);
    expect(bind(s, dotId, { baseOverheadTokens: 9_000 })).toMatchObject({ ok: true, result: { baseOverheadTokens: 14_200 } });
    expect(sessionOf(s, dotId).baseOverheadTokens).toBe(14_200);
    // 别的字段照常：不带 baseOverheadTokens 的绑定不动它。
    expect(bind(s, dotId, { brainGeneration: 1 }).ok).toBe(true);
    expect(sessionOf(s, dotId)).toMatchObject({ brainGeneration: 1, baseOverheadTokens: 14_200 });
  });

  it("不是当前会话、API 会话都拒绝", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    expect(s.try("runtime", { type: "dot.session.bind", payload: { dotId, sessionId: "dses_old", brainGeneration: 1 } } as CommandBodyInput)).toMatchObject({
      ok: false,
      code: "conflict",
    });
    const api = createDot(s, { name: "前端", charter: "做前端" });
    expect(bind(s, api, { brainGeneration: 1 })).toMatchObject({ ok: false, code: "bad_request" });
  });
});

describe("读数（dot.session.usage、dot.turn.record）", () => {
  it("只有当前代的运行时能更新 Codex 账号额度", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    expect(bind(s, dotId, { brainGeneration: 2 }).ok).toBe(true);
    const quota = (brainGeneration: number, usedPercent: number): CommandBodyInput => ({
      type: "dot.session.quota", payload: { dotId, sessionId: sessionOf(s, dotId).id, brainGeneration, usedPercent, resetsAt: null },
    });
    s.run("runtime", quota(2, 30));
    expect(s.try("runtime", quota(1, 99))).toMatchObject({ ok: false, code: "conflict" });
    expect(s.try("user", quota(2, 99))).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("accounts", "acc:codex:default").lastSnapshot?.usedPercent).toBe(30);
  });

  it("Claude 当前代可记录额度窗口，快照不改受限状态，旧代不能覆盖", () => {
    const s = new CoreSim();
    codexReady(s);
    enableClaude(s);
    const dotId = createCodexDot(s, { brain: { ...CODEX, kind: "claude", runtimeId: "rt:claude" } });
    expect(bind(s, dotId, { brainGeneration: 2 }).ok).toBe(true);
    const raw = { status: "allowed_warning" as const, utilization: 1, rateLimitType: "five_hour", resetsAt: 1_800_000_000 };
    const quota = (brainGeneration: number): CommandBodyInput => ({ type: "dot.session.quota", payload: { dotId, sessionId: sessionOf(s, dotId).id, brainGeneration, usedPercent: 100, resetsAt: "2027-01-15T08:00:00.000Z", raw } });
    s.run("runtime", quota(2));
    expect(s.get("accounts", "acc:claude")).toMatchObject({ limitedUntil: null, lastSnapshot: { usedPercent: 100, raw: { ...raw, windows: [expect.objectContaining({ ...raw, at: expect.any(String) })] } } });
    expect(s.try("runtime", quota(1))).toMatchObject({ ok: false, code: "conflict" });
    expect(s.try("user", quota(2))).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("不在轮次里的读数记到会话上：窗口和阈值有就更新；估计读数不改 contextTokensEstimated", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    usage(s, dotId, 20_000, "estimate", { window: 258_400, autoCompactLimit: 232_560 });
    expect(sessionOf(s, dotId)).toMatchObject({
      usage: { tokens: 20_000, quality: "estimate" },
      lastContextTokens: 20_000,
      contextWindow: 258_400,
      autoCompactLimit: 232_560,
      contextTokensEstimated: false,
    });
    usage(s, dotId, 30_000, "exact");
    expect(sessionOf(s, dotId)).toMatchObject({ usage: { tokens: 30_000, quality: "exact" }, contextWindow: 258_400, autoCompactLimit: 232_560 });
  });

  it("轮次末的读数是真实读数，记进 usage", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const sessionId = sessionOf(s, dotId).id;
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: "t1", phase: "start", purpose: "batch", costSource: "unmetered" } } as CommandBodyInput);
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: "t1", phase: "end", purpose: "batch", contextTokens: 41_000 } } as CommandBodyInput);
    expect(sessionOf(s, dotId)).toMatchObject({ usage: { tokens: 41_000, quality: "exact" }, lastContextTokens: 41_000 });
    expect(s.get("dotTurns", "t1").costSource).toBe("unmetered");
  });

  it("实际上限和触发点：min(窗口, 阈值)；brain.contextWindow 优先；都不知道时只看绝对值", () => {
    const settings = { usage: { warnAbsoluteTokens: 150_000, warnFraction: 0.8, hardFraction: 0.95 } };
    const brain = { ...CODEX, readOnlyCommandsAck: false };
    expect(externalUsageLimits(settings, { brain, contextWindow: 258_400, autoCompactLimit: 232_560 }, brain)).toEqual({ limit: 232_560, trigger: 150_000, hard: 220_932 });
    const small = { ...brain, contextWindow: 100_000 };
    expect(externalUsageLimits(settings, { brain: small, contextWindow: 258_400, autoCompactLimit: 232_560 }, small)).toEqual({
      limit: 100_000,
      trigger: 80_000,
      hard: 95_000,
    });
    expect(externalUsageLimits(settings, { brain, contextWindow: null, autoCompactLimit: null }, brain)).toEqual({ limit: null, trigger: 150_000, hard: null });
  });

  it("窗口覆盖看 Dot 现在的大脑：只改了窗口（不接替）马上算数；要接替的旧会话、Dot 不在了照会话快照（m5-spec 2.11）", () => {
    const settings = { usage: { warnAbsoluteTokens: 150_000, warnFraction: 0.8, hardFraction: 0.95 } };
    const snap = { ...CODEX, readOnlyCommandsAck: false };
    const session = { brain: snap, contextWindow: 258_400, autoCompactLimit: 232_560 };
    // 会话快照没覆盖，Dot 现在覆盖成 10 万：按 10 万算。
    expect(windowOverrideOf(snap, { ...snap, contextWindow: 100_000 })).toBe(100_000);
    expect(externalUsageLimits(settings, session, { ...snap, contextWindow: 100_000 })).toEqual({ limit: 100_000, trigger: 80_000, hard: 95_000 });
    // 勾选也改了（不接替）：照样用 Dot 现在的。
    expect(windowOverrideOf(snap, { ...snap, contextWindow: 100_000, readOnlyCommandsAck: true })).toBe(100_000);
    // 快照覆盖成 10 万，Dot 现在去掉了覆盖：按对方上报的（和阈值）算。
    const snapSmall = { ...snap, contextWindow: 100_000 };
    expect(externalUsageLimits(settings, { ...session, brain: snapSmall }, snap)).toEqual({ limit: 232_560, trigger: 150_000, hard: 220_932 });
    // 换了模型（要接替）：旧会话还在存记忆、做摘要，照它自己的快照。
    expect(windowOverrideOf(snapSmall, { ...snap, model: "gpt-5.5", contextWindow: 50_000 })).toBe(100_000);
    expect(windowOverrideOf(snapSmall, { kind: "api" })).toBe(100_000);
    expect(windowOverrideOf(snapSmall, null)).toBe(100_000);
    expect(windowOverrideOf({ kind: "api" }, { kind: "api" })).toBeNull();
  });

  it("只改窗口覆盖（dot.update）：快照记下新覆盖；Codex 记的阈值换成新覆盖换算的，去掉时清空；之后要接替，旧会话照它一直在用的覆盖（m5-spec 2.11，审查 F1、F2、W2）", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    usage(s, dotId, 30_000, "exact", { window: 258_400, autoCompactLimit: 232_560 });
    const update = (brain: Record<string, unknown>) => s.run("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX, ...brain } } } as CommandBodyInput);
    const limits = () => externalUsageLimits(s.state.settings(), sessionOf(s, dotId), s.get("dots", dotId).brain);
    // 调大到 20 万：Codex 恢复时下发 floor(20 万 × 0.9) = 180000，马上按它算（下一轮开始前运行时照它重开）。
    update({ contextWindow: 200_000 });
    expect(sessionOf(s, dotId)).toMatchObject({ brain: { contextWindow: 200_000 }, contextWindow: 258_400, autoCompactLimit: 180_000 });
    expect(limits()).toEqual({ limit: 180_000, trigger: 144_000, hard: 171_000 });
    // 去掉覆盖：阈值清空（恢复以后驱动照你的 config.toml 报），只按对方上报的窗口算。
    update({ contextWindow: null });
    expect(sessionOf(s, dotId)).toMatchObject({ brain: { contextWindow: null }, autoCompactLimit: null });
    expect(limits()).toEqual({ limit: 258_400, trigger: 150_000, hard: 245_480 });
    usage(s, dotId, 30_000, "estimate", { autoCompactLimit: 232_560 });
    expect(sessionOf(s, dotId).autoCompactLimit).toBe(232_560);
    // 覆盖成 10 万以后只改强度（要接替）：旧会话的快照不动，存记忆、摘要照它一直在用的 10 万。
    update({ contextWindow: 100_000 });
    const old = sessionOf(s, dotId);
    const r = update({ contextWindow: 100_000, effort: "high" });
    expect((r.result as { compactionId?: string }).compactionId).toBeTruthy();
    expect(s.get("dotSessions", old.id)).toMatchObject({ brain: { effort: null, contextWindow: 100_000 }, autoCompactLimit: 90_000 });
    expect(windowOverrideOf(s.get("dotSessions", old.id).brain, s.get("dots", dotId).brain)).toBe(100_000);
    // 接替还没做完时再改新大脑的窗口：是给新大脑的，旧会话不动。
    update({ contextWindow: 50_000, effort: "high" });
    expect(s.get("dotSessions", old.id)).toMatchObject({ brain: { effort: null, contextWindow: 100_000 }, autoCompactLimit: 90_000 });
    expect(windowOverrideOf(s.get("dotSessions", old.id).brain, s.get("dots", dotId).brain)).toBe(100_000);
  });
});

describe("外部大脑的主动压缩（method native）", () => {
  function setupNative() {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    usage(s, dotId, 160_000, "exact", { window: 258_400, autoCompactLimit: 232_560 });
    const id = compactId(s.try("runtime", { type: "dot.compact", payload: { dotId, trigger: "threshold", tokensEstimate: 160_000 } } as CommandBodyInput));
    return { s, dotId, id };
  }

  it("到 swapping 就收尾：completed、reseedPending、compacting 清掉；补发送到后清空", () => {
    const { s, dotId, id } = setupNative();
    expect(s.get("dotCompactions", id)).toMatchObject({ status: "saving_memory", by: "opendots" });
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "summarizing", memoryFlush: "done", method: "native" } } as CommandBodyInput);
    const r = s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping" } } as CommandBodyInput);
    expect(r.result).toEqual({ compactionId: id, status: "completed" });
    expect(s.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "native", memoryFlush: "done", tokensAfter: null, newSessionId: null });
    expect(s.get("dots", dotId)).toMatchObject({ compacting: false, status: "idle" });
    const sess = sessionOf(s, dotId);
    expect(sess).toMatchObject({ reseedPending: id, contextTokensEstimated: true });
    // 补发的那条消息（reseedFor）送到：清空。
    s.run("runtime", {
      type: "dot.message.append",
      payload: { dotId, sessionId: sess.id, ordinal: 0, role: "user", message: { role: "user", content: "补发" }, reseedFor: id },
    } as CommandBodyInput);
    expect(sessionOf(s, dotId).reseedPending).toBeNull();
  });

  it("压缩后第一条真实读数补记 tokensAfter；仍 ≥ 触发点算失败一次（效果不好）", () => {
    const { s, dotId, id } = setupNative();
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "summarizing", method: "native" } } as CommandBodyInput);
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping" } } as CommandBodyInput);
    usage(s, dotId, 90_000, "estimate");
    expect(s.get("dotCompactions", id).tokensAfter).toBeNull();
    usage(s, dotId, 151_000, "exact");
    expect(s.get("dotCompactions", id).tokensAfter).toBe(151_000);
    expect(sessionOf(s, dotId).compactFailures).toBe(1);
    // 只补记一次。
    usage(s, dotId, 155_000, "exact");
    expect(s.get("dotCompactions", id).tokensAfter).toBe(151_000);
    expect(sessionOf(s, dotId).compactFailures).toBe(1);
  });

  it("只改了窗口覆盖（不接替）：会话快照记下新覆盖，Codex 记的阈值换成新覆盖换算的，压缩后的读数马上按新的触发点核对（m5-spec 2.11）", () => {
    const { s, dotId, id } = setupNative();
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "summarizing", method: "native" } } as CommandBodyInput);
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId: id, status: "swapping" } } as CommandBodyInput);
    // 对方上报的窗口 258400、阈值 232560：触发点 15 万。你把窗口覆盖成 10 万：Codex 恢复时下发 floor(10 万 × 0.9) = 90000，
    // 触发点变成 floor(90000 × 0.8) = 72000。
    const r = s.run("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX, contextWindow: 100_000 } } } as CommandBodyInput);
    expect(r.result).toEqual({ dotId });
    expect(s.get("dots", dotId)).toMatchObject({ compacting: false, brain: { contextWindow: 100_000 } });
    expect(sessionOf(s, dotId)).toMatchObject({ brain: { model: CODEX.model, contextWindow: 100_000 }, autoCompactLimit: 90_000 });
    // 9 万没到旧的触发点（15 万），到了新的（72000）：算失败一次。
    usage(s, dotId, 90_000, "exact");
    expect(s.get("dotCompactions", id).tokensAfter).toBe(90_000);
    expect(sessionOf(s, dotId).compactFailures).toBe(1);
  });

  it("失败到上限也照收阈值压缩（运行时改走接替）；到两倍上限进 context_full", () => {
    const { s, dotId, id } = setupNative();
    const max = s.state.settings().compaction.autoFailuresMax;
    s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: id, error: "超时" } } as CommandBodyInput);
    for (let i = 1; i < 2 * max; i++) {
      s.advance(61 * 60 * 1000);
      const next = compactId(s.try("runtime", { type: "dot.compact", payload: { dotId, trigger: "threshold" } } as CommandBodyInput));
      s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId: next, error: i < max ? "超时" : "接替失败" } } as CommandBodyInput);
    }
    expect(sessionOf(s, dotId).compactFailures).toBe(2 * max);
    s.advance(61 * 60 * 1000);
    const r = s.run("runtime", { type: "dot.compact", payload: { dotId, trigger: "threshold" } } as CommandBodyInput);
    expect(r.result).toEqual({ compactionId: null, status: "context_full" });
    expect(s.get("dots", dotId).status).toBe("context_full");
  });
});

describe("对方自己压缩（dot.compaction.native_completed）", () => {
  it("记一条 emergency、native、by brain、没存记忆的压缩；会话记下要补发；读数当估计", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    usage(s, dotId, 230_000, "exact");
    const sessionId = sessionOf(s, dotId).id;
    const r = s.run("runtime", { type: "dot.compaction.native_completed", payload: { dotId, sessionId, preTokens: 230_000, postTokensEstimate: 12_000 } } as CommandBodyInput);
    const id = (r.result as { compactionId: string }).compactionId;
    expect(s.get("dotCompactions", id)).toMatchObject({
      trigger: "emergency",
      method: "native",
      by: "brain",
      memoryFlush: "skipped",
      status: "completed",
      tokensBefore: 230_000,
      tokensAfter: null,
    });
    expect(sessionOf(s, dotId)).toMatchObject({ reseedPending: id, contextTokensEstimated: true, usage: { tokens: 12_000, quality: "estimate" } });
    expect(s.get("dots", dotId).compacting).toBe(false);
    // 第一条真实读数补记 tokensAfter；对方压缩的不算平台的失败。
    usage(s, dotId, 200_000, "exact");
    expect(s.get("dotCompactions", id).tokensAfter).toBe(200_000);
    expect(sessionOf(s, dotId).compactFailures).toBe(0);
  });

  it("API 会话、不是当前会话都拒绝", () => {
    const s = new CoreSim();
    const api = createDot(s, { name: "前端", charter: "做前端" });
    expect(
      s.try("runtime", { type: "dot.compaction.native_completed", payload: { dotId: api, sessionId: sessionOf(s, api).id } } as CommandBodyInput),
    ).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("runtime", { type: "dot.compaction.native_completed", payload: { dotId: api, sessionId: "dses_x" } } as CommandBodyInput)).toMatchObject({
      ok: false,
      code: "conflict",
    });
  });
});

describe("换大脑（dot.update 的 brain，m5-spec 2.1）", () => {
  it("API → Codex：排一次接替（manual），旧的 API 模型留到换会话；新会话带 Codex 的快照，model 清空，tokensAfter 等真实读数", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createDot(s, { name: "前端", charter: "做前端" });
    const r = s.run("user", { type: "dot.update", payload: { dotId, brain: CODEX } } as CommandBodyInput);
    const compactionId = (r.result as { compactionId: string }).compactionId;
    expect(s.get("dots", dotId)).toMatchObject({ brain: { kind: "codex" }, model: { ...MODEL }, compacting: true });
    expect(s.get("dotCompactions", compactionId)).toMatchObject({ trigger: "manual", status: "saving_memory" });
    // 压缩中不能再换。
    expect(s.try("user", { type: "dot.update", payload: { dotId, brain: { kind: "api" }, model: MODEL } } as CommandBodyInput)).toMatchObject({
      ok: false,
      code: "conflict",
    });
    // 改别的字段不清掉留着的模型。
    s.run("user", { type: "dot.update", payload: { dotId, charter: "做前端和设计" } } as CommandBodyInput);
    expect(s.get("dots", dotId).model).toMatchObject(MODEL);
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId, status: "summarizing", memoryFlush: "done", method: "handover" } } as CommandBodyInput);
    s.run("runtime", { type: "dot.compaction.update", payload: { compactionId, status: "swapping", summary: "摘要" } } as CommandBodyInput);
    s.run("runtime", {
      type: "dot.session.compacted",
      payload: {
        compactionId,
        newSession: { systemPrompt: "codex 的系统提示词", tools: [], board: null, toolsetVersion: TOOLSET_VERSION, profileRev: 0, contextTokens: 9_000 },
        messages: [{ role: "user", message: { role: "user", content: "开头内容" }, board: null }],
        seedCount: 1,
        cutOrdinal: null,
      },
    } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ model: null, compacting: false, brain: { kind: "codex" } });
    const sess = sessionOf(s, dotId);
    expect(sess).toMatchObject({ brain: { kind: "codex" }, compactionId, seedCount: 1, usage: { tokens: 9_000, quality: "estimate" }, brainGeneration: 0 });
    expect(s.get("dotCompactions", compactionId)).toMatchObject({ status: "completed", newSessionId: sess.id, tokensAfter: null, method: "handover" });
    usage(s, dotId, 30_000, "exact");
    expect(s.get("dotCompactions", compactionId).tokensAfter).toBe(30_000);
  });

  it("Codex → API：要选模型；模型立刻生效（接替由外部大脑的运行时做）", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    expect(s.try("user", { type: "dot.update", payload: { dotId, brain: { kind: "api" } } } as CommandBodyInput)).toMatchObject({ ok: false, code: "bad_request" });
    const r = s.run("user", { type: "dot.update", payload: { dotId, brain: { kind: "api" }, model: MODEL } } as CommandBodyInput);
    expect((r.result as { compactionId: string }).compactionId).toBeTruthy();
    expect(s.get("dots", dotId)).toMatchObject({ brain: { kind: "api" }, model: MODEL, compacting: true });
  });

  it("只改窗口覆盖不接替；改外部大脑的模型、强度要接替；外部大脑不能填 API 模型", () => {
    const brain = { ...CODEX, readOnlyCommandsAck: false };
    expect(brainNeedsHandover(brain, { ...brain, contextWindow: 100_000 })).toBe(false);
    expect(brainNeedsHandover(brain, { ...brain, model: "gpt-5.5" })).toBe(true);
    expect(brainNeedsHandover(brain, { ...brain, effort: "high" })).toBe(true);
    expect(brainNeedsHandover({ kind: "api" }, brain)).toBe(true);
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const r = s.run("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX, contextWindow: 100_000 } } } as CommandBodyInput);
    expect(r.result).toEqual({ dotId });
    expect(s.get("dots", dotId)).toMatchObject({ compacting: false, brain: { contextWindow: 100_000 } });
    expect(s.try("user", { type: "dot.update", payload: { dotId, model: MODEL } } as CommandBodyInput)).toMatchObject({ ok: false, code: "bad_request" });
    s.run("user", { type: "dot.update", payload: { dotId, brain: { ...CODEX, model: "gpt-5.5" } } } as CommandBodyInput);
    expect(s.get("dots", dotId).compacting).toBe(true);
    expect(notificationsOf(s, "context_full")).toHaveLength(0);
  });
});

describe("额度用完和自带工具的暂停（dot.pause、dot.limit_resume_due，m5-spec 2.9、2.14）", () => {
  const until = "2026-01-01T05:00:00.000Z";

  function pausedForLimit() {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: until } } as CommandBodyInput);
    return { s, dotId };
  }

  it("account_limit：记下 pausedUntil，通知写明到点恢复；你点继续时清掉", () => {
    const { s, dotId } = pausedForLimit();
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: until });
    expect(notificationsOf(s, "dot_auto_paused").at(-1)?.body).toContain(`${until} 自动恢复`);
    s.run("user", { type: "dot.resume", payload: { dotId } } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null, pausedUntil: null });
  });

  it("到点：只有定时器能提交；同一次暂停才恢复并唤醒；pausedUntil 变了、你又暂停了的什么都不做", () => {
    const { s, dotId } = pausedForLimit();
    const body = { type: "dot.limit_resume_due", payload: { dotId, pausedUntil: until } } as CommandBodyInput;
    expect(s.try("runtime", body)).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", body)).toMatchObject({ ok: false, code: "forbidden" });
    // 时间对不上：跳过。
    s.run("timer", { type: "dot.limit_resume_due", payload: { dotId, pausedUntil: "2026-01-01T04:00:00.000Z" } } as CommandBodyInput);
    expect(s.get("dots", dotId).status).toBe("paused");
    const before = s.pending("dot.wake").length;
    const r = s.run("timer", body, `cmd:dotlimit:${dotId}:${until}`);
    expect(r.result).toEqual({ dotId, status: "idle" });
    expect(s.get("dots", dotId)).toMatchObject({ status: "idle", pauseReason: null, pausedUntil: null });
    expect(s.pending("dot.wake").length).toBe(before + 1);

    // 你在额度暂停上又点了暂停：改成你暂停的，到点不恢复。
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: until } } as CommandBodyInput);
    s.run("user", { type: "dot.pause", payload: { dotId, reason: "user" } } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "user", pausedUntil: null });
    s.run("timer", body, "cmd:dotlimit:again");
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "user" });
  });

  it("到点时今天的花费到了上限：不跑，改成花费上限的暂停", () => {
    const { s, dotId } = pausedForLimit();
    s.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: 1 } } } } as CommandBodyInput);
    const sessionId = sessionOf(s, dotId).id;
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: "t1", phase: "start", purpose: "compaction_summary" } } as CommandBodyInput);
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId: "t1", phase: "end", costUsd: 2, purpose: "compaction_summary" } } as CommandBodyInput);
    const before = s.pending("dot.wake").length;
    const r = s.run("timer", { type: "dot.limit_resume_due", payload: { dotId, pausedUntil: until } } as CommandBodyInput);
    expect(r.result).toEqual({ dotId, status: "paused" });
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost", pausedUntil: null });
    expect(s.pending("dot.wake").length).toBe(before);
  });

  it("builtin_tool：单独一种通知，写明大脑和工具类型", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "builtin_tool", builtinTool: "commandExecution" } } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "builtin_tool", pausedUntil: null });
    const n = notificationsOf(s, "dot_builtin_tool");
    expect(n).toHaveLength(1);
    expect(n[0]!.title).toContain("Codex 自带的 commandExecution 工具被调用了");
  });

  it("builtin_tool 是推断出来的（builtinInferred）：通知照实写分不清，不写工具名、不说没关干净（m5-spec 2.16、3.3）", () => {
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "builtin_tool", builtinTool: "unseen_tool", builtinInferred: true } } as CommandBodyInput);
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "builtin_tool" });
    const n = notificationsOf(s, "dot_builtin_tool");
    expect(n).toHaveLength(1);
    expect(n[0]!.title).toContain("Codex 在一轮里调用了一个看不见的工具");
    expect(n[0]!.title).not.toContain("unseen_tool");
    expect(n[0]!.body).toContain("可能是自带工具真的执行了，也可能是模型试了一个不存在的工具");
    expect(n[0]!.body).not.toContain("没有关干净");
  });
});

describe("外部程序（actor=client）不能发 A 块的平台内部命令（m5-spec 5.4、5.6）", () => {
  /** A 块新加的、只由平台（运行时、定时器）提交的命令，加上外部大脑的运行时用到的几条老命令。 */
  const INTERNAL: CommandType[] = [
    "dot.session.bind",
    "dot.session.quota",
    "dot.session.usage",
    "dot.compaction.native_completed",
    "dot.limit_resume_due",
    "dot.turn.record",
    "dot.message.append",
    "dot.session.rotated",
    "dot.compaction.update",
    "dot.compaction.fail",
    "runtime.probe_result",
  ];

  function adminToken(s: CoreSim): string {
    const r = s.run("user", { type: "api_token.create", payload: { name: "A 块", scope: "admin", expiresAt: null } } as CommandBodyInput);
    const id = (r.result as { tokenId: string }).tokenId;
    s.run("client", { type: "api_token.claim", payload: { tokenId: id, tokenHash: "a".repeat(64) } } as CommandBodyInput, ids.apiTokenClaim(id));
    return id;
  }

  it("都不在 CLIENT_COMMAND_SCOPE 里；管理档令牌发也是 forbidden（\"这件事只能在网页上做\"），Dot 的状态不变", () => {
    for (const t of INTERNAL) expect(CLIENT_COMMAND_SCOPE[t], t).toBeUndefined();
    const s = new CoreSim();
    codexReady(s);
    const dotId = createCodexDot(s);
    const sessionId = sessionOf(s, dotId).id;
    const token = adminToken(s);
    let n = 0;
    const asClient = (body: unknown) => s.try("client", body as CommandBodyInput, ids.clientApiCommand(token, `a${++n}`));
    const until = "2026-01-01T05:00:00.000Z";
    const bodies: CommandBodyInput[] = [
      { type: "dot.session.bind", payload: { dotId, sessionId, brainGeneration: 9, baseOverheadTokens: 1 } },
      { type: "dot.session.quota", payload: { dotId, sessionId, brainGeneration: 0, usedPercent: 99, resetsAt: null } },
      { type: "dot.session.usage", payload: { dotId, sessionId, contextTokens: 999_999, quality: "exact" } },
      { type: "dot.compaction.native_completed", payload: { dotId, sessionId } },
      { type: "dot.limit_resume_due", payload: { dotId, pausedUntil: until } },
    ] as CommandBodyInput[];
    const before = { dot: s.get("dots", dotId), session: sessionOf(s, dotId) };
    for (const b of bodies) expect(asClient(b), b.type).toMatchObject({ ok: false, code: "forbidden", message: "这件事只能在网页上做" });
    expect(s.get("dots", dotId)).toEqual(before.dot);
    expect(sessionOf(s, dotId)).toEqual(before.session);
    // 额度暂停的到点恢复：网页（actor=user）、Dot 也不行，只有定时器。
    s.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: until } } as CommandBodyInput);
    expect(asClient({ type: "dot.limit_resume_due", payload: { dotId, pausedUntil: until } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("user", { type: "dot.limit_resume_due", payload: { dotId, pausedUntil: until } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit" });
    // 外部程序的暂停只能是 reason=user（路由固定的字段）：不能冒充额度用完、自带工具的暂停。
    s.run("user", { type: "dot.resume", payload: { dotId } } as CommandBodyInput);
    for (const reason of ["account_limit", "builtin_tool"]) {
      expect(asClient({ type: "dot.pause", payload: { dotId, reason, resumesAt: until, builtinTool: "exec" } }), reason).toMatchObject({ ok: false, code: "forbidden" });
    }
    expect(asClient({ type: "dot.pause", payload: { dotId, reason: "user" } })).toMatchObject({ ok: true });
  });

  it("D-308 的勾选：外部程序不能勾上，收回可以（核对不过也行）", () => {
    const s = new CoreSim();
    codexReady(s, toolCheck({ ok: false, message: "多出来的工具：exec" }));
    const ack = { ...CODEX, readOnlyCommandsAck: true };
    const dotId = (s.run("user", { type: "dot.create", payload: { name: "codex 总管", charter: "统筹", role: "chief", model: null, brain: ack } } as CommandBodyInput).result as { dotId: string }).dotId;
    const token = adminToken(s);
    expect(s.try("client", { type: "dot.update", payload: { dotId, brain: { ...CODEX, readOnlyCommandsAck: false } } } as CommandBodyInput, ids.clientApiCommand(token, "w1"))).toMatchObject({ ok: true });
    expect(s.get("dots", dotId).brain).toMatchObject({ readOnlyCommandsAck: false });
    expect(s.try("client", { type: "dot.update", payload: { dotId, brain: ack } } as CommandBodyInput, ids.clientApiCommand(token, "w2"))).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("Dot 之间的总闸不数定时任务到点的投递（m5-spec 7.5）", () => {
  it("source=dot、kind=scheduled_task 的投递不占名额；别的 source=dot 投递照样计数", () => {
    const a = setupA();
    a.s.run("user", { type: "settings.update", payload: { patch: { dots: { dotWakesPerHour: 2 } } } });
    const d = new Draft(a.s.state, { now: a.s.now, newId: (k) => a.s.newId(k) });
    const to = a.s.get("dots", a.spec)!;
    for (let i = 0; i < 3; i++) deliver(d, { dotId: a.spec, kind: "scheduled_task", source: "dot", text: `到点 ${i}` });
    expect(dotWakeLimited(d, to)).toBe(false);
    deliver(d, { dotId: a.spec, kind: "dot_mail", source: "dot", text: "消息 1" });
    expect(dotWakeLimited(d, to)).toBe(false);
    deliver(d, { dotId: a.spec, kind: "dot_mail", source: "dot", text: "消息 2" });
    expect(dotWakeLimited(d, to)).toBe(true);
  });
});
