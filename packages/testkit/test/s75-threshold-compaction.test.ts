// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 75（m3-spec 10.2）：到触发点自动压缩，正常走完。
// 一轮结束时用量正好到触发点（差 1 个 token 的那一轮不压）→ 存记忆那一轮（只放行记忆工具，别的被 beforeToolCall 挡回）
// → 沿用前缀的摘要请求：系统提示词、工具集、旧消息、选项（sessionId、cacheRetention、maxTokens、toolChoice、思考级别）和
// 上一次正式请求逐字节一样，只多末尾一条（disableContinuation 是唯一有意的不同）→ 新会话：系统提示词里是新档案、新索引、
// 完整状态板（其余各节不变），种子消息，保留的原文，tokensAfter 按 estimateTextTokens 重算对得上，换会话时排了 dot.wake。
import { ids } from "@opendots/contracts";
import { escapeEnvelope } from "@opendots/core";
import { afterEach, expect, test } from "vitest";
import {
  Scenario,
  fauxAssistantMessage,
  fauxSummary,
  fauxToolCall,
  prefixMismatch,
  promptSection,
  promptSectionItems,
  requestBatches,
  systemPromptText,
  withUsage,
} from "../src/index.ts";
import {
  boardSectionOf,
  compactionsOf,
  effectsOf,
  newSessionEstimate,
  patchSettings,
  rowItems,
  rowText,
  sessionRows,
} from "../src/scenario-compaction-f2a.ts";
import { dotSubmit } from "../src/scenario-memory.ts";
import { COMPACTION_FLUSH_TEXT, FLUSH_TOOL_BLOCK_TEXT } from "../../server/src/dot/runtime.ts";
import { SUMMARIZATION_PROMPT, buildSummaryPrompt } from "../../server/src/dot/compaction/pi-prompts.ts";
import { SEED_INTRO } from "../../server/src/dot/compaction/prepare.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 默认设置下的触发点：min(warnAbsoluteTokens 15 万, 窗口 128000 × 0.8)（m3-spec 7.1）。 */
const TRIGGER = 102_400;

