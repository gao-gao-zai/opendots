// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 111（m5-spec 12.4，A 块）：主动压缩：真实读数过触发点 → 存记忆的一轮（MCP 只放记忆工具，别的工具被拒）→
// `thread/compact/start` → 下一轮第一项是补发的状态板 → 压缩记录 `method: native`。
// 对应 m5-spec 2.11（只有真实读数触发）、2.12（第 1 步存记忆，平台强制只放行 memory_*；第 2 步 native 压缩；第 3 步补发，
// reseedPending、reseedFor）、2.8 的表（存记忆、压缩期间来的投递留在 pending，压缩完和补发一起发）、3.9（thread/compact/start
// 不带要求，等 contextCompaction 的 item/completed 和 turn/completed；reseedVia: next_input：补发并进下一次 turn/start 的第一项，
// 没有 pending 投递就不开轮次）。假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
//
// 111a：压缩那一轮的 turn/completed 在平台记下压缩完成之后才到（测试推）。111b、111c：照假 app-server 的默认，压缩条目和
// turn/completed 一起到。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { expectReplyStyleContext, expectSkillContext } from "./m5-dot-context-assertions.ts";
import { RESEED_NOTE } from "../../server/src/dot/external/content.ts";
import { EXTERNAL_SEED_NOTE } from "../../server/src/dot/prompt.ts";
import { FLUSH_TOOL_BLOCK_TEXT } from "../../server/src/dot/runtime.ts";
import { FakeCodexAppServer, type FakeCodexTurn } from "../src/index.ts";
import { acceptedCommands, codexDotScenario, messagesOf, sessionOf, tell, tellNow, textOf, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

type ToolOut = { text: string; isError: boolean };

/**
 * 轮次脚本：第一轮读数 160000（真实读数，过了触发点 150000、没到硬线 floor(232560 × 0.95) = 220932）；存记忆那一轮先调一个
 * 不是记忆的工具（被拒），再存一条记忆；之后的轮次读数 34000。
 */
function compactingScript(c: CodexDotScenario, out: { blocked?: ToolOut; saved?: ToolOut }): void {
  let batches = 0;
  c.fake.script = async (t: FakeCodexTurn) => {
    if (!t.isFlush) {
      batches++;
      FakeCodexAppServer.reply(t, "收到。", batches === 1 ? 160_000 : 34_000);
      return;
    }
    out.blocked = await t.callTool("ask_user", { question: "要不要先问问用户？" });
    t.usage(160_500);
    out.saved = await t.callTool("memory_create", {
      type: "fact",
      title: "周报的格式",
      description: "用户要的周报格式",
      body: "周报按项目分节，每节先写结论。",
      origin: "user",
      reason: "压缩前存下用户说过的偏好",
    });
    t.usage(161_000);
    t.say("记好了。");
    t.usage(161_200);
    t.end();
  };
}

function deliveredCount(c: CodexDotScenario, deliveryId: string): number {
  return c.sc.events("delivery.updated").filter((e) => {
    const p = e.payload as { id: string; status: string };
    return p.id === deliveryId && p.status === "delivered";
  }).length;
}

/** 被 Codex 接受的输入（turn/start 的输入加上被接受的插话）里，带这个投递编号的有几段。 */
function sentCount(c: CodexDotScenario, deliveryId: string): number {
  const nonce = sessionOf(c).nonce;
  const accepted = [...c.fake.turnInputs(), ...c.fake.dotThreads().flatMap((t) => t.turns.flatMap((x) => x.steers))];
  return accepted.filter((x) => parseEnvelope(x, nonce).items.some((i) => i.attrs.delivery === deliveryId)).length;
}

test("111a 主动压缩：真实读数过触发点 → 存记忆的一轮只放记忆工具 → thread/compact/start → 下一轮第一项是补发 → 压缩记录 method native", async () => {
  m = await codexDotScenario();
  const c0 = m;
  const { sc, fake, dotId } = m;
  const session = sessionOf(m);
  const out: { blocked?: ToolOut; saved?: ToolOut } = {};
  compactingScript(m, out);
  // 压缩那一轮：压缩进行中你又发来一条（留在 pending），然后 Codex 推压缩条目；这一轮的 turn/completed 由测试晚一点推。
  let d2 = "";
  let pendingDuringCompaction: string | null = null;
  fake.compaction = async (t) => {
    d2 = await tellNow(c0, "这周的周报开始写吧");
    pendingDuringCompaction = sc.get("deliveries", d2).status;
    t.compactNow();
  };
  const compactTurn = fake.waitTurn((t) => t.kind === "compact");
  const d1 = await tellNow(m, "周报按项目分节写，每节先写结论");
  const ct = await compactTurn;
  await untilAll(m, "压缩记下完成", () => sc.find("dotCompactions", { dotId })[0]?.status === "completed");

  // ---- 触发：第一轮的真实读数过了触发点，运行时发起阈值压缩 ----
  const comps = sc.find("dotCompactions", { dotId });
  expect(comps).toHaveLength(1);
  const c = comps[0]!;
  expect(c).toMatchObject({ sessionId: session.id, trigger: "threshold", by: "opendots", status: "completed", method: "native", memoryFlush: "done", newSessionId: null, error: null, summary: null });
  expect(acceptedCommands(sc, "dot.compact")).toHaveLength(1);
  expect(sc.get("deliveries", d1).status).toBe("delivered");

  // ---- 第 1 步存记忆：一轮，输入只有平台的 compaction_flush 条目；MCP 只放行记忆工具 ----
  expect(fake.turnInputs()).toHaveLength(2);
  const flushInput = fake.turnInputs()[1]!;
  expect(parseEnvelope(flushInput, session.nonce).items.map((i) => [i.source, i.kind])).toEqual([["platform", "compaction_flush"]]);
  // 别的工具被拒（平台强制），不提交命令；记忆工具照常执行。
  expect(out.blocked).toEqual({ text: FLUSH_TOOL_BLOCK_TEXT, isError: true });
  expect(acceptedCommands(sc, "dot.ask_user")).toEqual([]);
  expect(sc.find("requests", { kind: "dot_question" })).toEqual([]);
  expect(out.saved?.isError).toBe(false);
  // 记忆工具经 MCP 提交 memory.create，命令编号带会话（cmd:dot:<会话>:mcp:…）。
  const created = acceptedCommands(sc, "memory.create");
  expect(created).toHaveLength(1);
  expect(created[0]).toMatch(new RegExp(`^cmd:dot:${session.id}:mcp:1:\\d+:[0-9a-f]{16}$`));
  const mems = sc.find("memories", { dotId });
  expect(mems).toHaveLength(1);
  expect(mems[0]).toMatchObject({ title: "周报的格式", createdBy: "dot", status: "live" });
  // 对话记录：存记忆那一轮的输入是一条 user 消息，压缩记下它从哪一条开始；被拒的调用记成出错的 toolResult。
  const msgs = messagesOf(m, session.id);
  const flushMsg = msgs.find((x) => x.role === "user" && textOf(x) === flushInput);
  expect(flushMsg).toBeDefined();
  expect(c.flushFromOrdinal).toBe(flushMsg!.ordinal);
  const blockedResult = msgs.find((x) => x.role === "toolResult" && (x.message as { toolName?: string }).toolName === "ask_user");
  expect(blockedResult!.message).toMatchObject({ isError: true });
  expect(textOf(blockedResult!)).toBe(FLUSH_TOOL_BLOCK_TEXT);

  // ---- 第 2 步：thread/compact/start（只带线程编号，不带要求），压缩那一轮在同一个线程上 ----
  const compactReqs = fake.requests("thread/compact/start");
  expect(compactReqs).toHaveLength(1);
  expect(compactReqs[0]!.params).toEqual({ threadId: sessionOf(m).nativeThreadId });
  expect(fake.dotThreads()).toHaveLength(1);
  const thread = fake.dotThreads()[0]!;
  expect(ct.thread).toBe(thread);
  // 压缩前是上一个真实读数（存记忆那一轮最后一次采样 161200 + 输出 200）。
  expect(c.tokensBefore).toBe(161_400);
  // 对话记录里有一条"Codex 在这里压缩了上下文"的标记，排除在外。
  const marker = messagesOf(m, session.id).find((x) => x.role === "system");
  expect(marker).toMatchObject({ excluded: true });
  expect(textOf(marker!)).toBe("Codex 在这里压缩了上下文");
  // 补回：reseedPending 记下这次压缩；会话、线程、信封标记都不变。
  expect(sessionOf(m)).toMatchObject({ id: session.id, nativeThreadId: thread.id, nonce: session.nonce, reseedPending: c.id });
  expect(sc.get("dots", dotId)).toMatchObject({ compacting: false });

  // 压缩期间来的投递留在 pending；压缩那一轮还没结束时补发、投递都没送进去（插话到压缩轮次里被拒，不接受）。
  expect(pendingDuringCompaction).toBe("pending");
  expect(sc.get("deliveries", d2).status).toBe("pending");
  expect(ct.steers).toEqual([]);
  for (const r of fake.requests("turn/steer")) expect(r.params).toMatchObject({ threadId: thread.id, expectedTurnId: ct.id });
  expect(fake.turnInputs()).toHaveLength(2);

  // ---- 压缩那一轮结束：第 3 步补发，下一次 turn/start 的第一项是补发（说明 + 开头内容各项，含完整状态板），后面是投递 ----
  ct.end();
  await untilAll(m, "补发和新投递送达", () => sc.get("deliveries", d2).status === "delivered");
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(3);
  expect(thread.turns.map((t) => t.kind)).toEqual(["turn", "turn", "compact", "turn"]);
  expect(sessionOf(m).id).toBe(session.id);
  const env = parseEnvelope(inputs[2]!, session.nonce);
  expect(env.items.map((i) => i.kind)).toEqual(["compaction", "platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "platform_notice", "user_message"]);
  expectSkillContext(env.items, session);
  expectReplyStyleContext(env.items);
  expect(env.items[0]).toMatchObject({ source: "platform", body: RESEED_NOTE });
  expect(env.items[1]).toMatchObject({ source: "platform", body: EXTERNAL_SEED_NOTE });
  // 记忆索引是现生成的：带上存记忆那一轮存下的那条。
  expect(env.items.find((item) => item.kind === "memory_index")!.body).toContain("周报的格式");
  expect(env.items.find((item) => item.kind === "status_board")!.body).toContain("# 状态板");
  expect(env.items.at(-1)).toMatchObject({ source: "user", attrs: { delivery: d2 }, body: "这周的周报开始写吧" });
  // 这一批只发进 Codex 一次，只送达一次。
  expect(sentCount(m, d2)).toBe(1);
  expect(deliveredCount(m, d2)).toBe(1);

  // 这次压缩的轮次：存记忆、压缩各一轮，用途分开；都记进压缩的 turnIds。
  const turns = sc.find("dotTurns", { sessionId: session.id }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  expect(turns.map((t) => t.purpose)).toEqual(["batch", "memory_flush", "compaction_summary", "batch"]);
  expect(turns.map((t) => t.errorKind)).toEqual([null, null, null, null]);
  const done = sc.get("dotCompactions", c.id);
  expect([...done.turnIds].sort()).toEqual([turns[1]!.id, turns[2]!.id].sort());
  // 压缩后是下一个真实读数（34000 + 200）；没有再压缩。
  expect(done.tokensAfter).toBe(34_200);

  // 送达后：补发这条记下状态板快照、清掉 reseedPending（reseedFor）；读数回到真实读数；Dot 回到 idle。
  const fresh = sessionOf(m);
  expect(fresh.reseedPending).toBeNull();
  expect(fresh.compactFailures).toBe(0);
  const reseedMsg = messagesOf(m, session.id).find((x) => x.role === "user" && textOf(x) === inputs[2]);
  expect(reseedMsg?.board).not.toBeNull();
  const reseedUpdates = sc.events("dot_session.updated").map((e) => e.payload as { id: string; reseedPending: string | null });
  expect(reseedUpdates.some((s) => s.id === session.id && s.reseedPending === c.id)).toBe(true);
  expect(fresh.usage).toMatchObject({ tokens: 34_200, quality: "exact" });
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false });
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

test("111b 压缩条目和压缩那一轮的 turn/completed 一起到、压缩期间有 pending 投递：补发和投递一起发一次，下一轮只有这一批", async () => {
  m = await codexDotScenario();
  const c0 = m;
  const { sc, fake, dotId } = m;
  const session = sessionOf(m);
  compactingScript(m, {});
  let d2 = "";
  fake.compaction = async (t) => {
    d2 = await tellNow(c0, "这周的周报开始写吧");
    t.compactNow();
    t.end();
  };
  await tell(m, "周报按项目分节写，每节先写结论");
  await untilAll(m, "新投递送达", () => d2 !== "" && sc.get("deliveries", d2).status === "delivered");
  expect(sc.find("dotCompactions", { dotId })[0]).toMatchObject({ status: "completed", method: "native" });

  // 补发和 d2 只进 Codex 一次：第三次 turn/start 是"补发 + d2"，之后没有别的轮次。
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(3);
  const reseedItems = parseEnvelope(inputs[2]!, session.nonce).items;
  expectSkillContext(reseedItems, session);
  expectReplyStyleContext(reseedItems);
  expect(reseedItems.map((i) => i.kind)).toEqual(["compaction", "platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "platform_notice", "user_message"]);
  expect(sentCount(m, d2)).toBe(1);
  expect(deliveredCount(m, d2)).toBe(1);
  expect(fake.dotThreads()[0]!.turns.map((t) => t.kind)).toEqual(["turn", "turn", "compact", "turn"]);
  expect(sc.get("dots", dotId).status).toBe("idle");
  expect(fake.errors).toEqual([]);
});

test("111c 主动压缩完没有 pending 投递：不开轮次，补发等下一批一起发（下一轮第一项是补发，后面是投递）", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  const session = sessionOf(m);
  compactingScript(m, {});
  await tell(m, "周报按项目分节写，每节先写结论");
  const c = sc.find("dotCompactions", { dotId })[0]!;
  expect(c).toMatchObject({ status: "completed", method: "native", trigger: "threshold" });

  // 压缩完：没有 pending 的投递，不开轮次；reseedPending 留着；读数是估计。
  expect(fake.turnInputs()).toHaveLength(2);
  expect(fake.dotThreads()[0]!.turns.map((t) => t.kind)).toEqual(["turn", "turn", "compact"]);
  const after = sessionOf(m);
  expect(after.reseedPending).toBe(c.id);
  expect(after.usage?.quality).toBe("estimate");
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false });

  // 下一批来了：补发在第一项，后面是投递。
  const d2 = await tell(m, "这周的周报开始写吧");
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(3);
  const env = parseEnvelope(inputs[2]!, session.nonce);
  expect(env.items.map((i) => i.kind)).toEqual(["compaction", "platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "platform_notice", "user_message"]);
  expectSkillContext(env.items, session);
  expectReplyStyleContext(env.items);
  expect(env.items[0]!.body).toBe(RESEED_NOTE);
  expect(env.items.at(-1)!.attrs).toEqual({ delivery: d2 });
  expect(sessionOf(m).reseedPending).toBeNull();
  expect(fake.errors).toEqual([]);
});
