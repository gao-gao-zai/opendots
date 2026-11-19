// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 109（m5-spec 12.4，A 块）：Codex Dot 运行中来新投递：没有工具在跑时插话；MCP 工具在跑时也直接插话，工具照常返回（V3）；
// 插话返回 no_active_turn 改开新的一轮；正在压缩时等这一轮结束。
// 对应 m5-spec 2.8 的表（空闲 turn、进行中 steer、no_active_turn 改新的一轮、not_steerable 等这一轮结束）、送达只看 userMessage、
// 3.6（steerWhileToolRunning: true，插话不取消 MCP 工具）。假的只有 codex app-server；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { FakeRpcError, fakeInputText, type FakeAppServerRequest } from "../src/index.ts";
import { codexDotScenario, holdCommand, messagesOf, sessionOf, tellAndHold, tellNow, textOf, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

/** 这个投递的 delivered 事件有几条（送达只记一次）。 */
function deliveredCount(c: CodexDotScenario, deliveryId: string): number {
  return c.sc.events("delivery.updated").filter((e) => {
    const p = e.payload as { id: string; status: string };
    return p.id === deliveryId && p.status === "delivered";
  }).length;
}

/** 一段输入里的投递条目（kind=user_message）的投递编号。 */
function deliveriesIn(c: CodexDotScenario, text: string): string[] {
  return parseEnvelope(text, sessionOf(c).nonce)
    .items.filter((i) => i.kind === "user_message")
    .map((i) => i.attrs.delivery ?? "");
}

test("109a 一轮进行中、没有工具在跑：新投递用 turn/steer 插进这一轮（带 expectedTurnId），userMessage 到了才算送达", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1, deliveryId: d1 } = await tellAndHold(m, "先看看后端的接口");
  const session = sessionOf(m);
  expect(t1.active).toBe(true);
  expect(sc.get("dots", dotId).status).not.toBe("idle");

  // 送达只看 userMessage：插话的 RPC 被接受了、userMessage 还没推，投递不算送达。
  let steerReq: FakeAppServerRequest | null = null;
  fake.overrideOnce("turn/steer", async (req, next) => {
    const out = await next();
    // 成功的响应照回；userMessage（默认处理排在 after 里的 acceptSteer）先不推，由测试推。
    req.after.splice(0);
    steerReq = req;
    return out;
  });
  const d2 = await tellNow(m, "再补一句：先看鉴权那块");
  await untilAll(m, "插话的 RPC 被接受", () => steerReq !== null);
  expect(sc.get("deliveries", d2).status).not.toBe("delivered");
  expect(messagesOf(m, session.id).filter((x) => x.role === "user")).toHaveLength(1);
  t1.acceptSteer(fakeInputText(steerReq!.params.input));
  await untilAll(m, "插话送达", () => sc.get("deliveries", d2).status === "delivered");

  // 只开过一轮；新投递走 turn/steer，带这一轮的编号，线程是 Dot 的线程。
  expect(fake.requests("turn/start")).toHaveLength(1);
  const steers = fake.requests("turn/steer");
  expect(steers).toHaveLength(1);
  expect(steers[0]!.params).toMatchObject({ threadId: session.nativeThreadId, expectedTurnId: t1.id });
  const steerText = fake.steerInputs()[0]!;
  // 插话是一批：带信封和投递编号，不再带开头内容。
  const env = parseEnvelope(steerText, session.nonce);
  expect(env.batchAt).not.toBeNull();
  expect(env.items.map((i) => i.kind)).not.toContain("platform_notice");
  expect(env.items.map((i) => i.kind)).not.toContain("status_board");
  expect(deliveriesIn(m, steerText)).toEqual([d2]);
  expect(env.items.find((i) => i.kind === "user_message")).toMatchObject({ source: "user", body: "再补一句：先看鉴权那块" });
  expect(t1.steers).toEqual([steerText]);

  // 记录：插话那条 user 消息原样记下，带它的投递编号；两个投递各送达一次。
  const msgs = messagesOf(m, session.id);
  const users = msgs.filter((x) => x.role === "user");
  expect(users.map((u) => deliveriesIn(m!, textOf(u)))).toEqual([[d1], [d2]]);
  expect(textOf(users[1]!)).toBe(steerText);
  expect(deliveredCount(m, d1)).toBe(1);
  expect(deliveredCount(m, d2)).toBe(1);

  // 这一轮结束：只记一个 DotTurn（插话不另开一轮），Dot 回到 idle，不再发什么。
  t1.say("好，先看鉴权。");
  t1.usage(22_000);
  t1.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(sc.find("dotTurns", { sessionId: session.id })).toHaveLength(1);
  expect(fake.requests("turn/start")).toHaveLength(1);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

test("109b MCP 工具在跑时也直接插话（V3）：插话被接受，工具照常返回，userMessage 排在工具结果后面", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1, deliveryId: d1 } = await tellAndHold(m, "问问我先做哪个");
  const session = sessionOf(m);

  // Dot 调 ask_user，命令挡在总线门口：工具停在执行中。慢的工具照 Codex（V3、V4）：这次采样的读数在工具返回之前就推了。
  const gate = holdCommand(sc, "dot.ask_user");
  const call = t1.callTool("ask_user", { question: "先做前端还是后端？", options: ["前端", "后端"] }, { usageFirst: 21_000 });
  await gate.entered;
  expect(t1.toolsInFlight).toBe(1);

  // 工具在跑时来一条新投递：照样插话（steerWhileToolRunning: true），不等工具返回。
  let inFlightAtSteer = -1;
  fake.overrideOnce("turn/steer", (_req, next) => {
    inFlightAtSteer = t1.toolsInFlight;
    return next();
  });
  const d2 = await tellNow(m, "顺便说一下，我更想先做后端");
  await t1.waitSteer(1);
  expect(inFlightAtSteer).toBe(1);
  expect(fake.requests("turn/steer")[0]!.params).toMatchObject({ expectedTurnId: t1.id });
  expect(deliveriesIn(m, fake.steerInputs()[0]!)).toEqual([d2]);
  // userMessage 还没推（Codex 在工具结果之后才把插话放进下一次请求），投递还没送达。
  expect(sc.get("deliveries", d2).status).not.toBe("delivered");

  // 放行：工具照常返回（不是错误，没被取消），提问挂在这个 Dot 名下。
  gate.release();
  const out = await call;
  expect(out.isError).toBe(false);
  await untilAll(m, "插话送达", () => sc.get("deliveries", d2).status === "delivered");
  const req = sc.one("requests", { kind: "dot_question" });
  expect(req.dotId).toBe(dotId);

  // Codex 的记录：工具调用完成在前，插话的 userMessage 在后（V3 的顺序）。
  const kinds = t1.items.map((it) => it.type);
  expect(kinds).toEqual(["userMessage", "mcpToolCall", "userMessage"]);
  expect(t1.items[1]).toMatchObject({ status: "completed", tool: "ask_user" });

  // 平台的记录：toolResult 不是错误、和 Codex 拿到的一样；插话那条 user 消息在它后面，带投递编号。
  const msgs = messagesOf(m, session.id);
  const iResult = msgs.findIndex((x) => x.role === "toolResult");
  const iSteer = msgs.findIndex((x) => x.role === "user" && deliveriesIn(m!, textOf(x)).includes(d2));
  expect(iResult).toBeGreaterThan(0);
  expect(msgs[iResult]!.message).toMatchObject({ role: "toolResult", toolName: "ask_user", isError: false });
  expect(textOf(msgs[iResult]!)).toBe(out.text);
  expect(iSteer).toBeGreaterThan(iResult);
  expect(textOf(msgs[iSteer]!)).toBe(fake.steerInputs()[0]);
  expect(deliveredCount(m, d1)).toBe(1);
  expect(deliveredCount(m, d2)).toBe(1);

  t1.say("知道了，先做后端。");
  t1.usage(23_000);
  t1.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(fake.requests("turn/start")).toHaveLength(1);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(sc.find("dotTurns", { sessionId: session.id })).toMatchObject([{ toolCalls: 1, errorKind: null }]);
  expect(fake.errors).toEqual([]);
});

