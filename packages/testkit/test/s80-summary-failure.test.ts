// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 80（m3-spec 10.2；7.5、7.8、7.14）：摘要失败和退路。
// - 沿用前缀的摘要请求调了工具 → 再试一次（提示词末尾加"不要调用任何工具"）→ 改用序列化的办法（cacheRetention: "none"、不带工具）→ 成功；
//   影子 Agent 的工具调用一个都没执行。
// - 三次都失败：compaction_failed 通知，Dot 在旧会话上继续、没进 error；旧会话的上下文里没有多出摘要请求（影子消息都是 excluded）；
//   摘要失败后正式 Agent 下一次追加的序号接得上（不因"消息序号应为 N"被拒，也不和影子消息的命令编号撞上、被当成重复丢掉）；自动压缩失败 3 次后这个会话不再自动压缩
//   （到硬上限、供应商报超长照样紧急压缩）。
// - 要接着做（resume）的自动压缩失败：在旧会话上追加一条平台通知再 continue()，接着做被打断的事。
// - 一小时内自动压缩到 maxPerHour 次后到触发点不再自动压缩，再到硬上限直接进 context_full 并通知你；手动的"重试压缩"不受这个上限。
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { ids } from "@opendots/contracts";
import { NO_TOOLS_REMINDER, serializedSystemPrompt } from "../../server/src/dot/compaction/pi-prompts.ts";
import { SHADOW_TOOL_BLOCK_TEXT } from "../../server/src/dot/compaction/summarize-in-prefix.ts";
import { COMPACTION_FAILED_RESUME_TEXT, SERIALIZED_REQUEST_NOTE } from "../../server/src/dot/runtime.ts";
import {
  compactionsOf,
  hasItemKind,
  receiptsOf,
  replyAt,
  requestHasItemKind,
  requestTools,
  rowText,
  sessionRows,
  setTrigger,
  patchSettings,
} from "../src/compaction-f2b.ts";
import {
  Scenario,
  allText,
  fauxAssistantMessage,
  fauxSummary,
  fauxSummaryCallsTool,
  fauxToolCall,
  lastBatchItems,
  messageText,
  systemPromptText,
  textOf,
} from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 触发点：远低于默认窗口 128000 的 0.8，新会话的估算（系统提示词、种子、原文）到不了它。 */
const TRIGGER = 40_000;

/** 摘要请求里调一个会改状态的记忆工具：影子 Agent 必须把它挡下，不能真的写进记忆。 */
const summaryWritesMemory = () =>
  fauxSummaryCallsTool("memory_create", { type: "fact", title: "摘要里偷偷写的", description: "不该存下", body: "不该存下", reason: "摘要时写" });

/**
 * 追加消息的序号接得上：没有哪条 dot.message.append 被拒（"消息序号应为 N"）。光看库里的序号连续不够：决策函数只收下一个序号，
 * 库里的序号总是连续的；runtime 记错了下一个序号时，追加被拒、重建，重建后照样连续。所以还要看回执：一条被拒的都没有。
 * 正式 Agent 的轮次也都没有出错。
 */
function expectContiguous(sc: Scenario, sessionId: string): void {
  const rows = sessionRows(sc, sessionId);
  expect(rows.map((r) => r.ordinal)).toEqual(rows.map((_, i) => i));
  const rejected = receiptsOf(sc, "dot.message.append").filter((r) => r.status !== "accepted");
  expect(rejected).toEqual([]);
  const batchTurns = sc.find("dotTurns", { sessionId, purpose: "batch" });
  expect(batchTurns.map((t) => t.errorKind)).toEqual(batchTurns.map(() => null));
}

/**
 * 前 n 轮的输入（"第 k 条"）和回复（"第 k 轮"）都按顺序、各一条地留在会话的上下文里（没排除的消息）。
 * runtime 记错了下一个序号时，追加用的命令编号（cmd:dotmsg:<会话>:<序号>）和影子消息的撞上，按重复命令原样返回"已接受"，
 * 这条消息就没写进去：回执里看不出来，这里能看出来。
 */
function expectRoundsKept(sc: Scenario, sessionId: string, n: number): void {
  const live = sessionRows(sc, sessionId).filter((r) => !r.excluded);
  const mine = live.flatMap((r) => {
    const t = rowText(r);
    if (r.role === "user") return /第 \d 条/.exec(t)?.[0] ?? [];
    if (r.role === "assistant" && /^第 \d 轮$/.test(t)) return [t];
    return [];
  });
  expect(mine).toEqual(Array.from({ length: n }, (_, k) => [`第 ${k + 1} 条`, `第 ${k + 1} 轮`]).flat());
}

