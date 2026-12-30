// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的运行时（m5-spec 第 2 节）：假驱动（testing/fake-brain.ts）+ core 真正的决策函数（testing/core-host.ts）。
// 不起进程、不调模型、不联网。
import { dotToolCommandSessionId, ids, type Delivery, type DotBrainDetachedSummaryInput, type DotBrainSummarizeInput, type DotMessage, type DotSession } from "@opendots/contracts";
import { afterEach, describe, expect, test } from "vitest";
import { rpcIdHash } from "../../mcp/dot-server.ts";
import { CoreHost, codexReady, createCodexDot } from "../testing/core-host.ts";
import { dispatchDotTool } from "../tool-dispatch.ts";
import { CollectingLogger } from "../testing/faux.ts";
import { CLAUDE_LIKE, CODEX_LIKE, FakeBrainDriver, StepTimers, brainError, type FakeBrainSession } from "../testing/fake-brain.ts";
import { CODEX_BASE_OVERHEAD_TOKENS, estimateSessionTokens } from "./usage.ts";
import { fx } from "../../store/fixtures.ts";
import { DotOutputFeed } from "../output.ts";
import { DOT_PAUSED_TEXT, ExternalDotRuntime, RUNAWAY_TOOL_TEXT, SESSION_ENDED_TEXT, toolLockFailure, type DotMcpBinding, type DotProxyLedger, type ExternalRuntimeDeps } from "./runtime.ts";

interface Env {
  host: CoreHost;
  dotId: string;
  driver: FakeBrainDriver;
  timers: StepTimers;
  logger: CollectingLogger;
  rt: ExternalDotRuntime;
  issued: DotMcpBinding[];
  revoked: string[];
  deps: ExternalRuntimeDeps;
  send(text: string): string;
  settle(): Promise<void>;
  session(): DotSession;
  messages(): DotMessage[];
  delivery(id: string): Delivery;
  restart(): Promise<ExternalDotRuntime>;
}

const envs: Env[] = [];

afterEach(async () => {
  for (const env of envs.splice(0)) {
    expect(env.host.internalErrors).toEqual([]);
    await env.rt.stop();
  }
});

async function setup(opts: { driver?: FakeBrainDriver; deps?: Partial<ExternalRuntimeDeps>; settings?: Record<string, unknown> } = {}): Promise<Env> {
  const host = new CoreHost();
  codexReady(host);
  if (opts.settings) host.run("user", { type: "settings.update", payload: { patch: opts.settings } } as never);
  const dotId = createCodexDot(host);
  const driver = opts.driver ?? new FakeBrainDriver("codex");
  const timers = new StepTimers();
  const logger = new CollectingLogger();
  const issued: DotMcpBinding[] = [];
  const revoked: string[] = [];
  let bytes = 0;
  const deps: ExternalRuntimeDeps = {
    sink: host,
    store: host.store,
    clock: host.clock,
    ids: host.ids,
    randomBytes: (n) => new Uint8Array(n).fill(++bytes),
    driver: (kind) => (kind === driver.kind ? driver : null),
    tools: {
      workspaceRead: async () => "",
      docDiff: async () => ({ text: "", nextOffset: null }),
      readTextFile: async () => "",
    },
    mcp: {
      url: () => "http://127.0.0.1:7999/dot-mcp",
      issue: (b) => {
        issued.push(b);
        return `tok${issued.length}`;
      },
      revoke: (id) => {
        revoked.push(id);
      },
    },
    dirs: async (id, kind) => ({ cwd: `/data/dots/${id}/${kind}/work`, stateDir: `/data/dots/${id}/${kind}`, tmpDir: `/data/dots/${id}/${kind}/tmp` }),
    denyRead: () => ["/data/secrets"],
    dotCommands: (sessionId, since) => host.dotCommands(sessionId, since),
    timers,
    logger,
    retryDelaysMs: [1000, 2000],
    ...opts.deps,
  };
  const env: Env = {
    host,
    dotId,
    driver,
    timers,
    logger,
    rt: new ExternalDotRuntime(dotId, deps),
    issued,
    revoked,
    deps,
    send(text) {
      const out = host.run("user", { type: "dot.message.send", payload: { dotId, text } } as never);
      return (out.result as { deliveryId: string }).deliveryId;
    },
    async settle() {
      // 压缩做到一半时串行队列在等对方的事件：不能死等它，最多等一小会儿。
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 1));
        await Promise.race([env.rt.whenSettled(), new Promise((r) => setTimeout(r, 20))]);
      }
    },
    session() {
      const d = host.store.get("dots", dotId)!;
      return host.store.get("dotSessions", d.currentSessionId!)!;
    },
    messages() {
      return host.store.find("dotMessages", { sessionId: env.session().id }, { orderBy: "ordinal" });
    },
    delivery(id) {
      return host.store.get("deliveries", id)!;
    },
    async restart() {
      await env.rt.stop({ crash: true });
      env.rt = new ExternalDotRuntime(dotId, deps);
      return env.rt;
    },
  };
  // 和 manager 一样：Dot 改了就对齐，有新的 pending 投递就发（manager.ts 的 onEvent）。
  host.subscribe((e) => {
    if (e.body.type === "dot.updated" && e.body.payload.id === dotId) void env.rt.reconcile();
    if (e.body.type === "delivery.updated" && e.body.payload.dotId === dotId && e.body.payload.status === "pending") env.rt.deliver();
  });
  envs.push(env);
  await env.rt.rotate(null);
  await env.settle();
  return env;
}

/** 一轮的开头：对方开始这一轮、确认收到最近一次 deliver。 */
async function startTurn(env: Env, s: FakeBrainSession = env.driver.session): Promise<void> {
  s.emit({ type: "turn.started" });
  s.confirm();
  await env.settle();
}

async function endTurn(env: Env, s: FakeBrainSession = env.driver.session, extra: Partial<{ status: "completed" | "interrupted" | "failed"; errorKind: "usage_limit" | "context" | "other" | "budget" | null; message: string | null; costUsd: number | null }> = {}): Promise<void> {
  s.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null, ...extra });
  await env.settle();
}

test("外部大脑的合并计时到期后仍等固定回调边界，重读两条汇报只发一批", async () => {
  const env = await setup();
  let open!: () => void;
  const boundary = new Promise<void>((resolve) => { open = resolve; });
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  let waits = 0;
  env.deps.sink.pendingCallbacksSettled = () => { waits++; reached(); return boundary; };
  const put = (text: string) => {
    const id = env.host.newId("delivery");
    env.host.state.applyEvent({ type: "delivery.updated", payload: fx.delivery({
      id, dotId: env.dotId, kind: "agent_report", source: "agent", text,
    }) });
    env.rt.deliver();
    return id;
  };
  const a = put("边界前的报告");
  // 手动触发合批计时器；不能靠等待几毫秒碰巧把两条消息放在同一时间片。
  env.timers.fire((ms) => ms === env.host.store.settings().executor.steerMergeWindowMs);
  await waiting;
  expect(env.driver.opens).toHaveLength(0);
  const b = put("边界后的报告");
  open();
  await env.rt.whenSettled();
  expect(env.driver.session.deliveries).toHaveLength(1);
  expect(env.driver.session.last().text).toContain("边界前的报告");
  expect(env.driver.session.last().text).toContain("边界后的报告");
  await startTurn(env);
  expect(env.delivery(a).status).toBe("delivered");
  expect(env.delivery(b).status).toBe("delivered");
  expect(waits).toBe(1);
});

function usage(contextTokens: number, quality: "exact" | "estimate" | "replay" = "exact") {
  return { type: "usage", quality, contextTokens, inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0, window: 200_000, autoCompactLimit: 180_000 } as const;
}

describe("Dot 回答流式预览", () => {
  test("逐段显示在落库之前；完整条目替换预览，正式消息只存一次且含正确序号", async () => {
    const output = new DotOutputFeed({ redactText: (s) => s, secretValues: () => [] });
    const env = await setup({ deps: { output } });
    env.send("你好");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "text.delta", nativeId: "a1", text: "你" });
    await env.settle();
    expect(output.snapshot()).toEqual([expect.objectContaining({ dotId: env.dotId, sessionId: env.session().id, text: "你", status: "streaming" })]);
    expect(env.messages().filter((m) => m.role === "assistant")).toEqual([]);
    s.emit({ type: "text.delta", nativeId: "a1", text: "好" });
    await env.settle();
    expect(output.snapshot()[0]?.text).toBe("你好");
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "你好！", tool: null, data: null } });
    await env.settle();
    expect(output.snapshot()[0]?.text).toBe("你好！");
    const finished: unknown[] = [];
    output.subscribe((f) => { if (f.status === "complete") finished.push(f); });
    s.emit(usage(1000));
    await endTurn(env);
    const messages = env.messages().filter((m) => m.role === "assistant");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message).toMatchObject({ content: [{ type: "text", text: "你好！" }] });
    expect(finished).toEqual([expect.objectContaining({ ordinal: messages[0]?.ordinal, status: "complete" })]);
    expect(output.snapshot()).toEqual([]);
  });

  test("进程退出没有完整条目时保留已生成文字，暂停/退出后不留下生成中的气泡", async () => {
    const output = new DotOutputFeed({ redactText: (s) => s, secretValues: () => [] });
    const env = await setup({ deps: { output } });
    env.send("你好");
    await env.settle();
    await startTurn(env);
    env.driver.session.emit({ type: "text.delta", nativeId: "a1", text: "做到一半" });
    await env.settle();
    env.driver.session.emit({ type: "exited", code: 1, reason: "测试退出" });
    await env.settle();
    expect(output.snapshot()).toEqual([]);
    const messages = env.messages().filter((m) => m.role === "assistant");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ excluded: true, message: { content: [{ type: "text", text: "做到一半" }], stopReason: "aborted" } });
  });

  test.each(["pause", "stop", "crash"])("%s 清理预览；正常关闭保存部分回复，模拟崩溃不写库", async (action) => {
    const output = new DotOutputFeed({ redactText: (s) => s, secretValues: () => [] });
    const env = await setup({ deps: { output } });
    env.send("你好");
    await env.settle();
    await startTurn(env);
    env.driver.session.emit({ type: "text.delta", nativeId: "a1", text: "已收到的部分" });
    await env.settle();
    if (action === "pause") env.host.run("user", { type: "dot.pause", payload: { dotId: env.dotId } } as never);
    else await env.rt.stop({ crash: action === "crash" });
    await env.settle();
    expect(output.snapshot()).toEqual([]);
    const messages = env.messages().filter((m) => m.role === "assistant");
    if (action === "crash") expect(messages).toEqual([]);
    else expect(messages).toEqual([expect.objectContaining({ excluded: true, message: expect.objectContaining({ content: [{ type: "text", text: "已收到的部分" }], stopReason: "aborted" }) })]);
  });
});

