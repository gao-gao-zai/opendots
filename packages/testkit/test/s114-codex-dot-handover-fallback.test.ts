// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 114（m5-spec 12.4，A 块）：摘要也失败 → 用平台现状说明接替；接替再失败到上限 → `context_full`，"新开会话"能恢复。
// 114d（A 块收尾）：恢复失败（线程或 rollout 丢了）→ 旧线程开不了，驱动起一个短命的 app-server 开临时线程做一次性摘要
// （3.9 那一套：ephemeral、不挂 OpenDots 的 MCP、你配的 MCP 全关、工具全关、只读、自检）→ 新线程接着用；不再直接用平台的现状说明。
// 对应 m5-spec 2.12（第二层兜底第 2 步：摘要失败就不要摘要，改用平台生成的现状说明；接替也失败，次数超过
// compaction.autoFailuresMax 进 context_full，网页提供"新开会话"）、3.9（一次性摘要的临时线程开线程后自检，"所有 MCP 服务
// 都是 disabled"，不过就不发提示词，改用平台的现状说明）、2.5（会话结束时凭据吊销）。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。114c 里"换会话被拒绝"是在
// 命令总线门口把 dot.session.compacted 拒掉（库写不进去），别的命令照常。
import type { Command, CommandOutcome } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { serializedSystemPrompt } from "../../server/src/dot/compaction/pi-prompts.ts";
import { HANDOVER_SEED_INTRO } from "../../server/src/dot/external/content.ts";
import { NO_SUMMARY_TEXT } from "../../server/src/dot/external/runtime.ts";
import type { FakeCodexAppServer, Scenario } from "../src/index.ts";
import { codexDotScenario, messagesOf, restartCodexDot, sessionOf, tell, tellNow, settleAll, textOf, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";
import { expectSkillContext } from "./m5-dot-context-assertions.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

const TOPICS = ["第 1 件事：周报按项目分节", "第 2 件事：周三前交", "第 3 件事：附上燃尽图", "第 4 件事：抄送产品组", "第 5 件事：周会挪到周四"];
const SEED_KINDS = ["platform_notice", "platform_notice", "user_profile", "memory_index", "status_board"];

/** 轮次脚本：普通的一轮报 reading()（真实读数）；存记忆那一轮回一句；thread/compact/start 起的那一轮失败；一次性摘要那一轮失败。 */
function failingEverything(fake: FakeCodexAppServer, reading: () => number): void {
  fake.script = (t) => {
    t.say(t.isFlush ? "没有新的要存。" : "收到。");
    t.usage(reading() + (t.isFlush ? 500 : 0));
    t.end();
  };
  fake.compaction = (t) => t.end("failed", { message: "stream disconnected before completion" });
  fake.summary = () => {
    throw new Error("unexpected status 503 Service Unavailable");
  };
}

async function setFailuresMax(sc: Scenario, n: number): Promise<void> {
  await sc.run("user", { type: "settings.update", payload: { patch: { compaction: { autoFailuresMax: n } } } } as never);
}

function compactionsOf(c: CodexDotScenario) {
  return c.sc.find("dotCompactions", { dotId: c.dotId }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
}

/** 直接 POST 一次 MCP 初始化（带凭据）。 */
async function mcpInit(mcp: { url: string; token: string }): Promise<{ status: number; json: unknown }> {
  const res = await fetch(mcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stale-client", version: "0" } } }),
  });
  return { status: res.status, json: await res.json() };
}
const SESSION_ENDED = { status: 401, json: { jsonrpc: "2.0", error: { code: -32001, message: "会话已结束" }, id: null } };

/** 接替出来的会话的种子：接替说明、平台的现状说明（没有摘要）、用户原话、档案、记忆索引、状态板。 */
function expectPlatformSeed(c: CodexDotScenario, sessionId: string, nonce: string, topics: string[]): string {
  const rows = messagesOf(c, sessionId);
  expect(rows).toHaveLength(1);
  const text = textOf(rows[0]!);
  const items = parseEnvelope(text, nonce).items;
  expect(items.map((i) => i.kind)).toEqual(["compaction", "compaction", ...topics.map(() => "earlier_user_message"), "platform_notice", "user_profile", "memory_index", "status_board"]);
  expectSkillContext(items, c.sc.get("dotSessions", sessionId));
  expect(items[0]).toMatchObject({ source: "platform", body: HANDOVER_SEED_INTRO });
  expect(items[1]).toMatchObject({ source: "platform", body: NO_SUMMARY_TEXT });
  expect(items.some((i) => i.kind === "compaction_summary")).toBe(false);
  expect(items.filter((i) => i.kind === "earlier_user_message").map((i) => i.body)).toEqual(topics);
  expect(items.at(-1)!.body).toContain("# 状态板");
  return text;
}

test("114a 摘要那一轮失败：不要摘要，用平台的现状说明接替；新会话照常开新线程、送达下一批", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  await setFailuresMax(sc, 1);
  let reading = 160_000;
  failingEverything(fake, () => reading);
  const s0 = sessionOf(m);
  await tell(m, TOPICS[0]!);
  expect(sessionOf(m)).toMatchObject({ id: s0.id, compactFailures: 1 });
  const oldMcp = fake.dotThreads()[0]!.mcp!;

  // 失败数到了上限（1）：接替。存记忆照做，摘要那一轮失败。
  await tell(m, TOPICS[1]!);
  const comps = compactionsOf(m);
  expect(comps).toHaveLength(2);
  const c = comps[1]!;
  const s1 = sessionOf(m);
  expect(s1.id).not.toBe(s0.id);
  expect(c).toMatchObject({ sessionId: s0.id, newSessionId: s1.id, method: "handover", status: "completed", memoryFlush: "done", summary: null, error: null });
  // 临时线程上那一轮确实发了提示词、失败了；用完退订。
  const temps = fake.summaryThreads();
  expect(temps).toHaveLength(1);
  expect(temps[0]!.turns.map((t) => [t.kind, t.status])).toEqual([["summary", "failed"]]);
  expect(temps[0]!.turns[0]!.input.startsWith("<conversation>\n")).toBe(true);
  expect(temps[0]!.unsubscribed).toBe(1);
  // 新会话的种子用平台的现状说明代替摘要。
  expect(s1).toMatchObject({ parentSessionId: s0.id, compactionId: c.id, seedCount: 1, nonce: s0.nonce, status: "active" });
  const seed = expectPlatformSeed(m, s1.id, s0.nonce, TOPICS.slice(0, 2));
  expect(sc.get("dotSessions", s0.id).status).toBe("ended");
  expect(await mcpInit(oldMcp)).toMatchObject(SESSION_ENDED);

  // 下一批：新线程，第一轮输入 = 种子 + 这一批。
  reading = 30_000;
  const d3 = await tell(m, "这周的周报开始写吧");
  expect(sc.get("deliveries", d3).status).toBe("delivered");
  expect(fake.dotThreads()).toHaveLength(2);
  const thread1 = fake.dotThreads()[1]!;
  expect(sessionOf(m)).toMatchObject({ id: s1.id, nativeThreadId: thread1.id });
  expect(thread1.mcp!.token).not.toBe(oldMcp.token);
  const items = parseEnvelope(thread1.turns[0]!.input, s0.nonce).items;
  expect(items.slice(0, -1).map((i) => i.body)).toEqual(parseEnvelope(seed, s0.nonce).items.map((i) => i.body));
  expect(items.at(-1)).toMatchObject({ source: "user", attrs: { delivery: d3 } });
  expect(sc.get("dotCompactions", c.id).tokensAfter).toBe(30_200);
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: s1.id });
  expect(fake.errors).toEqual([]);
});