test("场景 80：沿用前缀的摘要调了工具，再试一次仍调工具，改用序列化的办法（cacheRetention none、不带工具）成功；影子的工具调用没执行", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setTrigger(sc, TRIGGER);
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  expect(compactionsOf(sc, dot)).toHaveLength(0);
  const oldSession = sc.get("dots", dot).currentSessionId!;

  // 第二轮回复的读数正好到触发点：一轮结束时自动压缩（7.1 第 1 处）
  faux.script(replyAt("记下了", TRIGGER));
  faux.onSummary(summaryWritesMemory(), summaryWritesMemory(), fauxSummary({ extra: "- 退路记号：SERIALIZED-OK" }));
  await sc.tell("帮我记一下部署流程");
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "threshold", resume: false, status: "completed", memoryFlush: "done", method: "serialized", error: null });
  expect(sc.find("memories", { dotId: dot })).toHaveLength(0);

  // 两次沿用前缀：第二次提示词末尾多一句"不要调用任何工具"；都带着正式请求的工具集、cacheRetention long、disableContinuation
  const inPrefix = faux.payloadsOf("summary_in_prefix");
  expect(inPrefix).toHaveLength(2);
  const req0 = lastBatchItems(inPrefix[0]!.context);
  const req1 = lastBatchItems(inPrefix[1]!.context);
  expect(req0.map((x) => [x.source, x.kind])).toEqual([["platform", "compaction_request"]]);
  expect(req0[0]!.text).not.toContain(NO_TOOLS_REMINDER);
  expect(req1[0]!.text).toContain(NO_TOOLS_REMINDER);
  for (const p of inPrefix) {
    expect(p.options).toMatchObject({ cacheRetention: "long", disableContinuation: true, sessionId: oldSession });
    expect(requestTools(p.context).map((t) => t.name)).toContain("memory_create");
  }
  // 第二次沿用前缀的请求里没有第一次的影子消息（每次都是正式 Agent 消息的副本）
  expect(inPrefix[1]!.context.messages.length).toBe(inPrefix[0]!.context.messages.length);

  // 序列化的请求：pi 的摘要系统提示词加上带旧会话信封标记的来源说明，一条 <conversation> 用户消息，不带工具，cacheRetention none
  const serialized = faux.payloadsOf("summary_serialized");
  expect(serialized).toHaveLength(1);
  const sp = serialized[0]!;
  expect(sp.options.cacheRetention).toBe("none");
  expect(requestTools(sp.context)).toEqual([]);
  expect(systemPromptText(sp.context)).toBe(serializedSystemPrompt(sc.get("dotSessions", oldSession).nonce));
  expect(sp.context.messages.filter((m) => m.role !== "system")).toHaveLength(1);
  expect(messageText(sp.context.messages.at(-1))).toMatch(/^<conversation>/);
  expect(messageText(sp.context.messages.at(-1))).toContain("帮我记一下部署流程");

  // 这一切都记在一个 compaction_summary 的轮次上：三次请求
  const summaryTurns = sc.find("dotTurns", { sessionId: oldSession, purpose: "compaction_summary" });
  expect(summaryTurns.map((t) => [t.modelRequests, t.errorKind])).toEqual([[3, null]]);
  expect(c!.turnIds).toContain(summaryTurns[0]!.id);

  // 旧会话：两次影子请求、它们被挡下的工具调用、序列化请求的占位和回复都记成 excluded
  const rows = sessionRows(sc, oldSession);
  const excluded = rows.filter((r) => r.excluded);
  expect(excluded.filter((r) => hasItemKind(r, "compaction_request"))).toHaveLength(2);
  const blocked = excluded.filter((r) => r.role === "toolResult");
  expect(blocked).toHaveLength(2);
  for (const b of blocked) expect(rowText(b)).toContain(SHADOW_TOOL_BLOCK_TEXT);
  expect(excluded.some((r) => rowText(r) === SERIALIZED_REQUEST_NOTE)).toBe(true);
  expect(excluded.some((r) => r.role === "assistant" && rowText(r).includes("SERIALIZED-OK"))).toBe(true);
  expect(rows.filter((r) => !r.excluded).some((r) => hasItemKind(r, "compaction_request"))).toBe(false);
  expectContiguous(sc, oldSession);

  // 新会话：摘要是序列化那次的
  const fresh = sc.get("dots", dot).currentSessionId!;
  expect(fresh).toBe(c!.newSessionId);
  const seed = rowText(sessionRows(sc, fresh)[0]!);
  expect(seed).toContain("SERIALIZED-OK");
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false });
});

