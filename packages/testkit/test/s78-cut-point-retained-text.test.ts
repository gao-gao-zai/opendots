// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 78（m3-spec 10.2、7.6）：切点和原文处理。
// - 不切在工具结果上（累计到的那条是工具结果时切在它后面最近的合法位置）；system 角色的批次能当切点；
// - 保留的原文停在存记忆那一批之前，不含存记忆那一轮和影子消息；
// - memory_view 等读工具的结果换成占位，最新那组不换；board 为 null；复制的助手消息 usage 为 0；
// - 第一条原文是用户消息时种子并进去，不是时种子单独一条，都不出现两条挨着的用户消息；
// - 估算到触发点时不保留原文（种子照留，不接着做）；中文原文下保留的 token（estimateTextTokens）约等于 keepRecentTokens；
// - 新会话第一次请求前的估算含系统提示词（复制的 usage 是 0，估算整段重算）。
import { afterEach, expect, test, vi } from "vitest";
import { FauxDotModel, Scenario, fauxAssistantMessage, fauxSummary, fauxToolCall, withUsage } from "../src/index.ts";
import {
  compactionsOf,
  copiedMessage,
  copiedTokens,
  effectsOf,
  holdSubmit,
  messageTokens,
  newSessionEstimate,
  patchSettings,
  rowItems,
  rowText,
  rowToolCalls,
  sessionRows,
  specReadPlaceholder,
  type HeldCommand,
} from "../src/scenario-compaction-f2a.ts";
import { dotSubmit } from "../src/scenario-memory.ts";
import { estimateTextTokens } from "../../server/src/dot/stream.ts";
import { ids, type DotMessage } from "@opendots/contracts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const holds: HeldCommand[] = [];
afterEach(async () => {
  for (const h of holds.splice(0)) h.open();
  await s?.close();
  s = null;
});

const WINDOW = 128_000;
const MANUAL = { trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null } as const;

function sum(rows: readonly DotMessage[], size: (r: DotMessage) => number): number {
  return rows.reduce((n, r) => n + size(r), 0);
}

/** 新会话里换会话时写下的消息（种子 + 复制的原文）。 */
function swapRowsOf(sc: Scenario, sessionId: string): DotMessage[] {
  const ns = sc.get("dotSessions", sessionId);
  return sessionRows(sc, sessionId).filter((r) => r.createdAt === ns.startedAt);
}

/** 不出现两条挨着的用户消息。 */
function adjacentUsers(rows: readonly { role: string }[]): number {
  let n = 0;
  for (let i = 1; i < rows.length; i++) if (rows[i]!.role === "user" && rows[i - 1]!.role === "user") n++;
  return n;
}

const usageTotal = (r: DotMessage) => (r.message as { usage?: { totalTokens: number } }).usage?.totalTokens;

