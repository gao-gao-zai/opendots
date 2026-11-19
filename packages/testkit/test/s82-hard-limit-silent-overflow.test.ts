// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 82（m3-spec 10.2；7.1、7.9）：请求前估算超过硬上限、静默超长、窗口为 0 的模型。
// - 请求前估算超过硬上限（窗口 × 0.95）：这一批不发，同 81 紧急压缩（不存记忆、serialized）→ 那一批原样在新会话里 → 重试成功。
//   一批本身太大、新会话里还是放不下的情况见 s81 第二个测试（新会话第一次请求就是在这里的估算上被拦下的）。
// - 静默超长（供应商没报错，读数超过窗口）在那条回复落库时识别：回复保留，紧急压缩；停止原因 stop 的不接着做，
//   带工具调用的（toolUse）在新会话上 continue()。
// - 窗口为 0 的模型：没有硬上限、不判静默超长，按 warnAbsoluteTokens 自动压缩（正好到才压），也能手动压缩。
import { afterEach, expect, test } from "vitest";
import { compactionsOf, replyAt, rowItems, rowText, sessionRows, setTrigger, setWindow } from "../src/compaction-f2b.ts";
import {
  FauxDotModel,
  Scenario,
  fauxAssistantMessage,
  fauxSilentOverflow,
  fauxSummary,
  fauxToolCall,
  messageText,
  textOf,
  webClient,
  withUsage,
} from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const WINDOW = 40_000;

/** 约 tokens 个 token 的一段 ASCII 文字，开头是记号。 */
function bulk(mark: string, tokens: number): string {
  return `${mark} ${"lorem ipsum ".repeat(Math.ceil((tokens * 3) / 12))}`;
}

test("场景 82：请求前估算超过硬上限：这一批不发，紧急压缩（不存记忆、serialized），那一批原样在新会话里，重试成功", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setWindow(sc, WINDOW);
  const faux = sc.model.for(dot);
  // 读数 30000：没到触发点 32000
  faux.script(replyAt("在的", 30_000));
  await sc.tell("在吗");
  await sc.settle();
  expect(compactionsOf(sc, dot)).toHaveLength(0);
  const old = sc.get("dots", dot).currentSessionId!;
  const sent = faux.payloadsOf("batch").length;

  // 这一批约 10000 token：30000 + 10000 超过 38000，发之前就拦下
  faux.onSummary(fauxSummary({ extra: "- 硬上限记号：HARD-82" }));
  faux.script(fauxAssistantMessage("新会话里答了"));
  await sc.tell(bulk("HARD-BATCH", 10_000));
  await sc.settle();

  // 旧会话上这一批没发出去：记 context_overflow，0 次请求，原因写估算和上限
  const overflow = sc.find("dotTurns", { sessionId: old }).filter((t) => t.errorKind === "context_overflow");
  expect(overflow.map((t) => t.modelRequests)).toEqual([0]);
  expect(overflow[0]!.errorMessage).toMatch(/^上下文估算约 (\d+) token，超过上限 38000（窗口 40000 的 95%），转紧急压缩$/);
  const estimated = Number(/约 (\d+) token/.exec(overflow[0]!.errorMessage!)![1]);
  expect(estimated).toBeGreaterThan(38_000);
  expect(faux.payloadsOf("batch").filter((p) => p.options.sessionId === old)).toHaveLength(sent);

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "emergency", resume: true, status: "completed", memoryFlush: "skipped", method: "serialized" });
  expect(c!.tokensBefore).toBe(estimated);
  expect(faux.payloadsOf("memory_flush")).toHaveLength(0);
  expect(faux.payloadsOf("summary_in_prefix")).toHaveLength(0);
  const [sp] = faux.payloadsOf("summary_serialized");
  const conv = messageText(sp!.context.messages.at(-1));
  expect(conv.slice(0, conv.indexOf("</conversation>"))).not.toContain("HARD-BATCH");

  // 新会话：那一批的条目原样在里面，重试的请求发的就是它，回复落在新会话上
  const fresh = c!.newSessionId!;
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: fresh });
  const oldBatch = sessionRows(sc, old).find((r) => r.role === "user" && !r.excluded && rowText(r).includes("HARD-BATCH"))!;
  const newRows = sessionRows(sc, fresh);
  expect(rowItems(newRows.find((r) => rowText(r).includes("HARD-BATCH"))!).at(-1)).toEqual(rowItems(oldBatch).at(-1));
  const retry = faux.payloadsOf("batch").at(-1)!;
  expect(retry.options.sessionId).toBe(fresh);
  expect(messageText(retry.context.messages.at(-1))).toContain("HARD-BATCH");
  expect(textOf(newRows.at(-1)!.message)).toBe("新会话里答了");
  expect(sc.find("notifications", { dotId: dot, kind: "context_full" })).toHaveLength(0);
});