describe("开会话（m5-spec 2.2、2.5、2.13）", () => {
  test("有投递才起进程：代数加一落库后签凭据，open 带上目录、MCP 地址和令牌；新线程先 pending 再绑定编号", async () => {
    const env = await setup();
    expect(env.driver.opens).toHaveLength(0);
    env.send("你好");
    await env.settle();
    expect(env.driver.opens).toHaveLength(1);
    const open = env.driver.opens[0]!;
    expect(open).toMatchObject({
      dotId: env.dotId,
      sessionId: env.session().id,
      nativeThreadId: null,
      mcp: { url: "http://127.0.0.1:7999/dot-mcp", token: "tok1" },
      dirs: { cwd: `/data/dots/${env.dotId}/codex/work`, stateDir: `/data/dots/${env.dotId}/codex`, tmpDir: `/data/dots/${env.dotId}/codex/tmp` },
      auth: {},
      denyRead: ["/data/secrets"],
    });
    expect(env.issued).toEqual([{ dotId: env.dotId, sessionId: env.session().id, generation: 1, tools: env.session().tools }]);
    const binds = env.host.accepted("dot.session.bind");
    expect(binds).toEqual([
      expect.objectContaining({ brainGeneration: 1, pending: true }),
      expect.objectContaining({ nativeThreadId: "thr_1", pending: false }),
    ]);
    expect(env.session()).toMatchObject({ brainGeneration: 1, nativeThreadId: "thr_1" });
    // 开完记一条 OpenDots 的估算（2.11），带上对方报的窗口和阈值。
    expect(env.host.accepted("dot.session.usage").at(-1)).toMatchObject({ quality: "estimate", window: 200_000, autoCompactLimit: 180_000 });
  });

  test("第一批带开头内容（平台说明、用户档案、记忆索引、完整状态板），投递条目带 delivery 编号；delivered 之后才落库、投递才算送达", async () => {
    const env = await setup();
    const id = env.send("帮我看看进度");
    await env.settle();
    const d = env.driver.session.last();
    expect(d.mode).toBe("turn");
    const nonce = env.session().nonce;
    for (const kind of ["platform_notice", "user_profile", "memory_index", "status_board"]) expect(d.text).toContain(`kind=${kind}`);
    expect(d.text).toContain(`delivery=${id}`);
    expect(d.text.startsWith(`<<od:${nonce}:batch `)).toBe(true);
    expect(env.delivery(id).status).toBe("pending");
    expect(env.messages()).toHaveLength(0);
    await startTurn(env);
    expect(env.delivery(id).status).toBe("delivered");
    const [m] = env.messages();
    expect(m).toMatchObject({ role: "user", excluded: false });
    expect(env.delivery(id).sessionId).toBe(env.session().id);
    expect(m!.board).not.toBeNull();
  });

  test("自检不过：Dot 进 error，凭据吊销", async () => {
    const driver = new FakeBrainDriver("codex");
    driver.result = { selfCheck: { ok: false, message: "Codex 的自带工具没有关干净：shell", visibleTools: ["shell"] } };
    const env = await setup({ driver });
    env.send("你好");
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "error", errorMessage: "Codex 的自带工具没有关干净：shell" });
    expect(env.revoked).toContain(env.dotId);
  });

  test("open 报 config_rejected：Dot 进 error，不重试", async () => {
    const driver = new FakeBrainDriver("codex");
    driver.openErrors.push(brainError("config_rejected", "Codex 不接受这份配置：model_provider"));
    const env = await setup({ driver });
    env.send("你好");
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "error", errorMessage: "Codex 不接受这份配置：model_provider" });
    expect(env.timers.delays()).not.toContain(1000);
  });

  test("open 报别的错：按 retryDelaysMs 退避重试，maxAttempts 次都失败 Dot 进 error", async () => {
    const driver = new FakeBrainDriver("codex");
    const env = await setup({ driver, settings: { executor: { maxAttempts: 2 } } });
    for (let i = 0; i < 3; i++) driver.openErrors.push(brainError(null, "spawn codex ENOENT"));
    env.send("你好");
    await env.settle();
    expect(env.timers.delays()).toContain(1000);
    env.timers.fire((ms) => ms === 1000);
    await env.settle();
    expect(env.timers.delays()).toContain(2000);
    env.timers.fire((ms) => ms === 2000);
    await env.settle();
    expect(driver.opens).toHaveLength(3);
    expect(env.host.store.get("dots", env.dotId)!.status).toBe("error");
    expect(env.host.store.get("dots", env.dotId)!.errorMessage).toContain("已经重试 2 次");
  });
});

