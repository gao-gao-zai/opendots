// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 126（m5-spec 12.4，B 块）：Claude 恢复失败（会话记录不在）→ 第二层兜底：`oneshot.run` 生成摘要（工具锁定和 Dot 模式一样）
// → 新的 Claude 会话；假 runner 让 `oneshot.run` 的 init 多一个工具 → 不发提示词，改用平台的现状说明接替。
// 对应 m5-spec 2.10（OpenDots 启动：恢复失败走第二层兜底）、2.12（第二层兜底：旧会话开不了，跳过存记忆；摘要失败改用平台的现状
// 说明；换会话：新会话、新编号、开头内容是摘要加用户原话加档案、记忆索引、状态板，后面跟 pending 的投递）、4.2（oneshot.run
// 和 Dot 模式一样锁工具、一样核对，init 多一个工具就不发提示词）、4.10（会话记录不在或读不出来走第二层兜底）。
// 假的只有 runner（FakeClaudeRunner）；驱动、运行时、/dot-mcp、核心都是真的。
import { afterEach, expect, test } from "vitest";
import { CLAUDE_BUILTIN_TOOLS_2_1_326, CLAUDE_DOT_CHECK_TEXT } from "@opendots/adapter-claude";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { serializedSystemPrompt } from "../../server/src/dot/compaction/pi-prompts.ts";
import { HANDOVER_SEED_INTRO } from "../../server/src/dot/external/content.ts";
import { NO_SUMMARY_TEXT } from "../../server/src/dot/external/runtime.ts";
import { expectSkillContext } from "./m5-dot-context-assertions.ts";
import { FakeClaudeRunner, type FakeClaudeOneshot } from "../src/index.ts";
import {
  ANTHROPIC_KEY,
  claudeDotScenario,
  messagesOf,
  restartClaudeDot,
  runnerSession,
  sdkText,
  sessionOf,
  tell,
  textOf,
  untilAll,
  type ClaudeDotScenario,
} from "./m5-b-claude-dot-helpers.ts";

let m: ClaudeDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

const TOPICS = ["周报按项目分节写", "周三前交给产品组"];
const SUMMARY = "在办：这周的周报（按项目分节，周三前交给产品组）。下一步：等用户确认格式。";

/** 一个 Claude Dot 先收两批（会话记录在假 runner 上），然后会话记录没了、OpenDots 崩溃重启，你再发一句。 */
async function resumeFails(oneshot: () => FakeClaudeOneshot): Promise<{ c: ClaudeDotScenario; s0: ReturnType<typeof sessionOf>; thread0: string; d3: string; spawnsBefore: number }> {
  const fake = new FakeClaudeRunner({
    dotScript: (s) => {
      s.text("收到。");
      s.usage({ contextTokens: 20_000 });
      s.endTurn("completed");
    },
    oneshot,
  });
  m = await claudeDotScenario({ fake });
  for (const t of TOPICS) {
    const d = await tell(m, t);
    expect(m.sc.get("deliveries", d).status).toBe("delivered");
  }
  const s0 = sessionOf(m);
  const thread0 = runnerSession(m).nativeThreadId;
  expect(s0.nativeThreadId).toBe(thread0);
  // 会话记录没了（你清了 Claude 配置目录里的记录）；OpenDots 崩溃重启。
  fake.loseTranscript(thread0);
  m = await restartClaudeDot(m, true);
  const spawnsBefore = fake.spawns.length;
  const d3 = await tell(m, "周报写到哪了？");
  await untilAll(m, "接替完成、你这句送进新会话", () => m!.sc.get("deliveries", d3).status === "delivered");
  return { c: m, s0, thread0, d3, spawnsBefore };
}

