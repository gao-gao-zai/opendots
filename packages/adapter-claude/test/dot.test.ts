// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 的 Dot 驱动（m5-spec 第 4 节）：适配器接真的 runner（进程内，假 SDK，CLI 的回应照 0 核对录到的顺序模拟），
// 走一遍开会话、恢复、核对不过、一轮、插话、压缩和补回、一次性摘要、退出。不起 CLI、不调模型。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DotBrainEvent, DotBrainOpenInput } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_BUILTIN_TOOLS_2_1_326, RESEED_FALLBACK_TEXT, type RunnerAnswerUsage } from "../../claude-runner/src/protocol.ts";
import type { SdkHookCallback, SdkResultMessage } from "../../claude-runner/src/sdk-types.ts";
import { CliSim, DOT_TOOLS, lifecycle } from "../../claude-runner/test/dot-sim.ts";
import { ManualTimers } from "../../claude-runner/test/helpers.ts";
import {
  CLAUDE_DOT_CAPABILITIES,
  CLAUDE_DOT_CHECK_TEXT,
  CLAUDE_DOT_LOCK_EXIT_CODES,
  ClaudeDotOpenError,
  ClaudeDotSummaryError,
  createClaudeDotDriver,
  type ClaudeDotDriverDeps,
  type ClaudeDotLaunch,
  type ClaudeDotSession,
} from "../src/dot.ts";
import { FakeProcesses, InProcessRunner, sdkLayout, tick, type InProcessRunnerOptions } from "./harness.ts";