// 产品缺陷：no_active_turn 改开新的一轮时，onTurnEnded 已清掉 inFlight，排着的 pump 又把同一批插话发进新的一轮（Codex 收到两遍）。
test.fails("109c 插话返回 no_active_turn（turn/completed 先到）：同一批改用新的一轮（turn/start），只发一次、只送达一次", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1, deliveryId: d1 } = await tellAndHold(m, "整理一下今天的进展");
  const session = sessionOf(m);

  // 插话到的时候这一轮刚好结束了：先推 turn/completed，再回 "no active turn to steer"（照 Codex）。
  fake.overrideOnce("turn/steer", () => {
    t1.say("整理好了。");
    t1.usage(21_000);
    t1.end();
    throw new FakeRpcError("no active turn to steer");
  });
  const next = fake.waitTurn((t) => t.kind === "turn");
  const d2 = await tellNow(m, "还有：把明天的计划也列一下");
  const t2 = await next;
  await untilAll(m, "新的一轮里送达", () => sc.get("deliveries", d2).status === "delivered");

  // 插话发过一次，被拒；同一批（同一段文字）改用 turn/start 开新的一轮。
  const steers = fake.steerInputs();
  expect(steers).toHaveLength(1);
  expect(fake.requests("turn/steer")[0]!.params).toMatchObject({ expectedTurnId: t1.id });
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(2);
  expect(inputs[1]).toBe(steers[0]);
  expect(t2.input).toBe(steers[0]);
  expect(deliveriesIn(m, inputs[1]!)).toEqual([d2]);
  expect(t1.steers).toEqual([]);

  // 送达只记一次；第二条 user 消息就是新一轮的输入。
  const users = messagesOf(m, session.id).filter((x) => x.role === "user");
  expect(users.map((u) => deliveriesIn(m!, textOf(u)))).toEqual([[d1], [d2]]);
  expect(textOf(users[1]!)).toBe(inputs[1]);
  expect(deliveredCount(m, d1)).toBe(1);
  expect(deliveredCount(m, d2)).toBe(1);

  t2.say("明天的计划列好了。");
  t2.usage(22_000);
  t2.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  // 两轮各记一个 DotTurn，都是正常结束；没有多发。
  expect(sc.find("dotTurns", { sessionId: session.id }).map((t) => [t.purpose, t.errorKind])).toEqual([
    ["batch", null],
    ["batch", null],
  ]);
  expect(fake.requests("turn/start")).toHaveLength(2);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