test("114b 临时线程自检不过（你的 MCP 服务没关掉）：不发提示词，退订临时线程，用平台的现状说明接替", async () => {
  m = await codexDotScenario();
  const { sc, fake } = m;
  await setFailuresMax(sc, 1);
  failingEverything(fake, () => 160_000);
  let summaryAsked = false;
  fake.summary = () => {
    summaryAsked = true;
    return "（不该用到的摘要）";
  };
  // Codex 没照 enabled: false 关掉你的 MCP 服务：临时线程上 github 报 connected。
  fake.override("mcpServerStatus/list", async (req, next) => {
    const out = (await next()) as { data: { name: string; runtimeStatus: string }[] };
    if (fake.threads.get(String(req.params.threadId))?.ephemeral) for (const s of out.data) s.runtimeStatus = "connected";
    return out;
  });
  const s0 = sessionOf(m);
  await tell(m, TOPICS[0]!);
  await tell(m, TOPICS[1]!);

  const c = compactionsOf(m)[1]!;
  const s1 = sessionOf(m);
  expect(c).toMatchObject({ method: "handover", status: "completed", summary: null, newSessionId: s1.id });
  // 开了临时线程、自检了，没有发提示词（临时线程上没有 turn/start），用完退订。
  const temps = fake.summaryThreads();
  expect(temps).toHaveLength(1);
  const temp = temps[0]!;
  expect(temp.config.mcp_servers).toMatchObject({ github: { enabled: false } });
  expect(fake.requests("mcpServerStatus/list").some((r) => r.params.threadId === temp.id)).toBe(true);
  expect(fake.requests("turn/start").filter((r) => r.params.threadId === temp.id)).toEqual([]);
  expect(temp.turns).toEqual([]);
  expect(summaryAsked).toBe(false);
  expect(temp.unsubscribed).toBe(1);
  expect(s1).toMatchObject({ parentSessionId: s0.id, compactionId: c.id, seedCount: 1 });
  expectPlatformSeed(m, s1.id, s0.nonce, TOPICS.slice(0, 2));
  expect(fake.errors).toEqual([]);
});

