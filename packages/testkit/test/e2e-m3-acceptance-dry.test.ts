// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 验收脚本（e2e/real-m3-acceptance.ts）的干跑：两个 Dot 用假模型走一遍脚本的主流程（第 1～8 步：说偏好、两次压缩、
// 网页上改档案和记忆、总 Dot 看索引改档案、小窗口的紧急压缩和上下文已满、收集报告、密钥检查），不联网、不读真的密钥文件。
// 另外单独测几个纯函数：触发点和小窗口怎么选、大消息多大、摘要的六节、存记忆那一轮、找回复、用量合计。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DotMessage } from "@opendots/contracts";
import { filesContainingSecret } from "../e2e/m2-acceptance/analyze.ts";
import {
  SPEC_TRIGGER_TOKENS,
  autoSmallWindow,
  autoTriggerTokens,
  backgroundDoc,
  cjkText,
  clippedUserMessageLength,
  estimateTextTokens,
  estimateVsReadings,
  flushTurnReport,
  growTarget,
  planEmergency,
  platformIds,
  replyTo,
  summaryCacheCoverage,
  summarySections,
  thinkingBlocks,
  turnUsage,
  userQuoteDropExplained,
} from "../e2e/m3-acceptance/analyze.ts";
import { DRY_THINKING, runDryM3Acceptance } from "../e2e/m3-acceptance/dry.ts";
import { DEFAULT_SYSTEM_ROLE_MODEL, FLUSH_TOOL_BLOCK_TEXT, PROMISE, STEP, Scrubber, TEXTS, mark, removeKeyMaterial, runM3Acceptance } from "../e2e/m3-acceptance/run.ts";
import { USER_SERVICE_PORT, freePort } from "../e2e/m3-acceptance/web.ts";

vi.setConfig({ testTimeout: 60_000 });

const roots: string[] = [];
function tempRoot(prefix: string): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(r);
  return r;
}
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function msg(sessionId: string, ordinal: number, message: Record<string, unknown>, excluded = false): DotMessage {
  return {
    dotId: "dot1",
    sessionId,
    ordinal,
    messageId: `m${ordinal}`,
    role: String(message.role),
    excluded,
    createdAt: `2026-11-17T00:00:${String(ordinal).padStart(2, "0")}.000Z`,
    message,
    board: null,
  } as DotMessage;
}
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const say = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const callTool = (id: string, name: string) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] });
const result = (id: string, text: string) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text }] });

