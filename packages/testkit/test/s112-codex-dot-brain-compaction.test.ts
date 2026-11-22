// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 112（m5-spec 12.4，A 块）：Codex 在一轮中自己压缩（第一层兜底）→ 记 `emergency`、`by: brain`、没存记忆 → 立刻插话补发；
// 插话被拒时放进下一轮。
// 对应 m5-spec 2.9（对方的压缩记一条 excluded 的标记消息）、2.11（压缩后的读数是估计，下一条真实读数换回）、2.12 第一层兜底
// （驱动推 compaction {by: brain} → dot.compaction.native_completed：trigger emergency、method native、by brain、memoryFlush skipped；
// 尽快补回状态板和记忆索引）、3.9（等 item/completed 后立刻插话补发；插话被拒（not_steerable、no_active_turn）就放进下一轮输入
// 第一项；轮次之间越过阈值时压缩在下一轮开头做，补发跟在这一轮输入后面，用插话送，V4）、2.8（送达只看 userMessage）。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
// 插话被接受后，照 Codex 的样子（V3、V4：插话作为 userMessage 进下一次请求），userMessage 在 Codex 开始下一次采样时才推
// （steerLater，测试推）；112e 是假 app-server 的默认：userMessage 紧跟在 turn/steer 的响应后面、同一段输出里到。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { RESEED_NOTE } from "../../server/src/dot/external/content.ts";
import { FakeRpcError, fakeInputText, type FakeCodexAppServer, type FakeCodexTurn } from "../src/index.ts";
import { acceptedCommands, codexDotScenario, messagesOf, sessionOf, tell, tellAndHold, tellNow, textOf, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";
import { expectReplyStyleContext, expectSkillContext } from "./m5-dot-context-assertions.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

/** 补发的条目：一句说明，加开头内容的各项（含完整状态板），没有投递。 */
const RESEED_KINDS = ["compaction", "platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "platform_notice"];

function kindsOf(c: CodexDotScenario, text: string): string[] {
  const session = sessionOf(c);
  const items = parseEnvelope(text, session.nonce).items;
  if (items.some((item) => item.kind === "status_board")) expectSkillContext(items, session);
  if (items.some((item) => item.kind === "compaction")) expectReplyStyleContext(items);
  return items.map((i) => i.kind);
}

/**
 * 在这一轮里查一次、然后 Codex 自己压缩（V4：在工具结果之后、下一次采样之前）：压缩前的读数 233000（过了下发的阈值 232560），
 * 压缩后只有 totalTokens 的估计 38000。
 */
async function compactMidTurn(t: FakeCodexTurn): Promise<void> {
  t.say("先看看 Agent 都在干什么。");
  await t.callTool("agent_list", {});
  t.usage(233_000);
  t.startCompaction();
  t.finishCompaction(38_000);
}

/**
 * 下一次 turn/steer 照常被接受（回成功），但插话的 userMessage 先不推：等测试调 release()（Codex 开始下一次采样，把插话记进去）。
 * accepted 在响应发出时兑现，给出插话的文字。
 */
function steerLater(fake: FakeCodexAppServer): { accepted: Promise<string>; release: () => void } {
  let held: { t: FakeCodexTurn; text: string } | null = null;
  let resolve!: (text: string) => void;
  const accepted = new Promise<string>((r) => (resolve = r));
  fake.overrideOnce("turn/steer", async (req, next) => {
    const out = await next();
    req.after.splice(0);
    held = { t: fake.threads.get(String(req.params.threadId))!.active!, text: fakeInputText(req.params.input) };
    resolve(held.text);
    return out;
  });
  return {
    accepted,
    release: () => {
      if (!held) throw new Error("还没有插话");
      held.t.acceptSteer(held.text);
    },
  };
}

/** 平台没有发起过压缩：没有 dot.compact、没有 thread/compact/start、没有存记忆的一轮。 */
function expectNoPlatformCompaction(c: CodexDotScenario): void {
  const { sc, fake } = c;
  expect(acceptedCommands(sc, "dot.compact")).toEqual([]);
  expect(fake.requests("thread/compact/start")).toEqual([]);
  expect(fake.turnInputs().some((x) => kindsOf(c, x).includes("compaction_flush"))).toBe(false);
  expect(sc.events("dot.updated").some((e) => (e.payload as { compacting: boolean }).compacting)).toBe(false);
}

/** 对方压缩的那条记录：emergency、native、brain、没存记忆，当场就是 completed。 */
function expectBrainRecord(c: CodexDotScenario, sessionId: string, tokensBefore: number) {
  const comps = c.sc.find("dotCompactions", { dotId: c.dotId });
  expect(comps).toHaveLength(1);
  expect(comps[0]).toMatchObject({
    sessionId,
    newSessionId: null,
    trigger: "emergency",
    method: "native",
    by: "brain",
    memoryFlush: "skipped",
    status: "completed",
    flushFromOrdinal: null,
    summary: null,
    turnIds: [],
    error: null,
    tokensBefore,
  });
  expect(acceptedCommands(c.sc, "dot.compaction.native_completed")).toHaveLength(1);
  return comps[0]!;
}

test("112a Codex 在一轮中自己压缩：记 emergency、by brain、没存记忆；item/completed 后立刻插话补发，被接受", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1, deliveryId: d1 } = await tellAndHold(m, "把这周的事过一遍");
  const session = sessionOf(m);

  const steer = steerLater(fake);
  await compactMidTurn(t1);
  const reseed = await steer.accepted;
  await untilAll(m, "补发的插话被接受", () => fake.requests("turn/steer").length === 1);
  // 送达只看 userMessage：RPC 接受了、userMessage 还没到，补发还没算送到，reseedPending 还在。
  expect(sessionOf(m).reseedPending).not.toBeNull();
  expect(messagesOf(m, session.id).some((x) => x.role === "user" && textOf(x) === reseed)).toBe(false);
  // Codex 开始下一次采样，插话记进去（userMessage 的 item/completed）。
  steer.release();
  await untilAll(m, "补发送达", () => sessionOf(m!).reseedPending === null);

  // ---- 记录：一条 by=brain 的压缩，平台什么都没做 ----
  const c = expectBrainRecord(m, session.id, 233_200);
  expectNoPlatformCompaction(m);
  // reseedPending 先记下这次压缩，补发送达后清空。
  const reseedUpdates = sc.events("dot_session.updated").map((e) => e.payload as { id: string; reseedPending: string | null });
  expect(reseedUpdates.some((s) => s.id === session.id && s.reseedPending === c.id)).toBe(true);
  // 压缩后的读数是估计（max(对方的 38000, 平台的估算)），不触发压缩。
  expect(sc.events("dot_session.updated").some((e) => (e.payload as { usage: { quality: string } | null }).usage?.quality === "estimate")).toBe(true);

  // ---- 立刻插话补发：带这一轮的编号，内容是补发（说明 + 开头内容各项，含完整状态板），没有投递 ----
  const steers = fake.requests("turn/steer");
  expect(steers).toHaveLength(1);
  expect(steers[0]!.params).toMatchObject({ threadId: session.nativeThreadId, expectedTurnId: t1.id });
  expect(fake.steerInputs()).toEqual([reseed]);
  expect(kindsOf(m, reseed)).toEqual(RESEED_KINDS);
  const env = parseEnvelope(reseed, session.nonce);
  expect(env.items[0]).toMatchObject({ source: "platform", body: RESEED_NOTE });
  expect(env.items.find((item) => item.kind === "status_board")!.body).toContain("# 状态板");
  // Codex 的记录：工具调用、压缩、插话进来的补发，依次。
  expect(t1.items.map((it) => it.type)).toEqual(["userMessage", "agentMessage", "mcpToolCall", "contextCompaction", "userMessage"]);
  expect(t1.steers).toEqual([reseed]);

  // ---- 平台的对话记录：压缩标记（excluded）在工具结果之后，补发那条 user 消息在标记之后，带状态板快照 ----
  const msgs = messagesOf(m, session.id);
  const iMarker = msgs.findIndex((x) => x.role === "system");
  expect(iMarker).toBeGreaterThan(0);
  expect(msgs[iMarker]).toMatchObject({ excluded: true });
  expect(textOf(msgs[iMarker]!)).toBe("Codex 在这里压缩了上下文");
  expect(msgs[iMarker - 1]!.role).toBe("toolResult");
  const iReseed = msgs.findIndex((x) => x.role === "user" && textOf(x) === reseed);
  expect(iReseed).toBeGreaterThan(iMarker);
  expect(msgs[iReseed]!.board).not.toBeNull();

  // ---- 这一轮照常结束：下一条真实读数补记 tokensAfter；不算失败、不再压缩；只开过一轮 ----
  t1.say("这周的事过完了。");
  t1.usage(41_000);
  t1.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(sc.get("dotCompactions", c.id).tokensAfter).toBe(41_200);
  expect(sessionOf(m)).toMatchObject({ id: session.id, reseedPending: null, compactFailures: 0, usage: { tokens: 41_200, quality: "exact" } });
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(1);
  expect(sc.find("dotTurns", { sessionId: session.id }).map((t) => [t.purpose, t.errorKind])).toEqual([["batch", null]]);
  expect(fake.requests("turn/start")).toHaveLength(1);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(sc.get("deliveries", d1).status).toBe("delivered");
  expect(fake.errors).toEqual([]);
});

