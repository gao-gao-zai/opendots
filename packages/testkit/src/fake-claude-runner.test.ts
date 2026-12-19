// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Claude runner：真的 adapter-claude 接它，子进程经进程管理器真的起、真的退出。
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLAUDE_DOT_PRESERVE_INSTRUCTIONS,
  ClaudeDotOpenError,
  ClaudeDotSummaryError,
  ClaudeOpenError,
  InvalidResponseError,
  RequestNotLiveError,
  RESEED_FALLBACK_TEXT,
  type ClaudeDotLaunch,
} from "@opendots/adapter-claude";
import {
  AgentRuntime,
  type AgentEvent,
  type AgentSession,
  type DotBrainEvent,
  type DotBrainOpenInput,
  type DotBrainSession,
  type ManagedChild,
  type OpenSessionInput,
  type OutputDelta,
  type ProcessManager,
} from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_CLAUDE_RUNNER_ENTRY, FAKE_CLAUDE_SDK_ENTRY, FakeClaudeRunner, type FakeClaudeSession } from "./fake-claude-runner.ts";
import { FakeMcpServer } from "./fake-mcp.ts";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-fake-claude-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 一个最小的真进程管理器：真的起子进程，terminate 杀掉并等它退出。 */
function realProcesses(): ProcessManager & { kids: Map<string, { child: ChildProcess; exited: ManagedChild["exited"] }> } {
  const kids = new Map<string, { child: ChildProcess; exited: ManagedChild["exited"] }>();
  let n = 0;
  return {
    kids,
    spawn(spec) {
      const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: "pipe" });
      // 和真进程管理器一致：退出由 exited 上报，关闭后的 stdin 写入可能报 EPIPE。
      child.stdin?.on("error", () => {});
      const processId = `prc_${++n}`;
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => child.on("exit", (code, signal) => r({ code, signal })));
      kids.set(processId, { child, exited });
      return Promise.resolve({
        processId,
        pid: child.pid ?? 0,
        write: (d) => void child.stdin?.write(d),
        closeStdin: () => void child.stdin?.end(),
        onStdout: (l) => void child.stdout?.on("data", (b: Buffer) => l(b.toString("utf8"))),
        onStderr: (l) => void child.stderr?.on("data", (b: Buffer) => l(b.toString("utf8"))),
        exited,
      });
    },
    async terminate(processId) {
      const k = kids.get(processId);
      if (!k) return;
      k.child.kill("SIGKILL");
      await k.exited;
    },
  };
}