/** 在命令总线门口把换会话（dot.session.compacted）拒掉；别的命令照常。 */
function rejectSwaps(sc: Scenario): { count: () => number } {
  const bus = sc.app.bus;
  const orig = bus.submit;
  let n = 0;
  bus.submit = async (cmd: Command): Promise<CommandOutcome> => {
    if (cmd.body.type === "dot.session.compacted") {
      n++;
      return { status: "rejected", commandId: cmd.commandId, code: "internal", message: "数据库写不进去（磁盘满了）", duplicate: false };
    }
    return orig.call(bus, cmd);
  };
  return { count: () => n };
}

test("114c 摘要失败、接替也失败到上限 → context_full（通知你）；期间的消息留在 pending；\"新开会话\"恢复，送达这条消息", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  await setFailuresMax(sc, 2);
  let reading = 160_000;
  failingEverything(fake, () => reading);
  const swaps = rejectSwaps(sc);
  const s0 = sessionOf(m);

  // ---- 主动压缩失败 2 次（到上限 2），之后两次接替：摘要失败（改用平台说明），换会话被拒，都算失败 ----
  for (let i = 1; i <= 4; i++) {
    const d = await tell(m, TOPICS[i - 1]!);
    expect(sc.get("deliveries", d).status).toBe("delivered");
    expect(sessionOf(m)).toMatchObject({ id: s0.id, compactFailures: i });
    expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: s0.id });
  }
  const comps = compactionsOf(m);
  expect(comps.map((c) => [c.trigger, c.method, c.status, c.newSessionId])).toEqual([
    ["threshold", null, "failed", null],
    ["threshold", null, "failed", null],
    ["threshold", "handover", "failed", null],
    ["threshold", "handover", "failed", null],
  ]);
  for (const c of comps.slice(2)) {
    expect(c.error).toContain("换会话被拒绝");
    expect(c.summary).toBeNull();
    expect(c.memoryFlush).toBe("done");
  }
  expect(swaps.count()).toBe(2);
  expect(fake.requests("thread/compact/start")).toHaveLength(2);
  expect(fake.summaryThreads().map((t) => t.turns.map((x) => x.status))).toEqual([["failed"], ["failed"]]);
  expect(sc.find("dotSessions", { dotId })).toHaveLength(1);
  expect(sc.find("notifications", { kind: "compaction_failed" })).toHaveLength(4);
  // 换会话之前已经关掉旧会话的进程、吊销凭据；接替失败后在原来的会话上继续：同一个线程恢复（thread/resume），每次重新打开都是新凭据。
  const thread0 = fake.dotThreads()[0]!;
  expect(fake.dotThreads()).toHaveLength(1);
  const tokenOf = (p: Record<string, unknown>) =>
    (p.config as { mcp_servers: { opendots_dot: { http_headers: { Authorization: string } } } }).mcp_servers.opendots_dot.http_headers.Authorization;
  expect(thread0.resumes).toHaveLength(1);
  expect(tokenOf(thread0.resumes[0]!)).not.toBe(tokenOf(thread0.startParams));

  // ---- 再过触发点：压缩和接替都失败了 4 次（2 × autoFailuresMax），进 context_full，通知你；不再开始压缩 ----
  const d5 = await tell(m, TOPICS[4]!);
  expect(sc.get("deliveries", d5).status).toBe("delivered");
  expect(sc.get("dots", dotId)).toMatchObject({ status: "context_full", compacting: false, currentSessionId: s0.id });
  expect(compactionsOf(m)).toHaveLength(4);
  // 第二次接替失败后又是恢复同一个线程、新凭据。
  expect(thread0.resumes).toHaveLength(2);
  expect(new Set([thread0.startParams, ...thread0.resumes].map(tokenOf)).size).toBe(3);
  expect(fake.processes).toHaveLength(3);
  const full = sc.find("notifications", { kind: "context_full" });
  expect(full).toHaveLength(1);
  expect(full[0]!.body).toContain("压缩和接替都已经失败了 4 次");
  expect(full[0]!.body).toContain("新开会话");

  // context_full 期间来的消息留在 pending，不开轮次。
  const turnsBefore = fake.requests("turn/start").length;
  const d6 = await tellNow(m, "这周的周报开始写吧");
  await settleAll(sc, fake);
  expect(sc.get("deliveries", d6).status).toBe("pending");
  expect(fake.requests("turn/start")).toHaveLength(turnsBefore);
  const lastMcp = thread0.mcp!;

  // ---- 你点"新开会话"：新会话（不是压缩出来的），Dot 回到 idle，这条消息在新线程上送达 ----
  reading = 30_000;
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId } });
  await settleAll(sc, fake);
  const s1 = sessionOf(m);
  expect(s1.id).not.toBe(s0.id);
  expect(s1).toMatchObject({ status: "active", parentSessionId: null, compactionId: null, seedCount: 0, compactFailures: 0 });
  expect(sc.get("dotSessions", s0.id).status).toBe("ended");
  expect(sc.get("deliveries", d6).status).toBe("delivered");
  expect(sc.get("dots", dotId)).toMatchObject({ status: "idle", compacting: false, currentSessionId: s1.id });
  const threads = fake.dotThreads();
  expect(threads).toHaveLength(2);
  const thread1 = threads[1]!;
  expect(s1.nativeThreadId).toBe(thread1.id);
  // 新开的会话：开头内容现生成（没有摘要、没有用户原话），后面是这条消息。
  const items = parseEnvelope(thread1.turns[0]!.input, s1.nonce).items;
  expect(items.map((i) => i.kind)).toEqual([...SEED_KINDS, "user_message"]);
  expectSkillContext(items, s1);
  expect(items.at(-1)).toMatchObject({ source: "user", attrs: { delivery: d6 }, body: "这周的周报开始写吧" });
  // 旧会话最后那份凭据也吊销了；新线程是新凭据。
  expect(thread1.mcp!.token).not.toBe(lastMcp.token);
  expect(await mcpInit(lastMcp)).toMatchObject(SESSION_ENDED);
  // 新会话里不再压缩，接替也没有再被调用。
  expect(compactionsOf(m)).toHaveLength(4);
  expect(swaps.count()).toBe(2);
  expect(fake.errors).toEqual([]);
});