describe("对话记录（m5-spec 2.9）", () => {
  test("一次采样的推理、文字、工具调用合成一条 assistant 消息，用量挂在上面；工具结果单独一条", async () => {
    const env = await setup();
    env.send("查一下");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "reasoning", nativeId: "r1", text: "想一想", tool: null, data: null } });
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "我查一下", tool: null, data: null } });
    s.emit({ type: "item", item: { kind: "tool_call", nativeId: "call_1", text: null, tool: "dot_status", data: { verbose: true } } });
    s.emit(usage(30_000));
    s.emit({ type: "item", item: { kind: "tool_result", nativeId: "call_1", text: null, tool: "dot_status", data: { content: "一切正常", isError: false } } });
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a2", text: "都好", tool: null, data: null } });
    s.emit(usage(31_000));
    await endTurn(env);
    const ms = env.messages().map((m) => ({ role: m.role, excluded: m.excluded, message: m.message as Record<string, unknown> }));
    expect(ms.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(ms[1]!.message).toMatchObject({
      role: "assistant",
      provider: "codex",
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "想一想" },
        { type: "text", text: "我查一下" },
        { type: "toolCall", id: "call_1", name: "dot_status", arguments: { verbose: true } },
      ],
      usage: { input: 100, output: 20, cacheRead: 5 },
    });
    expect(ms[2]!.message).toMatchObject({ role: "toolResult", toolCallId: "call_1", toolName: "dot_status", isError: false, content: [{ type: "text", text: "一切正常" }] });
    expect(ms[3]!.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "都好" }] });
    const turn = env.host.store.find("dotTurns", { sessionId: env.session().id })[0]!;
    expect(turn).toMatchObject({ inputTokens: 200, outputTokens: 40, modelRequests: 2, errorKind: null });
    expect(env.session().usage).toMatchObject({ tokens: 31_000, quality: "exact" });
    expect(env.host.store.get("dots", env.dotId)!.status).toBe("idle");
  });

  test("工具结果不是 {content, isError} 的写成 JSON 文字；以打断结尾的采样标 excluded", async () => {
    const env = await setup();
    env.send("查一下");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "tool_call", nativeId: "c1", text: null, tool: "dot_status", data: {} } });
    s.emit(usage(10_000));
    s.emit({ type: "item", item: { kind: "tool_result", nativeId: "c1", text: null, tool: "dot_status", data: [{ type: "text", text: "x" }] } });
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "说到一半", tool: null, data: null } });
    await endTurn(env, s, { status: "interrupted" });
    const ms = env.messages();
    expect((ms[2]!.message as { content: { text: string }[] }).content[0]!.text).toBe('[{"type":"text","text":"x"}]');
    expect(ms[3]).toMatchObject({ role: "assistant", excluded: true });
    expect(env.host.store.find("dotTurns", { sessionId: env.session().id })[0]!.errorKind).toBe("aborted");
  });

  test("对方自己压缩：记 by=brain 的压缩、标记消息 excluded；补发并进下一次输入，带 reseedFor", async () => {
    const env = await setup();
    env.send("第一件事");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "compaction", nativeId: "cmp1", text: null, tool: null, data: null } });
    s.emit({ type: "compaction", by: "brain", ok: true, preTokens: 150_000, postTokensEstimate: 20_000 });
    await env.settle();
    const c = env.host.store.find("dotCompactions", { dotId: env.dotId })[0]!;
    expect(c).toMatchObject({ status: "completed" });
    expect(env.session().reseedPending).toBe(c.id);
    const marker = env.messages().find((m) => m.role === "system")!;
    expect(marker.excluded).toBe(true);
    expect(env.session().usage?.quality).toBe("estimate");
    // 这一轮还在跑：Codex 插话补发。
    const reseed = s.last();
    expect(reseed.mode).toBe("steer");
    expect(reseed.text).toContain("上下文刚压缩过");
    s.confirm(reseed);
    await env.settle();
    expect(env.session().reseedPending).toBeNull();
    expect(env.messages().at(-1)!.board).not.toBeNull();
  });

  test("同一轮里对方又压缩：不再插话补发（上一次补发还在它的上下文里），补发留到下一轮输入的第一项（m5-spec 3.9 实现注）", async () => {
    const env = await setup();
    env.send("第一件事");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    let n = 0;
    const brainCompacts = async () => {
      s.emit({ type: "item", item: { kind: "compaction", nativeId: `cmp${++n}`, text: null, tool: null, data: null } });
      s.emit({ type: "compaction", by: "brain", ok: true, preTokens: 190_000, postTokensEstimate: 185_000 });
      await env.settle();
    };
    await brainCompacts();
    const first = s.last();
    expect(first.mode).toBe("steer");
    expect(first.text).toContain("上下文刚压缩过");
    s.confirm(first);
    await env.settle();
    expect(env.session().reseedPending).toBeNull();
    // 压缩后仍在它自己的阈值之上，采样完又压缩（干跑第 5 项的样子）：不再插话，否则一直循环到失控保护。
    const sent = s.deliveries.length;
    for (let i = 0; i < 3; i++) await brainCompacts();
    expect(s.deliveries.length).toBe(sent);
    const comps = env.host.store.find("dotCompactions", { dotId: env.dotId });
    expect(comps.filter((c) => c.by === "brain")).toHaveLength(4);
    expect(env.session().reseedPending).toBe(comps.at(-1)!.id);
    // 这一轮里你的消息照样插话，但不带补发。
    const id2 = env.send("第二件事");
    await env.settle();
    expect(s.last()).toMatchObject({ mode: "steer" });
    expect(s.last().text).toContain(`delivery=${id2}`);
    expect(s.last().text).not.toContain("上下文刚压缩过");
    s.confirm();
    await env.settle();
    await endTurn(env);
    expect(env.host.store.get("dots", env.dotId)!.status).not.toBe("paused");
    // 下一轮：补发是输入的第一项，送达后清掉 reseedPending。
    const id3 = env.send("第三件事");
    await env.settle();
    const next = s.last();
    expect(next.mode).toBe("turn");
    expect(next.text.indexOf("上下文刚压缩过")).toBeGreaterThanOrEqual(0);
    expect(next.text.indexOf("上下文刚压缩过")).toBeLessThan(next.text.indexOf(`delivery=${id3}`));
    await startTurn(env);
    expect(env.session().reseedPending).toBeNull();
    // 新的一轮里对方再压缩：这一轮的输入已经带了补发，同样不再插话。
    const before = s.deliveries.length;
    await brainCompacts();
    expect(s.deliveries.length).toBe(before);
    await endTurn(env);
    // 再下一轮的输入照样带上补发（上一轮里那次压缩的）。
    env.send("第四件事");
    await env.settle();
    expect(s.last().text).toContain("上下文刚压缩过");
    await startTurn(env);
    await endTurn(env);
    // 这一轮的输入没带补发：对方一压缩就插话补发。
    env.send("第五件事");
    await env.settle();
    expect(s.last().text).not.toContain("上下文刚压缩过");
    await startTurn(env);
    await brainCompacts();
    expect(s.last()).toMatchObject({ mode: "steer" });
    expect(s.last().text).toContain("上下文刚压缩过");
  });

  test("新开的一轮在 deliver 返回之前就开始了（Codex 在 turn/start 的结果里推 turn.started）：补发记进的还是那一轮，下一轮对方压缩照样插话补发", async () => {
    const env = await setup();
    env.send("第一件事");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    // 像 Codex：turn/start 的结果到了先推 turn.started，事件队列处理完了 deliver 才返回（干跑第 5 项撞上过：补发记成了下一轮）。
    const deliver = s.deliver.bind(s);
    s.deliver = async (text, mode) => {
      const h = await deliver(text, mode);
      if (mode === "turn" && !h.rejected) {
        s.emit({ type: "turn.started" });
        await new Promise((r) => setTimeout(r, 1));
      }
      return h;
    };
    let n = 0;
    const brainCompacts = async () => {
      s.emit({ type: "item", item: { kind: "compaction", nativeId: `cmp${++n}`, text: null, tool: null, data: null } });
      s.emit({ type: "compaction", by: "brain", ok: true, preTokens: 190_000, postTokensEstimate: 185_000 });
      await env.settle();
    };
    // 第一轮里压缩两次：第一次插话补发，第二次留到下一轮输入。
    await brainCompacts();
    s.confirm();
    await env.settle();
    await brainCompacts();
    await endTurn(env);
    env.send("第二件事");
    await env.settle();
    expect(s.last().mode).toBe("turn");
    expect(s.last().text).toContain("上下文刚压缩过");
    s.confirm();
    await env.settle();
    expect(env.session().reseedPending).toBeNull();
    await endTurn(env);
    // 第三轮的输入没带补发：对方一压缩就插话补发。
    env.send("第三件事");
    await env.settle();
    expect(s.last().mode).toBe("turn");
    expect(s.last().text).not.toContain("上下文刚压缩过");
    s.confirm();
    await env.settle();
    await brainCompacts();
    expect(s.last()).toMatchObject({ mode: "steer" });
    expect(s.last().text).toContain("上下文刚压缩过");
  });
});

describe("批和插话（m5-spec 2.8 的表）", () => {
  test("一轮在跑时新的投递插话；回执 no_active_turn 时改开新的一轮", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    const id2 = env.send("二");
    await env.settle();
    expect(s.last()).toMatchObject({ mode: "steer" });
    expect(s.last().text).toContain(`delivery=${id2}`);
    expect(s.last().text).not.toContain("kind=user_profile");
    s.confirm();
    await env.settle();
    expect(env.delivery(id2).status).toBe("delivered");
    // 插话被拒（这一轮刚好结束了）：改开新的一轮。
    s.rejections.push("no_active_turn");
    const id3 = env.send("三");
    await env.settle();
    const tail = s.deliveries.slice(-2);
    expect(tail.map((d) => `${d.mode}:${d.rejected ?? "ok"}`)).toEqual(["steer:no_active_turn", "turn:ok"]);
    expect(tail[1]!.text).toContain(`delivery=${id3}`);
  });

  test("not_steerable（正在压缩）：等这一轮结束再开新的一轮", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.rejections.push("not_steerable");
    const id2 = env.send("二");
    await env.settle();
    expect(s.deliveries.at(-1)).toMatchObject({ mode: "steer", rejected: "not_steerable" });
    expect(s.accepted()).toHaveLength(1);
    await endTurn(env);
    expect(s.last()).toMatchObject({ mode: "turn" });
    expect(s.last().text).toContain(`delivery=${id2}`);
  });

  test("只能插你的话的驱动：别的来源等这一轮结束", async () => {
    const env = await setup({ driver: new FakeBrainDriver("codex", { ...CLAUDE_LIKE, reseedVia: "next_input" }) });
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    env.host.run("user", { type: "settings.update", payload: { patch: {} } } as never);
    // 用户的插话照样插。
    const u = env.send("插一句");
    await env.settle();
    expect(s.last()).toMatchObject({ mode: "steer" });
    expect(s.last().text).toContain(`delivery=${u}`);
  });
});

describe("恢复后对账（m5-spec 2.8、2.14）", () => {
  test("重启后起进程恢复线程；对方记录里已经有的批补记送达，不重发；没有的重发", async () => {
    const driver = new FakeBrainDriver("codex");
    const env = await setup({ driver });
    const id1 = env.send("一");
    await env.settle();
    const sent = driver.session.last().text;
    // 平台在 delivered 之前崩了：对方其实收到了。
    driver.nativeUserMessages = () => [sent];
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    expect(driver.opens).toHaveLength(2);
    expect(driver.opens[1]!.nativeThreadId).toBe("thr_1");
    expect(env.session().brainGeneration).toBe(2);
    expect(env.delivery(id1).status).toBe("delivered");
    expect(driver.session.accepted()).toHaveLength(0);
    const id2 = env.send("二");
    await env.settle();
    expect(driver.session.last().text).toContain(`delivery=${id2}`);
    expect(driver.session.last().text).not.toContain(`delivery=${id1}`);
  });

  test("驱动不能对账（没有 userMessages）：没确认的批原样重发", async () => {
    const driver = new FakeBrainDriver("codex");
    const env = await setup({ driver });
    const id1 = env.send("一");
    await env.settle();
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    expect(driver.session.last().text).toContain(`delivery=${id1}`);
  });

  test("重启时没结束的一轮记 aborted", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    const turns = env.host.store.find("dotTurns", { sessionId: env.session().id });
    expect(turns[0]).toMatchObject({ errorKind: "aborted" });
    expect(turns[0]!.endedAt).not.toBeNull();
  });
});