let dir: string;
let sdkEntry: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-adapter-claude-dot-"));
  sdkEntry = sdkLayout(path.join(dir, "sdk"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function input(over: Partial<DotBrainOpenInput> = {}): DotBrainOpenInput {
  const base = path.join(dir, "dots", "dot_1", "claude");
  return {
    dotId: "dot_1",
    sessionId: "ds_1",
    nativeThreadId: null,
    systemPrompt: "你是 Dot。",
    tools: [
      { name: "board_read", description: "读状态板", parameters: {} },
      { name: "post_message", description: "发消息", parameters: {} },
    ],
    mcp: { url: "http://127.0.0.1:5000/dot-mcp", token: "tok-dot" },
    model: null,
    effort: "high",
    contextWindow: null,
    dirs: { cwd: path.join(base, "work"), stateDir: base, tmpDir: path.join(base, "tmp") },
    auth: {},
    denyRead: ["/data"],
    ...over,
  };
}

interface RigOptions {
  launch?: Partial<ClaudeDotLaunch>;
  /** 第 i 个 runner（0 起）的选项。 */
  runner?: (i: number) => InProcessRunnerOptions;
  /** 第 i 个 runner 起来时（还没有 query）调整假 CLI。 */
  prepare?: (r: InProcessRunner, sim: CliSim, i: number) => void;
  deps?: Partial<ClaudeDotDriverDeps>;
}

function rig(o: RigOptions = {}) {
  const sims: CliSim[] = [];
  const p = new FakeProcesses(() => {
    const i = sims.length;
    const r = new InProcessRunner(o.runner?.(i) ?? {});
    const sim = new CliSim(r.sdk);
    sims.push(sim);
    o.prepare?.(r, sim, i);
    return r;
  });
  const stats = { released: 0 };
  const launches: Pick<DotBrainOpenInput, "dotId" | "sessionId" | "dirs">[] = [];
  const launch: ClaudeDotLaunch = {
    runtimeId: "rt:claude",
    generation: 4,
    auth: "api_key",
    configDir: path.join(dir, "dots", "dot_1", "claude", "config"),
    executable: null,
    env: { PATH: "/usr/bin:/bin", HOME: "/home/u", LANG: "C.UTF-8", TMPDIR: path.join(dir, "dots", "dot_1", "claude", "tmp") },
    modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
    costSource: "proxy_estimate",
    nativeThreadPending: false,
    defaultModel: "claude-sonnet-5-5",
    cacheTtl: "1h",
    reseedMaxChars: 50,
    mcpTimeoutMs: 120_000,
    release: () => {
      stats.released++;
    },
    ...o.launch,
  };
  let uuidN = 0;
  const driver = createClaudeDotDriver({
    processes: p,
    nodePath: "/usr/bin/node",
    runnerEntry: "/opt/opendots/claude-runner/main.ts",
    sdkEntry: () => sdkEntry,
    launch: async (inp) => {
      launches.push(inp);
      return launch;
    },
    uuid: () => `00000000-0000-4000-8000-${String(++uuidN).padStart(12, "0")}`,
    clientVersion: "0.5.0",
    ...o.deps,
  });
  return {
    p,
    sims,
    driver,
    launches,
    stats,
    launch,
  };
}

async function opened(o: RigOptions = {}, inp: DotBrainOpenInput = input()) {
  const x = rig(o);
  const { session, result } = await x.driver.open(inp);
  const events: DotBrainEvent[] = [];
  session.onEvent((e) => events.push(e));
  const s = session as ClaudeDotSession;
  const sim = x.sims[0]!;
  const r = x.p.runners[0]!;
  return { ...x, s, result, events, sim, r };
}

const kinds = (ev: DotBrainEvent[]) => ev.map((e) => (e.type === "item" ? `item:${e.item.kind}` : e.type));

function hook(sim: CliSim, name: "PreCompact" | "SessionStart"): SdkHookCallback {
  const m = sim.q.options.hooks?.[name]?.[0];
  if (!m) throw new Error(`没有 ${name} 钩子`);
  return m.hooks[0]!;
}
const signal = (): AbortSignal => new AbortController().signal;

describe("独立纯文本回答", () => {
  function setup(opts: { tools?: string[]; mcp?: unknown[]; skills?: string[]; permissionMode?: string; lateTools?: string[]; result?: Partial<SdkResultMessage>; noReply?: boolean; launch?: Partial<ClaudeDotLaunch>; runner?: RigOptions["runner"]; deps?: Partial<ClaudeDotDriverDeps> } = {}) {
    return rig({
      launch: opts.launch, runner: opts.runner, deps: opts.deps,
      prepare: (r, sim) => {
        sim.silentInit = { tools: opts.tools ?? [], mcp: null, permissionMode: opts.permissionMode ?? "dontAsk" };
        const original = r.sdk.onQuery;
        r.sdk.onQuery = (q) => {
          original?.(q);
          const emit = q.emit.bind(q);
          q.emit = (m) => emit(m.type === "system" && m.subtype === "init" ? { ...m, skills: opts.skills ?? [], mcp_servers: opts.mcp ?? [] } : m);
          const prev = q.onPush;
          q.onPush = (m) => {
            prev?.(m);
            if (m.shouldQuery === false || opts.noReply) return;
            q.emit({ type: "system", subtype: "init", tools: opts.lateTools ?? [], permissionMode: "dontAsk", mcp_servers: [], skills: [] });
            q.emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "独立回答正文", total_cost_usd: 0.52,
              usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 }, ...opts.result });
          };
        };
      },
    });
  }
  const question = (beforeSend: () => void, onUsage: (u: RunnerAnswerUsage) => void = () => {}) => ({ systemPrompt: "你是只回答文字的助手。", prompt: "/不要展开命令 @私有文件", model: null, effort: null, beforeSend, onUsage });

  it("同一短命 query 先锁定、同步授权、再发送；无工具、MCP、技能、记忆或记录", async () => {
    const x = setup({ launch: { costSource: "agent_reported" } });
    let checks = 0;
    const usage: RunnerAnswerUsage[] = [];
    const text = await x.driver.answer!(input(), question(() => {
      checks++;
      expect(x.sims[0]!.q.pushed).toHaveLength(1);
      expect(x.sims[0]!.q.pushed[0]!.shouldQuery).toBe(false);
      expect(x.p.runners[0]!.requests("answer.run")).toHaveLength(0);
    }, (u) => usage.push(u)));
    expect(text).toBe("独立回答正文");
    expect(checks).toBe(1);
    const r = x.p.runners[0]!;
    expect(r.requests("answer.prepare")[0]!.params).not.toHaveProperty("prompt");
    expect(r.requests("answer.run")).toHaveLength(1);
    expect(r.requests("session.open")).toHaveLength(0);
    expect(r.requests("oneshot.run")).toHaveLength(0);
    const q = x.sims[0]!.q;
    expect(q.options).toMatchObject({ tools: [], allowedTools: [], permissionMode: "dontAsk", mcpServers: {}, strictMcpConfig: true,
      skills: [], settingSources: [], settings: { autoMemoryEnabled: false }, persistSession: false, maxTurns: 1 });
    expect(q.options.resume).toBeUndefined();
    expect(q.options.additionalDirectories).toBeUndefined();
    expect(q.pushed.at(-1)).toMatchObject({ client_composed: true, message: { content: question(() => {}).prompt } });
    expect(usage).toEqual([{ inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0, costUsd: 0.02 }]);
    expect(x.stats.released).toBe(1);
    expect(q.closed).toBe(true);
    expect(x.p.terminated).toContainEqual({ processId: "proc_1", reason: "stop" });
  });

  it.each([{ tools: ["Bash"] }, { mcp: [{ name: "unexpected", status: "connected" }] }, { skills: ["unexpected"] }, { permissionMode: "default" }])("锁定失败不授权、不发送、不降级：%j", async (opts) => {
    const x = setup(opts);
    let checks = 0;
    await expect(x.driver.answer!(input(), question(() => { checks++; }))).rejects.toThrow("dot_tools_not_locked");
    expect(checks).toBe(0);
    expect(x.sims[0]!.q.pushed).toHaveLength(1);
    expect(x.p.runners[0]!.requests("answer.run")).toHaveLength(0);
    expect(x.stats.released).toBe(1);
    expect(x.sims[0]!.q.closed).toBe(true);
  });

  it("授权复核抛错保留原异常，问题不发送并收回令牌", async () => {
    const x = setup();
    const error = new Error("authorization revoked");
    await expect(x.driver.answer!(input(), question(() => { throw error; }))).rejects.toBe(error);
    expect(x.p.runners[0]!.requests("answer.run")).toHaveLength(0);
    expect(x.sims[0]!.q.pushed).toHaveLength(1);
    expect(x.stats.released).toBe(1);
  });

  it("授权复核同步取消时不发问题", async () => {
    const x = setup();
    const ac = new AbortController();
    await expect(x.driver.answer!(input(), { ...question(() => ac.abort()), signal: ac.signal })).rejects.toThrow("取消");
    expect(x.p.runners[0]!.requests("answer.run")).toHaveLength(0);
    expect(x.stats.released).toBe(1);
    expect(x.sims[0]!.q.closed).toBe(true);
  });

  it("已经取消不读取 launch、不起进程", async () => {
    const x = setup();
    const ac = new AbortController(); ac.abort();
    await expect(x.driver.answer!(input(), { ...question(() => { throw new Error("不应授权"); }), signal: ac.signal })).rejects.toThrow("取消");
    expect(x.launches).toEqual([]);
    expect(x.p.specs).toEqual([]);
  });

  it("launch 迟于取消完成时收回新凭据且不起进程", async () => {
    let resolveLaunch!: (l: ClaudeDotLaunch) => void;
    const pending = new Promise<ClaudeDotLaunch>((resolve) => { resolveLaunch = resolve; });
    const x = setup({ deps: { launch: () => pending } });
    const ac = new AbortController();
    const done = x.driver.answer!(input(), { ...question(() => { throw new Error("不应授权"); }), signal: ac.signal });
    ac.abort();
    await expect(done).rejects.toThrow("取消");
    resolveLaunch(x.launch);
    await tick();
    expect(x.stats.released).toBe(1);
    expect(x.p.specs).toEqual([]);
  });

  it("总超时作废令牌并结束等待模型的进程", async () => {
    const timers = new ManualTimers();
    const x = setup({ noReply: true, deps: { timers, summaryTimeoutMs: () => 300_000 } });
    const done = x.driver.answer!(input(), question(() => {}));
    await tick(20);
    expect(x.p.runners[0]!.requests("answer.run")).toHaveLength(1);
    timers.fireAll();
    await expect(done).rejects.toThrow("超时");
    expect(x.stats.released).toBe(1);
    expect(x.sims[0]!.q.closed).toBe(true);
  });

  it("用量回调抛错会拒绝回答并清理，不从通知处理器逸出", async () => {
    const x = setup();
    const error = new Error("usage store unavailable");
    await expect(x.driver.answer!(input(), question(() => {}, () => { throw error; }))).rejects.toBe(error);
    expect(x.stats.released).toBe(1);
    expect(x.sims[0]!.q.closed).toBe(true);
  });

  it("发送后取消立即作废令牌并结束 runner", async () => {
    const x = setup({ noReply: true });
    const ac = new AbortController();
    const done = x.driver.answer!(input(), { ...question(() => {}), signal: ac.signal });
    await tick(20);
    expect(x.p.runners[0]!.requests("answer.run")).toHaveLength(1);
    ac.abort();
    expect(x.stats.released).toBe(1);
    await expect(done).rejects.toThrow("取消");
    expect(x.sims[0]!.q.closed).toBe(true);
  });

  it("失败终态仍报告可靠用量，代理计价不重复报告 SDK 花费", async () => {
    const x = setup({ result: { is_error: true, terminal_reason: "api_error", api_error_status: 402, result: "API Error: 402 opendots_budget_cap: cap" } });
    const usage: RunnerAnswerUsage[] = [];
    await expect(x.driver.answer!(input(), question(() => {}, (u) => usage.push(u)))).rejects.toThrow();
    expect(usage).toEqual([{ inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0 }]);
    expect(x.stats.released).toBe(1);
  });

  it("缺失用量不伪造零；发送轮次再次出现工具时停止且不降级", async () => {
    const x = setup({ result: { usage: {}, total_cost_usd: undefined } });
    const usage: RunnerAnswerUsage[] = [];
    await x.driver.answer!(input(), question(() => {}, (u) => usage.push(u)));
    expect(usage).toEqual([]);
    const bad = setup({ lateTools: ["Read"] });
    await expect(bad.driver.answer!(input(), question(() => {}))).rejects.toThrow("dot_tools_not_locked");
    expect(bad.p.runners).toHaveLength(1);
    expect(bad.sims[0]!.q.closed).toBe(true);
  });

  it("旧 runner 缺少能力时直接失败", async () => {
    const x = setup({ runner: () => ({ rewrite: (f) => f.result && typeof f.result === "object" && "features" in f.result ? { ...f, result: { ...f.result, features: ["dot", "remote"] } } : f }) });
    await expect(x.driver.answer!(input(), question(() => { throw new Error("不应授权"); }))).rejects.toThrow("不支持独立回答");
    expect(x.p.runners[0]!.requests("answer.prepare")).toHaveLength(0);
    expect(x.stats.released).toBe(1);
  });
});

