// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-C）：平台内 pi-agent-core 模型循环、受管工具宿主集成、单次审批与无沙箱守卫、
// 上下文提醒/超限自动汇报、measured 花费记账、会话持久化与恢复、以及 app.ts 端到端接线（全部使用假模型，零真实 API 请求）。
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  type AssistantMessage,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  BUILTIN_RUNTIME_ID,
  builtinCapabilities,
  type AgentEvent,
  type AgentRuntime,
  type Command,
  type CommandOutcome,
  type OutputDelta,
  type RuntimeSandboxStatus,
} from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "../app.ts";
import { prepareHostEnvironment } from "../agents/host-environment.ts";
import { createFaux, Gate, gated, ManualTimers } from "../dot/testing/faux.ts";
import { createProcessManager } from "../process/manager.ts";
import { createOdjobProvider } from "../process/windows.ts";
import { fx } from "../store/fixtures.ts";
import { EffectFatalError, type Paths } from "../types.ts";
import { ApprovalError } from "./approvals.ts";
import { createBuiltinDriver, probeBuiltinRuntime, type BuiltinDriverDeps } from "./driver.ts";
import { loadBuiltinTranscript } from "./session.ts";
import { launchManagedToolHost, BuiltinHostLaunchError } from "./host-manager.ts";
import { buildSandboxLaunch } from "@opendots/builtin-toolhost/sandbox";

const ENTRY_PATH = fileURLToPath(new URL("../../../builtin-toolhost/src/main.ts", import.meta.url));
// OS integration is separately required on a supported Windows host. Ordinary
// model-loop tests use an explicit fixture on older Windows build servers.
const REQUIRE_WINDOWS_MXC = process.env.OPENDOTS_REQUIRE_WINDOWS_MXC === "1";
const useWindowsFixture = process.platform === "win32" && !REQUIRE_WINDOWS_MXC;
const fixtureProbe = async (): Promise<RuntimeSandboxStatus> => ({ mode: "windows_mxc", available: true, reason: "显式平台接线测试夹具，非原生隔离验证" });

const fixtureLaunch: typeof launchManagedToolHost = (deps, input) => launchManagedToolHost({
  ...deps, buildLaunch: (config, options) => buildSandboxLaunch(config, { ...options, platform: "darwin" }),
}, { ...input, allowUnconfinedFallback: true });
const cleanupDirs: string[] = [];
const appsToStop: OpenDots[] = [];