function runtime(auth: "api_key" | "subscription" = "api_key"): AgentRuntime {
  return AgentRuntime.parse({
    id: "rt:claude",
    kind: "claude",
    name: "claude",
    source: "builtin",
    enabled: true,
    accountId: "acc:claude",
    claude: { auth, configDir: auth === "subscription" ? path.join(dir, "cfg") : null, executable: null },
    status: { state: "unknown" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  });
}

function input(over: Partial<OpenSessionInput> = {}): OpenSessionInput {
  return {
    agentId: "agt_1",
    generation: 1,
    cwd: dir,
    model: "sonnet",
    reasoningEffort: null,
    preset: "ask",
    network: false,
    env: { PATH: "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" },
    denyRead: [],
    tmpDir: null,
    developerInstructions: "DEV",
    mcpServers: [],
    resume: null,
    sessionId: "aaaaaaaa-1111-4111-8111-000000000001",
    runtimeId: "rt:claude",
    stateDir: path.join(dir, "agents", "abc"),
    modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
    ...over,
  };
}

/** 收事件；等某个事件到达（不轮询、不睡）。 */
function watch(s: AgentSession) {
  const events: AgentEvent[] = [];
  const output: OutputDelta[] = [];
  const waiters: { pred: (e: AgentEvent) => boolean; resolve: (e: AgentEvent) => void }[] = [];
  s.onEvent((e) => {
    events.push(e);
    for (const w of Array.from(waiters)) {
      if (!w.pred(e)) continue;
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(e);
    }
  });
  s.onOutput((d) => output.push(d));
  const exit = new Promise<{ code: number | null; signal: string | null }>((r) => s.onExit(r));
  return {
    events,
    output,
    exit,
    until(pred: (e: AgentEvent) => boolean): Promise<AgentEvent> {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
  };
}

const terminal = (e: AgentEvent) => e.type === "turn.terminal";

describe("FakeClaudeRunner", () => {
  it("检测走真的 probeClaudeRuntime，不起会话进程", async () => {
    const fake = new FakeClaudeRunner();
    const pm = realProcesses();
    const d = fake.factory()(pm, runtime());
    const p = await d.probe();
    expect(p).toMatchObject({ version: "2.1.326 (SDK 0.3.326)", loggedIn: true, models: ["default", "sonnet"], versionMessage: null });
    const sub = await fake.probeClaudeRuntime({ processes: pm, runtime: runtime("subscription") });
    expect(sub.state).toBe("ready");
    expect(fake.probes).toEqual([
      { configDir: null, auth: "api_key", env: expect.any(Object) as unknown },
      { configDir: path.join(dir, "cfg"), auth: "subscription", env: expect.any(Object) as unknown },
    ]);
    expect(pm.kids.size).toBe(0);

    const bad = new FakeClaudeRunner({ probe: () => ({ authenticated: false, message: "没有登录" }) });
    expect((await bad.probeClaudeRuntime({ processes: pm, runtime: runtime("subscription") })).state).toBe("needs_auth");
  });

  it("一轮：脚本发回复和用量；真进程经进程管理器起，terminate 结束", async () => {
    const fake = new FakeClaudeRunner({
      script: (s, t) => {
        s.message(`回：${t.text}`);
        s.command("ls", "completed", "a\n");
        s.usage({ costUsd: 0.5 });
        s.endTurn();
      },
    });
    const pm = realProcesses();
    const session = await fake.factory()(pm, runtime()).openSession(input());
    const w = watch(session);
    const fs1 = await fake.waitSession("agt_1");
    expect(fake.spawns[0]?.args).toEqual([FAKE_CLAUDE_RUNNER_ENTRY, "--sdk", FAKE_CLAUDE_SDK_ENTRY]);
    expect(fs1.params).toMatchObject({ auth: "api_key", modelApi: { token: "tok-proxy" }, stateDir: path.join(dir, "agents", "abc"), configDir: path.join(dir, "agents", "abc", "claude") });
    expect(session.nativeThreadId).toBe("aaaaaaaa-1111-4111-8111-000000000001");

    await session.startTurn({ turnId: "trn_1", text: "你好" });
    const end = await w.until(terminal);
    await fake.idle();
    expect(end).toMatchObject({ type: "turn.terminal", turnId: "trn_1", status: "completed", failure: null });
    const items = w.events.flatMap((e) => (e.type === "item.updated" && e.item.status === "completed" ? [e.item] : []));
    expect(items.map((i) => [i.type, i.text ?? i.command])).toEqual([
      ["user_message", "你好"],
      ["assistant_message", "回：你好"],
      ["command", "ls"],
    ]);
    expect(items[1]?.id).toBe("itm:claude:agt_1:msg_1:0");
    expect(w.output).toEqual([{ itemId: "itm:claude:agt_1:msg_1:0", kind: "assistant_text", chunk: "回：你好" }]);
    expect(w.events.find((e) => e.type === "usage.updated")).toMatchObject({ costUsd: 0.5 });
    expect(await session.steer({ turnId: "trn_1", text: "晚了" })).toBe("no_active_turn");

    await session.close();
    const [id] = [...pm.kids.keys()];
    await pm.terminate(id!, "stop");
    expect(await w.exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(fake.errors).toEqual([]);
  });

  it("审批、提问、插话、中断、压缩；runner 意外退出 → 退出码 1", async () => {
    const fake = new FakeClaudeRunner();
    const session = await fake.factory()(realProcesses(), runtime()).openSession(input());
    const w = watch(session);
    const s: FakeClaudeSession = await fake.waitSession("agt_1");

    await session.startTurn({ turnId: "trn_1", text: "干活" });
    const ap = s.approval({ title: "运行 rm", allowSession: true });
    await w.until((e) => e.type === "request.updated" && e.request.status === "pending");
    await expect(session.respond({ requestId: ap.id, response: { kind: "decision", optionId: "nope" } })).rejects.toBeInstanceOf(InvalidResponseError);
    await session.respond({ requestId: ap.id, response: { kind: "decision", optionId: "allow_session" } });
    expect(await ap.answered).toEqual({ kind: "decision", optionId: "allow_session" });
    await expect(session.respond({ requestId: ap.id, response: { kind: "decision", optionId: "allow" } })).rejects.toBeInstanceOf(RequestNotLiveError);

    const q = s.question([
      { question: "用哪个库？", options: ["a", "b"] },
      { question: "要哪些？", multiSelect: true, options: ["x", "y"] },
    ]);
    await w.until((e) => e.type === "request.updated" && e.request.id === q.id);
    await session.respond({ requestId: q.id, response: { kind: "answer", text: "", answers: { q0: "b", q1: "x\ny" } } });
    expect(await q.answers).toEqual({ "用哪个库？": "b", "要哪些？": "x, y" });

    expect(await session.steer({ turnId: "trn_1", text: "顺便" })).toBe("steered");
    expect(s.steers.map((x) => x.text)).toEqual(["顺便"]);
    await session.compact?.();
    expect(s.compactions).toEqual([null]);
    await session.interrupt({ turnId: "trn_1" });
    expect(await w.until(terminal)).toMatchObject({ status: "interrupted" });

    s.crash();
    expect(await w.exit).toEqual({ code: 1, signal: null });
    expect(w.events.at(-1)).toMatchObject({ type: "session.updated", status: "exited" });
  });

  it("CLI 起不来：开会话失败，假 runner 的标准输入关掉后进程退出码 0", async () => {
    const fake = new FakeClaudeRunner({ openError: () => "claude 退出了" });
    const pm = realProcesses();
    const err = await fake
      .factory()(pm, runtime())
      .openSession(input())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeOpenError);
    expect((err as Error).message).toContain("claude 退出了");
    const [k] = [...pm.kids.values()];
    expect(await k!.exited).toEqual({ code: 0, signal: null });
  });
});

// ---------- 协议 v2：Dot 模式（m5-spec 4、12.1） ----------

const DOT_TOOLS = ["mcp__opendots_dot__board_read", "mcp__opendots_dot__post_message"];

function dotInput(mcpUrl: string, over: Partial<DotBrainOpenInput> = {}): DotBrainOpenInput {
  const base = path.join(dir, "dots", "dot_1", "claude");
  fs.mkdirSync(path.join(base, "work"), { recursive: true });
  fs.mkdirSync(path.join(base, "tmp"), { recursive: true });
  return {
    dotId: "dot_1",
    sessionId: "ds_1",
    nativeThreadId: null,
    systemPrompt: "你是 Dot。",
    tools: [
      { name: "board_read", description: "读状态板", parameters: {} },
      { name: "post_message", description: "发消息", parameters: {} },
    ],
    mcp: { url: mcpUrl, token: "tok-dot" },
    model: null,
    effort: "high",
    contextWindow: null,
    dirs: { cwd: path.join(base, "work"), stateDir: base, tmpDir: path.join(base, "tmp") },
    auth: {},
    denyRead: [],
    ...over,
  };
}

function dotLaunch(over: Partial<ClaudeDotLaunch> = {}, released?: { n: number }): () => Promise<ClaudeDotLaunch> {
  return () =>
    Promise.resolve({
      runtimeId: "rt:claude",
      generation: 1,
      auth: "api_key",
      configDir: path.join(dir, "dots", "dot_1", "claude", "config"),
      executable: null,
      env: { PATH: "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" },
      modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
      costSource: "proxy_estimate",
      nativeThreadPending: false,
      defaultModel: null,
      cacheTtl: "1h",
      reseedMaxChars: 40,
      mcpTimeoutMs: 120_000,
      release: () => {
        if (released) released.n++;
      },
      ...over,
    });
}

/** 收大脑会话的事件；等第 n 个满足条件的事件（不轮询、不睡）。 */
function watchDot(s: DotBrainSession) {
  const events: DotBrainEvent[] = [];
  const waiters: { pred: (e: DotBrainEvent) => boolean; n: number; resolve: (e: DotBrainEvent) => void }[] = [];
  s.onEvent((e) => {
    events.push(e);
    for (const w of Array.from(waiters)) {
      if (events.filter(w.pred).length < w.n) continue;
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(e);
    }
  });
  return {
    events,
    kinds: () => events.map((e) => (e.type === "item" ? `item:${e.item.kind}` : e.type)),
    until(pred: (e: DotBrainEvent) => boolean, n = 1): Promise<DotBrainEvent> {
      const hits = events.filter(pred);
      if (hits.length >= n) return Promise.resolve(hits[n - 1]!);
      return new Promise((resolve) => waiters.push({ pred, n, resolve }));
    },
  };
}

const MCP_TOOLS = [
  { name: "board_read", description: "读状态板", reply: "板上没事" },
  { name: "post_message", description: "发消息", reply: "发了" },
];

describe("FakeClaudeRunner 的 Dot 模式（协议 v2）", () => {
  let mcp: FakeMcpServer;
  beforeEach(async () => {
    mcp = await FakeMcpServer.start({ token: "tok-dot", tools: MCP_TOOLS });
  });
  afterEach(async () => {
    await mcp.stop();
  });

  it("开会话：工具清单从真的 MCP 服务列出来、核对通过；一轮里调工具，插话等工具结束才送达；每条消息带 client_composed", async () => {
    let gate!: () => void;
    const toolGate = new Promise<void>((r) => (gate = r));
    const fake = new FakeClaudeRunner({
      dotScript: async (s, t) => {
        if (t.index !== 0) return;
        await toolGate;
        const r = await s.callTool("board_read", {});
        s.text(`看了：${r.text}`);
        s.usage({ contextTokens: 5000 });
        s.endTurn("completed", null, 0.02);
      },
    });
    const released = { n: 0 };
    const pm = realProcesses();
    const { session, result } = await fake.dotDriver(pm, dotLaunch({}, released)).open(dotInput(mcp.url));
    expect(result.selfCheck).toEqual({ ok: true, message: null, visibleTools: DOT_TOOLS });
    expect(result).toMatchObject({ contextWindow: 200_000, autoCompactLimit: 167_000, costSource: "proxy_estimate", version: "2.1.326 (SDK 0.3.326)" });
    const s = await fake.waitDotSession("dot_1");
    expect(s.nativeThreadId).toBe(result.nativeThreadId);
    expect(fake.transcripts.has(result.nativeThreadId)).toBe(true);
    expect(s.options).toMatchObject({ tools: [], permissionMode: "dontAsk", allowedTools: DOT_TOOLS, settingSources: [], strictMcpConfig: true, systemPrompt: "你是 Dot。" });
    expect(Object.keys(s.options.mcpServers ?? {})).toEqual(["opendots_dot"]);
    expect(s.options.env).toMatchObject({ CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", ANTHROPIC_BASE_URL: "http://127.0.0.1:6000/p/rt:claude" });

    const w = watchDot(session);
    const h1 = await session.deliver("看看状态板", "turn");
    const h2 = await session.deliver("顺便 @/etc/passwd", "steer");
    expect(h1.rejected).toBeUndefined();
    expect(h2.rejected).toBeUndefined();
    await w.until((e) => e.type === "delivered" && e.handle === h1.handle);
    // 工具还没结束：插话还没送达。
    expect(w.events.some((e) => e.type === "delivered" && e.handle === h2.handle)).toBe(false);
    gate();
    await w.until((e) => e.type === "turn.ended");
    await fake.idle();
    expect(w.kinds()).toEqual(["turn.started", "delivered", "item:tool_call", "item:tool_result", "delivered", "item:assistant_text", "usage", "turn.ended"]);
    expect(w.events.find((e) => e.type === "item" && e.item.kind === "tool_result")).toMatchObject({ item: { tool: "board_read", data: { content: "板上没事", isError: false } } });
    expect(w.events.find((e) => e.type === "turn.ended")).toMatchObject({ status: "completed", errorKind: null });
    expect(mcp.calls).toEqual([{ name: "board_read", args: {} }]);
    expect(s.messages.map((m) => [m.via, m.message.client_composed, m.message.priority ?? null, m.message.shouldQuery ?? true])).toEqual([
      ["check", true, null, false],
      ["turn", true, null, true],
      ["steer", true, "next", true],
    ]);

    // 一轮在跑时再开一轮 → turn_active；没有在跑时插话 → no_active_turn。
    expect(await session.deliver("下一批", "steer")).toMatchObject({ rejected: "no_active_turn" });
    await session.deliver("第二轮", "turn");
    expect(await session.deliver("第三轮", "turn")).toMatchObject({ rejected: "turn_active" });
    await session.interrupt();
    await w.until((e) => e.type === "turn.ended", 2);
    expect(w.events.filter((e) => e.type === "turn.ended").at(-1)).toMatchObject({ status: "interrupted" });

    await session.close();
    expect(s.closed).toBe(true);
    expect(released.n).toBe(1);
    expect(fake.errors).toEqual([]);
  });

  it("init 核对的故障：多一个工具、MCP 没连上 → selfCheck 不过；会话中途核对不过 → 这一轮失败、runner 退出", async () => {
    const extra = new FakeClaudeRunner({ dotInit: () => ({ extraTools: ["Bash"] }) });
    const r1 = await extra.dotDriver(realProcesses(), dotLaunch()).open(dotInput(mcp.url));
    expect(r1.result.selfCheck.ok).toBe(false);
    expect(r1.result.selfCheck.message).toContain("Bash");
    expect(r1.result.selfCheck.visibleTools).toEqual([...DOT_TOOLS, "Bash"]);
    expect(extra.dotSessions).toEqual([]);

    const down = new FakeClaudeRunner();
    const r2 = await down.dotDriver(realProcesses(), dotLaunch()).open(dotInput("http://127.0.0.1:9/dot-mcp"));
    expect(r2.result.selfCheck.ok).toBe(false);
    expect(r2.result.selfCheck.message).toContain("MCP");

    // MCP 服务多列了一个不在会话工具集里的工具：照真的 CLI，init 里就有它。
    mcp.tool({ name: "agent_kill", description: "不在会话工具集里" });
    const r3 = await new FakeClaudeRunner().dotDriver(realProcesses(), dotLaunch()).open(dotInput(mcp.url));
    expect(r3.result.selfCheck.ok).toBe(false);
    expect(r3.result.selfCheck.visibleTools).toContain("mcp__opendots_dot__agent_kill");
    mcp.remove("agent_kill");

    const fake = new FakeClaudeRunner();
    const { session } = await fake.dotDriver(realProcesses(), dotLaunch()).open(dotInput(mcp.url));
    const s = await fake.waitDotSession("dot_1");
    const w = watchDot(session);
    await session.deliver("干活", "turn");
    expect(await s.recheck({ extraTools: ["WebFetch"] })).toMatchObject({ code: "dot_tools_not_locked" });
    const ex = await w.until((e) => e.type === "exited");
    expect(ex).toMatchObject({ code: 1 });
    expect((ex as { reason: string }).reason).toMatch(/^dot_tools_not_locked：.*WebFetch/);
    expect(w.events.find((e) => e.type === "turn.ended")).toMatchObject({ status: "failed", errorKind: "other" });
  });

  it("恢复：会话记录在 → 恢复；不在（没开过、loseTranscript）→ resume_failed；协议版本 1 的 runner → 提示重新安装", async () => {
    const fake = new FakeClaudeRunner();
    const pm = realProcesses();
    const driver = fake.dotDriver(pm, dotLaunch());
    const gone = await driver.open(dotInput(mcp.url, { nativeThreadId: "never-opened" })).catch((e: unknown) => e);
    expect(gone).toBeInstanceOf(ClaudeDotOpenError);
    expect((gone as ClaudeDotOpenError).brainError).toBe("resume_failed");

    const first = await driver.open(dotInput(mcp.url));
    const id = first.result.nativeThreadId;
    await first.session.close();
    const again = await driver.open(dotInput(mcp.url, { nativeThreadId: id }));
    expect(again.result.nativeThreadId).toBe(id);
    expect((await fake.waitDotSession("dot_1", 2)).resumed).toBe(true);
    await again.session.close();
    fake.loseTranscript(id);
    const lost = await driver.open(dotInput(mcp.url, { nativeThreadId: id })).catch((e: unknown) => e);
    expect((lost as ClaudeDotOpenError).brainError).toBe("resume_failed");

    // 会话编号落库前崩溃（nativeThreadPending）：恢复不到就用同一个编号开新会话。
    const pending = await new FakeClaudeRunner().dotDriver(pm, dotLaunch({ nativeThreadPending: true })).open(dotInput(mcp.url, { nativeThreadId: "pend-1" }));
    expect(pending.result.nativeThreadId).toBe("pend-1");
    await pending.session.close();

    const v1 = new FakeClaudeRunner({ initialize: { protocolVersion: 1, features: undefined } });
    const old = await v1.dotDriver(pm, dotLaunch()).open(dotInput(mcp.url)).catch((e: unknown) => e);
    expect(old).toBeInstanceOf(ClaudeDotOpenError);
    expect((old as ClaudeDotOpenError).brainError).toBe("config_rejected");
    expect((old as Error).message).toContain("重新安装");
    expect(v1.dotSessions).toEqual([]);
  });

  it("压缩：带补回内容的主动压缩（超长 → 钩子回短句、结束前追加全文）；CLI 自己压缩 → 问核心补什么；oneshot.run 和它的锁定", async () => {
    const fake = new FakeClaudeRunner();
    const { session } = await fake.dotDriver(realProcesses(), dotLaunch()).open(dotInput(mcp.url));
    const s = await fake.waitDotSession("dot_1");
    const w = watchDot(session);

    const long = "板".repeat(100);
    await session.compact("保留在办的事", long);
    await w.until((e) => e.type === "turn.ended");
    await fake.idle();
    expect(s.compactions).toEqual([{ instructions: "保留在办的事", reseed: long }]);
    expect(s.reseeds).toEqual([{ trigger: "manual", text: RESEED_FALLBACK_TEXT }]);
    expect(s.appends.map((a) => a.text)).toEqual([long]);
    const cm = s.messages.find((m) => m.via === "compact")!.message;
    expect(cm.message.content).toBe("/compact 保留在办的事");
    expect(cm.client_composed).toBeUndefined();
    expect(s.messages.find((m) => m.via === "append")!.message).toMatchObject({ client_composed: true, shouldQuery: false });
    // 驱动在这次压缩最早的成功迹象上推一条压缩条目（m5-spec 2.9 的标记消息，B 块第二阶段），排在读数之前。
    expect(w.kinds()).toEqual(["turn.started", "item:compaction", "usage", "compaction", "turn.ended"]);
    expect(w.events.find((e) => e.type === "compaction")).toMatchObject({ by: "opendots", ok: true, postTokensEstimate: 3000 });
    expect(w.events.find((e) => e.type === "usage")).toMatchObject({ quality: "estimate", contextTokens: 3000 });

    await session.deliver("干活", "turn");
    const auto = s.autoCompact();
    const req = await w.until((e) => e.type === "reseed.requested");
    expect(req).toMatchObject({ trigger: "auto" });
    await session.respondReseed((req as { requestId: string }).requestId, "短的补回");
    expect(await auto).toBe("短的补回");
    expect(s.preCompacts).toEqual([CLAUDE_DOT_PRESERVE_INSTRUCTIONS]);
    expect(await w.until((e) => e.type === "compaction", 2)).toMatchObject({ by: "brain", ok: true });
    s.endTurn();

    const text = await session.summarize({ systemPrompt: "你写摘要。", prompt: "写一份摘要", model: null, effort: null });
    expect(text).toBe("（假摘要）在办的事和下一步。");
    const one = fake.oneshots[0]!;
    expect(one.options).toMatchObject({ tools: [], allowedTools: [], permissionMode: "dontAsk", persistSession: false, maxTurns: 1 });
    expect(one.options.mcpServers).toBeUndefined();
    expect(one.messages.map((m) => [m.client_composed, m.shouldQuery ?? true])).toEqual([
      [true, false],
      [true, true],
    ]);

    fake.options.oneshot = () => ({ extraTools: ["Bash"] });
    const locked = await session.summarize({ systemPrompt: "你写摘要。", prompt: "写一份摘要", model: null, effort: null }).catch((e: unknown) => e);
    expect(locked).toBeInstanceOf(ClaudeDotSummaryError);
    expect(fake.oneshots[1]!.messages).toHaveLength(1);
    fake.options.oneshot = () => ({ failure: { kind: "budget", message: "到 Dot 的花费上限了" } });
    const cap = await session.summarize({ systemPrompt: "你写摘要。", prompt: "写一份摘要", model: null, effort: null }).catch((e: unknown) => e);
    expect((cap as ClaudeDotSummaryError).errorKind).toBe("budget");

    await session.close();
    expect(fake.errors).toEqual([]);
  });
});