/** 跑完一轮：开头、一次只有文字的采样、result。 */
function oneSample(sim: CliSim, uuid: string, delta = 0.1, over: Partial<SdkResultMessage> = {}): void {
  sim.begin(uuid);
  sim.sample(`msg_${uuid}`, [{ type: "text", text: "好" }], { input: 10, output: 2 });
  sim.end(uuid, delta, over);
}

describe("驱动", () => {
  it("种类、能力照 2.4 的表", () => {
    const { driver } = rig();
    expect(driver.kind).toBe("claude");
    expect(driver.capabilities).toBe(CLAUDE_DOT_CAPABILITIES);
    expect(CLAUDE_DOT_CAPABILITIES).toEqual({
      steerWhileToolRunning: true,
      steerSources: "user",
      append: true,
      reseedVia: "hook",
      compactInstructions: true,
      summary: "oneshot_runner",
      appliesContextWindow: false,
    });
  });
});

describe("开会话", () => {
  it("经进程管理器起 runner，归属这个 Dot；runner 自己的环境里没有密钥；协议 2；session.open 是 Dot 模式的整套参数", async () => {
    const x = await opened({ launch: { env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-direct", ANTHROPIC_BASE_URL: "https://api.anthropic.com" }, modelApi: null, costSource: "agent_reported" } });
    const inp = input();
    expect(x.p.specs).toEqual([
      {
        machine: { kind: "local" },
        owner: { kind: "dot", id: "dot_1" },
        agentId: null,
        generation: 4,
        command: "/usr/bin/node",
        args: ["/opt/opendots/claude-runner/main.ts", "--sdk", sdkEntry],
        cwd: inp.dirs.cwd,
        env: { PATH: "/bin" },
      },
    ]);
    expect(x.r.requests("initialize")[0]?.params).toEqual({ protocolVersion: 2, sdkPath: sdkEntry, executable: null });
    const open = x.r.requests("session.open")[0]?.params as Record<string, unknown>;
    expect(open).toEqual({
      role: "dot",
      dotId: "dot_1",
      generation: 4,
      cwd: inp.dirs.cwd,
      model: "claude-sonnet-5-5",
      reasoningEffort: "high",
      // Claude 进程的环境（直接给真密钥时含密钥和上游地址），由 runner 另拼
      env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-direct", ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      tmpDir: inp.dirs.tmpDir,
      mcpServers: [{ name: "opendots_dot", url: "http://127.0.0.1:5000/dot-mcp", bearerToken: "tok-dot" }],
      sessionId: "00000000-0000-4000-8000-000000000001",
      resume: null,
      auth: "api_key",
      configDir: path.join(dir, "dots", "dot_1", "claude", "config"),
      modelApi: null,
      clientApp: "opendots/0.5.0",
      dot: {
        systemPrompt: "你是 Dot。",
        allowedTools: [...DOT_TOOLS],
        disallowedTools: [...CLAUDE_BUILTIN_TOOLS_2_1_326],
        preserveInstructions: expect.stringContaining("在办的任务"),
        cacheTtl: "1h",
        reseedMaxChars: 50,
        checkText: CLAUDE_DOT_CHECK_TEXT,
        mcpTimeoutMs: 120_000,
      },
    });
    // Dot 模式不带拒绝读取清单（Dot 没有读文件的工具，m5-spec 4.4）
    expect(open).not.toHaveProperty("denyRead");
    const configStat = fs.statSync(path.join(dir, "dots", "dot_1", "claude", "config"));
    expect(configStat.isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(configStat.mode & 0o777).toBe(0o700);
    expect(x.result).toEqual({
      nativeThreadId: "00000000-0000-4000-8000-000000000001",
      contextWindow: 200_000,
      autoCompactLimit: 167_000,
      selfCheck: { ok: true, message: null, visibleTools: [...DOT_TOOLS] },
      costSource: "agent_reported",
      version: "2.1.326 (SDK 0.3.326)",
    });
    // 开会话核对那条不发请求，带 client_composed
    expect(x.sim.q.pushed[0]).toMatchObject({ shouldQuery: false, client_composed: true, message: { content: CLAUDE_DOT_CHECK_TEXT } });
    expect(x.sim.q.contextUsageCalls).toEqual([{ detail: "summary" }]);
    expect(x.stats.released).toBe(0);
  });

  it("订阅登录：不带代理，花费来源照条目给", async () => {
    const x = await opened({ launch: { auth: "subscription", configDir: path.join(dir, "sub"), modelApi: { baseUrl: "http://x", token: "t" }, costSource: "unmetered" } });
    expect(x.r.requests("session.open")[0]?.params).toMatchObject({ modelApi: null });
    expect(x.result.costSource).toBe("unmetered");
    // 订阅登录用条目的配置目录，不由驱动建
    expect(fs.existsSync(path.join(dir, "sub"))).toBe(false);
  });

  it("恢复：传 resume、不传 sessionId，返回同一个编号", async () => {
    const x = await opened({}, input({ nativeThreadId: "bbbbbbbb-2222-4222-8222-000000000001" }));
    expect(x.r.requests("session.open")[0]?.params).toMatchObject({ sessionId: null, resume: { nativeThreadId: "bbbbbbbb-2222-4222-8222-000000000001" } });
    expect(x.result.nativeThreadId).toBe("bbbbbbbb-2222-4222-8222-000000000001");
  });

  const notFound = (r: InProcessRunner, _sim: CliSim, i: number) => {
    if (i !== 0) return;
    const orig = r.sdk.onQuery;
    let n = 0;
    r.sdk.onQuery = (q) => {
      orig?.(q);
      if (n++ === 0) q.initError = new Error("No conversation found with session ID: bbbbbbbb-2222-4222-8222-000000000001");
    };
  };

  it("恢复时会话记录不在 → resume_failed，结束进程、作废令牌", async () => {
    const x = rig({ prepare: notFound });
    const e = await x.driver.open(input({ nativeThreadId: "bbbbbbbb-2222-4222-8222-000000000001" })).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ClaudeDotOpenError);
    expect((e as ClaudeDotOpenError).brainError).toBe("resume_failed");
    expect(x.p.terminated).toEqual([{ processId: "proc_1", reason: "stop" }]);
    expect(x.stats.released).toBe(1);
  });

  it("预先生成的编号还没开成过（pending）→ 找不到时用同一个编号新开", async () => {
    const x = await opened({ prepare: notFound, launch: { nativeThreadPending: true } }, input({ nativeThreadId: "bbbbbbbb-2222-4222-8222-000000000001" }));
    const opens = x.r.requests("session.open").map((f) => f.params as Record<string, unknown>);
    expect(opens.map((o) => [o.sessionId, o.resume])).toEqual([
      [null, { nativeThreadId: "bbbbbbbb-2222-4222-8222-000000000001" }],
      ["bbbbbbbb-2222-4222-8222-000000000001", null],
    ]);
    expect(x.result).toMatchObject({ nativeThreadId: "bbbbbbbb-2222-4222-8222-000000000001", selfCheck: { ok: true } });
    expect(x.p.specs).toHaveLength(1);
  });

  it("init 里多了自带工具 → selfCheck 不过，关掉进程、作废令牌，照样返回", async () => {
    const x = rig({ prepare: (_r, sim) => (sim.silentInit = { tools: [...DOT_TOOLS, "Bash"] }) });
    const { session, result } = await x.driver.open(input());
    expect(result.selfCheck.ok).toBe(false);
    expect(result.selfCheck.message).toContain("自带工具没有关干净");
    expect(result.selfCheck.visibleTools).toEqual([...DOT_TOOLS, "Bash"]);
    expect(x.p.terminated).toEqual([{ processId: "proc_1", reason: "stop" }]);
    expect(x.stats.released).toBe(1);
    await expect(session.deliver("x", "turn")).rejects.toThrow("已经关闭");
  });

  it("opendots_dot 没连上 → selfCheck 不过，原因写 MCP", async () => {
    const x = rig({ prepare: (_r, sim) => (sim.silentInit = { mcp: "failed" }) });
    const { result } = await x.driver.open(input());
    expect(result.selfCheck).toMatchObject({ ok: false, message: expect.stringContaining("opendots_dot") });
    expect(x.stats.released).toBe(1);
  });

  it("runner 是协议 v1 的旧版 → config_rejected，提示重新安装，不发 session.open", async () => {
    const x = rig({ runner: () => ({ rewrite: (f) => (f.id === 1 && f.result ? { ...f, result: { ...(f.result as object), protocolVersion: 1 } } : f) }) });
    const e = await x.driver.open(input()).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ClaudeDotOpenError);
    expect((e as ClaudeDotOpenError).brainError).toBe("config_rejected");
    expect((e as Error).message).toContain("runner 版本不对，请在条目里重新安装");
    expect(x.p.last.requests("session.open")).toEqual([]);
    expect(x.p.terminated).toHaveLength(1);
    expect(x.stats.released).toBe(1);
  });

  it("runner 没有 dot 特性 → config_rejected", async () => {
    const x = rig({ runner: () => ({ rewrite: (f) => (f.id === 1 && f.result ? { ...f, result: { ...(f.result as object), features: [] } } : f) }) });
    const e = await x.driver.open(input()).catch((err: unknown) => err);
    expect((e as ClaudeDotOpenError).brainError).toBe("config_rejected");
    expect((e as Error).message).toContain("重新安装");
  });

  it("SDK 没装 → config_rejected，不起进程、不取启动参数", async () => {
    const x = rig({ deps: { sdkEntry: () => null } });
    const e = await x.driver.open(input()).catch((err: unknown) => err);
    expect((e as ClaudeDotOpenError).brainError).toBe("config_rejected");
    expect((e as Error).message).toContain("还没有安装 Claude Agent SDK");
    expect(x.p.specs).toEqual([]);
    expect(x.launches).toEqual([]);
  });

  it("CLI 没起来（不是找不到会话）→ 不带 brainError（运行时退避重试）", async () => {
    const x = rig({ prepare: (r) => (r.sdk.onQuery = (q) => (q.initError = new Error("spawn claude ENOENT"))) });
    const e = await x.driver.open(input()).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ClaudeDotOpenError);
    expect((e as ClaudeDotOpenError).brainError).toBeUndefined();
    expect(x.stats.released).toBe(1);
  });
});

describe("一轮", () => {
  it("deliver turn 带 client_composed；事件照 DotBrainEvent：delivered 用 uuid、按采样的用量、tool_result 的 data 是 {content, isError}；代理时不给 costUsd", async () => {
    const x = await opened();
    const h = await x.s.deliver("批 1", "turn");
    expect(h).toEqual({ handle: "00000000-0000-4000-8000-000000000002" });
    await tick(2);
    expect(x.sim.q.pushed.at(-1)).toMatchObject({ uuid: h.handle, client_composed: true, message: { content: "批 1" } });
    x.sim.begin(h.handle);
    x.sim.sample(
      "msg_1",
      [
        { type: "thinking", thinking: "想一想" },
        { type: "text", text: "我先看看" },
        { type: "tool_use", id: "tu_1", name: "mcp__opendots_dot__board_read", input: { scope: "all" } },
      ],
      { input: 100, output: 40, cacheRead: 1000, cacheWrite: 20 },
    );
    x.sim.toolResult("tu_1", "板子内容");
    x.sim.sample("msg_2", [{ type: "text", text: "好了" }], { input: 30, output: 5, cacheRead: 1200 });
    x.sim.end(h.handle, 0.25);
    await tick(5);
    expect(kinds(x.events)).toEqual([
      "turn.started",
      "delivered",
      "item:reasoning",
      "item:assistant_text",
      "item:tool_call",
      "usage",
      "item:tool_result",
      "item:assistant_text",
      "usage",
      "turn.ended",
    ]);
    expect(x.events[1]).toEqual({ type: "delivered", handle: h.handle });
    expect(x.events[4]).toEqual({ type: "item", item: { kind: "tool_call", nativeId: "tu_1", text: null, tool: "board_read", data: { scope: "all" } } });
    expect(x.events[5]).toEqual({
      type: "usage",
      quality: "exact",
      contextTokens: 1160,
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 1000,
      cacheWriteTokens: 20,
      window: 200_000,
      autoCompactLimit: 167_000,
    });
    expect(x.events[6]).toEqual({ type: "item", item: { kind: "tool_result", nativeId: "tu_1", text: "板子内容", tool: "board_read", data: { content: "板子内容", isError: false } } });
    expect(x.events[9]).toEqual({ type: "turn.ended", status: "completed", errorKind: null, message: null });
    expect(await x.s.contextUsage()).toEqual({ contextTokens: 1235, window: 200_000, autoCompactLimit: 167_000 });
  });

  it("直接给真密钥（agent_reported）：turn.ended 带这一轮的花费差值，第二轮是和第一轮的差", async () => {
    const x = await opened({ launch: { costSource: "agent_reported" } });
    const a = await x.s.deliver("批 1", "turn");
    oneSample(x.sim, a.handle, 0.25);
    await tick(5);
    expect(x.events.at(-1)).toEqual({ type: "turn.ended", status: "completed", errorKind: null, message: null, costUsd: 0.25 });
    const b = await x.s.deliver("批 2", "turn");
    oneSample(x.sim, b.handle, 0.1);
    await tick(5);
    expect(x.events.at(-1)).toMatchObject({ costUsd: 0.1 });
  });

  it("有一轮在跑时 deliver turn → turn_active（不推 delivered）；steer 用 next 插进这一轮；没有一轮时 steer → no_active_turn", async () => {
    const x = await opened();
    expect(await x.s.deliver("z", "steer")).toMatchObject({ rejected: "no_active_turn" });
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    await tick(3);
    const again = await x.s.deliver("批 2", "turn");
    expect(again.rejected).toBe("turn_active");
    const st = await x.s.deliver("你的话", "steer");
    expect(st.rejected).toBeUndefined();
    await tick(2);
    expect(x.sim.q.pushed.at(-1)).toMatchObject({ uuid: st.handle, priority: "next", client_composed: true, message: { content: "你的话" } });
    expect(x.r.requests("turn.steer")[0]?.params).toMatchObject({ turnId: a.handle, uuid: st.handle });
    x.sim.end(a.handle, 0, { user_message_uuids: [st.handle] });
    await tick(5);
    const delivered = x.events.filter((e) => e.type === "delivered").map((e) => (e as { handle: string }).handle);
    expect(delivered).toEqual([a.handle, st.handle]);
    expect(delivered).not.toContain(again.handle);
  });

  it("自带工具在采样一开始就报 builtin_tool（CLI 里的全名）", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    x.sim.q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10 } } } });
    x.sim.q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_b", name: "Bash", input: {} } } });
    await tick(4);
    expect(x.events.at(-1)).toEqual({ type: "item", item: { kind: "builtin_tool", nativeId: "tu_b", text: null, tool: "Bash", data: {} } });
  });

  it("中断：turn.interrupt 打这一轮；没有一轮时什么都不做", async () => {
    const x = await opened();
    await x.s.interrupt();
    expect(x.r.requests("turn.interrupt")).toEqual([]);
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    await tick(2);
    await x.s.interrupt();
    expect(x.r.requests("turn.interrupt")[0]?.params).toEqual({ turnId: a.handle });
    expect(x.sim.q.interruptCalls).toEqual([1]);
  });

  it("append：不发请求的一条（带 client_composed），不算一轮", async () => {
    const x = await opened();
    await x.s.append!("外部内容的全文");
    expect(x.sim.q.pushed.at(-1)).toMatchObject({ shouldQuery: false, client_composed: true, message: { content: "外部内容的全文" } });
    await tick(3);
    expect(x.events).toEqual([]);
  });
});