afterEach(async () => {
  for (const app of appsToStop.splice(0)) {
    await app.stop().catch(() => {});
  }
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempEnv(): Promise<{ root: string; home: string; stateDir: string; paths: Paths }> {
  const base = await mkdtemp(path.join(tmpdir(), "opendots-builtin-p0c-"));
  cleanupDirs.push(base);
  const dataDir = path.join(base, "data");
  const root = path.join(base, "work");
  const home = path.join(base, "home");
  const stateDir = path.join(dataDir, "agents", "ag_state");
  const paths: Paths = {
    dataDir,
    dbFile: path.join(dataDir, "opendots.db"),
    worktreesDir: path.join(dataDir, "worktrees"),
    outputsDir: path.join(dataDir, "outputs"),
    reportsDir: path.join(dataDir, "reports"),
    emptyHooksDir: path.join(dataDir, "empty-hooks"),
    masterKeyFile: path.join(base, "master.key"),
    logsDir: path.join(dataDir, "logs"),
    tmpDir: path.join(dataDir, "tmp"),
    memoryDir: path.join(dataDir, "memory"),
  };
  await Promise.all([
    mkdir(root, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(paths.logsDir, { recursive: true }),
    mkdir(paths.memoryDir, { recursive: true }),
    mkdir(paths.reportsDir, { recursive: true }),
    mkdir(paths.tmpDir, { recursive: true }),
    mkdir(path.join(dataDir, "dots"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(paths.dbFile, "sqlite-placeholder"),
    writeFile(paths.masterKeyFile, "synthetic-master-key", { mode: 0o600 }),
  ]);
  return { root, home, stateDir, paths };
}

function makeRuntime(over: {
  sandbox?: RuntimeSandboxStatus | null;
  maxModelRequests?: number;
  maxDurationMin?: number;
  contextWindow?: number | null;
} = {}): AgentRuntime {
  return {
    id: BUILTIN_RUNTIME_ID,
    kind: "builtin",
    name: "轻量助手",
    source: "builtin",
    enabled: true,
    accountId: "acc:builtin",
    defaultModel: null,
    launch: null,
    modelApi: null,
    claude: null,
    antigravity: null,
    builtin: {
      model: {
        provider: "faux",
        modelId: "faux-1",
        reasoning: null,
        baseUrl: null,
        apiKeySecret: null,
        contextWindow: over.contextWindow ?? 128_000,
      },
      maxModelRequests: over.maxModelRequests ?? 60,
      maxDurationMin: over.maxDurationMin ?? 30,
    },
    status: {
      state: "ready",
      version: "0.0.1",
      versionMessage: null,
      models: ["faux-1"],
      efforts: [],
      supportedLevels: ["read_only", "ask", "workspace_write", "full_access"],
      capabilities: builtinCapabilities(),
      sandbox: over.sandbox ?? { mode: "none", available: false, reason: "测试无系统沙箱" },
      message: null,
      probedAt: "2026-12-06T00:00:00.000Z",
    },
    machineId: null,
    remote: null,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
  };
}

function waitForEvent<T extends AgentEvent["type"]>(
  events: AgentEvent[],
  listeners: ((ev: AgentEvent) => void)[],
  type: T,
  pred: (ev: Extract<AgentEvent, { type: T }>) => boolean = () => true,
  timeoutMs = 15_000,
): Promise<Extract<AgentEvent, { type: T }>> {
  const existing = events.find((e): e is Extract<AgentEvent, { type: T }> => e.type === type && pred(e as Extract<AgentEvent, { type: T }>));
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`等待事件 ${type} 超时（已收到 ${events.map((e) => e.type).join(", ")}）`));
    }, timeoutMs);
    const fn = (ev: AgentEvent) => {
      if (ev.type === type && pred(ev as Extract<AgentEvent, { type: T }>)) {
        clearTimeout(timer);
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
        resolve(ev as Extract<AgentEvent, { type: T }>);
      }
    };
    listeners.push(fn);
  });
}

function scriptedUsageStream(
  base: StreamFn,
  usages: { input: number; output: number; cacheRead?: number; cacheWrite?: number }[],
): StreamFn {
  let idx = 0;
  return (model, context, options) => {
    const scripted = usages[idx++];
    const raw = base(model, context, options);
    if (!scripted) return raw;
    const patch = (u: Usage): Usage => {
      const cacheRead = scripted.cacheRead ?? 0;
      const cacheWrite = scripted.cacheWrite ?? 0;
      return {
        ...u,
        input: scripted.input,
        output: scripted.output,
        cacheRead,
        cacheWrite,
        totalTokens: scripted.input + scripted.output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
    };
    const wrap = (inner: Awaited<ReturnType<StreamFn>>) => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        for await (const ev of inner) {
          if (ev.type === "done") {
            const msg: AssistantMessage = { ...ev.message, usage: patch(ev.message.usage) };
            out.push({ ...ev, message: msg });
            out.end(msg);
            return;
          }
          if (ev.type === "error") {
            out.push(ev);
            out.end(ev.error);
            return;
          }
          out.push(ev);
        }
      })();
      return out;
    };
    return raw instanceof Promise ? raw.then(wrap) : wrap(raw);
  };
}