test("场景 78：不切在工具结果上；原文停在存记忆那一批之前；读工具结果换占位（最新那组不换）；board 为 null、usage 为 0；种子单独一条时不出现两条挨着的用户消息", async () => {
  s = await Scenario.create();
  const sc = s;
  const d = sc.dotId;
  const q = sc.model.for(d);
  q.say("在的");
  await sc.tell("你好");
  await sc.settle();
  const oldSid = sc.get("dots", d).currentSessionId!;
  expect(sc.get("dotSessions", oldSid).seedCount).toBe(0);
  const created = await dotSubmit(sc, d, {
    type: "memory.create",
    payload: { dotId: d, type: "fact", title: "部署在周五", description: "每周五部署", body: "每周五下午部署到生产环境。", origin: "self", originRef: null, reason: "记下来", by: "dot" },
  });
  const memId = (created as { result: { memoryId: string } }).result.memoryId;
  const created2 = await dotSubmit(sc, d, {
    type: "memory.create",
    payload: { dotId: d, type: "fact", title: "测试用 pnpm", description: "跑测试的命令", body: "测试一律用 pnpm test。", origin: "self", originRef: null, reason: "记下来", by: "dot" },
  });
  const memId2 = (created2 as { result: { memoryId: string } }).result.memoryId;

  // 第一件事：开一张单（非读工具），读两条记忆（读工具），回一句话 → 序号 2～9
  q.script(
    withUsage(fauxAssistantMessage(fauxToolCall("work_order_open", { title: "甲单", description: "" })), { input: 3000, output: 10 }),
    fauxAssistantMessage(fauxToolCall("memory_view", { memoryId: memId })),
    fauxAssistantMessage(fauxToolCall("memory_view", { memoryId: memId2 })),
    withUsage(fauxAssistantMessage("看完了"), { input: 3500, output: 5 }),
  );
  await sc.tell("第一件事：先开单，再看那两条记忆");
  await sc.settle();
  // 第二件事 → 序号 10、11（这一批带着状态更新：上一轮开了单）
  q.script(withUsage(fauxAssistantMessage("好的"), { input: 4000, output: 5 }));
  await sc.tell("第二件事");
  await sc.settle();
  const old = sessionRows(sc, oldSid);
  expect(old.map((r) => r.role)).toEqual(["user", "assistant", "user", "assistant", "toolResult", "assistant", "toolResult", "assistant", "toolResult", "assistant", "user", "assistant"]);
  expect((old[6]!.message as { toolName: string }).toolName).toBe("memory_view");
  expect((old[8]!.message as { toolName: string }).toolName).toBe("memory_view");
  expect(rowText(old[6]!)).toContain("每周五下午部署到生产环境。");
  expect(rowText(old[8]!)).toContain("测试一律用 pnpm test。");

  // keepRecentTokens 正好累计到第 4 条（开单的工具结果）：照规则切在它后面最近的合法位置（第 5 条，助手消息）。
  // 按复制后的样子算（第 6 条换成占位，第 8 条是最新那组工具结果不换，usage 清零）。
  const size = (r: DotMessage) => copiedTokens(r, r.ordinal === 6);
  const keep = sum(old.slice(4), size);
  expect(sum(old.slice(5), size)).toBeLessThan(keep);
  expect(old[4]!.role).toBe("toolResult");
  await patchSettings(sc, { compaction: { keepRecentTokens: keep } });

  await sc.run("user", { type: "dot.compact", payload: { dotId: d, ...MANUAL } });
  await sc.settle();
  const [c] = compactionsOf(sc, d);
  expect(c).toMatchObject({ status: "completed", memoryFlush: "done", flushFromOrdinal: 12, cutOrdinal: 5 });

  // 旧会话：12 起是存记忆那一批、那一轮的回复、影子 Agent 的请求和回复（excluded）
  const after = sessionRows(sc, oldSid);
  expect(rowItems(after[12]!).map((x) => x.kind)).toEqual(["compaction_flush"]);
  expect(after.slice(14).map((r) => [r.role, r.excluded])).toEqual([
    ["user", true],
    ["assistant", true],
  ]);

  // 新会话：种子单独一条（第一条原文是助手消息），后面是第 5～11 条的复制
  const ns = sc.get("dotSessions", c!.newSessionId!);
  const rows = swapRowsOf(sc, ns.id);
  expect(rows.map((r) => r.role)).toEqual(["user", "assistant", "toolResult", "assistant", "toolResult", "assistant", "user", "assistant"]);
  expect(adjacentUsers(rows)).toBe(0);
  expect(rowItems(rows[0]!).map((x) => [x.source, x.kind])).toEqual([
    ["platform", "compaction"],
    ["dot", "compaction_summary"],
    ["user", "earlier_user_message"],
    ["user", "earlier_user_message"],
  ]);
  // 原话：保留的原文里已有的（第二件事）不再带
  expect(rowItems(rows[0]!).filter((x) => x.kind === "earlier_user_message").map((x) => x.text)).toEqual(["你好", "第一件事：先开单，再看那两条记忆"]);
  for (let i = 0; i < 7; i++) {
    const src = old[5 + i]!;
    expect(JSON.stringify(rows[1 + i]!.message), `第 ${5 + i} 条`).toBe(JSON.stringify(copiedMessage(src, src.ordinal === 6)));
  }
  // 较早的那次 memory_view 结果换成占位（工具调用本身留着），最新那次不换
  expect(rowToolCalls(rows[1]!).map((t) => t.name)).toEqual(["memory_view"]);
  expect((rows[2]!.message as { content: unknown; details?: unknown }).content).toEqual([{ type: "text", text: specReadPlaceholder("memory_view") }]);
  expect(rowText(rows[2]!)).toBe("[压缩时省略：memory_view 的结果。需要时重新调用。]");
  expect("details" in (rows[2]!.message as object)).toBe(false);
  expect(rowText(rows[4]!)).toBe(rowText(old[8]!));
  expect(rowText(rows[4]!)).toContain("测试一律用 pnpm test。");
  // board：旧的那一批有状态板快照，复制过来是 null
  expect(old[10]!.board).not.toBeNull();
  expect(rows.map((r) => r.board)).toEqual(rows.map(() => null));
  // usage：旧的有读数，复制的清零
  expect(usageTotal(old[9]!)).toBeGreaterThan(0);
  expect(usageTotal(old[11]!)).toBeGreaterThan(0);
  for (const r of rows.filter((x) => x.role === "assistant")) expect(usageTotal(r)).toBe(0);
  // 保留的原文停在存记忆那一批之前：没有存记忆那一轮、影子消息
  const text = rows.map((r) => JSON.stringify(r.message)).join("\n");
  for (const x of ["compaction_flush", "compaction_request", "没有要存的。"]) expect(text).not.toContain(x);
  expect(c!.tokensAfter).toBe(newSessionEstimate(ns, rows));
  // 手动压缩、原文以助手消息结尾、没有排着的投递：不接着做，换会话时也没排唤醒
  expect(q.payloads.map((p) => p.kind).at(-1)).toBe("summary_in_prefix");
  expect(effectsOf(sc, ids.dotCompactionSwap(c!.id))).toEqual([]);
});