describe("出错和额度", () => {
  it("代理的花费上限（402 opendots_budget_cap:）→ errorKind budget", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    x.sim.q.emit({
      type: "assistant",
      parent_tool_use_id: null,
      error: "unknown",
      message: { id: "e1", content: [{ type: "text", text: "API Error: 402 opendots_budget_cap: this Dot reached its spending cap for today." }] },
    });
    x.sim.end(a.handle, 0, { is_error: true, result: "API Error: 402 opendots_budget_cap: this Dot reached its spending cap for today." });
    await tick(5);
    expect(x.events.at(-1)).toMatchObject({ type: "turn.ended", status: "failed", errorKind: "budget" });
    expect(x.events.some((e) => e.type === "limit.reached")).toBe(false);
  });

  it("订阅额度普通读数贯通 runner 和适配器，100% 不替代到限通知", async () => {
    const x = await opened({ launch: { auth: "subscription", configDir: path.join(dir, "sub"), modelApi: null, costSource: "unmetered" } });
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    x.sim.q.emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", utilization: 1, resetsAt: 1_800_000_000, rateLimitType: "five_hour" } });
    await tick(5);
    expect(x.events.filter(e => e.type === "account.updated")).toEqual([
      { type: "account.updated", usedPercent: 100, resetsAt: "2027-01-15T08:00:00.000Z", raw: { status: "allowed_warning", utilization: 1, resetsAt: 1_800_000_000, rateLimitType: "five_hour" } },
    ]);
    expect(x.events.some(e => e.type === "limit.reached")).toBe(false);
  });

  it("订阅登录被限流 → 先 limit.reached（带恢复时间）再 turn.ended usage_limit", async () => {
    const x = await opened({ launch: { auth: "subscription", configDir: path.join(dir, "sub"), modelApi: null, costSource: "unmetered" } });
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    x.sim.q.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 } });
    x.sim.q.emit({ type: "assistant", parent_tool_use_id: null, error: "rate_limit", message: { id: "e1", content: [{ type: "text", text: "limit" }] } });
    x.sim.end(a.handle, 0, { is_error: true, result: "limit" });
    await tick(5);
    expect(x.events.slice(-2)).toEqual([
      { type: "limit.reached", resetsAt: "2027-01-15T08:00:00.000Z" },
      expect.objectContaining({ type: "turn.ended", status: "failed", errorKind: "usage_limit" }),
    ]);
  });

  it("CLI 自己在重试 → retrying", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    x.sim.q.emit({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1242, error_status: 529, error: "overloaded" });
    await tick(4);
    expect(x.events.at(-1)).toEqual({ type: "retrying", attempt: 2 });
  });

  it("会话中途 init 多了工具 → 先按失败结束这一轮，再推 exited，reason 以 dot_tools_not_locked 开头（运行时直接进 error）", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle, { tools: [...DOT_TOOLS, "Read"] });
    await tick(8);
    expect(x.events.slice(-2)).toEqual([
      expect.objectContaining({ type: "turn.ended", status: "failed", errorKind: "other", message: expect.stringMatching(/^dot_tools_not_locked：/) as unknown }),
      { type: "exited", code: 1, reason: expect.stringMatching(/^dot_tools_not_locked：Claude 的自带工具没有关干净，这一轮已经停下：.*Read/) as unknown },
    ]);
    expect(CLAUDE_DOT_LOCK_EXIT_CODES.some((c) => (x.events.at(-1) as { reason: string }).reason.startsWith(`${c}：`))).toBe(true);
    expect(x.stats.released).toBe(1);
    await expect(x.s.deliver("x", "turn")).rejects.toThrow();
  });

  it("会话中途 opendots_dot 断开了 → 同样先结束这一轮，exited 的 reason 以 mcp_not_connected 开头", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle, { mcp: "failed" });
    await tick(8);
    expect(x.events.slice(-2)).toEqual([
      expect.objectContaining({ type: "turn.ended", status: "failed", errorKind: "other", message: expect.stringMatching(/^mcp_not_connected：/) as unknown }),
      { type: "exited", code: 1, reason: expect.stringMatching(/^mcp_not_connected：Claude 和 OpenDots 的 MCP 服务 opendots_dot 断开了/) as unknown },
    ]);
  });

  it("没有一轮在跑时中途核对不过（比如追加那一段）→ 只推 exited，reason 同样以协议码开头", async () => {
    const x = await opened();
    x.sim.silentInit = { tools: [...DOT_TOOLS, "Bash"] };
    await x.s.append!("补一段").catch(() => {});
    await tick(8);
    expect(x.events.filter((e) => e.type === "turn.ended")).toEqual([]);
    expect(x.events.at(-1)).toEqual({ type: "exited", code: 1, reason: expect.stringMatching(/^dot_tools_not_locked：/) as unknown });
  });

  it("复审 B-LOCK-1、B1：中途多了 Bash 或 Read、opendots_dot 断开 → exited.reason 都以协议码开头", async () => {
    const cases: [Parameters<CliSim["begin"]>[1], RegExp][] = [
      [{ tools: [...DOT_TOOLS, "Bash"] }, /^dot_tools_not_locked/],
      [{ tools: [...DOT_TOOLS, "Read"] }, /^dot_tools_not_locked/],
      [{ mcp: "failed" }, /^mcp_not_connected/],
    ];
    for (const [init, code] of cases) {
      const x = await opened();
      const a = await x.s.deliver("批 1", "turn");
      x.sim.begin(a.handle, init);
      await tick(8);
      const ex = x.events.find((e) => e.type === "exited") as Extract<DotBrainEvent, { type: "exited" }> | undefined;
      expect(ex).toBeDefined();
      expect(ex!.reason).toMatch(code);
    }
  });

  it("进程意外退出 → exited、作废令牌；close() 引起的不推 exited", async () => {
    const x = await opened();
    x.sim.q.end();
    await tick(8);
    expect(x.events.at(-1)).toMatchObject({ type: "exited", code: 1 });
    expect(x.stats.released).toBe(1);
    const y = await opened();
    await y.s.close();
    await tick(5);
    expect(y.events).toEqual([]);
    expect(y.r.requests("session.close")).toHaveLength(1);
    expect(y.p.terminated).toEqual([{ processId: "proc_1", reason: "stop" }]);
    expect(y.stats.released).toBe(1);
    await y.s.close();
    expect(y.stats.released).toBe(1);
  });
});