describe("进程退出、工具锁定、自带工具（m5-spec 2.9、2.14，B 块约定）", () => {
  test("toolLockFailure 认协议代码加全角或半角冒号，取给你看的那段", () => {
    expect(toolLockFailure("dot_tools_not_locked：Claude 的自带工具没有关干净，这一轮已经停下：init 里有不该有的工具：Read")).toEqual({
      code: "dot_tools_not_locked",
      message: "Claude 的自带工具没有关干净，这一轮已经停下",
    });
    expect(toolLockFailure("mcp_not_connected:断开了")).toEqual({ code: "mcp_not_connected", message: "断开了" });
    expect(toolLockFailure("dot_tools_not_lockedX")).toBeNull();
    expect(toolLockFailure("claude-runner 已退出（code=1）")).toBeNull();
  });

  test("会话中途工具没锁住：turn.ended（带代码）+ exited，Dot 直接进 error，用给你看的那段，不重起", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "turn.ended", status: "failed", errorKind: "other", message: "dot_tools_not_locked：init 里有不该有的工具：Read" });
    s.emit({ type: "exited", code: 1, reason: "dot_tools_not_locked：Claude 的自带工具没有关干净，这一轮已经停下：init 里有不该有的工具：Read" });
    await env.settle();
    const dot = env.host.store.get("dots", env.dotId)!;
    expect(dot).toMatchObject({ status: "error", errorMessage: "Claude 的自带工具没有关干净，这一轮已经停下" });
    const errors = env.host.store.find("notifications", { dotId: env.dotId, kind: "dot_error" });
    expect(errors).toHaveLength(1);
    expect(env.timers.delays()).not.toContain(1000);
    expect(env.driver.opens).toHaveLength(1);
  });

  test("没有在跑的一轮时只来 exited：同样进 error", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    env.driver.session.emit({ type: "exited", code: 1, reason: "mcp_not_connected：Claude 和 OpenDots 的 MCP 服务断开了，这一轮已经停下：x" });
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "error", errorMessage: "Claude 和 OpenDots 的 MCP 服务断开了，这一轮已经停下" });
  });

  test("意外退出、还有活：退避重起并恢复，没确认的批重发", async () => {
    const env = await setup();
    const id1 = env.send("一");
    await env.settle();
    env.driver.session.emit({ type: "exited", code: 137, reason: "被杀了" });
    await env.settle();
    expect(env.timers.delays()).toContain(1000);
    env.timers.fire((ms) => ms === 1000);
    await env.settle();
    expect(env.driver.opens).toHaveLength(2);
    expect(env.driver.opens[1]!.nativeThreadId).toBe("thr_1");
    expect(env.driver.session.last().text).toContain(`delivery=${id1}`);
  });

  test("自带工具被调用：条目开始时就打断，dot.pause {builtin_tool}，单独一种通知写明工具", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "builtin_tool", nativeId: "x1", text: null, tool: "commandExecution", data: null } });
    expect(s.calls).toContain("interrupt");
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "builtin_tool" });
    expect(s.closed).toBe(true);
    const notes = env.host.store.find("notifications", { dotId: env.dotId, kind: "dot_builtin_tool" });
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0])).toContain("commandExecution");
  });

  test("D-308 的退路模式：勾了才带 readOnlyFallback 开；退路模式上的自带工具只记录，不打断、不暂停；收回勾选立刻关掉会话", async () => {
    const env = await setup();
    const brain = env.host.store.get("dots", env.dotId)!.brain;
    env.send("一");
    await env.settle();
    // 没勾：open 不带 readOnlyFallback。
    expect(env.driver.opens[0]).not.toHaveProperty("readOnlyFallback");
    // 勾上（只改勾选不接替）：下一次开线程带上；驱动报这个会话在退路模式上。
    env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...brain, readOnlyCommandsAck: true } } } as never);
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)!.compacting).toBe(false);
    env.driver.result = { readOnlyFallback: true };
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    expect(env.driver.opens.at(-1)).toMatchObject({ readOnlyFallback: true });
    expect(env.rt.status().readOnlyFallback).toBe(true);
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "builtin_tool", nativeId: "x1", text: "ls /", tool: "item/commandExecution/requestApproval", data: null } });
    expect(s.calls).not.toContain("interrupt");
    s.emit(usage(30_000));
    await endTurn(env);
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "idle" });
    expect(env.host.store.find("notifications", { dotId: env.dotId, kind: "dot_builtin_tool" })).toHaveLength(0);
    expect(env.host.accepted("dot.pause")).toHaveLength(0);
    expect(s.closed).toBe(false);
    expect(JSON.stringify(env.messages().map((m) => m.message))).toContain("自带的 item/commandExecution/requestApproval 工具被调用了（退路模式：只记录，不暂停；命令一律失败）");
    // 收回勾选：退路模式上的会话立刻关掉；再开时不带 readOnlyFallback（核对不过的话驱动拒绝，Dot 进 error）。
    env.driver.result = {};
    env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...brain, readOnlyCommandsAck: false } } } as never);
    await env.settle();
    expect(s.closed).toBe(true);
    expect(env.logger.lines.join("\n")).toContain("关掉退路模式上的会话");
    env.send("二");
    await env.settle();
    expect(env.driver.opens.at(-1)).not.toHaveProperty("readOnlyFallback");
    expect(env.rt.status().readOnlyFallback).toBe(false);
  });

  test("只开 Codex Dot 也记账号快照，百分比不代替到限通知", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    const resetsAt = "2026-11-19T06:00:00.000Z";
    expect(env.host.store.find("agents", {})).toHaveLength(0);
    const raw = { primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_795_065_600 }, secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1_795_152_000 } };
    s.emit({ type: "account.updated", usedPercent: 42, resetsAt, raw });
    await env.settle();
    const account = () => env.host.store.get("accounts", "acc:codex:default");
    expect(account()).toMatchObject({ limitedUntil: null, lastSnapshot: { usedPercent: 42, resetsAt, raw } });
    s.emit({ type: "account.updated", usedPercent: 100, resetsAt });
    await env.settle();
    expect(env.host.accepted("dot.pause")).toHaveLength(0);
    s.emit({ type: "limit.reached", resetsAt });
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: resetsAt });
    expect(account()?.lastSnapshot).toMatchObject({ usedPercent: 100, resetsAt });
  });

  test("额度用完：limit.reached → dot.pause {account_limit, resumesAt}", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "limit.reached", resetsAt: "2026-11-19T06:00:00.000Z" });
    s.emit({ type: "turn.ended", status: "failed", errorKind: "usage_limit", message: "额度用完了" });
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: "2026-11-19T06:00:00.000Z" });
    expect(env.host.store.find("dotTurns", { sessionId: env.session().id })[0]!.errorKind).toBe("aborted");
  });
});

describe("大脑自己重试接口错误（m5-spec 4.11、11.2，网页审查 DOT-2）", () => {
  test("retrying → 状态里记下第几次、从什么时候开始（几次重试共用第一次的时间）；正常读数来了清掉，再重试从头记，这一轮结束也清掉", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    expect(env.rt.status().retrying).toBeNull();
    s.emit({ type: "retrying", attempt: 1 });
    await env.settle();
    const first = env.rt.status().retrying!;
    expect(first.attempt).toBe(1);
    s.emit({ type: "retrying", attempt: 2 });
    await env.settle();
    expect(env.rt.status().retrying).toEqual({ attempt: 2, since: first.since });
    // 估计的读数不算恢复正常
    s.emit(usage(30_000, "estimate"));
    await env.settle();
    expect(env.rt.status().retrying).toMatchObject({ attempt: 2 });
    s.emit(usage(30_000));
    await env.settle();
    expect(env.rt.status().retrying).toBeNull();
    s.emit({ type: "retrying", attempt: 1 });
    await env.settle();
    expect(env.rt.status().retrying).toMatchObject({ attempt: 1 });
    await endTurn(env, s, { status: "failed", errorKind: "other", message: "重试用完了" });
    expect(env.rt.status().retrying).toBeNull();
  });
});

describe("Dot 的 MCP 调用（m5-spec 2.5、2.6、2.15）", () => {
  test("凭据绑定的会话或代数不是现在的：会话已结束；暂停了：Dot 已暂停", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    const b = env.issued[0]!;
    expect(await env.rt.mcpCall({ ...b, generation: b.generation - 1 }, "capabilities", {}, "cmd:x")).toEqual({ text: SESSION_ENDED_TEXT, isError: true });
    const ok = await env.rt.mcpCall(b, "capabilities", {}, "cmd:x");
    expect(ok.isError, ok.text).toBe(false);
    env.host.run("user", { type: "dot.pause", payload: { dotId: env.dotId } } as never);
    expect(await env.rt.mcpCall(b, "capabilities", {}, "cmd:y")).toEqual({ text: DOT_PAUSED_TEXT, isError: true });
  });

  test("本批工具调用到上限：返回上限文字，打断，dot.pause {runaway_tool_calls}", async () => {
    const env = await setup({ settings: { runaway: { toolCallsPerBatch: 2 } } });
    env.send("一");
    await env.settle();
    await startTurn(env);
    const b = env.issued[0]!;
    expect((await env.rt.mcpCall(b, "capabilities", {}, "c1")).isError).toBe(false);
    expect((await env.rt.mcpCall(b, "capabilities", {}, "c2")).isError).toBe(false);
    expect(await env.rt.mcpCall(b, "capabilities", {}, "c3")).toEqual({ text: RUNAWAY_TOOL_TEXT, isError: true });
    expect(env.driver.session.calls).toContain("interrupt");
    await endTurn(env, env.driver.session, { status: "interrupted" });
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "runaway_tool_calls" });
  });
});