function makeHarness(
  env: { paths: Paths; home: string },
  opts: {
    runtime?: AgentRuntime;
    contextWindow?: number;
    timers?: ManualTimers;
    store?: BuiltinDriverDeps["store"];
    usages?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }[];
    unconfinedFixture?: boolean;
    failLaunch?: boolean;
  } = {},
) {
  const { faux, streamSimple: baseStream } = createFaux([
    {
      id: "faux-1",
      contextWindow: opts.contextWindow ?? 128_000,
      cost: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5 },
    },
  ]);
  const streamSimple = opts.usages ? scriptedUsageStream(baseStream, opts.usages) : baseStream;
  const model = faux.getModel("faux-1")!;
  const submitted: Command[] = [];
  let seq = 0;
  const sink = {
    async submit(cmd: Command): Promise<CommandOutcome> {
      submitted.push(cmd);
      return { status: "accepted", commandId: cmd.commandId, sequence: ++seq, result: {}, duplicate: false };
    },
  };
  let now = Date.parse("2026-12-06T08:00:00.000Z");
  const clock = {
    now: () => new Date(now).toISOString(),
    nowMs: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
  const processes = createProcessManager({
    platform: process.platform,
    paths: env.paths,
    ids: { newId: (k) => `${k}_${++seq}` },
    clock,
    sink,
  });
  const odjobPath = process.platform === "win32" ? createOdjobProvider({ dataDir: env.paths.dataDir, hostEnv: process.env }) : undefined;
  const rt = opts.runtime ?? makeRuntime({ contextWindow: opts.contextWindow ?? 128_000 });
  const driver = createBuiltinDriver({
    runtime: rt,
    paths: env.paths,
    home: env.home,
    hostEnv: process.env,
    platform: process.platform,
    entryPath: ENTRY_PATH,
    bwrapPath: null,
    odjobPath,
    processes,
    sink,
    clock,
    store: opts.store,
    resolveModel: async () => ({ model, apiKey: "synthetic-key" }),
    streamSimple,
    timers: opts.timers,
    // This is test-only injection, never a product fallback. Required Windows
    // OS tests run without it on the separately authorized native test host.
    ...(opts.unconfinedFixture || useWindowsFixture ? { launchHost: fixtureLaunch } : {}),
    ...(opts.failLaunch ? { launchHost: async () => { throw new BuiltinHostLaunchError("unprobed_sandbox", "测试沙箱探测失败，拒绝降级"); } } : {}),
  });
  return { faux, model, driver, submitted, clock, processes };
}