test("112b 补发的插话被拒（not_steerable）：这一轮里不重试、不另开轮次，放进下一轮输入的第一项", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1 } = await tellAndHold(m, "把这周的事过一遍");
  const session = sessionOf(m);

  // Codex 回 activeTurnNotSteerable（照它的错误格式）。
  fake.overrideOnce("turn/steer", () => {
    throw new FakeRpcError("active turn is not steerable", { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } });
  });
  await compactMidTurn(t1);
  await untilAll(m, "补发的插话被拒", () => fake.requests("turn/steer").length === 1);
  const c = expectBrainRecord(m, session.id, 233_200);
  expectNoPlatformCompaction(m);
  expect(kindsOf(m, fake.steerInputs()[0]!)).toEqual(RESEED_KINDS);
  expect(t1.steers).toEqual([]);
  expect(sessionOf(m).reseedPending).toBe(c.id);

  // 这一轮接着采样、结束：这一轮里不再插话；结束后没有投递，不开只有补发的轮次，reseedPending 留着。
  t1.say("这周的事过完了。");
  t1.usage(41_000);
  t1.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(fake.requests("turn/start")).toHaveLength(1);
  expect(sessionOf(m).reseedPending).toBe(c.id);
  expect(sc.get("dotCompactions", c.id).tokensAfter).toBe(41_200);

  // 下一批：补发在第一项，后面是投递；送达后清掉 reseedPending，补发这条带状态板快照。
  fake.script = (t) => {
    t.say("好。");
    t.usage(43_000);
    t.end();
  };
  const d2 = await tell(m, "下周的计划也排一下");
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(2);
  expect(kindsOf(m, inputs[1]!)).toEqual([...RESEED_KINDS, "user_message"]);
  const env = parseEnvelope(inputs[1]!, session.nonce);
  expect(env.items[0]!.body).toBe(RESEED_NOTE);
  expect(env.items.at(-1)).toMatchObject({ source: "user", attrs: { delivery: d2 }, body: "下周的计划也排一下" });
  expect(sc.get("deliveries", d2).status).toBe("delivered");
  expect(sessionOf(m)).toMatchObject({ id: session.id, reseedPending: null });
  const reseedMsg = messagesOf(m, session.id).find((x) => x.role === "user" && textOf(x) === inputs[1]);
  expect(reseedMsg?.board).not.toBeNull();
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