test("场景 80：三次都失败：通知你、Dot 在旧会话上继续、没进 error，旧上下文没有多出摘要请求，下一次追加序号接得上；失败 3 次后不再自动压缩", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setTrigger(sc, TRIGGER);
  const faux = sc.model.for(dot);
  // 每次摘要请求都调工具：沿用前缀两次、序列化一次，全失败
  faux.summaryFallback = () => fauxSummaryCallsTool();
  const session = sc.get("dots", dot).currentSessionId!;

  for (let i = 1; i <= 3; i++) {
    faux.script(replyAt(`第 ${i} 轮`, TRIGGER));
    await sc.tell(`第 ${i} 条`);
    await sc.settle();
    const all = compactionsOf(sc, dot);
    expect(all).toHaveLength(i);
    expect(all[i - 1]).toMatchObject({ trigger: "threshold", status: "failed", error: "摘要请求调用了工具", memoryFlush: "done", newSessionId: null });
    // 没进 error、仍是同一个会话；失败次数记在旧会话上
    expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: session, errorMessage: null });
    expect(sc.get("dotSessions", session).compactFailures).toBe(i);
    const notes = sc.find("notifications", { dotId: dot, kind: "compaction_failed" });
    expect(notes).toHaveLength(i);
    expect(notes.at(-1)!.body).toBe("小点 压缩失败：摘要请求调用了工具。它会在原来的会话上继续。");
    expect(sc.find("notifications", { dotId: dot, kind: "dot_error" })).toHaveLength(0);
    // 摘要请求、它们的回复都是 excluded：不在旧会话的上下文里
    const rows = sessionRows(sc, session);
    expect(rows.filter((r) => !r.excluded).some((r) => hasItemKind(r, "compaction_request"))).toBe(false);
    expect(rows.filter((r) => r.excluded && hasItemKind(r, "compaction_request"))).toHaveLength(2 * i);
    expectContiguous(sc, session);
    // 摘要失败后正式 Agent 接着追加：这一轮的输入和回复都写进了旧会话，每轮只发了一次正式请求
    expectRoundsKept(sc, session, i);
    expect(faux.payloadsOf("batch")).toHaveLength(i);
  }
  // 每次三次摘要请求（沿用前缀两次 + 序列化一次）
  expect(faux.payloadsOf("summary_in_prefix")).toHaveLength(6);
  expect(faux.payloadsOf("summary_serialized")).toHaveLength(3);

  // 第二、三轮的请求（压缩失败之后的旧会话）不带任何摘要请求，也不带影子的回复
  const batches = faux.payloadsOf("batch");
  expect(batches).toHaveLength(3);
  for (const p of batches.slice(1)) {
    expect(requestHasItemKind(p.context, "compaction_request")).toBe(false);
    expect(allText(p.context)).not.toContain("## Goal");
  }
  // 存记忆那条通知和那一轮的回复留在旧会话里（7.4：失败时也留着，内容无害）
  expect(requestHasItemKind(batches[1]!.context, "compaction_flush")).toBe(true);

  // 第 4 次到触发点：失败到了上限（autoFailuresMax 默认 3），不再自动压缩，这一轮照常结束
  faux.script(replyAt("第 4 轮", TRIGGER));
  await sc.tell("第 4 条");
  await sc.settle();
  expect(compactionsOf(sc, dot)).toHaveLength(3);
  const receipts = receiptsOf(sc, "dot.compact");
  expect(receipts.map((r) => r.status)).toEqual(["accepted", "accepted", "accepted", "rejected"]);
  expect(receipts[3]!.error).toEqual({ code: "limit_exceeded", message: "自动压缩已经失败 3 次，不再自动重试" });
  expect(new Set(receipts.map((r) => r.commandId)).size).toBe(4);
  const last = sessionRows(sc, session).at(-1)!;
  expect([last.role, textOf(last.message)]).toEqual(["assistant", "第 4 轮"]);
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", currentSessionId: session });
  expectContiguous(sc, session);

  // 自动压缩不再试，但供应商报超长时照样紧急压缩（7.8："长到硬上限走紧急压缩"）
  faux.onSummary(fauxSummary({ extra: "- 紧急记号：EMERGENCY-OK" }));
  faux.script(fauxAssistantMessage([], { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" }), fauxAssistantMessage("新会话里答了"));
  await sc.tell("第 5 条");
  await sc.settle();
  const all = compactionsOf(sc, dot);
  expect(all).toHaveLength(4);
  expect(all[3]).toMatchObject({ trigger: "emergency", status: "completed", method: "serialized" });
  const fresh = sc.get("dots", dot).currentSessionId!;
  expect(fresh).not.toBe(session);
  expect(textOf(sessionRows(sc, fresh).at(-1)!.message)).toBe("新会话里答了");
  // 新会话的失败次数从 0 起
  expect(sc.get("dotSessions", fresh).compactFailures).toBe(0);
});

test("场景 80：一轮中途到触发点的压缩失败：在旧会话上追加平台通知，continue() 接着调下一个工具", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setTrigger(sc, TRIGGER);
  const faux = sc.model.for(dot);
  faux.summaryFallback = () => fauxSummaryCallsTool();
  faux.script(fauxAssistantMessage("在的"));
  await sc.tell("在吗");
  await sc.settle();
  const session = sc.get("dots", dot).currentSessionId!;

  // 这一轮第一次回复调工具、读数到触发点：finishTurn 停下（resume），压缩失败后接着做
  let resumed: string | null = null;
  faux.script(
    replyAt(fauxAssistantMessage(fauxToolCall("capabilities", {}), { stopReason: "toolUse" }), TRIGGER),
    (ctx) => {
      resumed = messageText(ctx.messages.at(-1));
      return fauxAssistantMessage(fauxToolCall("agent_list", {}), { stopReason: "toolUse" });
    },
    fauxAssistantMessage("接着做完了"),
  );
  await sc.tell("看看能用什么，再看看 Agent");
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "threshold", resume: true, status: "failed", memoryFlush: "done" });
  expect(sc.find("notifications", { dotId: dot, kind: "compaction_failed" })).toHaveLength(1);
  // 接着做的那次请求：最后一批是平台的压缩失败通知，前面是 capabilities 的结果；没有摘要请求
  expect(resumed).toContain(COMPACTION_FAILED_RESUME_TEXT);
  const cont = faux.payloadsOf("batch").find((p) => messageText(p.context.messages.at(-1)).includes(COMPACTION_FAILED_RESUME_TEXT))!;
  expect(cont).toBeDefined();
  expect(requestHasItemKind(cont.context, "compaction_request")).toBe(false);
  expect(cont.context.messages.some((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "capabilities")).toBe(true);
  // 接着调了下一个工具，这一轮在旧会话上做完
  const rows = sessionRows(sc, session).filter((r) => !r.excluded);
  expect(rows.some((r) => r.role === "toolResult" && (r.message as { toolName?: string }).toolName === "agent_list")).toBe(true);
  expect(textOf(rows.at(-1)!.message)).toBe("接着做完了");
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: session });
  expectContiguous(sc, session);
});