describe("内置轻量助手 P0-C 模型循环与受管工具宿主", () => {
  it("电脑任务按环境代数接线，沙箱不可用时停止，开发开关缺失时不开会话", async () => {
    const env = await makeTempEnv();
    const { model, clock, processes } = makeHarness(env);
    const runtime = makeRuntime({ sandbox: { mode: "bwrap", available: true, reason: null } });
    runtime.status.capabilities!.execution = { hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: true };
    const agent = fx.agent({ id: "ag_builtin_host", runtimeId: runtime.id, driver: "builtin", executionKind: "host", workspaceId: null,
      generation: 3, preset: "ask", network: false, hostEnvironment: { generation: 2, state: "ready", error: null },
    });
    const dirs = await prepareHostEnvironment(env.paths.dataDir, agent.id, 2);
    const launches: Parameters<typeof launchManagedToolHost>[1][] = [];
    let stopped = false;
    const store = { get: (name: string) => name === "agents" ? agent : runtime } as unknown as NonNullable<BuiltinDriverDeps["store"]>;
    const deps: BuiltinDriverDeps = {
      runtime, paths: env.paths, home: env.home, platform: "linux", hostEnv: { OPENDOTS_BUILTIN_HOST_PREVIEW: "1" },
      store, clock, processes, sink: { submit: async () => { throw new Error("测试不提交事件"); } },
      resolveModel: async () => ({ model }),
      launchHost: async (_deps, launch) => {
        launches.push(launch);
        return { sandboxed: false, stop: async () => { stopped = true; return { code: 0, signal: null }; } } as Awaited<ReturnType<typeof launchManagedToolHost>>;
      },
    };
    const input: Parameters<ReturnType<typeof createBuiltinDriver>["openSession"]>[0] = {
      agentId: agent.id, generation: 3, executionKind: "host", cwd: dirs.cwd, tmpDir: dirs.tmpDir, hostOutputDir: dirs.outputDir,
      preset: "ask", network: false, model: null, reasoningEffort: null, env: {}, denyRead: [], developerInstructions: "", mcpServers: [], resume: null,
    };
    await expect(createBuiltinDriver({ ...deps, hostEnv: {} }).openSession(input)).rejects.toThrow("预览未开启");
    await expect(createBuiltinDriver(deps).openSession({ ...input, hostOutputDir: dirs.tmpDir })).rejects.toThrow("当前受管电脑任务工作环境");
    expect(launches).toHaveLength(0);
    await expect(createBuiltinDriver(deps).openSession(input)).rejects.toThrow("未得到已验证的 bwrap 沙箱");
    expect(launches).toMatchObject([{ root: dirs.cwd, tmpDir: dirs.tmpDir, outputDir: dirs.outputDir,
      hostWorkRoot: path.dirname(dirs.agentRoot), preset: "ask", network: false, allowUnconfinedFallback: false,
    }]);
    expect(stopped).toBe(true);
  });

  it("端到端完成 write/read/submit_report、记录 measured 花费、流式输出并支持断点持久化恢复", async () => {
    const env = await makeTempEnv();
    const { faux, driver, submitted } = makeHarness(env, {
      usages: [
        { input: 500, output: 100 },
        { input: 700, output: 80 },
        { input: 800, output: 40 },
      ],
    });

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("write", { path: "note.txt", content: "hello p0c\n" }, { id: "tc_w1" }),
          fauxToolCall("read", { path: "note.txt" }, { id: "tc_r1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "submit_report",
            { status: "done", summary: "已写入并验证 note.txt", changes: "note.txt" },
            { id: "tc_rep1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("全部完成，已提交汇报。", { stopReason: "stop" }),
    ]);

    const session = await driver.openSession({
      agentId: "ag_p0c_1",
      generation: 1,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "workspace_write",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "测试开发者指令",
      mcpServers: [],
      resume: null,
      stateDir: env.stateDir,
    });

    const events: AgentEvent[] = [];
    const listeners: ((ev: AgentEvent) => void)[] = [];
    const outputs: OutputDelta[] = [];
    session.onEvent((ev) => {
      events.push(ev);
      for (const fn of Array.from(listeners)) fn(ev);
    });
    session.onOutput((d) => outputs.push(d));

    await session.startTurn({ turnId: "trn_1", text: "创建 note.txt 并汇报" });
    const term = await waitForEvent(events, listeners, "turn.terminal", (e) => e.turnId === "trn_1");
    expect(term.status).toBe("completed");
    expect(await readFile(path.join(env.root, "note.txt"), "utf8")).toBe("hello p0c\n");

    // 校验流式输出、session.updated、usage.updated
    expect(events.some((e) => e.type === "session.updated" && e.status === "ready")).toBe(true);
    expect(events.some((e) => e.type === "usage.updated" && e.isEstimate === false)).toBe(true);
    expect(outputs.some((o) => o.kind === "assistant_text" && o.chunk.includes("全部完成"))).toBe(true);

    // 校验平台直接提交 submit_report（无需 HTTP MCP）和 measured 花费
    const reportCmd = submitted.find((c) => c.body.type === "agent.report.submit");
    expect(reportCmd?.body).toMatchObject({
      type: "agent.report.submit",
      payload: {
        agentId: "ag_p0c_1",
        generation: 1,
        report: { status: "done", summary: "已写入并验证 note.txt", changes: "note.txt" },
      },
    });
    const finalSpend = [...submitted].reverse().find((c) => c.body.type === "agent.spend.record");
    expect(finalSpend?.body).toMatchObject({
      type: "agent.spend.record",
      payload: {
        agentId: "ag_p0c_1",
        turnId: "trn_1",
        spend: {
          requests: 3,
          inputTokens: 2000,
          outputTokens: 220,
          source: "measured",
          complete: true,
        },
      },
    });

    const threadId = session.nativeThreadId;
    await session.close();

    // 校验 transcript.json 已持久化，并可在下一代会话恢复历史消息
    const persisted = await loadBuiltinTranscript(env.stateDir, Date.now());
    expect(persisted.length).toBeGreaterThanOrEqual(4);

    let seenResumedMessages = 0;
    faux.setResponses([
      (ctx: TranscriptContext) => {
        seenResumedMessages = ctx.messages.length;
        return fauxAssistantMessage("继续工作完成。");
      },
    ]);
    const resumed = await driver.openSession({
      agentId: "ag_p0c_1",
      generation: 2,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "workspace_write",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "测试开发者指令",
      mcpServers: [],
      resume: { nativeThreadId: threadId },
      stateDir: env.stateDir,
    });
    const events2: AgentEvent[] = [];
    const listeners2: ((ev: AgentEvent) => void)[] = [];
    resumed.onEvent((ev) => {
      events2.push(ev);
      for (const fn of Array.from(listeners2)) fn(ev);
    });
    await resumed.startTurn({ turnId: "trn_2", text: "接着做下一步" });
    const term2 = await waitForEvent(events2, listeners2, "turn.terminal", (e) => e.turnId === "trn_2");
    expect(term2.status).toBe("completed");
    expect(seenResumedMessages).toBeGreaterThan(persisted.length);
    await resumed.close();
  }, 30_000);

  it("无系统沙箱下 run 逐条审批：不提供 allow_session、拒绝 allow_session 响应、allow_once 执行、deny 阻止执行", async () => {
    const env = await makeTempEnv();
    const { faux, driver } = makeHarness(env, { unconfinedFixture: true });

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("run", { command: "echo approved-run" }, { id: "tc_run_1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("run", { command: "echo denied-run" }, { id: "tc_run_2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("已处理两条命令。"),
    ]);

    const session = await driver.openSession({
      agentId: "ag_p0c_approve",
      generation: 1,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "workspace_write",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "",
      mcpServers: [],
      resume: null,
      stateDir: env.stateDir,
    });

    const events: AgentEvent[] = [];
    const listeners: ((ev: AgentEvent) => void)[] = [];
    session.onEvent((ev) => {
      events.push(ev);
      for (const fn of Array.from(listeners)) fn(ev);
    });

    await session.startTurn({ turnId: "trn_ap", text: "跑两条命令" });

    // 第 1 条命令：等待 pending 批准卡
    const req1 = await waitForEvent(
      events,
      listeners,
      "request.updated",
      (e) => e.request.status === "pending" && e.request.itemNativeId === "tc_run_1",
    );
    expect(req1.request.nativeMethod).toBe("builtin/tool_approval");
    expect(req1.request.options.map((o) => o.id)).toEqual(["allow_once", "deny"]);
    expect(req1.request.grantsNetwork).toBe(true);
    expect(req1.request.body).toContain("没有系统沙箱");

    // 强行提交 allow_session 必须被拒绝（D-358）
    await expect(
      session.respond({ requestId: req1.request.id, response: { kind: "decision", optionId: "allow_session" } }),
    ).rejects.toBeInstanceOf(ApprovalError);

    // 单次允许
    await session.respond({ requestId: req1.request.id, response: { kind: "decision", optionId: "allow_once" } });

    // 第 2 条命令：等待 pending 批准卡并拒绝
    const req2 = await waitForEvent(
      events,
      listeners,
      "request.updated",
      (e) => e.request.status === "pending" && e.request.itemNativeId === "tc_run_2",
    );
    await session.respond({ requestId: req2.request.id, response: { kind: "decision", optionId: "deny" } });

    const term = await waitForEvent(events, listeners, "turn.terminal", (e) => e.turnId === "trn_ap");
    expect(term.status).toBe("completed");

    const cmd1 = events.find(
      (e) => e.type === "item.updated" && e.item.nativeId === "tc_run_1" && e.item.status === "completed",
    );
    expect(cmd1?.type === "item.updated" && cmd1.item.output).toContain("approved-run");
    const cmd2 = events.find(
      (e) => e.type === "item.updated" && e.item.nativeId === "tc_run_2" && e.item.status === "declined",
    );
    expect(cmd2).toBeDefined();

    await session.close();
  }, 30_000);

  it("read_only 档位平台强制隐藏写工具，并开放只读 opendots_status", async () => {
    const env = await makeTempEnv();
    const fakeStore = {
      get: () => null,
      find: () => [makeRuntime()],
      settings: () => ({ providers: [] }),
    } as unknown as BuiltinDriverDeps["store"];
    const { faux, driver } = makeHarness(env, { store: fakeStore });

    let toolNamesSeen: string[] = [];
    let statusToolResult = "";
    faux.setResponses([
      (ctx: TranscriptContext) => {
        const sys = ctx.messages[0] as { toolsAdded?: { name: string }[] } | undefined;
        toolNamesSeen = (sys?.toolsAdded ?? []).map((t) => t.name);
        return fauxAssistantMessage([fauxToolCall("opendots_status", {}, { id: "tc_st" })], { stopReason: "toolUse" });
      },
      (ctx: TranscriptContext) => {
        const last = ctx.messages[ctx.messages.length - 1] as { content?: { type: string; text?: string }[] };
        statusToolResult = last?.content?.map((c) => c.text ?? "").join("") ?? "";
        return fauxAssistantMessage("状态检查完成。");
      },
    ]);

    const session = await driver.openSession({
      agentId: "ag_p0c_ro",
      generation: 1,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "read_only",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "",
      mcpServers: [],
      resume: null,
      stateDir: env.stateDir,
    });
    const events: AgentEvent[] = [];
    const listeners: ((ev: AgentEvent) => void)[] = [];
    session.onEvent((ev) => {
      events.push(ev);
      for (const fn of Array.from(listeners)) fn(ev);
    });

    await session.startTurn({ turnId: "trn_ro", text: "查看平台状态" });
    const term = await waitForEvent(events, listeners, "turn.terminal", (e) => e.turnId === "trn_ro");
    expect(term.status).toBe("completed");
    expect(toolNamesSeen).toContain("read");
    expect(toolNamesSeen).toContain("list");
    expect(toolNamesSeen).toContain("grep");
    expect(toolNamesSeen).toContain("find");
    expect(toolNamesSeen).toContain("run");
    expect(toolNamesSeen).toContain("opendots_status");
    expect(toolNamesSeen).toContain("submit_report");
    expect(toolNamesSeen).not.toContain("edit");
    expect(toolNamesSeen).not.toContain("write");
    expect(toolNamesSeen).not.toContain("patch");
    expect(statusToolResult).toContain("OpenDots 版本");
    expect(statusToolResult).toContain("轻量助手");
    await session.close();
  }, 30_000);

  it("达到请求次数上限与时长上限时自动停止并生成 partial 汇报；85% 上下文触发提醒且满额自动汇报", async () => {
    const env = await makeTempEnv();

    // 1. maxModelRequests = 1 触发请求次数上限 + 自动汇报
    const h1 = makeHarness(env, { runtime: makeRuntime({ maxModelRequests: 1 }) });
    h1.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("list", { path: "." }, { id: "tc_l1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("不应执行到第 2 次请求"),
    ]);
    const s1 = await h1.driver.openSession({
      agentId: "ag_lim_req",
      generation: 1,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "read_only",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "",
      mcpServers: [],
      resume: null,
      stateDir: null,
    });
    const ev1: AgentEvent[] = [];
    const ls1: ((ev: AgentEvent) => void)[] = [];
    s1.onEvent((e) => {
      ev1.push(e);
      for (const fn of Array.from(ls1)) fn(e);
    });
    await s1.startTurn({ turnId: "trn_req_lim", text: "列目录" });
    const t1 = await waitForEvent(ev1, ls1, "turn.terminal", (e) => e.turnId === "trn_req_lim");
    expect(t1.status).toBe("failed");
    expect(t1.failure?.message).toContain("模型请求上限");
    expect(
      h1.submitted.some(
        (c) => c.body.type === "agent.report.submit" && c.body.payload.report.status === "partial",
      ),
    ).toBe(true);
    await s1.close();

    // 2. maxDurationMin 定时器触发超时 + 自动汇报（使用 ManualTimers，不真实等待）
    const timers = new ManualTimers();
    const h2 = makeHarness(env, { runtime: makeRuntime({ maxDurationMin: 2 }), timers });
    const gate = new Gate();
    h2.faux.setResponses([gated(gate, fauxAssistantMessage("晚到的响应"))]);
    const s2 = await h2.driver.openSession({
      agentId: "ag_lim_dur",
      generation: 1,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "read_only",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "",
      mcpServers: [],
      resume: null,
      stateDir: null,
    });
    const ev2: AgentEvent[] = [];
    const ls2: ((ev: AgentEvent) => void)[] = [];
    s2.onEvent((e) => {
      ev2.push(e);
      for (const fn of Array.from(ls2)) fn(e);
    });
    await s2.startTurn({ turnId: "trn_dur_lim", text: "慢慢做" });
    await gate.entered;
    const durTimer = await timers.nextTimer();
    expect(durTimer.ms).toBe(2 * 60_000);
    durTimer.fire();
    const t2 = await waitForEvent(ev2, ls2, "turn.terminal", (e) => e.turnId === "trn_dur_lim");
    expect(t2.status).toBe("failed");
    expect(t2.failure?.message).toContain("最长时长限制");
    expect(
      h2.submitted.some(
        (c) => c.body.type === "agent.report.submit" && c.body.payload.report.status === "partial",
      ),
    ).toBe(true);
    await s2.close();

    // 3. 上下文 85% 提醒 + 用满 100% 停下自动汇报
    const h3 = makeHarness(env, {
      runtime: makeRuntime({ contextWindow: 10_000 }),
      contextWindow: 10_000,
      usages: [
        { input: 8600, output: 200 },
        { input: 9900, output: 200 },
      ],
    });
    let sawWarning = false;
    h3.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("list", { path: "." }, { id: "tc_ctx1" })], { stopReason: "toolUse" }),
      (ctx: TranscriptContext) => {
        sawWarning = ctx.messages.some(
          (m) => m.role === "user" && JSON.stringify(m.content).includes("上下文已使用约"),
        );
        return fauxAssistantMessage([fauxToolCall("list", { path: "." }, { id: "tc_ctx2" })], { stopReason: "toolUse" });
      },
      fauxAssistantMessage("不应执行"),
    ]);
    const s3 = await h3.driver.openSession({
      agentId: "ag_lim_ctx",
      generation: 1,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "read_only",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "",
      mcpServers: [],
      resume: null,
      stateDir: null,
    });
    const ev3: AgentEvent[] = [];
    const ls3: ((ev: AgentEvent) => void)[] = [];
    s3.onEvent((e) => {
      ev3.push(e);
      for (const fn of Array.from(ls3)) fn(e);
    });
    await s3.startTurn({ turnId: "trn_ctx_lim", text: "读东西" });
    const t3 = await waitForEvent(ev3, ls3, "turn.terminal", (e) => e.turnId === "trn_ctx_lim");
    expect(sawWarning).toBe(true);
    expect(t3.status).toBe("failed");
    expect(t3.failure?.kind).toBe("context");
    expect(
      h3.submitted.some(
        (c) => c.body.type === "agent.report.submit" && c.body.payload.report.status === "partial",
      ),
    ).toBe(true);
    await s3.close();
  }, 30_000);

  it("支持 steer 与 interrupt（中断同时作废待批卡片），并拒绝静默沙箱降级", async () => {
    const env = await makeTempEnv();

    // 1. 探测认为有 bwrap 但启动时缺失，非 full_access 拒绝静默降级
    const strictHarness = makeHarness(env, {
      runtime: makeRuntime({ sandbox: { mode: "bwrap", available: true, reason: null } }),
      failLaunch: true,
    });
    await expect(
      strictHarness.driver.openSession({
        agentId: "ag_no_downgrade",
        generation: 1,
        cwd: env.root,
        model: null,
        reasoningEffort: null,
        preset: "workspace_write",
        network: false,
        env: {},
        denyRead: [],
        developerInstructions: "",
        mcpServers: [],
        resume: null,
        stateDir: null,
      }),
    ).rejects.toBeInstanceOf(EffectFatalError);

    // 2. interrupt 作废待批批准卡并发出 interrupted；空闲时 steer 返回 no_active_turn
    const h = makeHarness(env, { unconfinedFixture: true });
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("run", { command: "echo never" }, { id: "tc_int" })], { stopReason: "toolUse" }),
    ]);
    const session = await h.driver.openSession({
      agentId: "ag_int",
      generation: 1,
      cwd: env.root,
      model: null,
      reasoningEffort: null,
      preset: "workspace_write",
      network: false,
      env: {},
      denyRead: [],
      developerInstructions: "",
      mcpServers: [],
      resume: null,
      stateDir: null,
    });
    const evs: AgentEvent[] = [];
    const ls: ((ev: AgentEvent) => void)[] = [];
    session.onEvent((e) => {
      evs.push(e);
      for (const fn of Array.from(ls)) fn(e);
    });

    expect(await session.steer({ turnId: "trn_none", text: "hi" })).toBe("no_active_turn");

    await session.startTurn({ turnId: "trn_int", text: "跑一条命令" });
    const req = await waitForEvent(evs, ls, "request.updated", (e) => e.request.status === "pending");
    expect(await session.steer({ turnId: "trn_int", text: "顺便注意下" })).toBe("steered");

    await session.interrupt({ turnId: "trn_int" });
    const expired = await waitForEvent(
      evs,
      ls,
      "request.updated",
      (e) => e.request.id === req.request.id && e.request.status === "expired",
    );
    expect(expired.request.status).toBe("expired");
    const term = await waitForEvent(evs, ls, "turn.terminal", (e) => e.turnId === "trn_int");
    expect(term.status).toBe("interrupted");
    await session.close();
  }, 30_000);

  it("app.ts 完整接线：通过 createOpenDots 启用 rt:builtin、探测、派活并端到端跑通一轮与 measured 记账", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "opendots-app-builtin-"));
    cleanupDirs.push(base);
    const workDir = path.join(base, "repo");
    const homeDir = path.join(base, "home");
    await Promise.all([mkdir(workDir, { recursive: true }), mkdir(homeDir, { recursive: true })]);

    const { faux, streamSimple: baseAppStream } = createFaux([
      { id: "faux-1", contextWindow: 64_000, cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } },
    ]);
    const streamSimple = scriptedUsageStream(baseAppStream, [
      { input: 200, output: 50 },
      { input: 250, output: 20 },
    ]);
    const model = faux.getModel("faux-1")!;
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("write", { path: "app-wire.txt", content: "wired!\n" }, { id: "tc_aw" }),
          fauxToolCall("submit_report", { status: "done", summary: "app.ts 端到端写入成功", changes: "app-wire.txt" }, { id: "tc_ar" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已完成 app.ts 接线测试。", { stopReason: "stop" }),
    ]);

    const app = createOpenDots({
      dataDir: path.join(base, "data"),
      masterKeyFile: path.join(base, "keys", "master.key"),
      port: null,
      hostEnv: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
      logger: { info() {}, warn() {}, error() {} },
      watchdog: false,
      createDriver: () => ({}) as never,
      fetch: (() => Promise.reject(new Error("测试不连网"))) as typeof globalThis.fetch,
      builtin: {
        resolveModel: async () => ({ model, apiKey: "synthetic-key" }),
        streamSimple,
        bwrapPath: null,
        entryPath: ENTRY_PATH,
      },
      ...(useWindowsFixture ? { runtimeBindings: { createBuiltinDriver: (deps: BuiltinDriverDeps) => createBuiltinDriver({
        ...deps, launchHost: fixtureLaunch,
        probeSandbox: fixtureProbe,
      }), probeBuiltinRuntime: deps => probeBuiltinRuntime({ ...deps, probeSandbox: fixtureProbe }) } } : {}),
    });
    appsToStop.push(app);
    await app.start();

    // 1. 启用并配置 rt:builtin
    const upd = await app.run("user", {
      type: "runtime.update",
      payload: {
        runtimeId: BUILTIN_RUNTIME_ID,
        enabled: true,
        builtin: {
          model: { provider: "faux", modelId: "faux-1", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: 64_000 },
          maxModelRequests: 20,
          maxDurationMin: 10,
        },
      },
    });
    expect(upd.status).toBe("accepted");

    // 等待探测结果写回 ready（不调用模型）
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (app.store.get("agentRuntimes", BUILTIN_RUNTIME_ID)?.status.state === "ready") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(app.store.get("agentRuntimes", BUILTIN_RUNTIME_ID)?.status.state).toBe("ready");

    // 2. 建项目并直接创建 rt:builtin Agent，跑通完整一轮
    const prj = await app.run("user", {
      type: "project.create",
      payload: { name: "demo", rootPath: workDir, isGitRepo: false },
    });
    expect(prj.status).toBe("accepted");
    if (prj.status !== "accepted") throw new Error("project.create rejected");
    const wsId = (prj.result as { workspaceId: string }).workspaceId;

    const ag = await app.run("user", {
      type: "agent.create",
      payload: {
        workspaceId: wsId,
        title: "轻量助手端到端",
        brief: "写 app-wire.txt 并交汇报",
        preset: "workspace_write",
        network: false,
        runtimeId: BUILTIN_RUNTIME_ID,
      },
    });
    expect(ag.status).toBe("accepted");
    if (ag.status !== "accepted") throw new Error("agent.create rejected");
    const agentId = (ag.result as { agentId: string }).agentId;

    // 等待该 Agent 完成本轮并收到汇报和 measured 花费
    const runDeadline = Date.now() + 25_000;
    while (Date.now() < runDeadline) {
      const a = app.store.get("agents", agentId);
      const turns = app.store.find("agentTurns", { agentId });
      if (a && a.status === "completed" && turns.some((t) => t.spend?.complete === true)) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(await readFile(path.join(workDir, "app-wire.txt"), "utf8")).toBe("wired!\n");
    const finalAgent = app.store.get("agents", agentId);
    expect(finalAgent?.status).toBe("completed");
    const turns = app.store.find("agentTurns", { agentId });
    expect(turns.length).toBeGreaterThanOrEqual(1);
    expect(turns[0]?.report?.status).toBe("done");
    expect(turns[0]?.spend).toMatchObject({
      source: "measured",
      requests: 2,
      inputTokens: 450,
      outputTokens: 70,
      complete: true,
    });
    expect((turns[0]?.spend?.costUsd ?? 0) > 0).toBe(true);
  }, 45_000);
});
