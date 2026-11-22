// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 125（m5-spec 12.4，B 块）：CLI 自己压缩：`hook.requested` → 核心现渲染一份回给它；PreCompact 附上保留要求；压缩记录 `by: brain`。
// 对应 m5-spec 2.9（对方的压缩记一条 excluded 的标记消息）、2.11（压缩后的读数是估计，下一条真实读数换回）、2.12 第一层兜底
// （驱动推 compaction {by: brain} → dot.compaction.native_completed：trigger emergency、method native、by brain、memoryFlush skipped）、
// 4.8（PreCompact 钩子把保留要求作为附加要求交给 CLI；SessionStart 钩子问核心补什么，核心现渲染状态板和记忆索引回给它；
// reseedVia: hook，不另开一轮、不插话）。假的只有 runner（FakeClaudeRunner）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { CLAUDE_DOT_PRESERVE_INSTRUCTIONS } from "@opendots/adapter-claude";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { RESEED_NOTE, brainCompactedText } from "../../server/src/dot/external/content.ts";
import { expectReplyStyleContext, expectSkillContext } from "./m5-dot-context-assertions.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import { claudeDotScenario, messagesOf, runnerSession, sessionOf, tell, textOf, untilAll, type ClaudeDotScenario } from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

/** 补发的条目：一句说明，加开头内容的各项（含完整状态板），没有投递。 */
const RESEED_KINDS = ["compaction", "platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "platform_notice"];

test("125 CLI 自己压缩：hook.requested → 核心现渲染一份回给它；PreCompact 附上保留要求；压缩记录 by brain", async () => {
  let hookText: string | null = null;
  const fake = new FakeClaudeRunner({
    dotScript: async (s, t) => {
      if (t.index === 0) {
        // 一轮里：先说一句（读数 160000），CLI 自己压缩，钩子问核心补什么；压缩完接着做（读数 12000）。
        s.text("先看看。");
        s.usage({ contextTokens: 160_000 });
        hookText = await s.autoCompact({ preTokens: 170_000, postTokens: 9000 });
        s.text("接着做。");
        s.usage({ contextTokens: 12_000 });
        s.endTurn("completed");
        return;
      }
      s.text("好的。");
      s.usage({ contextTokens: 13_000 });
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({ fake });
  const { sc, dotId } = m;
  const session = sessionOf(m);
  const d1 = await tell(m, "把这周的事理一理");
  await untilAll(m, "这一轮结束", () => sc.get("deliveries", d1).status === "delivered" && sc.get("dots", dotId).status === "idle");
  const rs = runnerSession(m);

  // ---- PreCompact：保留要求作为附加要求交给 CLI（session.open 带过去的 preserveInstructions） ----
  expect(rs.params.dot.preserveInstructions).toBe(CLAUDE_DOT_PRESERVE_INSTRUCTIONS);
  expect(rs.preCompacts).toEqual([CLAUDE_DOT_PRESERVE_INSTRUCTIONS]);

  // ---- SessionStart 钩子：hook.requested → 核心现渲染一份（状态板、记忆索引、档案）回给它，CLI 拿到的就是它 ----
  expect(rs.hookResponses).toHaveLength(1);
  const reseed = rs.hookResponses[0]!.text;
  expect(hookText).toBe(reseed);
  expect(rs.reseeds).toEqual([{ trigger: "auto", text: reseed }]);
  const env = parseEnvelope(reseed, session.nonce);
  expect(env.items.map((i) => i.kind)).toEqual(RESEED_KINDS);
  expectSkillContext(env.items, session);
  expectReplyStyleContext(env.items);
  expect(env.items[0]).toMatchObject({ source: "platform", body: RESEED_NOTE });
  expect(env.items.find((item) => item.kind === "status_board")!.body).toContain("# 状态板");
  // 不长：钩子直接回全文，不追加；不另开一轮，也不插话、不发 session.compact。
  expect(reseed.length).toBeLessThanOrEqual(10_000);
  expect(rs.appends).toEqual([]);
  expect(rs.steers).toEqual([]);
  expect(rs.compactions).toEqual([]);
  expect(rs.turns).toHaveLength(1);

  // ---- 压缩记录：by brain、emergency、native、没存记忆，当场 completed；核心没有发起压缩 ----
  const comps = sc.find("dotCompactions", { dotId });
  expect(comps).toHaveLength(1);
  expect(comps[0]).toMatchObject({
    sessionId: session.id,
    newSessionId: null,
    trigger: "emergency",
    method: "native",
    by: "brain",
    memoryFlush: "skipped",
    status: "completed",
    summary: null,
    error: null,
    tokensBefore: 170_000,
  });
  expect(sc.app.db.raw.prepare("SELECT count(*) AS n FROM command_receipts WHERE command_type = 'dot.compact'").get()).toEqual({ n: 0 });
  // 压缩后第一次真实读数记成 tokensAfter；会话的读数回到真实读数，reseedPending 清掉。
  expect(comps[0]!.tokensAfter).toBe(12_000);
  expect(sessionOf(m)).toMatchObject({ id: session.id, nativeThreadId: rs.nativeThreadId, reseedPending: null, usage: { tokens: 12_000, quality: "exact" } });
  // 压缩之后、下一次真实读数之前，读数是估计。
  expect(sc.events("dot_session.updated").some((e) => (e.payload as { usage: { quality: string } | null }).usage?.quality === "estimate")).toBe(true);

  // ---- 对话记录：标记消息（排除在外）、交给钩子的补发（user，带状态板快照） ----
  const msgs = messagesOf(m, session.id);
  const marker = msgs.find((x) => x.role === "system" && textOf(x) === brainCompactedText("claude"));
  expect(marker).toMatchObject({ excluded: true });
  const reseedRow = msgs.find((x) => x.role === "user" && textOf(x) === reseed);
  expect(reseedRow).toBeDefined();
  expect(reseedRow!.board).not.toBeNull();
  expect(reseedRow!.excluded).toBe(false);
  // 标记在补发之前（估算从标记之后算，补发算在压缩后的上下文里，2.11）；只有一条标记。
  expect(marker!.ordinal).toBeLessThan(reseedRow!.ordinal);
  expect(msgs.filter((x) => textOf(x) === brainCompactedText("claude"))).toHaveLength(1);

  // ---- 下一批不再带补发（钩子已经补过） ----
  const d2 = await tell(m, "再看看测试");
  await untilAll(m, "第二批送达", () => sc.get("deliveries", d2).status === "delivered" && rs.turns.length === 2);
  expect(parseEnvelope(rs.turns[1]!.text, session.nonce).items.map((i) => i.kind)).not.toContain("compaction");
  expect(sc.find("dotCompactions", { dotId })).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});