describe("压缩和补回", () => {
  it("compact 带要求和补回内容：/compact 不带 client_composed，钩子直接回补回内容；by opendots", async () => {
    const x = await opened();
    await x.s.compact("按 OpenDots 的格式摘要", "状态板");
    await tick(2);
    const pushed = x.sim.q.pushed.at(-1)!;
    expect(pushed.message.content).toBe("/compact 按 OpenDots 的格式摘要");
    expect(pushed.client_composed).toBeUndefined();
    x.sim.q.emit(lifecycle(pushed.uuid, "started"));
    x.sim.q.emit({ type: "system", subtype: "status", status: "compacting" });
    await tick(2);
    // 压缩中插话 → not_steerable
    expect(await x.s.deliver("你的话", "steer")).toMatchObject({ rejected: "not_steerable" });
    expect(await hook(x.sim, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() })).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "状态板" },
    });
    x.sim.q.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 150_000, post_tokens: 9000 } });
    x.sim.q.emit({ type: "system", subtype: "status", status: null, compact_result: "success" });
    x.sim.end(pushed.uuid, 0.03, { num_turns: 0, result: "" });
    await tick(5);
    expect(x.events.filter((e) => e.type !== "item")).toEqual([
      { type: "turn.started" },
      expect.objectContaining({ type: "usage", quality: "estimate", contextTokens: 9000, inputTokens: null }),
      { type: "compaction", by: "opendots", ok: true, preTokens: 150_000, postTokensEstimate: 9000 },
      { type: "turn.ended", status: "completed", errorKind: null, message: null },
    ]);
    expect(x.r.requests("session.append")).toEqual([]);
    // 成功的压缩推一条标记条目（m5-spec 2.9）：没问核心，就在压缩后的估计读数之前。
    const kinds = x.events.map((e) => (e.type === "item" ? `item:${e.item.kind}` : e.type));
    expect(kinds.slice(kinds.indexOf("item:compaction"))).toEqual(["item:compaction", "usage", "compaction", "turn.ended"]);
    expect(x.events.find((e) => e.type === "item" && e.item.kind === "compaction")).toEqual({
      type: "item",
      item: { kind: "compaction", nativeId: null, text: null, tool: null, data: null },
    });
  });

  it("补回内容超过 reseedMaxChars：钩子回兜底的一句，这一轮的 turn.ended 之前用 session.append 追加全文", async () => {
    const x = await opened();
    const long = "长".repeat(51);
    await x.s.compact("摘要", long);
    await tick(2);
    const u = x.sim.q.pushed.at(-1)!.uuid;
    expect(await hook(x.sim, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() })).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: RESEED_FALLBACK_TEXT },
    });
    x.sim.q.emit(lifecycle(u, "started"));
    x.sim.q.emit({ type: "system", subtype: "status", status: null, compact_result: "success" });
    let appendedBeforeEnd: boolean | null = null;
    x.s.onEvent((e) => {
      if (e.type === "turn.ended") appendedBeforeEnd = x.r.requests("session.append").length === 1;
    });
    x.sim.end(u, 0, { num_turns: 0, result: "" });
    await tick(10);
    expect(x.r.requests("session.append")[0]?.params).toMatchObject({ text: long });
    expect(x.sim.q.pushed.at(-1)).toMatchObject({ shouldQuery: false, client_composed: true, message: { content: long } });
    expect(appendedBeforeEnd).toBe(true);
    expect(x.events.at(-1)).toMatchObject({ type: "turn.ended", status: "completed" });
  });

  /** 开一次主动压缩，返回它推的那条 uuid（CLI 已经回了开始和"压缩中"）。 */
  async function startCompact(x: Awaited<ReturnType<typeof opened>>, reseed: string): Promise<string> {
    await x.s.compact("摘要", reseed);
    await tick(2);
    const u = x.sim.q.pushed.at(-1)!.uuid;
    x.sim.q.emit(lifecycle(u, "started"));
    x.sim.q.emit({ type: "system", subtype: "status", status: "compacting" });
    return u;
  }

  /** 压缩成功的那段：钩子（超长时回兜底的一句）、边界、success、result。 */
  async function finishCompactOk(x: Awaited<ReturnType<typeof opened>>, u: string, pre = 150_000, post = 9000): Promise<void> {
    await hook(x.sim, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    x.sim.q.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: pre, post_tokens: post } });
    x.sim.q.emit({ type: "system", subtype: "status", status: null, compact_result: "success" });
    x.sim.end(u, 0, { num_turns: 0, result: "" });
    await tick(10);
  }

  const appended = (x: Awaited<ReturnType<typeof opened>>): string[] => x.r.requests("session.append").map((f) => (f.params as { text: string }).text);

  it("复审 B2：主动压缩失败（compact_result failed）→ 不追加补回的全文", async () => {
    const x = await opened();
    const long = "长".repeat(51);
    const u = await startCompact(x, long);
    x.sim.q.emit({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "Not enough messages to compact" });
    x.sim.end(u, 0, { num_turns: 0, result: "", is_error: true });
    await tick(10);
    expect(x.events.filter((e) => e.type === "compaction")).toEqual([{ type: "compaction", by: "opendots", ok: false, preTokens: null, postTokensEstimate: null }]);
    expect(x.events.at(-1)).toMatchObject({ type: "turn.ended", status: "failed" });
    expect(x.r.requests("session.append")).toEqual([]);
  });

  it("复审 B2：失败后重试成功 → 全文只追加一次（在重试那一轮的 turn.ended 之前）", async () => {
    const x = await opened();
    const long = "长".repeat(51);
    const u1 = await startCompact(x, long);
    x.sim.q.emit({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "Not enough messages to compact" });
    x.sim.end(u1, 0, { num_turns: 0, result: "", is_error: true });
    await tick(10);
    expect(appended(x)).toEqual([]);
    const u2 = await startCompact(x, long);
    let atEnd: string[] | null = null;
    x.s.onEvent((e) => {
      if (e.type === "turn.ended") atEnd = appended(x);
    });
    await finishCompactOk(x, u2);
    expect(x.events.filter((e) => e.type === "compaction").map((e) => (e as { ok: boolean }).ok)).toEqual([false, true]);
    expect(appended(x)).toEqual([long]);
    expect(atEnd).toEqual([long]);
  });

  it("复审 B2：主动压缩被打断 → 不追加；之后一次成功的压缩只追加它自己的补回内容", async () => {
    const x = await opened();
    const first = "一".repeat(51);
    const u1 = await startCompact(x, first);
    await tick(2);
    await x.s.interrupt();
    expect(x.r.requests("turn.interrupt")[0]?.params).toEqual({ turnId: `compact-${u1}` });
    x.sim.end(u1, 0, { num_turns: 0, result: "", terminal_reason: "aborted_streaming" });
    await tick(10);
    expect(x.events.filter((e) => e.type === "compaction")).toEqual([expect.objectContaining({ ok: false })]);
    expect(x.events.at(-1)).toMatchObject({ type: "turn.ended", status: "interrupted" });
    expect(appended(x)).toEqual([]);
    const second = "二".repeat(51);
    const u2 = await startCompact(x, second);
    await finishCompactOk(x, u2);
    expect(appended(x)).toEqual([second]);
    // 再来一轮普通的，不会再追加
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    x.sim.end(a.handle, 0);
    await tick(8);
    expect(appended(x)).toEqual([second]);
  });

  it("复审 B3：压缩成功后 contextUsage 不再给压缩前的精确读数，下一次真实读数之后才有", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    x.sim.sample("msg_1", [{ type: "text", text: "好" }], { input: 170_000, output: 10 });
    x.sim.end(a.handle, 0);
    await tick(6);
    expect((await x.s.contextUsage())?.contextTokens).toBe(170_010);
    const u = await startCompact(x, "板");
    await finishCompactOk(x, u, 170_010, 9000);
    expect(x.events.some((e) => e.type === "compaction" && e.ok)).toBe(true);
    expect((await x.s.contextUsage())?.contextTokens).toBeNull();
    // 下一次采样的真实读数
    const b = await x.s.deliver("批 2", "turn");
    x.sim.begin(b.handle);
    x.sim.sample("msg_2", [{ type: "text", text: "好" }], { input: 12_000, output: 5 });
    x.sim.end(b.handle, 0);
    await tick(6);
    expect((await x.s.contextUsage())?.contextTokens).toBe(12_005);
  });

  it("自动压缩：钩子问补什么 → reseed.requested，respondReseed 回给它；by brain", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    expect(await hook(x.sim, "PreCompact")({ hook_event_name: "PreCompact", trigger: "auto", custom_instructions: null }, undefined, { signal: signal() })).toEqual({
      systemMessage: expect.stringContaining("在办的任务"),
    });
    const p = hook(x.sim, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    await tick(4);
    const req = x.events.find((e) => e.type === "reseed.requested") as Extract<DotBrainEvent, { type: "reseed.requested" }>;
    expect(req).toMatchObject({ type: "reseed.requested", trigger: "auto" });
    await x.s.respondReseed(req.requestId, "现渲染的板子");
    expect(await p).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "现渲染的板子" } });
    x.sim.q.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 170_000, post_tokens: 12_000 } });
    await tick(4);
    expect(x.events.at(-1)).toEqual({ type: "compaction", by: "brain", ok: true, preTokens: 170_000, postTokensEstimate: 12_000 });
    x.sim.end(a.handle, 0);
    await tick(5);
    expect(x.r.requests("session.append")).toEqual([]);
    // 标记条目只推一条，在 reseed.requested 之前（补发那条消息落在标记之后，m5-spec 2.9、2.11）。
    const kinds = x.events.map((e) => (e.type === "item" ? `item:${e.item.kind}` : e.type)).filter((k) => k === "item:compaction" || k === "reseed.requested" || k === "compaction");
    expect(kinds).toEqual(["item:compaction", "reseed.requested", "compaction"]);
  });

  it("respondReseed 来晚了（runner 已经回了兜底的一句）→ 不报错，改用追加全文", async () => {
    const x = await opened();
    const a = await x.s.deliver("批 1", "turn");
    x.sim.begin(a.handle);
    const p = hook(x.sim, "SessionStart")({ hook_event_name: "SessionStart", source: "compact" }, undefined, { signal: signal() });
    await tick(4);
    const req = x.events.find((e) => e.type === "reseed.requested") as Extract<DotBrainEvent, { type: "reseed.requested" }>;
    // 第一次回答之后同一个请求就不在等待了，再回一次相当于"来晚了"
    await x.s.respondReseed(req.requestId, "第一份");
    await p;
    await x.s.respondReseed(req.requestId, "晚到的板子");
    x.sim.end(a.handle, 0);
    await tick(10);
    expect(x.r.requests("session.append").map((f) => (f.params as { text: string }).text)).toEqual(["晚到的板子"]);
  });
});