test("场景 78：system 角色的批次（只含平台通知）能当切点", async () => {
  const faux = new FauxDotModel({ compat: { supportsMidConvoSystemMessages: true } });
  s = await Scenario.create({ model: faux, chief: true });
  const sc = s;
  const chief = sc.chiefDotId!;
  const q = sc.model.for(chief);
  await sc.tell("你好", { dotId: chief });
  await sc.settle();
  const oldSid = sc.get("dots", chief).currentSessionId!;
  // 你照总 Dot 的建议建了 Dot：总 Dot 收到一批只含平台通知的，system 角色
  const p = await sc.chiefTool<{ requestId: string }>("dot_propose", { name: "数据", charter: "管数据", reason: "数据越来越多" });
  await sc.run("user", { type: "dot.create", payload: { name: "数据", charter: "管数据", model: { provider: "faux", modelId: "faux-1" }, projectIds: [sc.projectId], proposalRequestId: p.requestId } });
  await sc.settle();
  await sc.tell("再说一件事", { dotId: chief });
  await sc.settle();
  const old = sessionRows(sc, oldSid);
  const sysAt = old.findIndex((r) => r.role === "system");
  expect(sysAt).toBeGreaterThan(0);
  expect(rowItems(old[sysAt]!).map((x) => x.kind)).toEqual(["platform_notice"]);
  expect(old.slice(sysAt).map((r) => r.role)).toEqual(["system", "assistant", "user", "assistant"]);

  // keepRecentTokens 正好累计到那条 system 批次：切在它上面
  const keep = sum(old.slice(sysAt), (r) => copiedTokens(r));
  expect(sum(old.slice(sysAt + 1), (r) => copiedTokens(r))).toBeLessThan(keep);
  await patchSettings(sc, { compaction: { keepRecentTokens: keep } });
  await sc.run("user", { type: "dot.compact", payload: { dotId: chief, ...MANUAL } });
  await sc.settle();
  const c = compactionsOf(sc, chief)[0]!;
  expect(c).toMatchObject({ status: "completed", cutOrdinal: sysAt });
  expect(q.payloads.map((x) => x.kind)).toContain("summary_in_prefix");
  const rows = swapRowsOf(sc, c.newSessionId!);
  // 第一条原文是 system 角色：种子单独一条（user），后面是那条 system 批次原样（board 清成 null）
  expect(rows.map((r) => r.role)).toEqual(["user", "system", "assistant", "user", "assistant"]);
  expect(adjacentUsers(rows)).toBe(0);
  expect(rowItems(rows[0]!)[0]!.kind).toBe("compaction");
  expect(JSON.stringify(rows[1]!.message)).toBe(JSON.stringify(old[sysAt]!.message));
  for (let i = 1; i < rows.length; i++) expect(JSON.stringify(rows[i]!.message)).toBe(JSON.stringify(copiedMessage(old[sysAt + i - 1]!)));
});