test("场景 80：要接着做的压缩失败、记了失败还没追加平台通知就崩溃（整体审查 restart-resume-notice-lost）：重启后补上通知，接着做", async () => {
  s = await Scenario.create();
  const first = s;
  const dot = first.dotId;
  await setTrigger(first, TRIGGER);
  const faux = first.model.for(dot);
  faux.summaryFallback = () => fauxSummaryCallsTool();
  faux.script(fauxAssistantMessage("在的"));
  await first.tell("在吗");
  await first.settle();
  const session = first.get("dots", dot).currentSessionId!;
  faux.script(replyAt(fauxAssistantMessage(fauxToolCall("capabilities", {}), { stopReason: "toolUse" }), TRIGGER), fauxAssistantMessage("崩溃前接着做了"));
  await first.tell("看看能用什么");
  await first.settle();
  const [c] = compactionsOf(first, dot);
  expect(c).toMatchObject({ trigger: "threshold", resume: true, status: "failed", memoryFlush: "done" });
  const failId = ids.dotCompactionFail(c!.id);

  // 崩溃后、启动前把库截到 dot.compaction.fail 刚提交的时候：之后的通知、接着做的那一轮都没写过（模拟进程在那一刻被杀）
  let resumed: string | null = null;
  faux.script((ctx) => {
    resumed = messageText(ctx.messages.at(-1));
    return fauxAssistantMessage("重启后接着做完了");
  });
  s = await first.restart({
    crash: true,
    beforeStart: (dataDir) => {
      const db = new DatabaseSync(join(dataDir, "opendots.db"));
      try {
        const fail = db.prepare("SELECT result_sequence AS seq FROM command_receipts WHERE command_id = ? AND status = 'accepted'").all(failId) as { seq: number }[];
        expect(fail).toHaveLength(1);
        const cut = Number(fail[0]!.seq);
        const tail = db.prepare("SELECT DISTINCT command_id AS cmd FROM events WHERE sequence > ?").all(cut) as { cmd: string }[];
        const cmds = tail.map((e) => e.cmd);
        expect(cmds.length).toBeGreaterThan(0);
        db.prepare(`DELETE FROM effects WHERE command_id IN (${cmds.map(() => "?").join(", ")})`).run(...cmds);
        db.prepare("DELETE FROM events WHERE sequence > ?").run(cut);
        db.prepare("DELETE FROM command_receipts WHERE result_sequence > ?").run(cut);
        db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'events'").run(cut);
      } finally {
        db.close();
      }
    },
  });
  const sc = s;
  await sc.settle();

  expect(sc.get("dotCompactions", c!.id)).toMatchObject({ status: "failed" });
  const rows = sessionRows(sc, session).filter((r) => !r.excluded);
  expect(rows.some((r) => rowText(r) === "崩溃前接着做了")).toBe(false);
  // 重启后：旧会话末尾先补上平台通知，再 continue() 接着做（只补一次）
  expect(resumed).toContain(COMPACTION_FAILED_RESUME_TEXT);
  expect(rows.filter((r) => rowText(r).includes(COMPACTION_FAILED_RESUME_TEXT))).toHaveLength(1);
  expect(rowText(rows.at(-2)!)).toContain(COMPACTION_FAILED_RESUME_TEXT);
  expect(textOf(rows.at(-1)!.message)).toBe("重启后接着做完了");
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: session });
  expectContiguous(sc, session);
});