test("109c2 插话返回 no_active_turn（turn/completed 还没到）：改用新的一轮，等这一轮结束后用新的一轮发，只发一次", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1, deliveryId: d1 } = await tellAndHold(m, "整理一下今天的进展");
  const session = sessionOf(m);

  // 插话回 "no active turn to steer"，这一轮的 turn/completed 晚一点才到。
  fake.overrideOnce("turn/steer", () => {
    throw new FakeRpcError("no active turn to steer");
  });
  const d2 = await tellNow(m, "还有：把明天的计划也列一下");
  await untilAll(m, "插话被拒", () => fake.requests("turn/steer").length === 1);
  // 改用新的一轮时驱动还看得到这一轮（turn_active）：不重试插话，等这一轮结束；投递留在 pending。
  expect(fake.requests("turn/start")).toHaveLength(1);
  expect(sc.get("deliveries", d2).status).toBe("pending");

  const next = fake.waitTurn((t) => t.kind === "turn");
  t1.say("整理好了。");
  t1.usage(21_000);
  t1.end();
  const t2 = await next;
  await untilAll(m, "新的一轮里送达", () => sc.get("deliveries", d2).status === "delivered");
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(2);
  expect(t2.input).toBe(inputs[1]);
  expect(deliveriesIn(m, inputs[1]!)).toEqual([d2]);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(t2.steers).toEqual([]);
  const users = messagesOf(m, session.id).filter((x) => x.role === "user");
  expect(users.map((u) => deliveriesIn(m!, textOf(u)))).toEqual([[d1], [d2]]);
  expect(deliveredCount(m, d1)).toBe(1);
  expect(deliveredCount(m, d2)).toBe(1);

  t2.say("明天的计划列好了。");
  t2.usage(22_000);
  t2.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(fake.requests("turn/start")).toHaveLength(2);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

test("109d 正在压缩时插话被拒（not_steerable）：不重试、不开新的一轮，等这一轮结束再发", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1, deliveryId: d1 } = await tellAndHold(m, "把这周的事过一遍");
  const session = sessionOf(m);

  // Codex 在这一轮里开始压缩（contextCompaction 的 item/started）：这期间 turn/steer 回 activeTurnNotSteerable。
  t1.startCompaction();
  const d2 = await tellNow(m, "顺便看看下周");
  await untilAll(m, "插话被拒", () => fake.requests("turn/steer").length === 1);
  expect(t1.steers).toEqual([]);
  // 等这一轮结束：投递留在 pending，不重试插话，也不开新的一轮。
  expect(sc.get("deliveries", d2).status).toBe("pending");
  expect(fake.requests("turn/start")).toHaveLength(1);
  // 之后再推什么都不该让它在这一轮里重发（压缩做完、又采样了一次）。
  t1.finishCompaction(40_000);
  t1.say("这周的事过完了。");
  t1.usage(45_000);
  await untilAll(m, "这一轮还在", () => t1.active);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(fake.requests("turn/start")).toHaveLength(1);
  expect(sc.get("deliveries", d2).status).toBe("pending");

  // 这一轮结束：这一批用新的一轮发出去。
  const next = fake.waitTurn((t) => t.kind === "turn");
  t1.end();
  const t2 = await next;
  await untilAll(m, "下一轮里送达", () => sc.get("deliveries", d2).status === "delivered");
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(2);
  expect(t2.input).toBe(inputs[1]);
  expect(deliveriesIn(m, inputs[1]!)).toEqual([d2]);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  const users = messagesOf(m, session.id).filter((x) => x.role === "user" && deliveriesIn(m!, textOf(x)).length > 0);
  expect(users.map((u) => deliveriesIn(m!, textOf(u)))).toEqual([[d1], [d2]]);
  expect(deliveredCount(m, d1)).toBe(1);
  expect(deliveredCount(m, d2)).toBe(1);

  t2.say("下周的也看了。");
  t2.usage(46_000);
  t2.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(fake.requests("turn/start")).toHaveLength(2);
  expect(fake.errors).toEqual([]);
});