test("126 恢复失败（会话记录不在）→ 第二层兜底：oneshot.run 生成摘要（工具锁定和 Dot 模式一样）→ 新的 Claude 会话", async () => {
  const { c, s0, thread0, d3, spawnsBefore } = await resumeFails(() => ({ text: SUMMARY }));
  const { sc, fake, dotId } = c;

  // ---- 压缩记录：恢复失败的接替，跳过存记忆（旧会话开不了），摘要是 oneshot.run 生成的 ----
  const comps = sc.find("dotCompactions", { dotId });
  expect(comps).toHaveLength(1);
  const s1 = sessionOf(c);
  expect(s1.id).not.toBe(s0.id);
  const comp = comps[0]!;
  expect(comp).toMatchObject({ sessionId: s0.id, newSessionId: s1.id, resume: true, method: "handover", status: "completed", memoryFlush: "skipped", summary: SUMMARY, error: null });

  // ---- 进程：恢复的那个 runner（报 sessionNotFound，结束）、一次性摘要的短命 runner、新会话的 runner，都归这个 Dot ----
  expect(fake.spawns.length - spawnsBefore).toBe(3);
  for (const sp of fake.spawns.slice(spawnsBefore)) expect(Object.keys(sp.env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);
  expect(sc.find("processes", { ownerKind: "dot", ownerId: dotId }).filter((p) => p.status === "running")).toHaveLength(1);

  // ---- oneshot.run：和 Dot 模式一样锁工具（tools 空、dontAsk、自带工具全禁、不挂 MCP）、先发核对消息再发提示词 ----
  expect(fake.oneshots).toHaveLength(1);
  const one = fake.oneshots[0]!;
  expect(one.params).toMatchObject({ systemPrompt: serializedSystemPrompt(s0.nonce), auth: "api_key", checkText: CLAUDE_DOT_CHECK_TEXT });
  expect(one.params.disallowedTools).toEqual([...CLAUDE_BUILTIN_TOOLS_2_1_326]);
  // 经代理（令牌绑旧会话），runner 和参数里都没有真密钥。
  expect(one.params.modelApi?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  expect(JSON.stringify(one.params)).not.toContain(ANTHROPIC_KEY);
  for (const t of TOPICS) expect(one.params.prompt).toContain(t);
  expect(one.options.tools).toEqual([]);
  expect(one.options.permissionMode).toBe("dontAsk");
  for (const t of CLAUDE_BUILTIN_TOOLS_2_1_326) expect(one.options.disallowedTools).toContain(t);
  expect(Object.keys(one.options.mcpServers ?? {})).toEqual([]);
  expect(one.messages).toHaveLength(2);
  expect(one.messages[0]).toMatchObject({ client_composed: true, shouldQuery: false });
  expect(one.messages[1]!.client_composed).toBe(true);
  expect(sdkText({ message: one.messages[1]!.message })).toBe(one.params.prompt);
  // 摘要那一次记一条 compaction_summary 的轮次，在旧会话上，没出错。
  const summaryTurns = sc.find("dotTurns", { sessionId: s0.id }).filter((t) => t.purpose === "compaction_summary");
  expect(summaryTurns).toHaveLength(1);
  expect(summaryTurns[0]).toMatchObject({ errorKind: null, costSource: "proxy_estimate" });

  // ---- 新会话：新的 Claude 会话编号（不是恢复），parentSessionId、compactionId；旧会话结束 ----
  expect(s1).toMatchObject({ status: "active", parentSessionId: s0.id, compactionId: comp.id, seedCount: 1, nonce: s0.nonce, brain: s0.brain, nativeThreadPending: false });
  expect(sc.get("dotSessions", s0.id)).toMatchObject({ status: "ended" });
  expect(sc.get("dots", dotId)).toMatchObject({ currentSessionId: s1.id, status: "idle", compacting: false });
  const rs1 = runnerSession(c);
  expect(rs1.params.resume).toBeNull();
  expect(rs1.nativeThreadId).not.toBe(thread0);
  expect(s1.nativeThreadId).toBe(rs1.nativeThreadId);
  // 开头内容（第 0 条种子）：接替说明、摘要、用户原话、档案、记忆索引、状态板。
  const seedText = textOf(messagesOf(c, s1.id)[0]!);
  const seed = parseEnvelope(seedText, s0.nonce).items;
  expect(seed.map((i) => i.kind)).toEqual(["compaction", "compaction_summary", "earlier_user_message", "earlier_user_message", "platform_notice", "user_profile", "memory_index", "status_board"]);
  expectSkillContext(seed, s1);
  expect(seed[0]).toMatchObject({ source: "platform", body: HANDOVER_SEED_INTRO });
  expect(seed[1]).toMatchObject({ source: "dot", attrs: { compaction: comp.id }, body: SUMMARY });
  expect(seed.filter((i) => i.kind === "earlier_user_message").map((i) => i.body)).toEqual(TOPICS);
  // 新会话的第一轮：开头内容在前，后面跟你这句（pending 的投递）；每条消息都带 client_composed。
  expect(rs1.turns).toHaveLength(1);
  const first = parseEnvelope(rs1.turns[0]!.text, s0.nonce).items;
  expect(first.at(-1)).toMatchObject({ kind: "user_message", attrs: { delivery: d3 } });
  expect(first.some((i) => i.kind === "compaction_summary" && i.body === SUMMARY)).toBe(true);
  expect(rs1.messages.every((x) => x.message.client_composed === true)).toBe(true);
  expect(fake.errors).toEqual([]);
});

test("126b oneshot.run 的 init 多一个工具 → 不发提示词，改用平台的现状说明接替", async () => {
  const { c, s0, d3 } = await resumeFails(() => ({ text: SUMMARY, extraTools: ["Bash"] }));
  const { sc, fake, dotId } = c;

  // 只发了核对消息，提示词没发。
  expect(fake.oneshots).toHaveLength(1);
  expect(fake.oneshots[0]!.messages).toHaveLength(1);
  expect(fake.oneshots[0]!.messages[0]).toMatchObject({ shouldQuery: false });
  // 摘要那一轮记失败（写明工具锁定核对不过）；压缩照样走完，没有摘要。
  const summaryTurn = sc.find("dotTurns", { sessionId: s0.id }).find((t) => t.purpose === "compaction_summary")!;
  expect(summaryTurn).toMatchObject({ errorKind: "other" });
  expect(summaryTurn.errorMessage).toContain("工具锁定核对不过");
  const s1 = sessionOf(c);
  expect(sc.find("dotCompactions", { dotId })[0]).toMatchObject({ sessionId: s0.id, newSessionId: s1.id, method: "handover", status: "completed", memoryFlush: "skipped", summary: null });
  // 新会话的开头内容用平台的现状说明顶替摘要。
  const seed = parseEnvelope(textOf(messagesOf(c, s1.id)[0]!), s0.nonce).items;
  expect(seed.map((i) => i.kind)).toEqual(["compaction", "compaction", "earlier_user_message", "earlier_user_message", "platform_notice", "user_profile", "memory_index", "status_board"]);
  expectSkillContext(seed, s1);
  expect(seed[1]).toMatchObject({ source: "platform", body: NO_SUMMARY_TEXT });
  expect(seed.some((i) => i.body === SUMMARY)).toBe(false);
  // 你这句照样送进新会话。
  const rs1 = runnerSession(c);
  expect(parseEnvelope(rs1.turns[0]!.text, s0.nonce).items.at(-1)).toMatchObject({ kind: "user_message", attrs: { delivery: d3 } });
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", currentSessionId: s1.id });
  expect(fake.errors).toEqual([]);
});