describe("里程碑 3 验收的纯函数", () => {
  it("触发点：m3-spec 的 8000 放不下系统提示词时按系统提示词加余量取；小窗口至少 6 万", () => {
    expect(estimateTextTokens("abcdef")).toBe(2);
    expect(estimateTextTokens("中文ab")).toBe(3);
    expect(autoTriggerTokens(10_095)).toBe(21_000);
    expect(autoTriggerTokens(10_000)).toBe(20_000);
    expect(autoTriggerTokens(0)).toBe(10_000);
    expect(Math.min(...[0, 10_000].map(autoTriggerTokens))).toBeGreaterThanOrEqual(SPEC_TRIGGER_TOKENS);
    expect(autoSmallWindow(10_095)).toBe(60_000);
    expect(autoSmallWindow(15_000)).toBe(80_000);
    expect(growTarget(60_000)).toBe(33_000);
  });

  it("第 7 步的大消息：加上现在的上下文超过硬上限，再多窗口的 5%；比窗口还大的那条多 5000", () => {
    const p = planEmergency({ window: 60_000, hardFraction: 0.95, current: 33_000, seedBound: 20_000 });
    expect(p).toEqual({ hard: 57_000, bigTokens: 27_000, afterBound: 47_000, retryFits: true, oversizeTokens: 65_000 });
    expect(p.bigTokens + 33_000).toBeGreaterThan(p.hard);
    expect(planEmergency({ window: 60_000, hardFraction: 0.95, current: 33_000, seedBound: 31_000 }).retryFits).toBe(false);
    // 现在已经超过硬上限：至少 1000
    expect(planEmergency({ window: 10_000, hardFraction: 0.95, current: 20_000, seedBound: 0 }).bigTokens).toBe(1000);
  });

  it("撑大上下文的文字：正好 n 个字符，几乎都是汉字（只有换行是 ASCII，估算比 n 少不到 2%），不同的 seed 不一样", () => {
    for (const n of [0, 1, 37, 5000]) {
      const t = cjkText(n, 3);
      expect(t).toHaveLength(n);
      expect(estimateTextTokens(t)).toBeLessThanOrEqual(n);
      expect(estimateTextTokens(t)).toBeGreaterThanOrEqual(Math.floor(n * 0.98));
    }
    expect(cjkText(500, 1)).not.toBe(cjkText(500, 2));
    const d = backgroundDoc(2, 6000);
    expect(d.title).toBe("项目背景资料 2");
    expect(d.body).toHaveLength(6000);
    expect(d.body.startsWith("# 项目背景资料（第二份）")).toBe(true);
  });

  it("摘要的六节、编号", () => {
    const full = "## Goal\nx\n## Constraints & Preferences\n## Progress\n### Done\n### In Progress\n### Blocked\n## Key Decisions\n## Next Steps\n## critical context\n- wo_01a1e709-0000 和 mem_01a1e709-1111";
    expect(summarySections(full).missing).toEqual([]);
    expect(summarySections("## Goal\n## Progress").missing).toContain("## Key Decisions");
    expect(summarySections(null).present).toEqual([]);
    expect(platformIds(full, ["wo"])).toEqual(["wo_01a1e709-0000"]);
    expect(platformIds(`${full} wo_01a1e709-0000`)).toEqual(["wo_01a1e709-0000", "mem_01a1e709-1111"]);
  });

  it("存记忆那一轮：从通知那一批之后到摘要请求之前，记忆工具以外的调用要被挡回去", () => {
    const old = [
      msg("s1", 0, user("一批")),
      msg("s1", 1, say("好")),
      msg("s1", 2, { role: "system", content: "<<od:n:item source=platform kind=compaction_flush>>存记忆" }),
      msg("s1", 3, callTool("c1", "memory_create")),
      msg("s1", 4, result("c1", "ok")),
      msg("s1", 5, callTool("c2", "work_order_read")),
      msg("s1", 6, result("c2", `${FLUSH_TOOL_BLOCK_TEXT}。`)),
      msg("s1", 7, say("已经存好了。")),
      msg("s1", 8, user("摘要请求"), true),
      msg("s1", 9, say("## Goal"), true),
    ];
    const r = flushTurnReport(old, 2, FLUSH_TOOL_BLOCK_TEXT)!;
    expect(r).toMatchObject({ batchRole: "system", requests: 3, memoryCalls: 1, otherCalls: 1, othersBlocked: true, finalText: "已经存好了。" });
    expect(r.calls).toEqual([
      { name: "memory_create", blocked: false },
      { name: "work_order_read", blocked: true },
    ]);
    // 没挡回去的
    const leaky = old.map((m) => (m.ordinal === 6 ? msg("s1", 6, result("c2", "[]")) : m));
    expect(flushTurnReport(leaky, 2, FLUSH_TOOL_BLOCK_TEXT)?.othersBlocked).toBe(false);
    expect(flushTurnReport(old, null, FLUSH_TOOL_BLOCK_TEXT)).toBeNull();
  });

  it("找回复：最早一处带记号、后面有助手文字的批次（压缩时复制进新会话的那一份不算）", () => {
    const sessions = [
      { id: "s2", startedAt: "2026-11-17T00:01:00.000Z" },
      { id: "s1", startedAt: "2026-11-17T00:00:00.000Z" },
    ];
    const messages = [
      msg("s1", 0, user(`${mark("5")} 你好`)),
      msg("s1", 1, callTool("c1", "memory_view")),
      msg("s1", 2, result("c1", "x")),
      msg("s1", 3, say("高工好。")),
      msg("s1", 4, user(`${mark("6")} 下一条`)),
      msg("s2", 0, user(`${mark("5")} 你好`)),
      msg("s2", 1, say("复制过来的")),
    ];
    expect(replyTo(sessions, messages, mark("5"))).toEqual({ sessionId: "s1", text: "高工好。", toolCalls: ["memory_view"] });
    expect(replyTo(sessions, messages, mark("6"))).toBeNull();
    // 每条消息的记号都不一样
    const texts = [TEXTS.prefs(), TEXTS.listOrders(), TEXTS.recall(1), TEXTS.recall(2), TEXTS.profileAsk(), TEXTS.chief({ id: "d", name: "n" })];
    expect(new Set(texts.map((t) => /^\[M3·[^\]]+\]/.exec(t)?.[0])).size).toBe(texts.length);
  });

  it("用量合计：缓存命中率 = 缓存读 / (输入 + 缓存读 + 缓存写)，按用途数轮次", () => {
    const t = (purpose: "batch" | "memory_flush" | "compaction_summary", input: number, cacheRead: number, costUsd: number) => ({
      inputTokens: input,
      outputTokens: 10,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
      costUsd,
      modelRequests: 1,
      purpose,
    });
    const u = turnUsage([t("batch", 100, 900, 0.001), t("compaction_summary", 50, 950, 0.0002), t("batch", 1000, 0, 0.0003)]);
    expect(u).toMatchObject({ turns: 3, modelRequests: 3, input: 1150, cacheRead: 1850, output: 30, costUsd: 0.0015, byPurpose: { batch: 2, compaction_summary: 1 } });
    expect(u.hitRate).toBeCloseTo(1850 / 3000);
    expect(turnUsage([]).hitRate).toBeNull();
  });

  it("带过去的原话：第 2 步那条被新的挤掉时，按平台的规则（从新往旧、单条截到 2000 字、总长不超过上限）说得通才算正常", () => {
    expect(clippedUserMessageLength("短")).toBe(1);
    expect(clippedUserMessageLength("长".repeat(8443))).toBeGreaterThan(2000);
    // 8 次读背景资料（每条约 109 字）+ 一条长文字（截过）+ 查任务单：上限 3000 时第 2 步那条（约 200 字）放不下，6000 时放得下
    const carried = [...Array.from({ length: 8 }, () => "读".repeat(109)), "长".repeat(2000) + "…（后面省略，原文在网页的对话记录里）", "查".repeat(48)];
    expect(userQuoteDropExplained(carried, TEXTS.prefs(), 3000).explained).toBe(true);
    expect(userQuoteDropExplained(carried, TEXTS.prefs(), 6000)).toMatchObject({ explained: false, droppedChars: TEXTS.prefs().length });
    expect(TEXTS.prefs()).toContain(PROMISE.text);
    expect(TEXTS.recall(1)).toContain("答应");
  });

  it("思考块、摘要请求盖住上一次正式请求的比例、估算和读数的比", () => {
    expect(thinkingBlocks({ role: "assistant", content: [{ type: "thinking", thinking: "想一想" }, { type: "thinking", thinking: " " }, { type: "text", text: "x" }] })).toBe(1);
    expect(thinkingBlocks(user("x"))).toBe(0);
    const u = (input: number, cacheRead: number) => ({ input, output: 5, cacheRead, cacheWrite: 0 });
    const old = [
      msg("s1", 0, user("一批")),
      msg("s1", 1, { ...say("好"), usage: u(100, 900) }),
      msg("s1", 2, user("<<od:n:item source=platform kind=compaction_flush>>存记忆")),
      msg("s1", 3, { ...say("存好了"), usage: u(50, 1000) }),
      msg("s1", 4, user("<<od:n:item source=platform kind=compaction_request>>摘要"), true),
      msg("s1", 5, { ...say("## Goal"), usage: u(20, 1035) }, true),
    ];
    expect(summaryCacheCoverage(old)).toEqual({ previousTotal: 1050, previousCacheRead: 1000, summaryCacheRead: 1035, summaryTotal: 1055, coverage: 0.985714 });
    expect(summaryCacheCoverage(old.slice(0, 4)).coverage).toBeNull();
    // 估算：系统消息 100 + 之前的消息逐条估算；一大段中文之后读数涨得比估算少
    const big = user("中".repeat(3000));
    const est0 = 100 + estimateTextTokens(JSON.stringify(user("一批")));
    const msgs = [msg("s1", 0, user("一批")), msg("s1", 1, { ...say("好"), usage: u(0, est0) }), msg("s1", 2, big), msg("s1", 3, { ...say("收到"), usage: u(0, est0 + 1500) })];
    const r = estimateVsReadings([{ id: "s1", systemEstimate: 100 }], msgs);
    expect(r.samples.map((x) => x.estimate)).toEqual([est0, est0 + estimateTextTokens(JSON.stringify(msgs[1]!.message)) + estimateTextTokens(JSON.stringify(big))]);
    expect(r.overall.n).toBe(2);
    expect(r.cjkDeltas.n).toBe(1);
    expect(r.cjkDeltas.median!).toBeLessThan(0.6);
  });

  it("跑完删掉主密钥和数据目录（按要求只留数据目录），报告和日志留着", () => {
    const root = tempRoot("opendots-m3-clean-");
    for (const d of ["keys", "data", "home"]) {
      mkdirSync(join(root, d));
      writeFileSync(join(root, d, "f"), "x");
    }
    writeFileSync(join(root, "report.json"), "{}");
    const kept = removeKeyMaterial(root, { keepData: true });
    expect(kept.removed).toEqual([join(root, "keys")]);
    expect(kept.kept).toEqual([join(root, "data"), join(root, "home")]);
    const r = removeKeyMaterial(root, { keepData: false });
    expect(r).toEqual({ removed: [join(root, "data"), join(root, "home")], kept: [], errors: [] });
    expect(["keys", "data", "home"].map((d) => existsSync(join(root, d)))).toEqual([false, false, false]);
    expect(existsSync(join(root, "report.json"))).toBe(true);
  });

  it("干跑没换掉信息搜集的模型接口就不跑（不然会拿假密钥联网）", async () => {
    const root = tempRoot("opendots-m3-guard-");
    const noop = (() => {
      throw new Error("不该调用");
    }) as never;
    await expect(
      runM3Acceptance({
        mode: "dry",
        root,
        keyFile: join(root, "none.key"),
        hostEnv: {},
        totalTimeoutMs: 1000,
        stepTimeoutMs: 1000,
        dailyCostUsd: 0.1,
        maxCostUsd: 0.1,
        app: { dot: { resolveModel: noop, streamSimple: noop } },
        print: () => {},
      }),
    ).rejects.toThrow(/info\.resolveModel、info\.streamSimple/);
  });

  it("空闲端口不会是 7787", async () => {
    const p = await freePort();
    expect(p).toBeGreaterThan(0);
    expect(p).not.toBe(USER_SERVICE_PORT);
  });
});