test("场景 82：静默超长（停止原因 stop、读数超过窗口）：那条回复落库时识别，回复保留，紧急压缩，不接着做", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setWindow(sc, WINDOW);
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  const old = sc.get("dots", dot).currentSessionId!;

  faux.onSummary(fauxSummary({ extra: "- 静默记号：SILENT-82" }));
  faux.script(fauxSilentOverflow(WINDOW, "第二轮的回答"));
  await sc.tell("第二条");
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "emergency", resume: false, status: "completed", memoryFlush: "skipped", method: "serialized" });
  // 回复保留在旧会话里（没被排除、没被当成失败），那一轮正常结束
  const kept = sessionRows(sc, old).filter((r) => r.role === "assistant" && !r.excluded && textOf(r.message) === "第二轮的回答");
  expect(kept).toHaveLength(1);
  const turn = sc.find("dotTurns", { sessionId: old, purpose: "batch" }).at(-1)!;
  expect(turn).toMatchObject({ errorKind: null, modelRequests: 1 });
  // 不接着做：之后再没有正式请求（两轮 + 一次摘要），新会话上没有新的回复
  expect(faux.payloadsOf("batch")).toHaveLength(2);
  expect(faux.requests).toHaveLength(3);
  const fresh = c!.newSessionId!;
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: fresh });
  // 新会话里的助手消息都是从旧会话复制过来的原文（含那条超长的回复），没有新生成的
  const oldAssistant = new Set(sessionRows(sc, old).filter((r) => r.role === "assistant" && !r.excluded).map((r) => textOf(r.message)));
  const freshAssistant = sessionRows(sc, fresh).filter((r) => r.role === "assistant").map((r) => textOf(r.message));
  expect(freshAssistant).toContain("第二轮的回答");
  for (const t of freshAssistant) expect(oldAssistant.has(t)).toBe(true);
  expect(rowText(sessionRows(sc, fresh)[0]!)).toContain("SILENT-82");
  expect(sc.find("notifications", { dotId: dot, kind: "context_full" })).toHaveLength(0);

  // 下一条照常在新会话上回答
  faux.script(fauxAssistantMessage("第三轮"));
  await sc.tell("第三条");
  await sc.settle();
  expect(textOf(sessionRows(sc, fresh).at(-1)!.message)).toBe("第三轮");
});

test("场景 82：静默超长（带工具调用）：回复保留，这一轮停下，紧急压缩，换会话后 continue() 接着做", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  await setWindow(sc, WINDOW);
  const faux = sc.model.for(dot);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  const old = sc.get("dots", dot).currentSessionId!;

  faux.onSummary(fauxSummary());
  faux.script(
    withUsage(fauxAssistantMessage(fauxToolCall("capabilities", {}), { stopReason: "toolUse" }), { input: WINDOW + 1, output: 1 }),
    fauxAssistantMessage("接着做完了"),
  );
  await sc.tell("看看能用什么");
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ trigger: "emergency", resume: true, status: "completed", memoryFlush: "skipped", method: "serialized" });
  // 带工具调用的那条回复保留在旧会话里
  expect(
    sessionRows(sc, old).some((r) => r.role === "assistant" && !r.excluded && JSON.stringify(r.message).includes('"name":"capabilities"')),
  ).toBe(true);
  // 新会话：调用和它的结果原样带过去，continue() 的请求就在新会话上
  const fresh = c!.newSessionId!;
  const cont = faux.payloadsOf("batch").at(-1)!;
  expect(cont.options.sessionId).toBe(fresh);
  expect(cont.context.messages.at(-1)!.role).toBe("toolResult");
  const rows = sessionRows(sc, fresh);
  expect(rows.some((r) => r.role === "toolResult" && (r.message as { toolName?: string }).toolName === "capabilities")).toBe(true);
  expect(textOf(rows.at(-1)!.message)).toBe("接着做完了");
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: fresh });
});

test("场景 82：窗口为 0 的模型：没有硬上限，按 warnAbsoluteTokens 自动压缩（差一个不压、正好到才压），也能手动压缩", async () => {
  s = await Scenario.create({ model: new FauxDotModel({ contextWindow: 0 }), http: true });
  const sc = s;
  const dot = sc.dotId;
  const web = await webClient(sc);
  expect(sc.get("dots", dot).model?.contextWindow).toBeNull();
  await setTrigger(sc, 40_000);
  const faux = sc.model.for(dot);

  // 读数 39999：差一个，不压缩
  faux.script(replyAt("差一个", 39_999));
  await sc.tell("第一条");
  await sc.settle();
  expect(compactionsOf(sc, dot)).toHaveLength(0);
  // 正好到 warnAbsoluteTokens：一轮结束时自动压缩
  faux.script(replyAt("正好到", 40_000));
  await sc.tell("第二条");
  await sc.settle();
  const [c1] = compactionsOf(sc, dot);
  expect(c1).toMatchObject({ trigger: "threshold", status: "completed", memoryFlush: "done", method: "in_prefix", tokensBefore: 40_000 });

  // 手动压缩（POST /dots/:id/compact）
  faux.script(fauxAssistantMessage("又聊了一句"));
  await sc.tell("第三条");
  await sc.settle();
  const r = await web.post(`/dots/${dot}/compact`, {});
  expect(r.status).toBeLessThan(300);
  await sc.settle();
  const all = compactionsOf(sc, dot);
  expect(all.map((x) => [x.trigger, x.status])).toEqual([
    ["threshold", "completed"],
    ["manual", "completed"],
  ]);
  expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: all[1]!.newSessionId });
});

test("场景 82：窗口为 0 的模型：读数再大也不算静默超长，没有硬上限（请求照发，到触发点走的是自动压缩）", async () => {
  s = await Scenario.create({ model: new FauxDotModel({ contextWindow: 0 }) });
  const sc = s;
  const dot = sc.dotId;
  const faux = sc.model.for(dot);
  // 触发点默认 150000：读数 140000 的回复，在 128000 的窗口上会算静默超长，这里不算
  faux.script(replyAt("很长的一轮", 140_000));
  await sc.tell("第一条");
  await sc.settle();
  expect(compactionsOf(sc, dot)).toHaveLength(0);
  // 下一批估算约 140000，按 128k 的窗口早超过硬上限了：窗口为 0 时照发
  faux.script(replyAt("又一轮", 149_000));
  await sc.tell("第二条");
  await sc.settle();
  expect(faux.payloadsOf("batch")).toHaveLength(2);
  expect(compactionsOf(sc, dot)).toHaveLength(0);
  expect(sc.find("dotTurns", { dotId: dot }).filter((t) => t.errorKind === "context_overflow")).toHaveLength(0);
});