describe("花费（m5-spec 2.15）", () => {
  test("agent_reported：这一轮的花费用 turn.ended 的 costUsd，记花费来源", async () => {
    const driver = new FakeBrainDriver("codex");
    driver.result = { costSource: "agent_reported" };
    const env = await setup({ driver });
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env, driver.session, { costUsd: 0.42 });
    expect(env.host.store.find("dotTurns", { sessionId: env.session().id })[0]).toMatchObject({ costUsd: 0.42, costSource: "agent_reported" });
  });

  test("proxy_estimate：结束时减开始时；记完 markRecorded；查上限加上还没记下的；暂停作废代理令牌", async () => {
    let cost = 1;
    const calls: string[] = [];
    const proxy: DotProxyLedger = {
      sessionCostUsd: () => cost,
      unrecordedCost: () => 0,
      markRecorded: (_d, s) => calls.push(`mark:${s}`),
      revokeSession: (_d, s) => calls.push(`revoke:${s}`),
      forgetSession: (_d, s) => calls.push(`forget:${s}`),
    };
    const driver = new FakeBrainDriver("codex");
    driver.result = { costSource: "proxy_estimate" };
    const env = await setup({ driver, deps: { proxy } });
    env.send("一");
    await env.settle();
    await startTurn(env);
    cost = 1.25;
    await endTurn(env);
    const sid = env.session().id;
    expect(env.host.store.find("dotTurns", { sessionId: sid })[0]).toMatchObject({ costUsd: 0.25, costSource: "proxy_estimate" });
    expect(calls).toContain(`mark:${sid}`);
    // 日上限 2 美元，已记 0.25，代理那边还有 1.8 没记：新的一轮之前暂停，作废代理令牌。
    env.host.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: 2 } } } } as never);
    proxy.unrecordedCost = () => 1.8;
    env.send("二");
    await env.settle();
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    expect(calls).toContain(`revoke:${sid}`);
  });
});

describe("空闲停进程（m5-spec 2.13）", () => {
  test("一轮结束后空闲 idleStopMin 分钟停进程；下一批来了再恢复同一个线程", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    expect(env.timers.delays()).toContain(30 * 60_000);
    env.timers.fire((ms) => ms === 30 * 60_000);
    await env.settle();
    expect(env.driver.session.closed).toBe(true);
    expect(env.rt.status().process).toBe("stopped");
    const id2 = env.send("二");
    await env.settle();
    expect(env.driver.opens).toHaveLength(2);
    expect(env.driver.opens[1]!.nativeThreadId).toBe("thr_1");
    expect(env.driver.session.last().text).toContain(`delivery=${id2}`);
  });
});

describe("窗口覆盖（m5-spec 2.1、2.11）", () => {
  test("只改窗口不接替：触发点马上按新窗口算；开着的会话不在一轮中途重开，插话照常进这一轮；下一轮开始前重开、恢复同一个线程，open 带新窗口", async () => {
    const env = await setup();
    const brain = env.host.store.get("dots", env.dotId)!.brain;
    env.send("一");
    await env.settle();
    expect(env.driver.opens[0]!.contextWindow).toBeNull();
    await startTurn(env);
    const s1 = env.driver.session;
    // 一轮进行中把窗口覆盖成 10 万：不接替（没有压缩记录），会话里的大脑快照记下新覆盖（模型、强度不变），开着的会话不关。
    env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...brain, contextWindow: 100_000 } } } as never);
    await env.settle();
    expect(env.host.store.find("dotCompactions", { dotId: env.dotId })).toHaveLength(0);
    expect(env.session().brain).toMatchObject({ contextWindow: 100_000 });
    expect(s1.closed).toBe(false);
    // 这一轮里你又说了一句：插话进同一轮，不重开。
    const id2 = env.send("二");
    await env.settle();
    expect(s1.last()).toMatchObject({ mode: "steer" });
    expect(s1.last().text).toContain(`delivery=${id2}`);
    s1.confirm();
    s1.emit(usage(30_000));
    await endTurn(env);
    expect(s1.closed).toBe(false);
    expect(env.driver.opens).toHaveLength(1);
    // 下一轮：先关掉旧进程，照 Dot 现在的覆盖恢复同一个线程，再发这一批。
    const id3 = env.send("三");
    await env.settle();
    expect(s1.closed).toBe(true);
    expect(env.driver.opens).toHaveLength(2);
    expect(env.driver.opens[1]).toMatchObject({ nativeThreadId: "thr_1", contextWindow: 100_000, systemPrompt: env.session().systemPrompt });
    const s2 = env.driver.session;
    expect(s2).not.toBe(s1);
    expect(s2.last()).toMatchObject({ mode: "turn" });
    expect(s2.last().text).toContain(`delivery=${id3}`);
    expect(env.logger.lines.join("\n")).toContain("窗口覆盖改了");
    // 9 万：旧的触发点（min(15 万, 0.8 × 18 万)）没到，新的（0.8 × 10 万）到了：发起阈值压缩，带上新的实际上限。
    await startTurn(env, s2);
    s2.emit(usage(90_000));
    await endTurn(env, s2);
    const c = env.host.store.get("dotCompactions", compactionOf(env))!;
    expect(c).toMatchObject({ trigger: "threshold", tokensBefore: 90_000 });
    expect(env.host.accepted("dot.compact").at(-1)).toMatchObject({ trigger: "threshold", contextWindow: 100_000 });
    // 覆盖没再变：之后不再重开。
    expect(env.driver.opens).toHaveLength(2);
  });

  test("驱动不下发窗口（appliesContextWindow false，Claude 那样）：改了覆盖不重开会话，触发点照样按新窗口算", async () => {
    const env = await setup({ driver: new FakeBrainDriver("codex", { ...CODEX_LIKE, appliesContextWindow: false }) });
    const brain = env.host.store.get("dots", env.dotId)!.brain;
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit(usage(30_000));
    await endTurn(env);
    env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...brain, contextWindow: 100_000 } } } as never);
    await env.settle();
    env.send("二");
    await env.settle();
    expect(env.driver.opens).toHaveLength(1);
    expect(s.closed).toBe(false);
    await startTurn(env);
    // 这个假驱动的种类是 codex：core 照 Codex 把覆盖换算成阈值 floor(10 万 × 0.9) = 90000（syncSessionWindow），
    // 实际上限 90000，触发点 72000、硬线 85500。8 万：阈值压缩，带上新的实际上限。
    s.emit(usage(80_000));
    await endTurn(env);
    expect(env.host.accepted("dot.compact").at(-1)).toMatchObject({ trigger: "threshold", contextWindow: 90_000 });
  });

  test("暂停后恢复（进程停了）：再开时 open 带 Dot 现在的覆盖，会话快照也记下了它", async () => {
    const env = await setup();
    const brain = env.host.store.get("dots", env.dotId)!.brain;
    env.send("一");
    await env.settle();
    await startTurn(env);
    env.driver.session.emit(usage(30_000));
    await endTurn(env);
    env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...brain, contextWindow: 120_000 } } } as never);
    env.host.run("user", { type: "dot.pause", payload: { dotId: env.dotId } } as never);
    await env.settle();
    expect(env.driver.session.closed).toBe(true);
    env.host.run("user", { type: "dot.resume", payload: { dotId: env.dotId } } as never);
    env.send("二");
    await env.settle();
    expect(env.driver.opens).toHaveLength(2);
    expect(env.driver.opens[1]).toMatchObject({ nativeThreadId: "thr_1", contextWindow: 120_000 });
    expect(env.session().brain).toMatchObject({ contextWindow: 120_000 });
  });

  test("改了覆盖、还没重开：旧进程报的阈值（旧覆盖换算的）不记回会话；重开以后照新进程报的记（审查 F1、F2）", async () => {
    const env = await setup();
    const brain = env.host.store.get("dots", env.dotId)!.brain;
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s1 = env.driver.session;
    s1.emit(usage(30_000));
    await endTurn(env);
    env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...brain, contextWindow: 100_000 } } } as never);
    await env.settle();
    expect(env.session().autoCompactLimit).toBe(90_000);
    // 旧进程在轮次之外又报了一条读数，带着它开线程时的阈值：不盖回会话。
    s1.emit({ ...usage(31_000), autoCompactLimit: 232_560 });
    await env.settle();
    expect(env.session()).toMatchObject({ usage: { tokens: 31_000, quality: "exact" }, autoCompactLimit: 90_000 });
    // 下一轮照新覆盖重开：新进程报的照记。
    env.send("二");
    await env.settle();
    expect(s1.closed).toBe(true);
    expect(env.driver.opens[1]).toMatchObject({ contextWindow: 100_000 });
    env.driver.session.emit({ ...usage(32_000), autoCompactLimit: 90_000 });
    await env.settle();
    expect(env.session().autoCompactLimit).toBe(90_000);
  });

  test("覆盖调小到现在的读数以下：重开之前先在开着的进程上压缩（先存记忆），压完再照新覆盖重开（审查 W3）", async () => {
    const env = await setup();
    const brain = env.host.store.get("dots", env.dotId)!.brain;
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s1 = env.driver.session;
    // 没覆盖：实际上限 min(20 万, 18 万)，触发点 144000。9.2 万不压缩。
    s1.emit(usage(92_000));
    await endTurn(env);
    expect(env.host.store.find("dotCompactions", { dotId: env.dotId })).toHaveLength(0);
    // 覆盖改成 10 万：新的上限 min(10 万, 90000) = 90000，触发点 72000，读数已经过了。开着的进程阈值还是 18 万：
    // 硬线按它算是 min(10 万, 18 万) × 0.95 = 95000，9.2 万没到，阈值压缩（先存记忆），不是紧急压缩。
    env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...brain, contextWindow: 100_000 } } } as never);
    await env.settle();
    env.send("二");
    await env.settle();
    expect(env.host.accepted("dot.compact").at(-1)).toMatchObject({ trigger: "threshold", tokensEstimate: 92_000, contextWindow: 90_000 });
    expect(env.host.store.get("dotCompactions", compactionOf(env))).toMatchObject({ trigger: "threshold", status: "saving_memory" });
    // 还没重开：存记忆那一轮在开着的旧进程上跑。
    expect(s1.closed).toBe(false);
    expect(env.driver.opens).toHaveLength(1);
  });
});