describe("里程碑 3 验收脚本的干跑", () => {
  it("走完第 1～7 步：两次自动压缩、网页上改档案和记忆、总 Dot 改档案、紧急压缩和上下文已满；报告写好、密钥哪里都没有", async () => {
    const root = tempRoot("opendots-m3-dry-");
    const lines: string[] = [];
    const scrubber = new Scrubber();
    const r = await runDryM3Acceptance({ root, print: (l) => lines.push(l), scrubber });
    expect(scrubber.scrub("probe", `x ${r.fakeKey} y`)).toBe("x ‹secret:deepseek_api_key› y");
    expect(r.failure, r.summary).toBeNull();
    expect(
      r.checks.filter((c) => !c.ok && !c.soft),
      r.summary,
    ).toEqual([]);
    expect(r.ok).toBe(true);
    // 干跑的假模型照着脚本做，软检查也都该过（只有"m3-spec 写的 8000 放得下系统提示词"不过：这是给你看的提醒）
    expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["m3-spec 写的触发点 8000 放得下系统提示词"]);

    const report = JSON.parse(readFileSync(r.reportFile, "utf8")) as Record<string, any>;
    expect(report.mode).toBe("dry");
    expect(report.port).not.toBe(USER_SERVICE_PORT);
    expect(report.steps.map((s: { step: string }) => s.step)).toEqual(Object.values(STEP));
    expect(report.steps.every((s: { outcome: string }) => !s.outcome.startsWith("出错"))).toBe(true);
    // 压缩：第 3、4 步各一次自动压缩（沿用前缀，存了记忆），第 7 步两次紧急压缩（序列化，不存记忆）
    const comps = report.compactions as { step: string; trigger: string; status: string; method: string; memoryFlush: string; summary: string; summaryUsage: { hitRate: number } }[];
    expect(comps.map((c) => [c.step, c.trigger, c.status, c.method, c.memoryFlush])).toEqual([
      [STEP.first, "threshold", "completed", "in_prefix", "done"],
      [STEP.second, "threshold", "completed", "in_prefix", "done"],
      [STEP.small, "emergency", "completed", "serialized", "skipped"],
      [STEP.small, "emergency", "completed", "serialized", "skipped"],
    ]);
    expect(comps[0]!.summary).toContain("## Critical Context");
    expect(comps[0]!.summaryUsage.hitRate).toBeGreaterThan(0.5);
    // 每一步都有用量；设置照 12.1 第 1 步（触发点自动加大）
    expect(report.stepUsage[STEP.first].modelRequests).toBeGreaterThan(0);
    expect(report.settings.compaction).toMatchObject({ keepRecentTokens: 2000, maxPerHour: 10 });
    expect(report.settings.runaway.dailyCostUsd).toBe(0.3);
    // 小窗口按系统提示词自动选（autoSmallWindow，至少 6 万）：工具集第 5 版多了工具，系统提示词变长，窗口跟着变，这里只看取法
    const specReport = report.dots.find((d: { role: string }) => d.role === "specialist") as { status: string; model: { contextWindow: number } };
    expect(specReport.status).toBe("context_full");
    expect(specReport.model.contextWindow).toBeGreaterThanOrEqual(60_000);
    expect(specReport.model.contextWindow % 10_000).toBe(0);
    expect(report.notifications.map((n: { kind: string }) => n.kind)).toEqual(expect.arrayContaining(["user_profile_changed", "context_full"]));
    expect(report.totals.costUsd).toBeLessThan(0.5);
    // m3-spec 第 12 节：第 8 项（复制过去的思考内容）、第 9 项（第 3 步 user 角色、第 4 步换模型后 system 角色）都测到了，第 7 项有样本
    expect(report.spec12.item8).toMatchObject({ reasoning: "high", tested: true, accepted: true });
    expect(report.spec12.item9.flushes.map((f: { batchRole: string; memoryCalls: number }) => [f.batchRole, f.memoryCalls > 0])).toEqual([
      ["user", true],
      ["system", true],
    ]);
    expect(report.spec12.item7.overall.n).toBeGreaterThan(5);
    expect(report.replies.find((x: { step: string }) => x.step === STEP.second).observations.model).toBe(DEFAULT_SYSTEM_ROLE_MODEL);
    expect(report.dots.find((d: { role: string }) => d.role === "specialist").model.modelId).toBe("deepseek-flash");
    expect(comps.every((c) => !c.summary.includes(DRY_THINKING))).toBe(true);
    expect(comps[1]!.summary).toContain(PROMISE.key);
    // 假模型收到了三种请求：平常的、存记忆那一轮、两种摘要
    const kinds = new Set(r.model.requestKinds);
    expect([...kinds].sort()).toEqual(["batch", "memory_flush", "summary_in_prefix", "summary_serialized"]);

    // 密钥：报告、日志、数据目录里都没有（脚本自己查过一遍，这里再从外面查一遍）
    expect(r.checks.find((c) => c.name === "数据目录、日志里没有密钥原文")?.ok).toBe(true);
    // 脚本删之前查过整个临时目录（含数据目录）；删完只剩报告、进度（干跑的平台没写日志）和干跑的假密钥文件
    expect(report.leakScan.scanned).toBeGreaterThan(5);
    expect(["keys", "data", "home"].map((d) => existsSync(join(root, d)))).toEqual([false, false, false]);
    const leak = filesContainingSecret([root], r.fakeKey, { exclude: [r.keyFile] });
    expect(leak.hits).toEqual([]);
    expect(leak.scanned).toBeGreaterThanOrEqual(2);
    expect(lines.join("\n")).not.toContain(r.fakeKey);
    expect(r.summary).toContain("结论：通过");
  });
});
