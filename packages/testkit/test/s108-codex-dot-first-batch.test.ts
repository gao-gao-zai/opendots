// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 108（m5-spec 12.4，A 块）：建一个 Codex 大脑的 Dot，第一批开线程：开头内容在第一项；`/dot-mcp` 的 `tools/list`
// 等于冻结的工具集；工具调用经 MCP 提交命令，命令编号带会话，决策函数认出是这个 Dot。
// 对应 m5-spec 2.2（brainGeneration、nativeThreadId 先 pending 再落库）、2.5（/dot-mcp、凭据、命令编号）、2.7（开头内容）、
// 2.8（一批合成一条、delivery=<投递编号>）、2.13（进程归 Dot、目录）、第 3.2～3.5 节（thread/start 的整套参数、自检）。
// 假的只有 codex app-server（FakeCodexAppServer）；驱动、运行时、/dot-mcp、核心都是真的。
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { EXTERNAL_SEED_NOTE } from "../../server/src/dot/prompt.ts";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { expectSkillContext } from "./m5-dot-context-assertions.ts";
import { acceptedCommands, codexDotScenario, messagesOf, sessionOf, tell, textOf, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

test("108 Codex 大脑的 Dot：第一批开线程，开头内容在第一项；tools/list 等于冻结的工具集；工具经 MCP 提交命令，认出是这个 Dot", async () => {
  m = await codexDotScenario();
  const { sc, fake, dotId } = m;
  // 建好就有会话（dot.session.rotate），但还没有进程：第一批才开线程（m5-spec 2.13）。
  expect(fake.processes).toHaveLength(0);
  const before = sessionOf(m);
  expect(before).toMatchObject({ brain: { kind: "codex", runtimeId: "rt:codex" }, nativeThreadId: null, brainGeneration: 0, seedCount: 0 });

  // Dot 在第一轮里经 MCP 调 ask_user 问你一句，拿到结果后再回一句。
  let toolOut: { text: string; isError: boolean } | null = null;
  fake.script = async (t) => {
    toolOut = await t.callTool("ask_user", { question: "先做前端还是后端？", options: ["前端", "后端"] });
    t.usage(21_000);
    t.say("问过用户了，等回答。");
    t.usage(21_400);
    t.end();
  };
  const deliveryId = await tell(m, "帮我看看先做哪个模块");
  const session = sessionOf(m);
  expect(session.id).toBe(before.id);

  // ---- 进程：经进程管理器起，归这个 Dot（owner_kind=dot），禁用 plugins 和 apps，私有的 work/、tmp/ ----
  expect(fake.processes).toHaveLength(1);
  const proc = fake.processes[0]!;
  const dotDir = join(sc.dataDir, "dots", dotId, "codex");
  const appServerArgs = process.platform === "win32"
    ? ["app-server", "-c", 'windows.sandbox="mxc"', "--disable", "plugins", "--disable", "apps"]
    : ["app-server", "--disable", "plugins", "--disable", "apps"];
  expect(proc.spec).toMatchObject({ owner: { kind: "dot", id: dotId }, agentId: null, args: appServerArgs, cwd: join(dotDir, "work") });
  expect(proc.spec.env.TMPDIR).toBe(join(dotDir, "tmp"));
  const registered = sc.one("processes", { ownerKind: "dot", ownerId: dotId });
  expect(registered).toMatchObject({ agentId: null, pid: proc.child.pid, status: "running" });

  // ---- 打开的先后：initialize → config/read → thread/start → 自检（mcpServerStatus/list）→ account/read → 第一轮 ----
  expect(proc.requests.map((r) => r.method)).toEqual(["initialize", "config/read", "thread/start", "mcpServerStatus/list", "account/read", "turn/start"]);
  expect(proc.notifications).toEqual(["initialized"]);

  // ---- thread/start 的整套参数（第 3.2、3.3、3.5 节） ----
  const threads = fake.dotThreads();
  expect(threads).toHaveLength(1);
  const thread = threads[0]!;
  expect(thread.startParams).toMatchObject({
    ephemeral: false,
    cwd: join(dotDir, "work"),
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    developerInstructions: session.systemPrompt,
  });
  const cfg = thread.startParams.config as Record<string, unknown> & { mcp_servers: Record<string, Record<string, unknown>> };
  expect(cfg.default_permissions).toBe("opendots_dot");
  expect(cfg.model_catalog_json).toBe(join(sc.dataDir, "dots", "codex-catalog", "0.169.0.json"));
  // 下发的自动压缩阈值 = floor(258400 × 0.9)。
  expect(cfg.model_auto_compact_token_limit).toBe(232_560);
  // 你在 Codex 里配的 MCP 服务逐个关掉；OpenDots 的服务挂 /dot-mcp，带这次签的凭据。
  expect(cfg.mcp_servers.github).toEqual({ enabled: false });
  const dotMcp = cfg.mcp_servers.opendots_dot!;
  expect(dotMcp.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/dot-mcp$/);
  expect((dotMcp.http_headers as Record<string, string>).Authorization).toMatch(/^Bearer [0-9a-f]{64}$/);

  // ---- 会话：大脑代数加一（先落库再签凭据），新线程先记 pending，开好后记下线程编号 ----
  expect(session).toMatchObject({ nativeThreadId: thread.id, nativeThreadPending: false, brainGeneration: 1 });
  // 第一次真实读数之后记下开头的开销（baseOverheadTokens，m5-spec 2.11），也是一条 dot.session.bind。
  expect(acceptedCommands(sc, "dot.session.bind")).toEqual([`cmd:dotbind:${session.id}:1:gen`, `cmd:dotbind:${session.id}:1:thread`, `cmd:dotbind:${session.id}:overhead`]);
  const binds = sc.events("dot_session.updated").map((e) => e.payload as { nativeThreadPending: boolean; brainGeneration: number; nativeThreadId: string | null });
  expect(binds.some((s) => s.brainGeneration === 1 && s.nativeThreadPending && s.nativeThreadId === null)).toBe(true);

  // ---- 第一批：一条输入，开头内容（说明、用户档案、记忆索引、完整状态板）在最前面，后面是带投递编号的投递 ----
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(1);
  const env = parseEnvelope(inputs[0]!, session.nonce);
  expect(env.batchAt).not.toBeNull();
  expect(env.items.map((i) => i.kind)).toEqual(["platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "user_message"]);
  expectSkillContext(env.items, session);
  expect(env.items[0]).toMatchObject({ source: "platform", body: EXTERNAL_SEED_NOTE });
  expect(env.items.find((item) => item.kind === "memory_index")!.attrs).toEqual({ from_dot: dotId });
  expect(env.items.find((item) => item.kind === "status_board")!.body).toContain("# 状态板");
  expect(env.items.at(-1)).toMatchObject({ source: "user", attrs: { delivery: deliveryId }, body: "帮我看看先做哪个模块" });

  // 送达：Codex 的 userMessage（item/completed）认出是这一批 → 第 0 条消息原样记下，带状态板基线；投递只送达一次。
  const msgs = messagesOf(m, session.id);
  expect(msgs.map((x) => x.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  expect(textOf(msgs[0]!)).toBe(inputs[0]);
  expect(msgs[0]!.board).not.toBeNull();
  expect(sc.get("deliveries", deliveryId)).toMatchObject({ status: "delivered", sessionId: session.id });
  const deliveredEvents = sc.events("delivery.updated").filter((e) => (e.payload as { id: string; status: string }).id === deliveryId && (e.payload as { status: string }).status === "delivered");
  expect(deliveredEvents).toHaveLength(1);

  // ---- /dot-mcp 的 tools/list：Codex 看到的就是会话冻结的工具集（名字、说明、参数的 JSON Schema 原样，顺序也一样） ----
  expect(proc.toolsList).toEqual(session.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })));
  expect(session.tools.map((t) => t.name)).toContain("ask_user");

  // ---- 工具调用：经 MCP 提交命令 dot.ask_user，命令编号带会话（cmd:dot:<会话>:mcp:<代数>:<MCP 会话序号>:<请求编号哈希>） ----
  const asked = acceptedCommands(sc, "dot.ask_user");
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatch(new RegExp(`^cmd:dot:${session.id}:mcp:1:0:[0-9a-f]{16}$`));
  // 决策函数从命令编号认出调用方是这个 Dot：提问挂在它名下，事件带同一个命令编号。
  const req = sc.one("requests", { kind: "dot_question" });
  expect(req.dotId).toBe(dotId);
  const evCmd = sc.app.db.raw.prepare("SELECT command_id FROM events WHERE event_type = 'request.updated' AND payload_json LIKE ?").all(`%${req.id}%`) as { command_id: string }[];
  expect(evCmd[0]?.command_id).toBe(asked[0]);
  // 工具照常返回（不是错误），Codex 拿到的结果和记下的 toolResult 一样；assistant 消息里是这次工具调用。
  expect(toolOut).not.toBeNull();
  expect(toolOut!.isError).toBe(false);
  const call = (msgs[1]!.message as { content: { type: string; name?: string; arguments?: unknown }[] }).content.find((c) => c.type === "toolCall");
  expect(call).toMatchObject({ name: "ask_user", arguments: { question: "先做前端还是后端？", options: ["前端", "后端"] } });
  expect(msgs[2]!.message).toMatchObject({ role: "toolResult", toolName: "ask_user", isError: false });
  expect(textOf(msgs[2]!)).toBe(toolOut!.text);
  expect((msgs[3]!.message as { content: unknown }).content).toEqual([{ type: "text", text: "问过用户了，等回答。" }]);

  // 这一轮记一条 DotTurn，用量是真实读数；Dot 回到 idle。
  const turns = sc.find("dotTurns", { sessionId: session.id });
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ purpose: "batch", toolCalls: 1, modelRequests: 2, errorKind: null, costSource: "unmetered" });
  expect(sessionOf(m).usage).toMatchObject({ tokens: 21_600, quality: "exact" });
  expect(sc.get("dots", dotId).status).toBe("idle");
  expect(fake.errors).toEqual([]);
});