/** 等 dot.compact 动作排出来，拿到压缩编号。 */
function compactionOf(env: Env): string {
  const c = env.host.store.find("dotCompactions", { dotId: env.dotId }, { orderBy: "startedAt", desc: true, limit: 1 })[0];
  if (!c) throw new Error("没有压缩");
  return c.id;
}

describe("主动压缩（native，m5-spec 2.12）", () => {
  test("真实读数过了触发点：存记忆那一轮只放行记忆工具，再让对方压缩；完成后补发随下一批，清掉 reseedPending", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "好", tool: null, data: null } });
    s.emit(usage(170_000));
    await endTurn(env);
    const id = compactionOf(env);
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ trigger: "threshold", status: "saving_memory" });
    const run = env.rt.compact(id);
    await env.settle();
    // 第 1 步：存记忆那一轮。
    const flush = s.last();
    expect(flush.mode).toBe("turn");
    expect(flush.text).toContain("kind=compaction_flush");
    await startTurn(env);
    const b = env.issued[0]!;
    expect((await env.rt.mcpCall(b, "capabilities", {}, "f1")).isError).toBe(true);
    await endTurn(env);
    // 第 2 步：对方压缩。
    expect(s.calls).toContain("compact");
    expect(s.compacts[0]!.reseed).toContain("上下文刚压缩过");
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "summarizing", memoryFlush: "done" });
    s.emit({ type: "compaction", by: "opendots", ok: true, preTokens: 170_000, postTokensEstimate: 30_000 });
    await run;
    await env.settle();
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "native" });
    expect(env.session().reseedPending).toBe(id);
    expect(env.host.store.get("dots", env.dotId)!.compacting).toBe(false);
    // 第 3 步：补发并进下一批。
    const id2 = env.send("二");
    await env.settle();
    const next = s.last();
    expect(next.mode).toBe("turn");
    expect(next.text).toContain("上下文刚压缩过");
    expect(next.text).toContain(`delivery=${id2}`);
    await startTurn(env);
    expect(env.session().reseedPending).toBeNull();
  });

  test("对方压缩失败：dot.compaction.fail，Dot 回到 idle", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    env.driver.session.emit(usage(170_000));
    await endTurn(env);
    const id = compactionOf(env);
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    env.driver.session.emit({ type: "compaction", by: "opendots", ok: false, preTokens: 170_000, postTokensEstimate: null });
    await run;
    expect(env.host.store.get("dotCompactions", id)!.status).toBe("failed");
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ compacting: false });
  });
});

describe("接替（handover，m5-spec 2.12 第二层兜底）", () => {
  test("换了模型：旧大脑生成摘要，新会话的第 0 条是种子（摘要、用户原话、档案、记忆索引、状态板），随第一批拼进同一个信封", async () => {
    const env = await setup();
    const id1 = env.send("我想把首页改成深色");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "收到", tool: null, data: null } });
    s.emit(usage(20_000));
    await endTurn(env);
    const old = env.session();
    const out = env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...env.host.store.get("dots", env.dotId)!.brain, effort: "high" } } } as never);
    const id = (out.result as { compactionId: string }).compactionId;
    const run = env.rt.compact(id);
    await env.settle();
    // 存记忆在旧大脑上做。
    expect(s.last().text).toContain("kind=compaction_flush");
    await startTurn(env);
    await endTurn(env);
    await run;
    await env.settle();
    expect(s.calls).toContain("summarize");
    expect(s.summaries[0]!.prompt).toContain("<conversation>");
    expect(s.summaries[0]!.prompt).toContain("我想把首页改成深色");
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "handover" });
    const fresh = env.session();
    expect(fresh.id).not.toBe(old.id);
    expect(fresh).toMatchObject({ seedCount: 1, nativeThreadId: null });
    expect((fresh.brain as { effort: string | null }).effort).toBe("high");
    expect(s.closed).toBe(true);
    const seed = env.messages()[0]!;
    const seedText = (seed.message as { content: { text: string }[] }).content[0]!.text;
    expect(seedText).toContain("摘要：目标是做完任务。");
    expect(seedText).toContain("kind=earlier_user_message");
    expect(seedText).toContain(`delivery=${id1}`);
    // 第一批：新开的线程，种子的条目拼在投递前面。
    const id2 = env.send("继续");
    await env.settle();
    expect(env.driver.opens).toHaveLength(2);
    expect(env.driver.opens[1]).toMatchObject({ nativeThreadId: null, effort: "high" });
    const first = env.driver.session.last().text;
    expect(first).toContain("摘要：目标是做完任务。");
    expect(first).toContain(`delivery=${id2}`);
    expect(first.indexOf("摘要：目标是做完任务。")).toBeLessThan(first.indexOf(`delivery=${id2}`));
  });

  test("摘要生成不了：种子里改用平台的现状说明", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    env.driver.session.summaryResult = new Error("临时线程起不来");
    const out = env.host.run("user", { type: "dot.update", payload: { dotId: env.dotId, brain: { ...env.host.store.get("dots", env.dotId)!.brain, effort: "low" } } } as never);
    const id = (out.result as { compactionId: string }).compactionId;
    const run = env.rt.compact(id);
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    await run;
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "handover" });
    const seedText = (env.messages()[0]!.message as { content: { text: string }[] }).content[0]!.text;
    expect(seedText).toContain("上一个会话没能生成摘要");
  });

  test("恢复会话失败（resume_failed）：新开会话接替，跳过存记忆", async () => {
    const driver = new FakeBrainDriver("codex");
    const env = await setup({ driver });
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    env.timers.fire((ms) => ms === 30 * 60_000);
    await env.settle();
    driver.openErrors.push(brainError("resume_failed", "thread/resume：找不到 rollout"));
    const id2 = env.send("二");
    await env.settle();
    const id = compactionOf(env);
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ trigger: "manual", resume: true });
    await env.rt.compact(id);
    await env.settle();
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "handover", memoryFlush: "skipped" });
    expect(env.session().seedCount).toBe(1);
    // 新会话接着把还没送达的投递送进去。
    expect(driver.session.last().text).toContain(`delivery=${id2}`);
  });

  test("恢复会话失败：驱动能不开会话做一次性摘要的（Codex 的临时线程，temp_thread）照样生成摘要接替（A 块收尾，场景 114d）", async () => {
    const detached: { input: DotBrainDetachedSummaryInput; s: DotBrainSummarizeInput }[] = [];
    const driver = Object.assign(new FakeBrainDriver("codex"), {
      summarize: async (input: DotBrainDetachedSummaryInput, s: DotBrainSummarizeInput) => (detached.push({ input, s }), "旧会话的摘要"),
    });
    expect(driver.capabilities.summary).toBe("temp_thread");
    const env = await setup({ driver });
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    env.timers.fire((ms) => ms === 30 * 60_000);
    await env.settle();
    const s0 = env.session();
    driver.openErrors.push(brainError("resume_failed", "thread/resume：找不到 rollout"));
    env.send("二");
    await env.settle();
    const id = compactionOf(env);
    await env.rt.compact(id);
    await env.settle();
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "handover", memoryFlush: "skipped", summary: "旧会话的摘要" });
    // 旧会话的大脑、模型、强度；会话上的 summarize 没用（旧会话开不了）；没勾退路就不带 readOnlyFallback。
    expect(detached).toHaveLength(1);
    expect(detached[0]!.input).toMatchObject({ dotId: env.dotId, sessionId: s0.id, model: s0.brain.kind === "api" ? null : s0.brain.model });
    expect(detached[0]!.input.readOnlyFallback).toBeUndefined();
    expect(detached[0]!.s.prompt).toContain("一");
    expect(driver.sessions.every((x) => !x.calls.includes("summarize"))).toBe(true);
    // 摘要那一次记在旧会话上（compaction_summary），新会话的种子里是这段摘要。
    expect(env.host.store.find("dotTurns", { sessionId: s0.id }).filter((t) => t.purpose === "compaction_summary")).toMatchObject([{ errorKind: null }]);
    expect(env.messages()[0]!.message).toMatchObject({ content: [{ text: expect.stringContaining("旧会话的摘要") }] });
  });
});

// ================= 第 2.8、2.10、2.11、2.12、2.15 节补的测试 =================

/** 一批里补说明（2.10）那一项的正文；没有返回空串。 */
function missedNoteOf(text: string): string {
  const i = text.indexOf("kind=platform_notice>>\n上一轮中途断了");
  if (i < 0) return "";
  const end = text.indexOf("<<od:", i + 1);
  return text.slice(i, end < 0 ? undefined : end);
}

/** 改动类工具调用的参数（ask_user：两种 Dot 都有，决策函数只建一条请求）。 */
const ASK = { question: "要合并吗？", options: ["要", "不要"] };