test("场景 78：估算到触发点时不保留原文（cutOrdinal 为 null，种子照留、原话截到 2000 字），不接着做", async () => {
  s = await Scenario.create();
  const sc = s;
  const d = sc.dotId;
  const q = sc.model.for(d);
  q.say("在的");
  await sc.tell("你好");
  await sc.settle();
  const oldSid = sc.get("dots", d).currentSessionId!;
  const big = "大".repeat(6000);
  // 读数很小：一轮结束时不会自动压缩
  q.script(withUsage(fauxAssistantMessage("收到"), { input: 100, output: 1 }));
  await sc.tell(big);
  await sc.settle();
  const old = sessionRows(sc, oldSid);
  const oldSession = sc.get("dotSessions", oldSid);
  const sysTokens = estimateTextTokens(oldSession.systemPrompt) + estimateTextTokens(JSON.stringify(oldSession.tools));
  // 触发点 = 系统提示词和工具集 + 5000：全部原文（六千多 token）放不下，种子放得下
  const trigger = sysTokens + 5000;
  await patchSettings(sc, { usage: { warnAbsoluteTokens: trigger }, compaction: { keepRecentTokens: 1_000_000 } });
  expect(sysTokens + sum(old, (r) => copiedTokens(r))).toBeGreaterThanOrEqual(trigger);

  await sc.run("user", { type: "dot.compact", payload: { dotId: d, ...MANUAL } });
  await sc.settle();
  const c = compactionsOf(sc, d)[0]!;
  expect(c).toMatchObject({ status: "completed", cutOrdinal: null });
  const ns = sc.get("dotSessions", c.newSessionId!);
  const rows = swapRowsOf(sc, ns.id);
  expect(rows.map((r) => r.role)).toEqual(["user"]);
  const items = rowItems(rows[0]!);
  expect(items.map((x) => x.kind)).toEqual(["compaction", "compaction_summary", "earlier_user_message", "earlier_user_message"]);
  expect(items[2]!.text).toBe("你好");
  expect(items[3]!.text).toBe(`${"大".repeat(2000)}…（后面省略，原文在网页的对话记录里）`);
  expect(c.tokensAfter).toBe(newSessionEstimate(ns, rows));
  expect(c.tokensAfter!).toBeLessThan(trigger);
  // 只有种子、手动压缩、没有排着的投递：不接着做，没有新请求，也没排唤醒
  expect(q.payloads.map((x) => x.kind)).toEqual(["batch", "batch", "memory_flush", "summary_in_prefix"]);
  expect(sc.find("dotTurns", { sessionId: ns.id })).toEqual([]);
  expect(effectsOf(sc, ids.dotCompactionSwap(c.id))).toEqual([]);
  expect(sc.get("dots", d)).toMatchObject({ status: "idle", compacting: false, currentSessionId: ns.id });
});

test("场景 78：中文原文下保留的 token（按 estimateTextTokens）约等于 keepRecentTokens", async () => {
  s = await Scenario.create();
  const sc = s;
  const d = sc.dotId;
  const q = sc.model.for(d);
  for (let i = 0; i < 6; i++) {
    q.script(fauxAssistantMessage(`第${i}次回复：${"好".repeat(300)}`));
    await sc.tell(`第${i}件事：${"中".repeat(400)}`);
    await sc.settle();
  }
  const oldSid = sc.get("dots", d).currentSessionId!;
  const KEEP = 2000;
  await patchSettings(sc, { compaction: { keepRecentTokens: KEEP } });
  await sc.run("user", { type: "dot.compact", payload: { dotId: d, ...MANUAL } });
  await sc.settle();
  const c = compactionsOf(sc, d)[0]!;
  expect(c.status).toBe("completed");
  const old = sessionRows(sc, oldSid);
  const kept = old.filter((r) => r.ordinal >= c.cutOrdinal! && r.ordinal < c.flushFromOrdinal!);
  const keptTokens = sum(kept, (r) => copiedTokens(r));
  // 从新往旧累计到 KEEP 的那条正好是切点（批次和助手消息都是合法位置）：KEEP ≤ 保留的 < KEEP + 切点那条
  expect(keptTokens).toBeGreaterThanOrEqual(KEEP);
  expect(keptTokens - copiedTokens(kept[0]!)).toBeLessThan(KEEP);
  expect(keptTokens).toBeLessThan(KEEP * 1.5);
  // 按 4 个字符一个 token（pi 的估算）算会少得多：用的确实是 estimateTextTokens（中文一个字一个 token）
  expect(sum(kept, (r) => Math.ceil(JSON.stringify(copiedMessage(r)).length / 4))).toBeLessThan(KEEP / 2);
  // 新会话里复制过去的正是这几条（种子并进第一条批次）
  const rows = swapRowsOf(sc, c.newSessionId!);
  expect(rows.length).toBe(kept.length + (kept[0]!.role === "user" ? 0 : 1));
  expect(adjacentUsers(rows)).toBe(0);
});

