// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 76（m3-spec 10.2、7.1 第 2 处）：一轮中途到触发点。
// 带工具调用的回复读数到了触发点：finishTurn 让这一轮停在工具结果之后（不再为这一轮发请求），记 resume=true 提交压缩；
// 压缩后新会话保留的原文以那次工具结果结尾，平台在新会话上 continue()（不用新投递），Dot 接着调下一个工具，做完这件事。
import { ids } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, withUsage } from "../src/index.ts";
import { compactionsOf, effectsOf, messageTokens, rowText, rowToolCalls, sessionRows } from "../src/scenario-compaction-f2a.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 默认设置下的触发点：min(15 万, 128000 × 0.8)（m3-spec 7.1）。 */
const TRIGGER = 102_400;

test("场景 76：一轮中途到触发点：停在工具结果之后，压缩后在新会话上 continue()，接着调下一个工具", async () => {
  s = await Scenario.create();
  const sc = s;
  const d = sc.dotId;
  const q = sc.model.for(d);

  q.say("在的");
  await sc.tell("你好");
  await sc.settle();
  const oldSid = sc.get("dots", d).currentSessionId!;

  // 这一轮：先开第一张单（这次回复的读数到了触发点），再开第二张单，最后回一句话
  q.script(
    withUsage(fauxAssistantMessage(fauxToolCall("work_order_open", { title: "第一张单", description: "先做的" })), { input: TRIGGER, output: 0 }),
    fauxAssistantMessage(fauxToolCall("work_order_open", { title: "第二张单", description: "后做的" })),
    fauxAssistantMessage("两张单都开好了。"),
  );
  await sc.tell("帮我开两张单");
  await sc.settle();

  // ---- 旧会话：这一轮停在第一张单的工具结果之后，接着就是存记忆那一批；这一轮没有再为它发请求 ----
  const [c, ...more] = compactionsOf(sc, d);
  expect(more).toHaveLength(0);
  const oldRows = sessionRows(sc, oldSid);
  expect(oldRows.slice(0, 6).map((r) => r.role)).toEqual(["user", "assistant", "user", "assistant", "toolResult", "user"]);
  const firstCall = rowToolCalls(oldRows[3]!)[0]!;
  expect(firstCall.name).toBe("work_order_open");
  expect((oldRows[4]!.message as { toolCallId: string }).toolCallId).toBe(firstCall.id);
  expect(rowText(oldRows[5]!)).toContain("kind=compaction_flush");
  expect(q.payloads.map((p) => p.kind)).toEqual(["batch", "batch", "memory_flush", "summary_in_prefix", "batch", "batch"]);

  // 压缩：threshold、resume=true；发起时的估算是那次回复的读数加上工具结果（estimateContextTokens）
  expect(c).toMatchObject({ sessionId: oldSid, trigger: "threshold", resume: true, status: "completed", memoryFlush: "done", method: "in_prefix", flushFromOrdinal: 5 });
  expect(c!.tokensBefore).toBe(TRIGGER + messageTokens(oldRows[4]!.message));
  // 这一轮本身正常结束（不是出错，也不是中止），只是没有接着请求
  const oldTurns = sc.find("dotTurns", { sessionId: oldSid }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  expect(oldTurns.map((t) => [t.purpose, t.errorKind, t.modelRequests, t.toolCalls])).toEqual([
    ["batch", null, 1, 0],
    ["batch", null, 1, 1],
    ["memory_flush", null, 1, 0],
    ["compaction_summary", null, 1, 0],
  ]);

  // ---- 新会话：保留的原文以那次工具结果结尾；换会话的命令排了唤醒（resume），没有新投递 ----
  const ns = sc.get("dotSessions", c!.newSessionId!);
  const swapRows = sessionRows(sc, ns.id).filter((r) => r.createdAt === ns.startedAt);
  expect(swapRows.at(-1)!.role).toBe("toolResult");
  expect((swapRows.at(-1)!.message as { toolCallId: string }).toolCallId).toBe(firstCall.id);
  expect(rowToolCalls(swapRows.at(-2)!)[0]!.id).toBe(firstCall.id);
  expect(effectsOf(sc, ids.dotCompactionSwap(c!.id))).toEqual([{ type: "dot.wake", payload: { dotId: d } }]);
  expect(sc.deliveries({ kind: "user_message" }).map((x) => [x.status, x.sessionId])).toEqual([
    ["delivered", oldSid],
    ["delivered", oldSid],
  ]);

  // 新会话第一次请求：continue()，上下文以那次工具结果结尾（没有新的一批），Dot 接着开第二张单
  const [, , , , cont, last] = q.payloads;
  expect(cont!.context.messages.at(-1)!.role).toBe("toolResult");
  expect((cont!.context.messages.at(-1) as { toolCallId: string }).toolCallId).toBe(firstCall.id);
  expect(cont!.context.messages.length).toBe(swapRows.length + 1);
  expect(cont!.options.sessionId).toBe(ns.id);
  expect(last!.context.messages.at(-1)!.role).toBe("toolResult");
  expect(sc.find("workOrders", { title: "第一张单" })).toHaveLength(1);
  expect(sc.find("workOrders", { title: "第二张单" })).toHaveLength(1);
  const live = sessionRows(sc, ns.id);
  expect(rowText(live.at(-1)!)).toBe("两张单都开好了。");
  expect(live.slice(swapRows.length).map((r) => r.role)).toEqual(["assistant", "toolResult", "assistant"]);
  // 新会话上接着做的这一轮：一轮、两次请求、一次工具调用，正常结束
  const newTurns = sc.find("dotTurns", { sessionId: ns.id });
  expect(newTurns.map((t) => [t.purpose, t.errorKind, t.modelRequests, t.toolCalls])).toEqual([["batch", null, 2, 1]]);
  expect(sc.get("dots", d)).toMatchObject({ status: "idle", compacting: false, currentSessionId: ns.id });
});