test("场景 75：一轮结束时到触发点：存记忆 → 沿用前缀的摘要（和上一次正式请求逐字节一样）→ 新会话（新档案、新索引、完整状态板、种子、原文、dot.wake）", async () => {
  s = await Scenario.create();
  const sc = s;
  const d = sc.dotId;
  const q = sc.model.for(d);
  // 思考级别设成 high：摘要请求要和正式请求带同样的 reasoning（m3-spec 6.5 第 4 条）。保留的原文只要最后一批（600 token 够放下它，放不下第一批）。
  await sc.run("user", { type: "dot.update", payload: { dotId: d, model: { provider: "faux", modelId: "faux-1", reasoning: "high" } } });
  await patchSettings(sc, { compaction: { keepRecentTokens: 600 } });

  // ---- 第一轮：读数差 1 个 token 到触发点，不压缩 ----
  q.script(withUsage(fauxAssistantMessage("在的"), { input: TRIGGER - 1, output: 0 }));
  await sc.tell("你好，先认识一下");
  await sc.settle();
  expect(compactionsOf(sc, d)).toHaveLength(0);
  const oldSid = sc.get("dots", d).currentSessionId!;
  const old = sc.get("dotSessions", oldSid);
  const firstUserMsg = sc.deliveries({ kind: "user_message" })[0]!;

  // ---- 会话中途：你改了档案，Dot 开了一张任务单（状态板变了），这些都不刷新系统提示词 ----
  await sc.run("user", { type: "user_profile.update", payload: { body: "我叫小高，喜欢简短的回复。", baseRev: 0, reason: "", by: "user" } });
  expect((await dotSubmit(sc, d, { type: "work_order.open", payload: { dotId: d, title: "整理部署文档", description: "" } })).status).toBe("accepted");

  // ---- 第二轮：读数正好到触发点。一轮结束时提交 dot.compact（threshold、不接着做） ----
  q.script(withUsage(fauxAssistantMessage("收到"), { input: TRIGGER, output: 0 }));
  // 存记忆那一轮：同一条回复里调记忆工具和一个非记忆工具（开任务单），后者被挡回；再回一句话结束
  q.onFlush(
    fauxAssistantMessage([
      fauxToolCall("memory_create", { type: "preference", title: "回复要简短", description: "用户喜欢简短的回复", body: "回复用户时尽量简短。", origin: "user", reason: "压缩前存下" }),
      fauxToolCall("work_order_open", { title: "不该开的单", description: "存记忆那一轮里开的" }),
    ]),
    fauxAssistantMessage("存好了。"),
  );
  // 摘要请求时你又发来一句话：压缩期间排着，换完会话唤醒送进新会话
  let duringStatus: string | null = null;
  q.onSummary(async () => {
    await sc.tell("压缩期间的一句话");
    duringStatus = sc.deliveries({ kind: "user_message" }).find((x) => x.text === "压缩期间的一句话")!.status;
    return fauxSummary({ extra: "- 记号：S75" });
  });
  await sc.tell(`第二件事：${"详".repeat(700)}`);
  await sc.settle();

  // ---- 压缩记录 ----
  const [c, ...more] = compactionsOf(sc, d);
  expect(more).toHaveLength(0);
  expect(c).toMatchObject({
    sessionId: oldSid,
    trigger: "threshold",
    resume: false,
    status: "completed",
    memoryFlush: "done",
    flushFromOrdinal: 4,
    method: "in_prefix",
    tokensBefore: TRIGGER,
    error: null,
  });
  // 一轮结束时发起：请求编号用旧会话最后一条消息（第二轮的回复，序号 3）的序号（m3-spec 8.1）
  const receipt = sc.app.db.raw.prepare("SELECT status FROM command_receipts WHERE command_id = ?").get(ids.dotCompactRequest(oldSid, 3)) as { status: string } | undefined;
  expect(receipt?.status).toBe("accepted");

  // ---- 请求的先后：两轮正式请求、存记忆两次、摘要一次、新会话一次 ----
  expect(q.payloads.map((p) => p.kind)).toEqual(["batch", "batch", "memory_flush", "memory_flush", "summary_in_prefix", "batch"]);
  const [, batch2, flush1, flush2, shadow, fresh] = q.payloads;

  // 轮次：第二轮先结束，存记忆那一轮另开一轮，摘要那一轮由压缩代码记
  const turns = sc.find("dotTurns", { sessionId: oldSid }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  expect(turns.map((t) => [t.purpose, t.errorKind])).toEqual([
    ["batch", null],
    ["batch", null],
    ["memory_flush", null],
    ["compaction_summary", null],
  ]);
  expect(turns[1]!.endedAt! <= turns[2]!.startedAt).toBe(true);
  expect(c!.turnIds).toEqual([turns[2]!.id, turns[3]!.id]);

  // ---- 存记忆那一轮：一条平台通知（kind=compaction_flush），在正式 Agent 上接着前缀发 ----
  const oldRows = sessionRows(sc, oldSid);
  expect(oldRows[4]!.role).toBe("user");
  expect(rowItems(oldRows[4]!)).toEqual([expect.objectContaining({ source: "platform", kind: "compaction_flush", text: COMPACTION_FLUSH_TEXT })]);
  expect(prefixMismatch(batch2!, flush1!)).toBeNull();
  // 记忆工具放行，开任务单被 beforeToolCall 挡回（错误的工具结果），没有开出单来
  const results = oldRows.filter((r) => r.role === "toolResult");
  const byTool = (name: string) => results.find((r) => (r.message as { toolName: string }).toolName === name)!;
  expect(rowText(byTool("memory_create"))).toMatch(/^已存为 mem_\S+（第 1 版）/);
  expect((byTool("work_order_open").message as { isError: boolean }).isError).toBe(true);
  expect(rowText(byTool("work_order_open"))).toContain(FLUSH_TOOL_BLOCK_TEXT);
  expect(sc.find("workOrders", { title: "不该开的单" })).toHaveLength(0);
  const mem = sc.one("memories", { dotId: d });
  expect(mem).toMatchObject({ title: "回复要简短", status: "live", createdBy: "dot" });

  // ---- 摘要请求和上一次正式请求（存记忆那一轮最后一次）逐字节一样，只多末尾一条 ----
  // 模型、选项（去掉 disableContinuation）一样，上一次请求的每条消息（含开头的系统提示词和工具集）逐字节出现在开头
  expect(prefixMismatch(flush2!, shadow!)).toBeNull();
  const n = flush2!.context.messages.length;
  // 多出的是上一次请求的回复（存记忆那一轮的最后一条，和落库的一字不差）和末尾的摘要请求
  expect(shadow!.context.messages).toHaveLength(n + 2);
  expect(JSON.stringify(shadow!.context.messages[n])).toBe(JSON.stringify(oldRows[8]!.message));
  expect(rowText(oldRows[8]!)).toBe("存好了。");
  const req = shadow!.context.messages[n + 1]!;
  expect(req.role).toBe("user");
  expect(rowItems({ message: req })).toEqual([
    expect.objectContaining({ source: "platform", kind: "compaction_request", text: escapeEnvelope(buildSummaryPrompt({ method: "in_prefix", update: false })) }),
  ]);
  expect(rowText({ message: req })).toContain(SUMMARIZATION_PROMPT);
  // 系统提示词和工具集（开头那条 system 消息的 content、toolsAdded）就是旧会话的
  expect(systemPromptText(shadow!.context)).toBe(old.systemPrompt);
  expect(JSON.stringify((shadow!.context.messages[0] as { toolsAdded?: unknown }).toolsAdded)).toBe(JSON.stringify((flush2!.context.messages[0] as { toolsAdded?: unknown }).toolsAdded));
  expect((flush2!.context.messages[0] as { toolsAdded?: unknown[] }).toolsAdded?.length).toBeGreaterThan(10);
  // 选项：逐项一样（没有的两边都没有），只多 disableContinuation
  for (const k of ["sessionId", "cacheRetention", "maxTokens", "toolChoice", "reasoning", "transport", "apiKey"]) expect(shadow!.options[k], k).toEqual(flush2!.options[k]);
  expect(shadow!.options).toMatchObject({ sessionId: oldSid, cacheRetention: "long", reasoning: "high", disableContinuation: true });
  expect(flush2!.options.disableContinuation).toBeUndefined();
  expect(Object.keys(shadow!.options).filter((k) => k !== "disableContinuation").sort()).toEqual(Object.keys(flush2!.options).sort());
  expect(JSON.stringify(shadow!.model)).toBe(JSON.stringify(flush2!.model));
  // 影子 Agent 的请求和回复记在旧会话上，excluded
  expect(oldRows.slice(9).map((r) => [r.role, r.excluded])).toEqual([
    ["user", true],
    ["assistant", true],
  ]);
  expect(c!.summary).toContain("记号：S75");

  // ---- 新会话 ----
  const dot = sc.get("dots", d);
  expect(dot).toMatchObject({ status: "idle", compacting: false, currentSessionId: c!.newSessionId });
  expect(sc.get("dotSessions", oldSid).status).toBe("ended");
  const ns = sc.get("dotSessions", c!.newSessionId!);
  expect(ns).toMatchObject({ parentSessionId: oldSid, compactionId: c!.id, seedCount: 1, nonce: old.nonce, status: "active" });
  const started = sc.events("dot_session.started").map((e) => e.payload as { id: string; lastContextTokens: number; contextTokensEstimated: boolean }).find((p) => p.id === ns.id)!;
  expect(started).toMatchObject({ lastContextTokens: c!.tokensAfter, contextTokensEstimated: true });

  // 系统提示词：档案是第 1 版、索引里有刚存的那条、状态板按现在重新生成（有中途开的任务单）；其余各节一字不差
  const p0 = old.systemPrompt;
  const p1 = ns.systemPrompt;
  expect(promptSectionItems(p0, "用户档案")).toEqual([expect.objectContaining({ attrs: { rev: "0" } })]);
  expect(promptSectionItems(p1, "用户档案")).toEqual([
    expect.objectContaining({ source: "user", kind: "user_profile", attrs: { rev: "1" }, text: "我叫小高，喜欢简短的回复。" }),
  ]);
  expect(promptSection(p0, "你的记忆索引")).not.toContain(mem.id);
  expect(promptSection(p1, "你的记忆索引")).toContain(`- ${mem.id} [preference] 回复要简短 — 用户喜欢简短的回复`);
  expect(boardSectionOf(p0)).not.toContain("整理部署文档");
  expect(boardSectionOf(p1)).toContain("整理部署文档");
  expect(ns.board).not.toBeNull();
  const stable = (p: string) => p.slice(0, p.indexOf("\n# 用户档案\n"));
  expect(stable(p1)).toBe(stable(p0));
  expect(stable(p1).length).toBeGreaterThan(1000);

  // 种子和保留的原文：保留的原文从第二批开始（第一批放不下），种子并进第二批的最前面
  const swapRows = sessionRows(sc, ns.id).filter((r) => r.createdAt === ns.startedAt);
  expect(swapRows.map((r) => r.role)).toEqual(["user", "assistant"]);
  expect(c!.cutOrdinal).toBe(2);
  const seed = rowItems(swapRows[0]!);
  expect(seed.slice(0, 3)).toEqual([
    expect.objectContaining({ source: "platform", kind: "compaction", text: SEED_INTRO }),
    expect.objectContaining({ source: "dot", kind: "compaction_summary", attrs: { from_dot: d, compaction: c!.id }, text: c!.summary }),
    expect.objectContaining({ source: "user", kind: "earlier_user_message", attrs: expect.objectContaining({ delivery: firstUserMsg.id }), text: "你好，先认识一下" }),
  ]);
  // 后面是第二批原来的条目（档案通知、档案全文、你的消息……），和旧会话第 2 条一样
  expect(seed.slice(3).map((x) => [x.source, x.kind, x.text])).toEqual(rowItems(oldRows[2]!).map((x) => [x.source, x.kind, x.text]));
  expect(seed.slice(3).some((x) => x.kind === "user_message" && x.text.startsWith("第二件事："))).toBe(true);
  expect(rowText(swapRows[1]!)).toBe("收到");
  expect((swapRows[1]!.message as { usage: { totalTokens: number } }).usage.totalTokens).toBe(0);
  // 存记忆那一批、那一轮和影子消息都不在新会话里
  const newText = swapRows.map(rowText).join("\n");
  for (const x of ["compaction_flush", "compaction_request", "存好了。", "不该开的单"]) expect(newText).not.toContain(x);
  // tokensAfter：系统提示词 + 工具集 + 每条消息，按 estimateTextTokens 重算
  expect(c!.tokensAfter).toBe(newSessionEstimate(ns, swapRows));
  expect(c!.tokensAfter!).toBeLessThan(TRIGGER);

  // ---- dot.wake：压缩期间来的那句话排着，换会话的命令排了唤醒，送进新会话的第一批 ----
  expect(duringStatus).toBe("pending");
  expect(effectsOf(sc, ids.dotCompactionSwap(c!.id))).toEqual([{ type: "dot.wake", payload: { dotId: d } }]);
  const during = sc.deliveries({ kind: "user_message" }).find((x) => x.text === "压缩期间的一句话")!;
  expect(during).toMatchObject({ status: "delivered", sessionId: ns.id });
  expect(fresh!.dotId).toBe(d);
  expect(systemPromptText(fresh!.context)).toBe(p1);
  const freshBatches = requestBatches(fresh!.context);
  expect(freshBatches.map((b) => b.role)).toEqual(["user", "user"]);
  expect(freshBatches[1]!.items.find((x) => x.kind === "user_message")?.text).toBe("压缩期间的一句话");
  expect(fresh!.context.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
});
