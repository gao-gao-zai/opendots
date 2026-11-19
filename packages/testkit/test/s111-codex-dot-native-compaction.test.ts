// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 111（m5-spec 12.4，A 块）：主动压缩：真实读数过触发点 → 存记忆的一轮（MCP 只放记忆工具，别的工具被拒）→
// `thread/compact/start` → 下一轮第一项是补发的状态板 → 压缩记录 `method: native`。
// 对应 m5-spec 2.11（只有真实读数触发）、2.12（第 1 步存记忆，平台强制只放行 memory_*；第 2 步 native 压缩；第 3 步补发，
// reseedPending、reseedFor）、3.9（thread/compact/start 不带要求，等 contextCompaction 的 item/completed 和 turn/completed；
// reseedVia: next_input：补发并进下一次 turn/start 的第一项，没有 pending 投递就不开轮次）。假的只有 codex app-server。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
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
 * 轮次脚本：第一轮读数 160000（真实读数，过了触发点 150000、没到硬线 220932）；存记忆那一轮先调一个不是记忆的工具（被拒），
 * 再存一条记忆；之后的轮次读数 34000。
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

test("111 主动压缩：真实读数过触发点 → 存记忆的一轮只放记忆工具 → thread/compact/start → 下一轮第一项是补发 → 压缩记录 method native", async () => {
  m = await codexDotScenario();
  const c0 = m;
  const { sc, fake, dotId } = m;
  const session = sessionOf(m);
  const out: { blocked?: ToolOut; saved?: ToolOut } = {};
  compactingScript(m, out);
  // 压缩进行中（thread/compact/start 开的那一轮里）你又发来一条：留在 pending，压缩完和补发一起发（2.8 的表）。
  let d2 = "";
  let pendingDuringCompaction: string | null = null;
  fake.compaction = async (t) => {
    d2 = await tellNow(c0, "这周的周报开始写吧");
    pendingDuringCompaction = sc.get("deliveries", d2).status;
    t.compactNow();
    t.end();
  };
  const d1 = await tell(m, "周报按项目分节写，每节先写结论");
  await untilAll(m, "补发和新投递送达", () => d2 !== "" && sc.get("deliveries", d2).status === "delivered");

  // ---- 触发：第一轮的真实读数过了触发点，运行时发起阈值压缩 ----
  const comps = sc.find("dotCompactions", { dotId });
  expect(comps).toHaveLength(1);
  const c = comps[0]!;
  expect(c).toMatchObject({ sessionId: session.id, trigger: "threshold", by: "opendots", status: "completed", method: "native", memoryFlush: "done", newSessionId: null, error: null });
  expect(acceptedCommands(sc, "dot.compact")).toHaveLength(1);
  expect(sc.get("deliveries", d1).status).toBe("delivered");

  // ---- 第 1 步存记忆：一轮，输入只有平台的 compaction_flush 条目；MCP 只放行记忆工具 ----
  const inputs = fake.turnInputs();
  console.log("DBG111", JSON.stringify(fake.requests().map((r) => r.method)), JSON.stringify(inputs.map((x) => parseEnvelope(x, session.nonce).items.map((i) => [i.kind, i.attrs.delivery ?? ""]))), JSON.stringify(fake.dotThreads()[0]!.turns.map((t) => [t.kind, t.steers.length])));
  expect(inputs).toHaveLength(3);
  expect(parseEnvelope(inputs[1]!, session.nonce).items.map((i) => [i.source, i.kind])).toEqual([["platform", "compaction_flush"]]);
  // 别的工具被拒（平台强制），不提交命令；记忆工具照常执行。
  expect(out.blocked).toEqual({ text: FLUSH_TOOL_BLOCK_TEXT, isError: true });
  expect(acceptedCommands(sc, "dot.ask_user")).toEqual([]);
  expect(sc.find("requests", { kind: "dot_question" })).toEqual([]);
  expect(out.saved?.isError).toBe(false);
  const mems = sc.find("memories", { dotId });
  expect(mems).toHaveLength(1);
  expect(mems[0]).toMatchObject({ title: "周报的格式", createdBy: "dot", status: "live" });
  // 对话记录：存记忆那一轮的输入是一条 user 消息，压缩记下它从哪一条开始；被拒的调用记成出错的 toolResult。
  const msgs = messagesOf(m, session.id);
  const flushMsg = msgs.find((x) => x.role === "user" && textOf(x) === inputs[1]);
  expect(flushMsg).toBeDefined();
  expect(c.flushFromOrdinal).toBe(flushMsg!.ordinal);
  const blockedResult = msgs.find((x) => x.role === "toolResult" && (x.message as { toolName?: string }).toolName === "ask_user");
  expect(blockedResult!.message).toMatchObject({ isError: true });
  expect(textOf(blockedResult!)).toBe(FLUSH_TOOL_BLOCK_TEXT);

  // ---- 第 2 步：thread/compact/start（只带线程编号，不带要求），压缩那一轮在同一个线程上 ----
  const compactReqs = fake.requests("thread/compact/start");
  expect(compactReqs).toHaveLength(1);
  expect(compactReqs[0]!.params).toEqual({ threadId: session.nativeThreadId });
  expect(fake.dotThreads()).toHaveLength(1);
  const thread = fake.dotThreads()[0]!;
  expect(thread.turns.map((t) => t.kind)).toEqual(["turn", "turn", "compact", "turn"]);
  // 压缩前是上一个真实读数（存记忆那一轮最后一次采样 161200 + 输出 200）；压缩后是下一个真实读数。
  expect(c.tokensBefore).toBe(161_400);
  expect(c.tokensAfter).toBe(34_200);
  // 这次压缩的轮次：存记忆、压缩各一轮，用途分开；都记进压缩的 turnIds。
  const turns = sc.find("dotTurns", { sessionId: session.id }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  expect(turns.map((t) => t.purpose)).toEqual(["batch", "memory_flush", "compaction_summary", "batch"]);
  expect([...c.turnIds].sort()).toEqual([turns[1]!.id, turns[2]!.id].sort());
  // 压缩期间来的投递留在 pending。
  expect(pendingDuringCompaction).toBe("pending");

  // ---- 第 3 步补发：同一个会话（原生压缩不换会话），下一次 turn/start 的第一项是补发（说明 + 开头内容各项，含完整状态板），后面是投递 ----
  expect(sessionOf(m).id).toBe(session.id);
  const env = parseEnvelope(inputs[2]!, session.nonce);
  expect(env.items.map((i) => i.kind)).toEqual(["compaction", "platform_notice", "user_profile", "memory_index", "status_board", "user_message"]);
  expect(env.items[0]).toMatchObject({ source: "platform", body: RESEED_NOTE });
  expect(env.items[1]).toMatchObject({ source: "platform", body: EXTERNAL_SEED_NOTE });
  // 记忆索引是现生成的：带上存记忆那一轮存下的那条。
  expect(env.items[3]!.body).toContain("周报的格式");
  expect(env.items[4]!.body).toContain("# 状态板");
  expect(env.items[5]).toMatchObject({ source: "user", attrs: { delivery: d2 }, body: "这周的周报开始写吧" });
  // 这一批只发进 Codex 一次（turn/start 的输入加上被接受的插话里，d2 只出现一次）。
  const accepted = [...fake.turnInputs(), ...thread.turns.flatMap((t) => t.steers)];
  expect(accepted.filter((x) => parseEnvelope(x, session.nonce).items.some((i) => i.attrs.delivery === d2))).toHaveLength(1);

  // 送达后：补发这条记下状态板快照、清掉 reseedPending（reseedFor）；读数回到真实读数；Dot 回到 idle。
  const fresh = sessionOf(m);
  expect(fresh.reseedPending).toBeNull();
  const reseedMsg = messagesOf(m, session.id).find((x) => x.role === "user" && textOf(x) === inputs[2]);
  expect(reseedMsg?.board).not.toBeNull();
  const reseedUpdates = sc.events("dot_session.updated").map((e) => e.payload as { id: string; reseedPending: string | null });
  expect(reseedUpdates.some((s) => s.id === session.id && s.reseedPending === c.id)).toBe(true);
  expect(fresh.usage).toMatchObject({ tokens: 34_200, quality: "exact" });
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false });
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});

// 产品缺陷：原生压缩完、没有 pending 投递时，pump 在压缩那一轮的 turn.ended 处理前把补发当插话发，驱动回 no_active_turn 后改开了一轮只有补发的新轮次（3.9：没有投递不开轮次）。
test.fails("111b 主动压缩完没有 pending 投递：不开轮次，补发等下一批一起发（下一轮第一项是补发，后面是投递）", async () => {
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
  expect(env.items.map((i) => i.kind)).toEqual(["compaction", "platform_notice", "user_profile", "memory_index", "status_board", "user_message"]);
  expect(env.items[0]!.body).toBe(RESEED_NOTE);
  expect(env.items[5]!.attrs).toEqual({ delivery: d2 });
  expect(sessionOf(m).reseedPending).toBeNull();
  expect(fake.errors).toEqual([]);
});