test("112c 补发的插话回 no_active_turn（这一轮刚好结束）：不开只有补发的轮次，放进下一轮输入的第一项", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1 } = await tellAndHold(m, "把这周的事过一遍");
  const session = sessionOf(m);

  // 插话到的时候这一轮刚好结束了：先推 turn/completed，再回 "no active turn to steer"（照 Codex）。
  fake.overrideOnce("turn/steer", () => {
    t1.say("这周的事过完了。");
    t1.usage(41_000);
    t1.end();
    throw new FakeRpcError("no active turn to steer");
  });
  await compactMidTurn(t1);
  await untilAll(m, "补发的插话被拒", () => fake.requests("turn/steer").length === 1);
  const c = expectBrainRecord(m, session.id, 233_200);
  expect(t1.steers).toEqual([]);
  // 没有投递：不开轮次（turn/start 只有第一批那一次），reseedPending 留着，Dot 回到 idle。
  expect(fake.turnInputs().map((x) => kindsOf(m!, x))).toEqual([["platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "user_message"]]);
  expect(sessionOf(m).reseedPending).toBe(c.id);
  expect(sc.get("dots", dotId).status).toBe("idle");

  // 下一批：补发在第一项，后面是投递。
  fake.script = (t) => {
    t.say("好。");
    t.usage(43_000);
    t.end();
  };
  const d2 = await tell(m, "下周的计划也排一下");
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(2);
  expect(kindsOf(m, inputs[1]!)).toEqual([...RESEED_KINDS, "user_message"]);
  expect(parseEnvelope(inputs[1]!, session.nonce).items.at(-1)!.attrs).toEqual({ delivery: d2 });
  expect(sessionOf(m).reseedPending).toBeNull();
  expect(fake.errors).toEqual([]);
});

test("112d 轮次之间越过阈值：Codex 在下一轮开头先压缩，再是这一轮的输入；补发用插话跟在这一轮输入后面", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  // 第一轮读数 140000（没到触发点 150000），平台不压缩。
  fake.script = (t) => {
    t.say("收到。");
    t.usage(140_000);
    t.end();
  };
  await tell(m, "先记住：周报按项目分节");
  const session = sessionOf(m);
  expect(sc.find("dotCompactions", { dotId })).toEqual([]);

  // 下一轮：turn/started 之后 Codex 先做 contextCompaction，再记这一轮的 userMessage（V4）；这一轮停在进行中。
  fake.script = null;
  fake.overrideOnce("turn/start", async (req, next) => {
    const out = await next();
    const thread = fake.threads.get(String(req.params.threadId))!;
    const t = thread.active!;
    req.after.splice(0);
    req.after.push(() => {
      req.proc.send({ method: "turn/started", params: { threadId: thread.id, turn: { id: t.id, status: "inProgress", items: [], error: null } } });
      t.startCompaction();
      t.finishCompaction(36_000);
      t.userMessage(t.input);
    });
    return out;
  });
  const next = fake.waitTurn((t) => t.kind === "turn");
  const steer = steerLater(fake);
  const d2 = await tellNow(m, "这周的周报开始写吧");
  const t2 = await next;
  const reseed = await steer.accepted;
  await untilAll(m, "这一批送达、补发的插话被接受", () => sc.get("deliveries", d2).status === "delivered" && fake.requests("turn/steer").length === 1);
  steer.release();
  await untilAll(m, "补发送达", () => sessionOf(m!).reseedPending === null);

  // 记录：by=brain 的压缩，压缩前是上一个真实读数（140200）。
  const c = expectBrainRecord(m, session.id, 140_200);
  expectNoPlatformCompaction(m);
  // 这一轮的输入是投递（不带补发）；补发是插话，跟在输入后面。
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(2);
  expect(kindsOf(m, inputs[1]!)).toEqual(["user_message"]);
  expect(fake.steerInputs()).toEqual([reseed]);
  expect(kindsOf(m, reseed)).toEqual(RESEED_KINDS);
  expect(fake.requests("turn/steer")[0]!.params).toMatchObject({ expectedTurnId: t2.id });
  expect(t2.items.map((it) => it.type)).toEqual(["contextCompaction", "userMessage", "userMessage"]);
  // 平台的记录：压缩标记、这一批、补发，依次；补发清掉 reseedPending。
  const msgs = messagesOf(m, session.id);
  const iMarker = msgs.findIndex((x) => x.role === "system");
  const iBatch = msgs.findIndex((x) => x.role === "user" && textOf(x) === inputs[1]);
  const iReseed = msgs.findIndex((x) => x.role === "user" && textOf(x) === reseed);
  expect(iMarker).toBeGreaterThan(0);
  expect(iBatch).toBeGreaterThan(iMarker);
  expect(iReseed).toBeGreaterThan(iBatch);
  expect(msgs[iReseed]!.board).not.toBeNull();
  expect(sessionOf(m).reseedPending).toBeNull();

  t2.say("开始写周报。");
  t2.usage(39_000);
  t2.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(sc.get("dotCompactions", c.id).tokensAfter).toBe(39_200);
  expect(fake.requests("turn/start")).toHaveLength(2);
  expect(fake.requests("turn/steer")).toHaveLength(1);
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

test("112e 补发的插话被接受，userMessage 紧跟在 turn/steer 的响应后面到（同一段输出）：照样算送达，记下补发、清掉 reseedPending", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  fake.script = null;
  const { turn: t1 } = await tellAndHold(m, "把这周的事过一遍");
  const session = sessionOf(m);

  // 假 app-server 的默认：turn/steer 回成功后马上推这次插话的 userMessage。
  await compactMidTurn(t1);
  await untilAll(m, "补发的插话被接受", () => t1.steers.length === 1);
  const c = expectBrainRecord(m, session.id, 233_200);
  const reseed = t1.steers[0]!;
  expect(kindsOf(m, reseed)).toEqual(RESEED_KINDS);
  expect(t1.items.map((it) => it.type).at(-1)).toBe("userMessage");

  // Codex 收到了补发（userMessage 推了）：平台记下这条补发，清掉 reseedPending。
  const reseedMsg = messagesOf(m, session.id).find((x) => x.role === "user" && textOf(x) === reseed);
  expect(reseedMsg).toBeDefined();
  expect(reseedMsg!.board).not.toBeNull();
  expect(sessionOf(m).reseedPending).toBeNull();

  // 这一轮结束后不再发一遍补发。
  t1.say("这周的事过完了。");
  t1.usage(41_000);
  t1.end();
  await untilAll(m, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  fake.script = (t) => {
    t.say("好。");
    t.usage(43_000);
    t.end();
  };
  await tell(m, "下周的计划也排一下");
  expect(kindsOf(m, fake.turnInputs()[1]!)).toEqual(["user_message"]);
  expect(sc.get("dotCompactions", c.id).status).toBe("completed");
  expect(fake.errors).toEqual([]);
});
