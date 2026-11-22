// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 122（m5-spec 12.4，B 块）：建一个 Claude 大脑的 Dot：init 核对通过，工具只有 `mcp__opendots_dot__*`，每条消息带
// `client_composed`；假 runner 报多一个工具 → 不开，Dot 进入 error。
// 对应 m5-spec 4.2（runner 协议 v2、session.open 的 Dot 参数）、4.3（query 参数：tools 空、dontAsk、只允许 Dot 的工具、
// 自带工具全禁、只挂 opendots_dot）、4.4（init 核对、失败即关闭）、4.6（每条消息带 client_composed）、4.11（经代理的令牌、
// runner 的环境里没有密钥）、2.13（进程归 Dot、私有目录）。
// 假的只有 runner（FakeClaudeRunner，说协议 v2，参数校验、query 参数、init 核对、消息拼法用 claude-runner 真的纯函数）；
// 驱动、运行时、/dot-mcp、核心都是真的。
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { CLAUDE_BUILTIN_TOOLS_2_1_326, DOT_TOOL_PREFIX } from "@opendots/adapter-claude";
import { EXTERNAL_SEED_NOTE } from "../../server/src/dot/prompt.ts";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { expectSkillContext } from "./m5-dot-context-assertions.ts";
import { FakeClaudeRunner } from "../src/index.ts";
import {
  ANTHROPIC_KEY,
  claudeDotScenario,
  createClaudeDot,
  messagesOf,
  runnerSession,
  sdkText,
  sessionOf,
  settleAll,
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

test("122 Claude 大脑的 Dot：init 核对通过，工具只有 mcp__opendots_dot__*，每条消息带 client_composed；init 多一个工具 → 不开，Dot 进入 error", async () => {
  // 「坏点」开会话时 init 里多一个 Bash（自带工具没关干净）。
  let badDot: string | null = null;
  const fake = new FakeClaudeRunner({
    dotInit: (p) => (p.dotId === badDot ? { extraTools: ["Bash"] } : null),
    // Dot 在第一轮里经 MCP 调 ask_user 问你一句，再回一句。
    dotScript: async (s) => {
      await s.callTool("ask_user", { question: "先做前端还是后端？", options: ["前端", "后端"] });
      s.usage({ contextTokens: 21_000 });
      s.text("问过用户了，等回答。");
      s.usage({ contextTokens: 21_400 });
      s.endTurn("completed");
    },
  });
  m = await claudeDotScenario({ fake });
  const { sc, dotId } = m;
  // 建好就有会话，但还没有进程：第一批才开（m5-spec 2.13）。
  expect(fake.spawns).toHaveLength(0);
  const before = sessionOf(m);
  expect(before).toMatchObject({ brain: { kind: "claude", runtimeId: "rt:claude" }, nativeThreadId: null, brainGeneration: 0 });

  const deliveryId = await tell(m, "帮我看看先做哪个模块");
  await untilAll(m, "第一批送达", () => sc.get("deliveries", deliveryId).status === "delivered");
  const session = sessionOf(m);
  expect(session.id).toBe(before.id);
  const rs = runnerSession(m);

  // ---- 进程：经进程管理器起，归这个 Dot；runner 自己的环境里没有密钥（经代理，Claude 进程也只拿代理的令牌） ----
  expect(fake.spawns).toHaveLength(1);
  const dotDir = join(sc.dataDir, "dots", dotId, "claude");
  expect(sc.one("processes", { ownerKind: "dot", ownerId: dotId })).toMatchObject({ agentId: null, status: "running" });
  expect(JSON.stringify(fake.spawns[0]!.env)).not.toContain(ANTHROPIC_KEY);
  expect(Object.keys(fake.spawns[0]!.env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);

  // ---- session.open 的 Dot 参数（4.2、4.11）：私有目录、只挂 opendots_dot、经代理、新会话由驱动给编号 ----
  const p = rs.params;
  expect(p).toMatchObject({ role: "dot", dotId, cwd: join(dotDir, "work"), tmpDir: join(dotDir, "tmp"), configDir: join(dotDir, "config"), auth: "api_key", resume: null });
  expect(p.mcpServers).toHaveLength(1);
  expect(p.mcpServers[0]!.name).toBe("opendots_dot");
  expect(p.mcpServers[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/dot-mcp$/);
  expect(p.modelApi?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  expect(p.modelApi?.token).toBeTruthy();
  expect(JSON.stringify(p)).not.toContain(ANTHROPIC_KEY);
  expect(p.sessionId).toBe(rs.nativeThreadId);
  expect(p.dot.systemPrompt).toBe(session.systemPrompt);

  // ---- query 参数（4.3）：没有自带工具、dontAsk、只允许冻结工具集的全名、自带工具全禁、只挂 opendots_dot ----
  const frozen = session.tools.map((t) => `${DOT_TOOL_PREFIX}${t.name}`);
  expect(rs.options.tools).toEqual([]);
  expect(rs.options.permissionMode).toBe("dontAsk");
  expect(rs.options.allowedTools).toEqual(frozen);
  expect(rs.options.allowedTools!.every((t) => t.startsWith("mcp__opendots_dot__"))).toBe(true);
  for (const t of CLAUDE_BUILTIN_TOOLS_2_1_326) expect(rs.options.disallowedTools).toContain(t);
  expect(Object.keys(rs.options.mcpServers ?? {})).toEqual(["opendots_dot"]);

  // ---- 会话：大脑代数加一，新会话先记 pending，开好后记下会话编号 ----
  expect(session).toMatchObject({ nativeThreadId: rs.nativeThreadId, nativeThreadPending: false, brainGeneration: 1 });

  // ---- 推给 CLI 的每条消息都带 client_composed（4.6）：核对那条不发请求，第一批的开头内容在最前面 ----
  expect(rs.messages.map((x) => x.via)).toEqual(["check", "turn"]);
  for (const x of rs.messages) expect(x.message.client_composed).toBe(true);
  expect(rs.messages[0]!.message.shouldQuery).toBe(false);
  const env = parseEnvelope(sdkText(rs.messages[1]!.message), session.nonce);
  expect(env.items.map((i) => i.kind)).toEqual(["platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "user_message"]);
  expectSkillContext(env.items, session);
  expect(env.items[0]).toMatchObject({ source: "platform", body: EXTERNAL_SEED_NOTE });
  expect(env.items.at(-1)).toMatchObject({ source: "user", attrs: { delivery: deliveryId }, body: "帮我看看先做哪个模块" });

  // ---- 工具调用经真的 /dot-mcp：结果不是错误；对话记录照 2.9 记下 ----
  expect(rs.toolCalls).toHaveLength(1);
  expect(rs.toolCalls[0]).toMatchObject({ name: "ask_user", isError: false });
  expect(sc.one("requests", { kind: "dot_question" }).dotId).toBe(dotId);
  const msgs = messagesOf(m, session.id);
  expect(msgs.map((x) => x.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  expect(textOf(msgs[0]!)).toBe(sdkText(rs.messages[1]!.message));
  expect(msgs[2]!.message).toMatchObject({ role: "toolResult", toolName: "ask_user", isError: false });
  expect(textOf(msgs[2]!)).toBe(rs.toolCalls[0]!.text);
  const turns = sc.find("dotTurns", { sessionId: session.id });
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ purpose: "batch", toolCalls: 1, errorKind: null, costSource: "proxy_estimate" });
  expect(sessionOf(m).usage).toMatchObject({ tokens: 21_400, quality: "exact" });
  expect(sc.get("dots", dotId).status).toBe("idle");

  // ---- 另一个 Claude Dot：init 里多了 Bash → 驱动不开会话、结束进程，Dot 进入 error，写明多出来的工具 ----
  const bad = await createClaudeDot(m, "坏点");
  badDot = bad;
  const spawnsBefore = fake.spawns.length;
  const badDelivery = await tell(m, "你好", bad);
  await untilAll(m, "坏点进入 error", () => sc.get("dots", bad).status === "error");
  const dot = sc.get("dots", bad);
  expect(dot.errorMessage).toContain("Bash");
  expect(fake.spawns.length).toBe(spawnsBefore + 1);
  // 没开成：假 runner 上没有这个 Dot 的会话，也没有开一轮；投递还等着。
  expect(fake.dotSession(bad)).toBeNull();
  expect(sc.get("deliveries", badDelivery).status).toBe("pending");
  expect(sc.find("processes", { ownerKind: "dot", ownerId: bad }).every((x) => x.status !== "running")).toBe(true);
  expect(sc.find("notifications", { kind: "dot_error" }).filter((n) => n.dotId === bad)).toHaveLength(1);
  // 第一个 Dot 不受影响。
  expect(sc.get("dots", dotId).status).toBe("idle");
  await settleAll(sc, fake);
  expect(fake.errors).toEqual([]);
});