test("场景 78：新会话第一次请求前的估算含系统提示词（复制的 usage 为 0，整段重新估算）", async () => {
  s = await Scenario.create();
  const sc = s;
  const d = sc.dotId;
  const q = sc.model.for(d);
  q.say("在的");
  await sc.tell("你好");
  await sc.settle();

  // 摘要请求时你发来一句话：换完会话唤醒，新会话的第一次请求送它
  q.onSummary(async () => {
    await sc.tell("压缩期间的一句话");
    return fauxSummary();
  });
  // 换会话前卡住：拿到新会话的估算后，把硬上限设成比它小 1（只算消息、不算系统提示词时远小于它）
  const swap = holdSubmit(sc, (cmd) => cmd.body.type === "dot.session.compacted");
  holds.push(swap);
  await sc.run("user", { type: "dot.compact", payload: { dotId: d, ...MANUAL } });
  const swapCmd = await swap.entered;
  const tokensAfter = (swapCmd.body.payload as { newSession: { contextTokens: number } }).newSession.contextTokens;
  // 硬上限必须大于压缩触发点（settings.update 拒绝反过来的，审查 api-1）：触发点一起调到它下面，下面再一起改回默认
  await patchSettings(sc, { usage: { warnFraction: (tokensAfter - 2) / WINDOW, hardFraction: (tokensAfter - 1) / WINDOW } });
  // 新会话第一次请求被硬上限挡下、转紧急压缩：卡住这条 dot.compact，看它带的估算
  const emergency = holdSubmit(sc, (cmd) => cmd.body.type === "dot.compact" && (cmd.body.payload as { trigger: string }).trigger === "emergency");
  holds.push(emergency);
  swap.open();
  const emCmd = await emergency.entered;
  await patchSettings(sc, { usage: { warnFraction: 0.8, hardFraction: 0.95 } });

  const c = compactionsOf(sc, d)[0]!;
  const ns = sc.get("dotSessions", c.newSessionId!);
  const live = sessionRows(sc, ns.id).filter((r) => !r.excluded);
  const n = (emCmd.body.payload as { tokensEstimate: number }).tokensEstimate;
  const messagesOnly = sum(live, (r) => messageTokens(r.message));
  const sysTokens = estimateTextTokens(ns.systemPrompt);
  // 估算含系统提示词（和工具集）：不小于系统提示词 + 每条消息；只算消息时远小于硬上限
  expect(n).toBeGreaterThanOrEqual(sysTokens + messagesOnly);
  expect(n).toBeGreaterThanOrEqual(tokensAfter);
  expect(messagesOnly).toBeLessThan(tokensAfter - 1 - sysTokens);
  const turn = sc.find("dotTurns", { sessionId: ns.id })[0]!;
  expect(turn).toMatchObject({ errorKind: "context_overflow", modelRequests: 0 });
  expect(turn.errorMessage).toContain(`上下文估算约 ${n} token，超过上限`);
  // 这次请求没有发出去
  expect(q.payloads.filter((p) => p.options.sessionId === ns.id)).toEqual([]);

  // 放行：紧急压缩做完，在下一个新会话上把这一批送出去
  emergency.open();
  await sc.settle();
  const [, em] = compactionsOf(sc, d);
  expect(em).toMatchObject({ trigger: "emergency", status: "completed" });
  expect(sc.get("dots", d)).toMatchObject({ status: "idle", compacting: false, currentSessionId: em!.newSessionId });
  const last = q.payloads.at(-1)!;
  expect(last).toMatchObject({ kind: "batch" });
  expect(last.options.sessionId).toBe(em!.newSessionId);
  expect(JSON.stringify(last.context.messages)).toContain("压缩期间的一句话");
});