test("场景 80：一小时内自动压缩到 maxPerHour 次后到触发点不再自动压缩；再到硬上限直接 context_full 并通知你；手动重试不受上限", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setTrigger(sc, TRIGGER);
  await patchSettings(sc, { compaction: { maxPerHour: 2 } });
  const faux = sc.model.for(dot);

  // 两次自动压缩都成功
  for (let i = 1; i <= 2; i++) {
    faux.script(replyAt(`第 ${i} 轮`, TRIGGER));
    await sc.tell(`第 ${i} 条`);
    await sc.settle();
    expect(compactionsOf(sc, dot).map((c) => c.status)).toEqual(Array(i).fill("completed"));
  }
  const s3 = sc.get("dots", dot).currentSessionId!;

  // 第三次到触发点：一小时内已经两次，不再自动压缩（不计入失败），这一轮照常结束。读数 125000：离窗口 128000 不远，但没超过它（不算静默超长）
  faux.script(replyAt("第 3 轮", 125_000));
  await sc.tell("第 3 条");
  await sc.settle();
  expect(compactionsOf(sc, dot)).toHaveLength(2);
  const rejected = receiptsOf(sc, "dot.compact").filter((r) => r.status === "rejected");
  expect(rejected.map((r) => r.error)).toEqual([{ code: "limit_exceeded", message: "一小时内已经压缩了 2 次，不再自动压缩" }]);
  expect(sc.get("dotSessions", s3).compactFailures).toBe(0);
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", currentSessionId: s3 });

  // 下一批发出前估算超过硬上限（125000 + 这一批 > 128000 × 0.95）：要紧急压缩，但一小时内次数到了，直接 context_full，这一批不发
  const before = faux.requests.length;
  await sc.tell("第 4 条");
  await sc.settle();
  expect(faux.requests.length).toBe(before);
  expect(compactionsOf(sc, dot)).toHaveLength(2);
  expect(sc.get("dots", dot)).toMatchObject({ status: "context_full", compacting: false, currentSessionId: s3 });
  const full = sc.find("notifications", { dotId: dot, kind: "context_full" });
  expect(full).toHaveLength(1);
  expect(full[0]!.body).toBe("小点 一小时内已经压缩了 2 次，可能在反复读大段内容。可以点\"重试压缩\"或\"新开会话\"。");
  const overflowTurn = sc.find("dotTurns", { sessionId: s3 }).find((t) => t.errorKind === "context_overflow")!;
  expect(overflowTurn.modelRequests).toBe(0);
  expect(overflowTurn.errorMessage).toMatch(/^上下文估算约 \d+ token，超过上限 121600（窗口 128000 的 95%），转紧急压缩$/);

  // 你点"重试压缩"（手动，不计入每小时上限）：照样做，Dot 回到 idle，没回复的那一批在新会话上接着答
  faux.script(fauxAssistantMessage("第 4 条收到了"));
  await sc.run("user", { type: "dot.compact", payload: { dotId: dot, trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null } });
  await sc.settle();
  const all = compactionsOf(sc, dot);
  expect(all).toHaveLength(3);
  expect(all[2]).toMatchObject({ trigger: "manual", status: "completed", memoryFlush: "skipped" });
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", currentSessionId: all[2]!.newSessionId });
  const fresh = sessionRows(sc, all[2]!.newSessionId!);
  expect(textOf(fresh.at(-1)!.message)).toBe("第 4 条收到了");
});
