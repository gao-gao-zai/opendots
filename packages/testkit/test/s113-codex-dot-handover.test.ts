// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 113（m5-spec 12.4，A 块）：第二层兜底：压缩连续失败到上限 → 临时线程生成摘要 → 新会话、新线程、新凭据，
// 旧凭据调用返回"会话已结束"。
// 对应 m5-spec 2.12（主动压缩失败累计到 compaction.autoFailuresMax 走接替；接替先存记忆，再用 serializeConversation +
// SUMMARIZATION_SYSTEM_PROMPT + buildSummaryPrompt 让旧大脑生成摘要，purpose 记 compaction_summary；换会话：新的 DotSession
// 带 parentSessionId、compactionId，信封标记沿用，开头内容 = 摘要 + 用户原话 + 用户档案 + 记忆索引 + 完整状态板，后面跟
// pending 的投递作为第一轮输入；旧凭据吊销，旧线程只 thread/unsubscribe）、2.5（凭据吊销后返回"会话已结束"）、
// 3.9（一次性摘要：同一个 app-server 里的临时线程，ephemeral、不挂 opendots_dot、你的 MCP 服务全关、developerInstructions 是
// SUMMARIZATION_SYSTEM_PROMPT；开线程后自检；一轮结束取 agentMessage，然后 thread/unsubscribe）。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { expectSkillContext } from "./m5-dot-context-assertions.ts";
import { SUMMARIZATION_SYSTEM_PROMPT, serializedSystemPrompt } from "../../server/src/dot/compaction/pi-prompts.ts";
import { HANDOVER_SEED_INTRO } from "../../server/src/dot/external/content.ts";
import type { FakeCodexAppServer, FakeCodexTurn } from "../src/index.ts";
import { acceptedCommands, codexDotScenario, messagesOf, sessionOf, tell, textOf, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

/** Codex 的压缩那一轮失败时 turn/completed 带的错误。 */
const COMPACT_ERROR = "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses/compact)";
/** 假 app-server 在临时线程上回的摘要。 */
const SUMMARY = "## Goal\n帮用户整理这周的事。\n## Progress\n第 1～4 件事都记下了。\n## Next Steps\n等用户的下一条消息。";

const TOPICS = ["第 1 件事：周报按项目分节", "第 2 件事：周三前交", "第 3 件事：附上燃尽图", "第 4 件事：抄送产品组"];

/**
 * 轮次脚本：普通的一轮报 reading()（真实读数）；存记忆那一轮没东西可存，回一句就结束；thread/compact/start 起的那一轮失败。
 */
function failingCompactions(fake: FakeCodexAppServer, reading: () => number, batch?: (t: FakeCodexTurn) => Promise<void>): void {
  fake.script = async (t) => {
    if (t.isFlush) {
      t.say("没有新的要存。");
      t.usage(reading() + 500);
      t.end();
      return;
    }
    await batch?.(t);
    t.say("收到。");
    t.usage(reading());
    t.end();
  };
  fake.compaction = (t) => t.end("failed", { message: COMPACT_ERROR });
  fake.summary = () => SUMMARY;
}

/** 照 MCP 客户端的样子直接 POST 到 /dot-mcp（带凭据，可带 Mcp-Session-Id）。 */
async function mcpPost(mcp: { url: string; token: string }, sessionId: string | null, body: unknown): Promise<{ status: number; sessionId: string | null; json: unknown }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${mcp.token}`,
  };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = LATEST_PROTOCOL_VERSION;
  }
  const res = await fetch(mcp.url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, sessionId: res.headers.get("mcp-session-id"), json };
}

const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "stale-client", version: "0" } } };
const CALL_AGENT_LIST = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "agent_list", arguments: {} } };
const SESSION_ENDED = { jsonrpc: "2.0", error: { code: -32001, message: "会话已结束" }, id: null };

function kindsOf(text: string, nonce: string): string[] {
  const items = parseEnvelope(text, nonce).items;
  if (items.some((item) => item.kind === "status_board")) expectSkillContext(items, sessionOf(m!));
  return items.map((i) => i.kind);
}

function compactionsOf(c: CodexDotScenario) {
  return c.sc.find("dotCompactions", { dotId: c.dotId }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
}

test("113a 主动压缩连续失败 3 次 → 第 4 次走接替：临时线程生成摘要 → 新会话、新线程、新凭据；旧凭据调用返回\"会话已结束\"", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  let reading = 160_000;
  failingCompactions(fake, () => reading);
  const s0 = sessionOf(m);

  // ---- 主动压缩连续失败：每次都是真实读数过触发点 → 存记忆 → thread/compact/start → 那一轮失败；会话的 compactFailures 依次加一 ----
  for (let i = 1; i <= 3; i++) {
    const d = await tell(m, TOPICS[i - 1]!);
    expect(sc.get("deliveries", d).status).toBe("delivered");
    const comps = compactionsOf(m);
    expect(comps).toHaveLength(i);
    expect(comps[i - 1]).toMatchObject({ sessionId: s0.id, trigger: "threshold", by: "opendots", status: "failed", memoryFlush: "done", method: null, newSessionId: null, summary: null });
    expect(comps[i - 1]!.error).toContain("压缩没有成功");
    expect(sessionOf(m)).toMatchObject({ id: s0.id, compactFailures: i });
    expect(fake.requests("thread/compact/start")).toHaveLength(i);
    expect(fake.summaryThreads()).toEqual([]);
    expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: s0.id });
  }
  expect(sc.find("notifications", { kind: "compaction_failed" })).toHaveLength(3);
  const thread0 = fake.dotThreads()[0]!;
  const proc0 = fake.processes[0]!;
  const oldMcp = thread0.mcp!;
  expect(oldMcp.token).not.toBe("");
  // 旧凭据现在还能用：照 MCP 客户端初始化一次（拿着这个会话等接替以后再调用）。
  const stale = await mcpPost(oldMcp, null, INITIALIZE);
  expect(stale.status).toBe(200);
  expect(stale.sessionId).not.toBeNull();

  // ---- 第 4 次：失败数到了上限（autoFailuresMax 默认 3），走第二层兜底 ----
  const d4 = await tell(m, TOPICS[3]!);
  expect(sc.get("deliveries", d4).status).toBe("delivered");
  const comps = compactionsOf(m);
  expect(comps).toHaveLength(4);
  // 没有再让 Codex 压缩。
  expect(fake.requests("thread/compact/start")).toHaveLength(3);
  const s1 = sessionOf(m);
  expect(s1.id).not.toBe(s0.id);
  const c = comps[3]!;
  expect(c).toMatchObject({
    sessionId: s0.id,
    newSessionId: s1.id,
    trigger: "threshold",
    by: "opendots",
    method: "handover",
    status: "completed",
    memoryFlush: "done",
    summary: SUMMARY,
    error: null,
  });

  // 第 1 步存记忆：旧会话还能用，先存一次（输入只有 compaction_flush）。
  const inputs0 = fake.turnInputs();
  expect(inputs0.map((x) => kindsOf(x, s0.nonce))).toEqual([
    ["platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "user_message"],
    ["compaction_flush"],
    ...[2, 3, 4].flatMap(() => [["user_message"], ["compaction_flush"]]),
  ]);
  expect(thread0.turns.map((t) => t.kind)).toEqual(["turn", "turn", "compact", "turn", "turn", "compact", "turn", "turn", "compact", "turn", "turn"]);

  // ---- 第 2 步：同一个 app-server 里开一个临时线程生成摘要 ----
  const temps = fake.summaryThreads();
  expect(temps).toHaveLength(1);
  const temp = temps[0]!;
  const tempStart = fake.requests("thread/start").find((r) => r.params.ephemeral === true)!;
  expect(tempStart.proc).toBe(proc0);
  // 临时线程：ephemeral、不挂 opendots_dot、你的 MCP 服务关掉、developerInstructions 是 SUMMARIZATION_SYSTEM_PROMPT（加来源说明）、只读、untrusted。
  expect(temp.startParams).toMatchObject({ ephemeral: true, approvalPolicy: "untrusted", developerInstructions: serializedSystemPrompt(s0.nonce) });
  expect(String(temp.startParams.developerInstructions).startsWith(SUMMARIZATION_SYSTEM_PROMPT)).toBe(true);
  expect(temp.mcp).toBeNull();
  expect(temp.config.mcp_servers).toMatchObject({ github: { enabled: false } });
  expect(Object.keys(temp.config.mcp_servers as object)).not.toContain("opendots_dot");
  // 开线程后先自检（MCP 服务都是 disabled），再发提示词；一轮结束后退订。
  expect(fake.requests("mcpServerStatus/list").some((r) => r.params.threadId === temp.id)).toBe(true);
  expect(temp.turns.map((t) => [t.kind, t.status])).toEqual([["summary", "completed"]]);
  const prompt = temp.turns[0]!.input;
  expect(prompt.startsWith("<conversation>\n")).toBe(true);
  for (const topic of TOPICS) expect(prompt).toContain(topic);
  expect(temp.unsubscribed).toBe(1);
  expect(temp.turns[0]!.proc).toBe(proc0);

  // ---- 第 3 步换会话：新会话带 parentSessionId、compactionId，信封标记沿用；旧会话结束 ----
  expect(s1).toMatchObject({
    status: "active",
    parentSessionId: s0.id,
    compactionId: c.id,
    seedCount: 1,
    nonce: s0.nonce,
    compactFailures: 0,
    reseedPending: null,
    brain: s0.brain,
  });
  expect(sc.get("dotSessions", s0.id)).toMatchObject({ status: "ended" });
  expect(sc.get("dotSessions", s0.id).endedAt).not.toBeNull();
  expect(sc.get("dots", dotId)).toMatchObject({ currentSessionId: s1.id, status: "idle", compacting: false });
  // 开头内容（第 0 条种子）：接替说明、摘要、用户原话、用户档案、记忆索引、完整状态板。
  const seedRows = messagesOf(m, s1.id);
  expect(seedRows).toHaveLength(1);
  const seedText = textOf(seedRows[0]!);
  const seedItems = parseEnvelope(seedText, s0.nonce).items;
  expect(seedItems.map((i) => i.kind)).toEqual(["compaction", "compaction_summary", ...TOPICS.map(() => "earlier_user_message"), "platform_notice", "user_profile", "memory_index", "status_board"]);
  expectSkillContext(seedItems, s1);
  expect(seedItems[0]).toMatchObject({ source: "platform", body: HANDOVER_SEED_INTRO });
  expect(seedItems[1]).toMatchObject({ source: "dot", attrs: { from_dot: dotId, compaction: c.id }, body: SUMMARY });
  expect(seedItems.filter((i) => i.kind === "earlier_user_message").map((i) => [i.source, i.body])).toEqual(TOPICS.map((t) => ["user", t]));
  expect(seedItems.at(-1)!.body).toContain("# 状态板");

  // 旧线程不删，只退订；旧进程结束。
  await proc0.child.exited;
  expect(proc0.alive).toBe(false);
  expect(thread0.unsubscribed).toBe(1);
  expect(fake.requests("thread/unsubscribe").filter((r) => r.params.threadId === thread0.id)).toHaveLength(1);

  // ---- 旧凭据吊销：拿着旧凭据的 MCP 会话调用工具、新开 MCP 会话，都返回"会话已结束" ----
  expect(await mcpPost(oldMcp, stale.sessionId, CALL_AGENT_LIST)).toMatchObject({ status: 401, json: SESSION_ENDED });
  expect(await mcpPost(oldMcp, null, INITIALIZE)).toMatchObject({ status: 401, json: SESSION_ENDED });

  // ---- 下一条消息：新进程、新线程、新凭据；第一轮输入 = 开头内容 + 这一批；新凭据能用，命令编号带新会话 ----
  reading = 30_000;
  const outs: { text: string; isError: boolean }[] = [];
  failingCompactions(fake, () => reading, async (t) => {
    outs.push(
      await t.callTool("memory_create", { type: "fact", title: "周报抄送", description: "周报要抄送产品组", body: "周报抄送产品组。", origin: "user", reason: "用户刚说的" }),
    );
  });
  const d5 = await tell(m, "这周的周报开始写吧");
  expect(sc.get("deliveries", d5).status).toBe("delivered");
  expect(fake.processes).toHaveLength(2);
  const dotThreads = fake.dotThreads();
  expect(dotThreads).toHaveLength(2);
  const thread1 = dotThreads[1]!;
  expect(thread1.id).not.toBe(thread0.id);
  expect(thread1.startParams.ephemeral).toBe(false);
  expect(fake.requests("thread/start").filter((r) => r.params.ephemeral === false).map((r) => r.proc)).toEqual([proc0, fake.processes[1]]);
  // 新线程，不是恢复旧线程。
  expect(fake.requests("thread/resume")).toEqual([]);
  expect(thread1.startParams.developerInstructions).toBe(s1.systemPrompt);
  expect(sessionOf(m)).toMatchObject({ id: s1.id, nativeThreadId: thread1.id });
  // 新凭据：同一个地址，不同的凭据。
  const newMcp = thread1.mcp!;
  expect(newMcp.url).toBe(oldMcp.url);
  expect(newMcp.token).not.toBe(oldMcp.token);
  expect(newMcp.token).not.toBe("");
  // 第一轮输入：开头内容（第 0 条种子，原样）在前，这一批在后。
  const first = fake.turnInputs().at(-1)!;
  expect(thread1.turns.map((t) => t.input)).toEqual([first]);
  const firstItems = parseEnvelope(first, s0.nonce).items;
  expect(firstItems.map((i) => i.kind)).toEqual([...seedItems.map((i) => i.kind), "user_message"]);
  expect(firstItems.slice(0, seedItems.length).map((i) => i.body)).toEqual(seedItems.map((i) => i.body));
  expect(firstItems.at(-1)).toMatchObject({ source: "user", attrs: { delivery: d5 }, body: "这周的周报开始写吧" });
  // 新凭据能用：工具经 MCP 提交命令，命令编号带新会话。
  expect(outs).toHaveLength(1);
  expect(outs[0]!.isError).toBe(false);
  const created = acceptedCommands(sc, "memory.create");
  expect(created).toHaveLength(1);
  expect(created[0]!.startsWith(`cmd:dot:${s1.id}:mcp:`)).toBe(true);
  // 接替后的第一条真实读数补记到这次压缩上。
  expect(sc.get("dotCompactions", c.id).tokensAfter).toBe(30_200);
  expect(sessionOf(m)).toMatchObject({ compactFailures: 0, usage: { tokens: 30_200, quality: "exact" } });
  // 新会话开了以后，旧凭据仍然是"会话已结束"。
  expect(await mcpPost(oldMcp, null, INITIALIZE)).toMatchObject({ status: 401, json: SESSION_ENDED });
  expect(thread0.turns).toHaveLength(11);
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false });
  expect(fake.errors).toEqual([]);
});

test("113b 接替的摘要那一次记一条轮次：purpose compaction_summary，记在旧会话上，算进这次压缩的 turnIds", async () => {
  m = await codexDotScenario();
  const { sc, fake } = m;
  await sc.run("user", { type: "settings.update", payload: { patch: { compaction: { autoFailuresMax: 1 } } } } as never);
  failingCompactions(fake, () => 160_000);
  const s0 = sessionOf(m);
  await tell(m, TOPICS[0]!);
  expect(sessionOf(m)).toMatchObject({ id: s0.id, compactFailures: 1 });
  await tell(m, TOPICS[1]!);
  const c = compactionsOf(m)[1]!;
  expect(c).toMatchObject({ method: "handover", status: "completed", summary: SUMMARY });
  expect(fake.summaryThreads()).toHaveLength(1);

  const turns = sc.find("dotTurns", { sessionId: s0.id }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  // 第一次（native）：batch、memory_flush、compaction_summary；第二次（接替）：batch、memory_flush、摘要那一次 compaction_summary。
  expect(turns.map((t) => t.purpose)).toEqual(["batch", "memory_flush", "compaction_summary", "batch", "memory_flush", "compaction_summary"]);
  const done = sc.get("dotCompactions", c.id);
  expect([...done.turnIds].sort()).toEqual([turns[4]!.id, turns[5]!.id].sort());
  expect(turns[5]).toMatchObject({ errorKind: null, sessionId: s0.id });
  expect(fake.errors).toEqual([]);
});