describe("批和插话（m5-spec 2.8 的表，补）", () => {
  test("新的一轮被拒（turn_active，已经有一轮在跑）：改用插话", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    await endTurn(env);
    const s = env.driver.session;
    s.rejections.push("turn_active");
    const id2 = env.send("二");
    await env.settle();
    expect(s.deliveries.slice(-2).map((d) => `${d.mode}:${d.rejected ?? "ok"}`)).toEqual(["turn:turn_active", "steer:ok"]);
    expect(s.last().text).toContain(`delivery=${id2}`);
    s.confirm();
    await env.settle();
    expect(env.delivery(id2).status).toBe("delivered");
  });

  test("工具在跑时不能插话的驱动（steerWhileToolRunning false）：等在跑的 MCP 工具都返回再插话", async () => {
    const env = await setup({ driver: new FakeBrainDriver("codex", { ...CODEX_LIKE, steerWhileToolRunning: false }) });
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    const b = env.issued[0]!;
    // 改动类工具在跑：它提交的命令卡住，等放行。
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = env.deps.sink;
    env.deps.sink = {
      submit: async (cmd) => {
        if (cmd.actor === "dot") await gate;
        return real.submit(cmd);
      },
    };
    const call = env.rt.mcpCall(b, "ask_user", ASK, ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(1)));
    const id2 = env.send("二");
    await env.settle();
    expect(s.accepted()).toHaveLength(1);
    release();
    const out = await call;
    expect(out.isError, out.text).toBe(false);
    await env.settle();
    expect(s.accepted()).toHaveLength(2);
    expect(s.last()).toMatchObject({ mode: "steer" });
    expect(s.last().text).toContain(`delivery=${id2}`);
  });
});

describe("读数（m5-spec 2.11）", () => {
  test("真实读数记 exact 并算出固定开销；不在轮次里的重放当未知、记自己的估算；对方估的取大的；都不触发压缩", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "好", tool: null, data: null } });
    s.emit(usage(30_000));
    await endTurn(env);
    expect(env.session().usage).toMatchObject({ tokens: 30_000, quality: "exact" });
    const overhead = env.rt.status().baseOverheadTokens!;
    expect(overhead).toBeGreaterThan(0);
    expect(overhead).toBeLessThan(30_000);
    // 恢复后立刻推的那条（重放）：再大也当未知。
    s.emit(usage(175_000, "replay"));
    await env.settle();
    const est = env.session().usage!;
    expect(est.quality).toBe("estimate");
    expect(est.tokens).toBeGreaterThanOrEqual(overhead);
    expect(est.tokens).toBeLessThan(175_000);
    // 对方压缩后自己估的数：取 max(对方的, 自己的)。
    s.emit(usage(120_000, "estimate"));
    await env.settle();
    expect(env.session().usage).toMatchObject({ tokens: 120_000, quality: "estimate" });
    expect(env.host.store.find("dotCompactions", { dotId: env.dotId })).toHaveLength(0);
  });
});

describe("固定开销 baseOverheadTokens（m5-spec 2.11）", () => {
  test("第一条真实读数减去当时的估算，落库（dot.session.bind），只记一次；重启后的估算用落了库的值，不退回默认的 15000", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit({ type: "item", item: { kind: "assistant_text", nativeId: "a1", text: "好", tool: null, data: null } });
    s.emit(usage(30_000));
    s.emit(usage(31_000));
    await endTurn(env);
    const stored = env.session().baseOverheadTokens!;
    expect(stored).toBeGreaterThan(0);
    expect(stored).not.toBe(CODEX_BASE_OVERHEAD_TOKENS);
    expect(env.host.accepted("dot.session.bind").filter((b) => b.baseOverheadTokens !== undefined)).toEqual([expect.objectContaining({ baseOverheadTokens: stored })]);
    expect(env.rt.status().baseOverheadTokens).toBe(stored);
    // 重启：读数标为未知，记 OpenDots 自己的估算，固定开销用库里的。
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    const session = env.session();
    expect(session.baseOverheadTokens).toBe(stored);
    expect(session.usage).toMatchObject({ quality: "estimate" });
    const want = estimateSessionTokens({ baseOverhead: stored, systemPrompt: session.systemPrompt, rows: env.messages() });
    expect(session.usage!.tokens).toBe(want);
    expect(want).not.toBe(estimateSessionTokens({ baseOverhead: CODEX_BASE_OVERHEAD_TOKENS, systemPrompt: session.systemPrompt, rows: env.messages() }));
    expect(env.rt.status().baseOverheadTokens).toBe(stored);
  });

  test("还没有真实读数时用默认值（Codex 15000），会话上为 null", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    const session = env.session();
    expect(session.baseOverheadTokens).toBeNull();
    expect(session.usage!.tokens).toBe(estimateSessionTokens({ baseOverhead: CODEX_BASE_OVERHEAD_TOKENS, systemPrompt: session.systemPrompt, rows: env.messages() }));
  });
});