test("114d 恢复失败（线程的 rollout 丢了）→ 短命的 app-server 开临时线程做一次性摘要 → 新线程接着用", async () => {
  m = await codexDotScenario();
  const SUMMARY = "在办：这周的周报（按项目分节，周三前交）。下一步：等用户确认格式。";
  for (const t of TOPICS.slice(0, 2)) {
    const d = await tell(m, t);
    expect(m.sc.get("deliveries", d).status).toBe("delivered");
  }
  const s0 = sessionOf(m);
  const thread0 = m.fake.threads.get(s0.nativeThreadId!)!;
  // rollout 没了（你清了 CODEX_HOME 里的 sessions/）；OpenDots 崩溃重启。
  thread0.lost = true;
  m = await restartCodexDot(m, true);
  await settleAll(m.sc, m.fake);
  const { fake } = m;
  const procsBefore = fake.processes.length;
  const prompts: string[] = [];
  fake.summary = (prompt) => (prompts.push(prompt), SUMMARY);
  const d3 = await tellNow(m, "周报写到哪了？");
  await untilAll(m, "接替完成、你这句送进新线程", () => m!.sc.get("deliveries", d3).status === "delivered");
  const { sc, dotId } = m;

  // ---- 压缩记录：恢复失败的接替，跳过存记忆（旧线程开不了），摘要是临时线程生成的 ----
  const comps = compactionsOf(m);
  expect(comps).toHaveLength(1);
  const s1 = sessionOf(m);
  expect(s1.id).not.toBe(s0.id);
  const comp = comps[0]!;
  expect(comp).toMatchObject({ sessionId: s0.id, newSessionId: s1.id, resume: true, method: "handover", status: "completed", memoryFlush: "skipped", summary: SUMMARY, error: null });

  // ---- 进程：恢复的那个（thread/resume 找不到 rollout）、一次性摘要的短命 app-server、新会话的，都归这个 Dot、都带 --disable plugins ----
  const procs = fake.processes.slice(procsBefore);
  expect(procs).toHaveLength(3);
  for (const p of procs) {
    expect(p.spec.owner).toEqual({ kind: "dot", id: dotId });
    expect(p.spec.args.join(" ")).toContain("--disable plugins");
  }
  const [resumeProc, summaryProc, newProc] = procs as [(typeof procs)[0], (typeof procs)[0], (typeof procs)[0]];
  expect(resumeProc.requests.map((r) => r.method)).toContain("thread/resume");
  expect(resumeProc.alive).toBe(false);
  // 短命的 app-server：读配置、开临时线程、自检、发提示词、退订，然后结束；不开正式线程、不恢复、不读登录方式。
  expect(summaryProc.requests.map((r) => r.method)).toEqual(["initialize", "config/read", "thread/start", "mcpServerStatus/list", "turn/start", "thread/unsubscribe"]);
  await untilAll(m, "一次性摘要的 app-server 结束了", () => !summaryProc.alive);
  expect(newProc.requests.map((r) => r.method)).not.toContain("thread/resume");
  expect(sc.find("processes", { ownerKind: "dot", ownerId: dotId }).filter((p) => p.status === "running")).toHaveLength(1);

  // ---- 临时线程：ephemeral、指令是摘要的系统提示词、不挂 OpenDots 的 MCP、你的 MCP 服务关掉；提示词是记下的对话；用完退订 ----
  const temps = fake.summaryThreads();
  expect(temps).toHaveLength(1);
  const temp = temps[0]!;
  expect(temp.params).toMatchObject({ ephemeral: true, developerInstructions: serializedSystemPrompt(s0.nonce), approvalPolicy: "untrusted" });
  expect(temp.mcp).toBeNull();
  expect(temp.config.mcp_servers).toMatchObject({ github: { enabled: false } });
  expect(temp.turns.map((t) => [t.kind, t.status])).toEqual([["summary", "completed"]]);
  expect(prompts).toHaveLength(1);
  for (const t of TOPICS.slice(0, 2)) expect(prompts[0]).toContain(t);
  expect(temp.unsubscribed).toBe(1);
  // 摘要那一次记一条 compaction_summary 的轮次，在旧会话上，没出错。
  expect(sc.find("dotTurns", { sessionId: s0.id }).filter((t) => t.purpose === "compaction_summary")).toMatchObject([{ errorKind: null }]);

  // ---- 新会话：新线程（不是恢复），开头内容是接替说明、摘要、用户原话、档案、记忆索引、状态板，后面跟你这句 ----
  expect(s1).toMatchObject({ status: "active", parentSessionId: s0.id, compactionId: comp.id, seedCount: 1, nonce: s0.nonce, nativeThreadPending: false });
  expect(sc.get("dotSessions", s0.id)).toMatchObject({ status: "ended" });
  expect(sc.get("dots", dotId)).toMatchObject({ currentSessionId: s1.id, status: "idle", compacting: false });
  const threads = fake.dotThreads();
  expect(threads).toHaveLength(2);
  const thread1 = threads[1]!;
  expect(thread1.id).not.toBe(thread0.id);
  expect(s1.nativeThreadId).toBe(thread1.id);
  const seed = parseEnvelope(textOf(messagesOf(m, s1.id)[0]!), s0.nonce).items;
  expect(seed.map((i) => i.kind)).toEqual(["compaction", "compaction_summary", "earlier_user_message", "earlier_user_message", "platform_notice", "user_profile", "memory_index", "status_board"]);
  expectSkillContext(seed, s1);
  expect(seed[0]).toMatchObject({ source: "platform", body: HANDOVER_SEED_INTRO });
  expect(seed[1]).toMatchObject({ source: "dot", attrs: { compaction: comp.id }, body: SUMMARY });
  expect(seed.filter((i) => i.kind === "earlier_user_message").map((i) => i.body)).toEqual(TOPICS.slice(0, 2));
  expect(seed.some((i) => i.body === NO_SUMMARY_TEXT)).toBe(false);
  const first = parseEnvelope(thread1.turns[0]!.input, s0.nonce).items;
  expect(first.at(-1)).toMatchObject({ kind: "user_message", attrs: { delivery: d3 } });
  expect(first.some((i) => i.kind === "compaction_summary" && i.body === SUMMARY)).toBe(true);
  expect(fake.errors).toEqual([]);
});