describe("一次性摘要", () => {
  /** 第 2 个 runner 是一次性摘要的：核对消息回 tools 为空的 init，提示词回一段 result。 */
  const oneshot =
    (opts: { tools?: string[]; result?: Partial<SdkResultMessage>; at?: number } = {}) =>
    (r: InProcessRunner, sim: CliSim, i: number) => {
      if (i !== (opts.at ?? 1)) return;
      sim.silentInit = { tools: opts.tools ?? [], mcp: null };
      const orig = r.sdk.onQuery;
      r.sdk.onQuery = (q) => {
        orig?.(q);
        const prev = q.onPush;
        q.onPush = (m) => {
          prev?.(m);
          if (m.shouldQuery === false) return;
          q.emit({ type: "system", subtype: "init", tools: [], permissionMode: "dontAsk", mcp_servers: [] });
          q.emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "摘要正文", total_cost_usd: 0.6, ...opts.result });
        };
      };
    };

  it("另起一个短命 runner（归属这个 Dot）跑 oneshot.run：不挂 MCP、同样锁工具、带核对消息；跑完结束进程", async () => {
    const x = await opened({ prepare: oneshot() });
    const text = await x.s.summarize({ systemPrompt: "你是摘要器。", prompt: "把下面的对话摘要", model: null, effort: null });
    expect(text).toBe("摘要正文");
    expect(x.p.specs[1]).toMatchObject({ owner: { kind: "dot", id: "dot_1" }, agentId: null, generation: 4, cwd: input().dirs.cwd });
    const r2 = x.p.runners[1]!;
    expect(r2.requests("oneshot.run")[0]?.params).toEqual({
      model: "claude-sonnet-5-5",
      effort: "high",
      systemPrompt: "你是摘要器。",
      prompt: "把下面的对话摘要",
      auth: "api_key",
      configDir: path.join(dir, "dots", "dot_1", "claude", "config"),
      modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
      cwd: input().dirs.cwd,
      env: expect.objectContaining({ PATH: "/usr/bin:/bin" }),
      tmpDir: input().dirs.tmpDir,
      clientApp: "opendots/0.5.0",
      checkText: CLAUDE_DOT_CHECK_TEXT,
      disallowedTools: [...CLAUDE_BUILTIN_TOOLS_2_1_326],
    });
    const q = x.sims[1]!.q;
    expect(q.options.mcpServers ?? {}).toEqual({});
    expect(q.options.tools).toEqual([]);
    expect(q.options.permissionMode).toBe("dontAsk");
    expect(q.pushed.at(-1)).toMatchObject({ client_composed: true, message: { content: "把下面的对话摘要" } });
    expect(x.p.terminated).toContainEqual({ processId: "proc_2", reason: "stop" });
    // 主会话不受影响
    expect(x.p.terminated).not.toContainEqual(expect.objectContaining({ processId: "proc_1" }));
  });

  it("复审 B-SEC-1：关了代理时条目 secretEnv 的变量只进 Claude 进程的环境，会话和一次性摘要的 runner 进程环境里都没有", async () => {
    const env = { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SECRET", AWS_SECRET_ACCESS_KEY: "AWS-SECRET-VALUE", ANTHROPIC_API_KEY: "sk-direct" };
    const x = await opened({
      prepare: oneshot(),
      launch: { env, secretEnvNames: ["CLAUDE_CODE_OAUTH_TOKEN", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY"], modelApi: null, costSource: "agent_reported" },
    });
    expect(await x.s.summarize({ systemPrompt: "s", prompt: "p", model: null, effort: null })).toBe("摘要正文");
    expect(x.p.specs).toHaveLength(2);
    for (const spec of x.p.specs) {
      expect(spec.env).toEqual({ PATH: "/bin" });
      expect(JSON.stringify(spec.env)).not.toContain("SECRET");
    }
    // Claude 进程那边照样拿到
    expect((x.r.requests("session.open")[0]!.params as { env: unknown }).env).toEqual(env);
    expect((x.p.runners[1]!.requests("oneshot.run")[0]!.params as { env: unknown }).env).toEqual(env);
  });

  it("一次性摘要的 init 里有工具 → 不发提示词，抛错", async () => {
    const x = await opened({ prepare: oneshot({ tools: ["Bash"] }) });
    const e = await x.s.summarize({ systemPrompt: "s", prompt: "p", model: null, effort: null }).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ClaudeDotSummaryError);
    expect((e as Error).message).toContain("工具锁定核对不过");
    expect(x.sims[1]!.q.pushed.some((m) => m.message.content === "p")).toBe(false);
    expect(x.p.terminated).toContainEqual({ processId: "proc_2", reason: "stop" });
  });

  it("代理的花费上限 → errorKind budget", async () => {
    const x = await opened({ prepare: oneshot({ result: { is_error: true, result: "API Error: 402 opendots_budget_cap: cap reached" } }) });
    const e = await x.s.summarize({ systemPrompt: "s", prompt: "p", model: null, effort: null }).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ClaudeDotSummaryError);
    expect((e as ClaudeDotSummaryError).errorKind).toBe("budget");
  });

  it("不开会话的一次性摘要（恢复失败时第二层兜底用）：现取启动参数，只起一个短命 runner；跑完结束进程、作废这次的令牌", async () => {
    const x = rig({ prepare: oneshot({ at: 0 }) });
    const inp = input();
    const text = await x.driver.summarize!(
      { dotId: inp.dotId, sessionId: inp.sessionId, model: null, effort: "low", dirs: inp.dirs },
      { systemPrompt: "你是摘要器。", prompt: "把下面的对话摘要", model: null, effort: null },
    );
    expect(text).toBe("摘要正文");
    expect(x.launches).toEqual([{ dotId: inp.dotId, sessionId: inp.sessionId, model: null, effort: "low", dirs: inp.dirs }]);
    expect(x.p.specs).toHaveLength(1);
    expect(x.p.specs[0]).toMatchObject({ owner: { kind: "dot", id: "dot_1" }, agentId: null, cwd: inp.dirs.cwd });
    const r = x.p.runners[0]!;
    expect(r.requests("session.open")).toEqual([]);
    expect(r.requests("oneshot.run")[0]?.params).toMatchObject({ model: "claude-sonnet-5-5", effort: "low", modelApi: { token: "tok-proxy" }, checkText: CLAUDE_DOT_CHECK_TEXT });
    expect(x.sims[0]!.q.options.mcpServers ?? {}).toEqual({});
    expect(x.p.terminated).toContainEqual({ processId: "proc_1", reason: "stop" });
    expect(x.stats.released).toBe(1);
  });

  it("不开会话的一次性摘要：init 里有工具 → 不发提示词，抛错；令牌照样作废", async () => {
    const x = rig({ prepare: oneshot({ at: 0, tools: ["Bash"] }) });
    const inp = input();
    const e = await x.driver.summarize!({ dotId: inp.dotId, sessionId: inp.sessionId, model: null, effort: null, dirs: inp.dirs }, { systemPrompt: "s", prompt: "p", model: null, effort: null }).catch(
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(ClaudeDotSummaryError);
    expect((e as Error).message).toContain("工具锁定核对不过");
    expect(x.sims[0]!.q.pushed.some((m) => m.message.content === "p")).toBe(false);
    expect(x.p.terminated).toContainEqual({ processId: "proc_1", reason: "stop" });
    expect(x.stats.released).toBe(1);
  });

  it("整体审查 M5W：不开会话的一次性摘要跑着时运行时取消（signal，Dot 暂停等）→ 马上 reject，令牌作废、短命 runner 结束", async () => {
    // 提示词发过去以后对方一直不回 result（模型请求还在跑）。
    let promptPushed!: () => void;
    const started = new Promise<void>((resolve) => { promptPushed = resolve; });
    const hang = (r: InProcessRunner, sim: CliSim) => {
      sim.silentInit = { tools: [], mcp: null };
      const orig = r.sdk.onQuery;
      r.sdk.onQuery = (q) => {
        orig?.(q);
        const prev = q.onPush;
        q.onPush = (m) => {
          prev?.(m);
          if (m.shouldQuery === false) return;
          q.emit({ type: "system", subtype: "init", tools: [], permissionMode: "dontAsk", mcp_servers: [] });
          if (m.message.content === "p") promptPushed();
        };
      };
    };
    const x = rig({ prepare: hang });
    const inp = input();
    const ac = new AbortController();
    const done = x.driver.summarize!({ dotId: inp.dotId, sessionId: inp.sessionId, model: null, effort: null, dirs: inp.dirs }, { systemPrompt: "s", prompt: "p", model: null, effort: null, signal: ac.signal }).catch(
      (err: unknown) => err,
    );
    // runner 创建后、SDK 建立 query 前读取 sim.q 会抛错。直接等假 SDK 收到真实提示词。
    await Promise.race([started, done.then((error) => { throw error; })]);
    expect(x.sims[0]!.q.pushed.some((m) => m.message.content === "p")).toBe(true);
    expect(x.stats.released).toBe(0);
    ac.abort();
    // 令牌在 abort 当下就作废（进程还没结束时它的模型请求也过不了代理）。
    expect(x.stats.released).toBe(1);
    const e = await done;
    expect(e).toBeInstanceOf(ClaudeDotSummaryError);
    expect((e as Error).message).toContain("取消");
    expect(x.p.terminated).toContainEqual({ processId: "proc_1", reason: "stop" });
    expect(x.stats.released).toBe(1);
  });

  it("整体审查 M5W：signal 已经取消 → 不取启动参数、不起进程", async () => {
    const x = rig();
    const inp = input();
    const ac = new AbortController();
    ac.abort();
    const e = await x.driver.summarize!({ dotId: inp.dotId, sessionId: inp.sessionId, model: null, effort: null, dirs: inp.dirs }, { systemPrompt: "s", prompt: "p", model: null, effort: null, signal: ac.signal }).catch(
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(ClaudeDotSummaryError);
    expect(x.launches).toEqual([]);
    expect(x.p.specs).toHaveLength(0);
  });

  it("会话关了以后不能再生成摘要", async () => {
    const x = await opened();
    await x.s.close();
    await expect(x.s.summarize({ systemPrompt: "s", prompt: "p", model: null, effort: null })).rejects.toThrow("已经关闭");
  });
});