describe("重启（m5-spec 2.2、2.10、2.14，补）", () => {
  test("开线程的请求发出后、编号落库前崩了（nativeThreadPending）：重启后重新开线程，第一批照样带开头内容", async () => {
    const driver = new FakeBrainDriver("codex");
    driver.openErrors.push(new Error("app-server 起来就崩了"));
    const env = await setup({ driver });
    const id1 = env.send("一");
    await env.settle();
    expect(env.session()).toMatchObject({ nativeThreadId: null, nativeThreadPending: true, brainGeneration: 1 });
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    expect(driver.opens).toHaveLength(2);
    expect(driver.opens[1]!.nativeThreadId).toBeNull();
    expect(env.session()).toMatchObject({ nativeThreadId: "thr_1", nativeThreadPending: false, brainGeneration: 2 });
    const first = driver.session.last().text;
    for (const kind of ["user_profile", "memory_index", "status_board"]) expect(first).toContain(`kind=${kind}`);
    expect(first).toContain(`delivery=${id1}`);
  });

  test("大脑进程中途退出：执行过、却没看到结果的改动类调用，放进下一批的第一项（补说明）；送达后清掉", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const b = env.issued[0]!;
    expect((await env.rt.mcpCall(b, "ask_user", ASK, ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(1)))).isError).toBe(false);
    env.driver.session.emit({ type: "exited", code: 137, reason: "被杀了" });
    await env.settle();
    // 退避到点：没有投递也重起，单独开一轮送补说明（不等下一条消息）。
    env.timers.fire((ms) => ms === 1000);
    await env.settle();
    expect(env.driver.opens).toHaveLength(2);
    const next = env.driver.session.last();
    expect(next.mode).toBe("turn");
    expect(next.text).toContain("下面这些操作平台已经执行了");
    expect(next.text).toContain("- ask_user：");
    expect(next.text).not.toContain("delivery=");
    // 这一轮开始前又来了一条：插话里不再带一遍补说明。
    const id2 = env.send("二");
    await env.settle();
    expect(env.driver.session.last().text).toContain(`delivery=${id2}`);
    expect(env.driver.session.last().text).not.toContain("下面这些操作平台已经执行了");
    env.driver.session.emit({ type: "turn.started" });
    env.driver.session.confirm(next);
    env.driver.session.confirm();
    await env.settle();
    await endTurn(env);
    const id3 = env.send("三");
    await env.settle();
    expect(env.driver.session.last().text).toContain(`delivery=${id3}`);
    expect(env.driver.session.last().text).not.toContain("下面这些操作平台已经执行了");
  });

  test("OpenDots 重启（2.10）：上一轮时间段里执行过、对话记录里没有结果的改动类调用，重启后下一批的第一项补说明；有结果的、更早那一轮的、别人发的不算；说明过的再重启也不说第二遍", async () => {
    const env = await setup();
    const NOTE = "下面这些操作平台已经执行了";
    const reqOf = (text: string) => (JSON.parse(text) as { requestId: string }).requestId;
    // 第一轮：执行了 C0，对方没给它的结果（比如对方那边超时了），这一轮照样正常结束。它不在"上一轮"里。
    env.send("一");
    await env.settle();
    await startTurn(env);
    const b = env.issued[0]!;
    const c0 = ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(1));
    const r0 = await env.rt.mcpCall(b, "ask_user", { question: "C0", options: ["好"] }, c0);
    expect(r0.isError, r0.text).toBe(false);
    await endTurn(env);
    env.host.clock.advance(1000);
    // 第二轮：C1 执行了、对方给了结果（进了对话记录，带上命令编号）；C2 执行了、结果还没回来；你也发了一条消息。然后平台崩了。
    env.send("二");
    await env.settle();
    await startTurn(env);
    env.host.clock.advance(10);
    const s = env.driver.session;
    const c1 = ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(2));
    const r1 = await env.rt.mcpCall(b, "ask_user", { question: "C1", options: ["好"] }, c1);
    s.emit({ type: "item", item: { kind: "tool_call", nativeId: "call_1", text: null, tool: "ask_user", data: { question: "C1" } } });
    s.emit(usage(20_000));
    s.emit({ type: "item", item: { kind: "tool_result", nativeId: "call_1", text: null, tool: "ask_user", data: { content: r1.text, isError: false } } });
    await env.settle();
    const c2 = ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(3));
    const r2 = await env.rt.mcpCall(b, "ask_user", { question: "C2", options: ["好"] }, c2);
    expect(r2.isError, r2.text).toBe(false);
    env.send("旁边的一句");
    const tr = env.messages().find((m) => m.role === "toolResult")!;
    expect((tr.message as { opendots?: unknown }).opendots).toEqual({ commandId: c1 });
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    // 没结束的那一轮记 aborted。
    expect(env.host.store.find("dotTurns", { sessionId: b.sessionId, endedAt: null })).toHaveLength(0);
    env.host.clock.advance(1000);
    const id3 = env.send("三");
    await env.settle();
    // 重启后第一批（重发没确认的"旁边的一句"）的第一项是补说明；随后插话的"三"不再带一遍（在路上的批带了的不重复）。
    const [first, steer] = env.driver.session.deliveries;
    const next = first!.text;
    expect(next).toContain(NOTE);
    expect(next.indexOf(NOTE)).toBeLessThan(next.indexOf("delivery="));
    expect(steer!.text).toContain(`delivery=${id3}`);
    expect(steer!.text).not.toContain(NOTE);
    const note = missedNoteOf(next);
    expect(note).toContain(reqOf(r2.text));
    expect(note).not.toContain(reqOf(r1.text));
    expect(note).not.toContain(reqOf(r0.text));
    expect(note.match(/- ask_user：/g)).toHaveLength(1);
    // 送达：这条 user 消息记下说明过的命令（新开一轮送的，也记 startsTurn）。
    env.driver.session.emit({ type: "turn.started" });
    env.driver.session.confirm(first);
    await env.settle();
    const noted = env.messages().find((m) => m.role === "user" && JSON.stringify(m.message).includes(NOTE))!;
    expect((noted.message as { opendots?: unknown }).opendots).toEqual({ missedCommandIds: [c2], startsTurn: true });
    // 这一轮又没跑完就重启了：连着的两轮都没正常结束，时间段从第二轮开始算；C1 有结果、C2 说明过，都不再说。
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    const id4 = env.send("四");
    await env.settle();
    expect(env.driver.session.last().text).toContain(`delivery=${id4}`);
    expect(env.driver.session.last().text).not.toContain(NOTE);
  });

  test("OpenDots 重启（2.10）：上一轮正常结束了，重启后不补说明", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const b = env.issued[0]!;
    expect((await env.rt.mcpCall(b, "ask_user", ASK, ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(1)))).isError).toBe(false);
    await endTurn(env);
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    const id2 = env.send("二");
    await env.settle();
    expect(env.driver.session.last().text).toContain(`delivery=${id2}`);
    expect(env.driver.session.last().text).not.toContain("下面这些操作平台已经执行了");
  });

  test("一轮被打断（2.10）：对方给了结果的不算，只补结果没回来的；对方报的是出错（超时）的结果也算没看到", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const b = env.issued[0]!;
    const s = env.driver.session;
    const call = async (n: number) => {
      const id = ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(n));
      const out = await env.rt.mcpCall(b, "ask_user", { question: `Q${n}`, options: ["好"] }, id);
      expect(out.isError, out.text).toBe(false);
      return { id, out, req: (JSON.parse(out.text) as { requestId: string }).requestId };
    };
    const seen = await call(1);
    s.emit({ type: "item", item: { kind: "tool_result", nativeId: "c1", text: null, tool: "ask_user", data: { content: seen.out.text, isError: false } } });
    const timedOut = await call(2);
    s.emit({ type: "item", item: { kind: "tool_result", nativeId: "c2", text: null, tool: "ask_user", data: { content: "tool call timed out", isError: true } } });
    const lost = await call(3);
    await env.settle();
    await endTurn(env, s, { status: "interrupted" });
    const id2 = env.send("二");
    await env.settle();
    const next = s.last().text;
    expect(next).toContain("下面这些操作平台已经执行了");
    const note = missedNoteOf(next);
    expect(note).toContain(timedOut.req);
    expect(note).toContain(lost.req);
    expect(note).not.toContain(seen.req);
    expect(next.indexOf("下面这些操作平台已经执行了")).toBeLessThan(next.indexOf(`delivery=${id2}`));
  });

  test("重启后 MCP 的请求编号从头数、换了一个调用：命令编号带新的代数，照常执行；同一代里重发同一个请求只执行一次", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    const b1 = env.issued[0]!;
    const id1 = ids.dotMcpCommand(b1.sessionId, b1.generation, 1, rpcIdHash(1));
    expect((await env.rt.mcpCall(b1, "ask_user", ASK, id1)).isError).toBe(false);
    expect((await env.rt.mcpCall(b1, "ask_user", ASK, id1)).isError).toBe(false);
    expect(env.host.store.find("requests", { dotId: env.dotId })).toHaveLength(1);
    await env.restart();
    await env.rt.reconcile();
    await env.settle();
    const b2 = env.issued.at(-1)!;
    expect(b2.generation).toBe(b1.generation + 1);
    // 旧凭据（旧代）的调用：会话已结束。
    expect(await env.rt.mcpCall(b1, "ask_user", ASK, id1)).toEqual({ text: SESSION_ENDED_TEXT, isError: true });
    const id2 = ids.dotMcpCommand(b2.sessionId, b2.generation, 1, rpcIdHash(1));
    expect(id2).not.toBe(id1);
    const out = await env.rt.mcpCall(b2, "ask_user", { question: "换一个问题", options: ["好"] }, id2);
    expect(out.isError, out.text).toBe(false);
    expect(env.host.store.find("requests", { dotId: env.dotId })).toHaveLength(2);
  });
});

describe("工具执行只有一条路（m5-spec 2.6、15 第 6 条）", () => {
  test("同一个工具：MCP（ExternalDotRuntime.mcpCall）和 pi 的调法（dispatchDotTool）给出一样的结果和命令，只是命令编号的拼法不同", async () => {
    const viaMcp = await setup();
    const viaPi = await setup();
    for (const env of [viaMcp, viaPi]) {
      env.send("一");
      await env.settle();
    }
    const b = viaMcp.issued[0]!;
    const mcpId = ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(7));
    const a = await viaMcp.rt.mcpCall(b, "ask_user", ASK, mcpId);
    const dot = viaPi.host.store.get("dots", viaPi.dotId)!;
    const session = viaPi.session();
    const piId = ids.dotToolCommand(session.id, 3, 0);
    const p = await dispatchDotTool(
      {
        deps: { ...viaPi.deps.tools, store: viaPi.host.store, clock: viaPi.host.clock, submit: (id, body) => viaPi.host.submit({ commandId: id, actor: "dot", issuedAt: viaPi.host.clock.now(), body }) },
        dot,
        session,
        role: dot.role ?? "specialist",
        commandId: () => piId,
        memo: null,
      },
      "ask_user",
      ASK,
    );
    expect(p).toEqual(a);
    expect(a.isError, a.text).toBe(false);
    const sent = (env: Env) => env.host.processed.filter((x) => x.cmd.actor === "dot").map((x) => x.cmd);
    expect(sent(viaMcp).map((c) => c.commandId)).toEqual([mcpId]);
    expect(sent(viaPi).map((c) => c.commandId)).toEqual([piId]);
    expect(sent(viaPi)[0]!.body).toEqual(sent(viaMcp)[0]!.body);
    // 两种拼法前缀都是 cmd:dot:<会话>:，决策函数认得出是哪个 Dot 会话。
    expect(dotToolCommandSessionId(mcpId)).toBe(b.sessionId);
    expect(dotToolCommandSessionId(piId)).toBe(session.id);
  });
});

describe("压缩、失控保护（m5-spec 2.12、2.15，补）", () => {
  test("真实读数越过硬线：emergency，跳过存记忆，直接让对方压缩", async () => {
    const env = await setup();
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit(usage(175_000));
    await endTurn(env);
    const id = compactionOf(env);
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ trigger: "emergency", status: "summarizing", memoryFlush: "skipped" });
    const run = env.rt.compact(id);
    await env.settle();
    expect(s.calls).toContain("compact");
    expect(s.accepted().some((d) => d.text.includes("kind=compaction_flush"))).toBe(false);
    s.emit({ type: "compaction", by: "opendots", ok: true, preTokens: 175_000, postTokensEstimate: 20_000 });
    await run;
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "completed", method: "native" });
  });

  test("存记忆那一轮的模型请求到 flushMaxModelRequests：打断，memoryFlush 记 cut_short，接着压缩", async () => {
    const env = await setup({ settings: { compaction: { flushMaxModelRequests: 1 } } });
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    s.emit(usage(170_000));
    await endTurn(env);
    const id = compactionOf(env);
    const run = env.rt.compact(id);
    await env.settle();
    expect(s.last().text).toContain("kind=compaction_flush");
    await startTurn(env);
    s.emit(usage(171_000));
    await env.settle();
    expect(s.calls).toContain("interrupt");
    await endTurn(env, s, { status: "interrupted" });
    expect(env.host.store.get("dotCompactions", id)).toMatchObject({ status: "summarizing", memoryFlush: "cut_short" });
    s.emit({ type: "compaction", by: "opendots", ok: true, preTokens: 171_000, postTokensEstimate: 20_000 });
    await run;
    expect(env.host.store.get("dotCompactions", id)!.status).toBe("completed");
  });

  test("本批模型请求超过 runaway.modelRequestsPerBatch：打断，这一轮结束后 dot.pause {runaway_model_requests}", async () => {
    const env = await setup({ settings: { runaway: { modelRequestsPerBatch: 2 } } });
    env.send("一");
    await env.settle();
    await startTurn(env);
    const s = env.driver.session;
    for (let i = 0; i < 3; i++) s.emit(usage(10_000 + i));
    await env.settle();
    expect(s.calls).toContain("interrupt");
    await endTurn(env, s, { status: "interrupted" });
    expect(env.host.store.get("dots", env.dotId)).toMatchObject({ status: "paused", pauseReason: "runaway_model_requests" });
  });
});
