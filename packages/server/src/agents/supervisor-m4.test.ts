// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体（Claude、ACP）开会话（m4-spec 4.2、5.3、9.2、9.3）：按条目取驱动、按 Agent 分的目录、环境变量白名单、
// 模型接口令牌的发放和作废（进程退出、停止、归档、关闭空闲进程）、关了代理时才放真密钥、会话编号。
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentRuntime,
  ANTIGRAVITY_RUNTIME_ID,
  CLAUDE_RUNTIME_ID,
  DEEPSEEK_HARNESS_RUNTIME_ID,
  codexCapabilities,
  type Agent,
  type AgentDriver,
  type AgentEvent,
  type AgentSession,
  type Command,
  type CommandOutcome,
  type ManagedChild,
  type OpenSessionInput,
  type OutputDelta,
  type ProcessManager,
  type SpawnSpec,
} from "@opendots/contracts";
import { CoreSim } from "@opendots/core/testing";
import { MemoryOutputFeed, resolvePaths } from "../runtime/basics.ts";
import { externalAgentEnv } from "../runtime/env.ts";
import { tmpName } from "../runtime/tmp.ts";
import { ProxyTokens } from "../proxy/tokens.ts";
import { RuntimeDriverRegistry } from "../runtimes/registry.ts";
import type { ReadStore } from "../types.ts";
import { agentStateDir, cleanupAgentStateDirsOnStart, ensureAgentStateDir } from "./dirs.ts";
import { AgentSupervisor, DEVELOPER_INSTRUCTIONS, SpawnRecorder, developerInstructionsFor, looksLikeMissingProgramOrVersion } from "./supervisor.ts";

const NOW = "2026-11-18T00:00:00.000Z";
const HOST = {
  PATH: "/usr/bin",
  HOME: "/home/me",
  LANG: "zh_CN.UTF-8",
  SHELL: "/bin/bash",
  HTTPS_PROXY: "http://127.0.0.1:1080",
  NO_PROXY: "corp.example",
  ANTHROPIC_API_KEY: "sk-ant-host-should-not-pass",
  DEEPSEEK_API_KEY: "sk-ds-host-should-not-pass",
  OPENAI_API_KEY: "sk-openai-should-not-pass",
  OPENDOTS_DATA_DIR: "/data",
  GH_PAT: "ghp_should_not_pass",
};

class FakeSession implements AgentSession {
  readonly nativeThreadId: string;
  exits: ((i: { code: number | null; signal: string | null }) => void)[] = [];
  closed = 0;
  events: ((e: AgentEvent, seq: number) => void)[] = [];
  outputs: ((d: OutputDelta) => void)[] = [];
  constructor(id: string) {
    this.nativeThreadId = id;
  }
  onEvent(l: (e: AgentEvent, seq: number) => void) {
    this.events.push(l);
  }
  onOutput(l: (d: OutputDelta) => void) {
    this.outputs.push(l);
  }
  emit(e: AgentEvent, seq: number) {
    for (const l of this.events) l(e, seq);
  }
  onExit(l: (i: { code: number | null; signal: string | null }) => void) {
    this.exits.push(l);
  }
  async startTurn() {}
  async steer() {
    return "steered" as const;
  }
  async interrupt() {}
  async respond() {}
  async close() {
    this.closed += 1;
  }
  exit() {
    for (const l of this.exits) l({ code: 0, signal: null });
  }
}

function runtime(over: Partial<AgentRuntime> & Pick<AgentRuntime, "id" | "kind">): AgentRuntime {
  return AgentRuntime.parse({ name: over.id, source: "builtin", enabled: true, accountId: `acc:${over.id}`, status: { state: "ready" }, createdAt: NOW, updatedAt: NOW, ...over });
}

const CLAUDE = runtime({
  id: CLAUDE_RUNTIME_ID,
  kind: "claude",
  claude: { auth: "api_key", configDir: null, executable: null },
  modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: true },
});
const DSH = runtime({
  id: DEEPSEEK_HARNESS_RUNTIME_ID,
  kind: "acp",
  enabled: false,
  launch: { command: "dsh", args: ["--profile", "acp"], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} },
  modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: "deepseek", useProxy: true, extraPaths: ["/v1/files"] },
});
const ANTIGRAVITY = runtime({
  id: ANTIGRAVITY_RUNTIME_ID,
  kind: "antigravity",
  antigravity: { auth: "api_key", configDir: null, executable: null, sandbox: true },
  modelApi: { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: "gemini", useProxy: true },
});

function setup(rt: AgentRuntime, agentOver: Partial<Agent> = {}, opts: { secrets?: Record<string, string>; openError?: Error } = {}) {
  const sim = new CoreSim(NOW);
  const prj = sim.run("user", { type: "project.create", payload: { name: "p", rootPath: "/tmp/p", isGitRepo: true } }).result as { projectId: string; workspaceId: string };
  const dotId = (sim.run("user", { type: "dot.create", payload: { name: "d", workflowPolicy: "off", model: { provider: "faux", modelId: "m" }, projectIds: [prj.projectId] } }).result as { dotId: string }).dotId;
  sim.run("runtime", { type: "dot.session.rotated", payload: { dotId, oldSessionId: null, newSession: { nonce: "n", systemPrompt: "s", tools: [] } } });
  const agentId = (sim.run("dot", { type: "agent.spawn", payload: { dotId, workspaceId: prj.workspaceId, title: "t", brief: "做事", preset: "workspace_write" } }).result as { agentId: string }).agentId;
  // 核心的派活改动归 A 块：这里直接把 Agent 改成用这个条目
  sim.state.applyEvent({ type: "runtime.updated", payload: rt });
  // 状态目录照核心的规则（runtime-records.ts 的 needsStateDir）。
  const stateDir = rt.kind === "acp" || rt.kind === "builtin" || rt.kind === "antigravity" ||
    (rt.kind === "claude" && rt.claude?.auth !== "subscription") ? tmpName(agentId) : null;
  sim.state.applyEvent({ type: "agent.updated", payload: { ...sim.get("agents", agentId)!, runtimeId: rt.id, driver: rt.kind, stateDir, ...agentOver } as Agent });
  const submitted: Command[] = [];
  const sink = {
    async submit(cmd: Command): Promise<CommandOutcome> {
      submitted.push(cmd);
      return { status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false };
    },
  };
  const terminated: string[] = [];
  const inner: ProcessManager = {
    async spawn(spec: SpawnSpec): Promise<ManagedChild> {
      return { processId: `prc_${spec.generation}`, pid: 1, write() {}, closeStdin() {}, onStdout() {}, onStderr() {}, exited: new Promise(() => {}) };
    },
    async terminate(id) {
      terminated.push(id);
    },
  };
  const recorder = new SpawnRecorder(inner);
  const opened: OpenSessionInput[] = [];
  const sessions: FakeSession[] = [];
  const built: string[] = [];
  const makeDriver = (kind: AgentDriver["kind"]): AgentDriver => ({
    kind,
    capabilities: codexCapabilities(),
    async probe() {
      return { version: null, loggedIn: null, models: [], windowsSandbox: null, message: null };
    },
    async openSession(input) {
      opened.push(input);
      await recorder.spawn({ machine: { kind: "local" }, owner: { kind: "agent", id: input.agentId }, agentId: input.agentId, generation: input.generation, command: kind, args: [], cwd: input.cwd, env: {} });
      if (opts.openError) throw opts.openError;
      const s = new FakeSession(input.sessionId ?? input.resume?.nativeThreadId ?? `thr-${input.generation}`);
      sessions.push(s);
      return s;
    },
  });
  const drivers = new RuntimeDriverRegistry({
    codex: makeDriver("codex"),
    runtime: (id) => sim.state.get("agentRuntimes", id),
    build: (r) => {
      built.push(r.id);
      return makeDriver(r.kind);
    },
  });
  const dataDir = mkdtempSync(join(tmpdir(), "od-sup4-"));
  const paths = resolvePaths(dataDir, join(dataDir, "..", `${basename(dataDir)}-master.key`));
  const tokens = new ProxyTokens();
  const secrets = new Map(Object.entries(opts.secrets ?? { anthropic: "sk-ant-real", deepseek: "sk-ds-real" }));
  const probes: string[] = [];
  const mcpRevoked: string[] = [];
  const sup = new AgentSupervisor(
    {
      drivers,
      external: {
        env: ({ network, tmpDir }) => externalAgentEnv({ hostEnv: HOST, platform: "linux", network, tmpDir }),
        tmpDir: (id) => join(paths.tmpDir, "agents", tmpName(id)),
        stateDir: (id) => agentStateDir(dataDir, id),
        modelApi: {
          baseUrl: (id) => `http://127.0.0.1:4242/p/${id}`,
          issue: (a, g, r) => tokens.issue(a, g, r),
          revokeGeneration: (a, g) => tokens.revokeGeneration(a, g),
          revokeAgent: (a) => tokens.revokeAgent(a),
        },
        secret: (n) => secrets.get(n) ?? null,
        onOpenFailure: (id) => probes.push(id),
      },
      store: sim.state as unknown as ReadStore,
      sink,
      clock: { now: () => sim.now, nowMs: () => Date.parse(sim.now) },
      paths,
      output: new MemoryOutputFeed(),
      activity: { touch() {}, lastActivity: () => null },
      mcp: { url: () => "http://127.0.0.1:1/mcp", issueToken: () => "mcp-tok", revokeAgent: (a) => mcpRevoked.push(a) },
      processes: inner,
      denyRead: () => ["/secret"],
      agentEnv: () => ({ CODEX_ONLY: "1" }),
      headCommit: async () => "head1",
    },
    recorder,
  );
  const ctx = { attempt: 1, signal: new AbortController().signal };
  const start = (sessionId?: string) => {
    const eff = sim.one("agent.start");
    const body = { ...eff.body, payload: { ...(eff.body as { payload: object }).payload, ...(sessionId ? { sessionId } : {}) } };
    return sup.handlers()["agent.start"]({ ...eff, body } as never, ctx);
  };
  return { sim, agentId, sup, opened, sessions, tokens, secrets, dataDir, paths, probes, mcpRevoked, terminated, built, drivers, start, ctx, submitted };
}

describe("外部智能体开会话", () => {
  it.each([false, true])("Claude 开会话在总开关 %s 时选择原生审核，ACP 不使用该模式", async (enabled) => {
    for (const rt of [CLAUDE, DSH]) {
      const t = setup(rt);
      t.sim.run("user", { type: "settings.update", payload: { patch: { approvalReview: { enabled, model: null } } } });
      await t.start();
      expect(t.opened[0]!.nativeAutoReview).toBe(enabled && rt.kind === "claude" ? true : undefined);
      expect(t.opened[0]!.preset).toBe("workspace_write");
    }
  });
  it("Claude：按条目取驱动，状态目录和私有临时目录先建好，传会话编号、令牌和代理地址", async () => {
    const t = setup(CLAUDE, { effectiveNetwork: false, network: false });
    const res = await t.start("0199-session-uuid");
    expect(res).toMatchObject({ nativeThreadId: "0199-session-uuid", processId: "prc_1" });
    expect(t.built).toEqual([CLAUDE_RUNTIME_ID]);
    const input = t.opened[0]!;
    expect(input.runtimeId).toBe(CLAUDE_RUNTIME_ID);
    expect(input.sessionId).toBe("0199-session-uuid");
    const stateDir = join(t.dataDir, "agents", tmpName(t.agentId));
    expect(input.stateDir).toBe(stateDir);
    for (const sub of ["home", "launch", "claude"]) expect(statSync(join(stateDir, sub)).isDirectory()).toBe(true);
    expect(statSync(stateDir).isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    const tmp = join(t.paths.tmpDir, "agents", tmpName(t.agentId));
    expect(input.tmpDir).toBe(tmp);
    expect(statSync(tmp).isDirectory()).toBe(true);
    expect(input.modelApi).toEqual({ baseUrl: `http://127.0.0.1:4242/p/${CLAUDE_RUNTIME_ID}`, token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(t.tokens.lookup(input.modelApi!.token)).toMatchObject({ agentId: t.agentId, generation: 1, runtimeId: CLAUDE_RUNTIME_ID });
    // 开发者指令加了 CLAUDE.md 那一句；汇报照旧走 MCP
    expect(input.developerInstructions).toBe(`${DEVELOPER_INSTRUCTIONS}\n工作区里有 CLAUDE.md 的，开工前先读。`);
    expect(input.mcpServers[0]!.bearerToken).toBe("mcp-tok");
  });

  it("环境变量从白名单拼：真 HOME、私有 TMPDIR、NO_PROXY 含本机；不联网没有代理变量；父进程的密钥一律不带", async () => {
    const t = setup(CLAUDE, { effectiveNetwork: false, network: false });
    await t.start();
    const env = t.opened[0]!.env;
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/me",
      LANG: "zh_CN.UTF-8",
      SHELL: "/bin/bash",
      TMPDIR: t.opened[0]!.tmpDir,
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    });
    expect(JSON.stringify(env)).not.toMatch(/sk-|ghp_|OPENDOTS_/);
  });

  it("联网看 effectiveNetwork：开关关着但这一档关不住网的，也带代理变量；NO_PROXY 合并本机地址", async () => {
    const t = setup(DSH, { effectiveNetwork: true, network: false, preset: "read_only" });
    await t.start();
    const input = t.opened[0]!;
    expect(input.network).toBe(false);
    expect(input.env.HTTPS_PROXY).toBe("http://127.0.0.1:1080");
    expect(input.env.NO_PROXY).toBe("127.0.0.1,localhost,::1,corp.example");
    expect(input.env.no_proxy).toBe("127.0.0.1,localhost,::1,corp.example");
    // 停用的条目照样能开会话（已经派出的 Agent）
    expect(DSH.enabled).toBe(false);
    expect(input.modelApi?.baseUrl).toBe(`http://127.0.0.1:4242/p/${DEEPSEEK_HARNESS_RUNTIME_ID}`);
    // ACP 不用会话编号
    expect(input.sessionId).toBeUndefined();
  });

  it("Antigravity API 密钥只经代理，错误配置和缺少密钥时停止开会话", async () => {
    const t = setup(ANTIGRAVITY, {}, { secrets: { gemini: "secret-gemini" } });
    await t.start();
    const input = t.opened[0]!;
    expect(input.stateDir).toBe(agentStateDir(t.dataDir, t.agentId));
    expect(input.modelApi?.baseUrl).toBe(`http://127.0.0.1:4242/p/${ANTIGRAVITY_RUNTIME_ID}`);
    expect(t.tokens.lookup(input.modelApi!.token)).toMatchObject({ agentId: t.agentId, generation: 1, runtimeId: ANTIGRAVITY_RUNTIME_ID });
    expect(JSON.stringify(input)).not.toContain("secret-gemini");

    const direct = setup({ ...ANTIGRAVITY, modelApi: { ...ANTIGRAVITY.modelApi!, useProxy: false } });
    await expect(direct.start()).rejects.toMatchObject({ failureKind: "config_mismatch" });
    expect(direct.opened).toHaveLength(0);
    expect(direct.tokens.size).toBe(0);

    const missing = setup(ANTIGRAVITY);
    await expect(missing.start()).rejects.toMatchObject({ failureKind: "auth" });
    expect(missing.opened).toHaveLength(0);
    expect(missing.tokens.size).toBe(0);
  });

  it("Antigravity OAuth 使用原生登录，不发模型代理令牌", async () => {
    const t = setup({ ...ANTIGRAVITY, antigravity: { ...ANTIGRAVITY.antigravity!, auth: "oauth" }, modelApi: null });
    await t.start();
    expect(t.opened[0]!.modelApi).toBeNull();
    expect(t.tokens.size).toBe(0);
  });

  it("令牌：进程退出时作废这一代的；新的一代换新令牌；停止、归档、关闭空闲进程作废全部", async () => {
    const t = setup(CLAUDE);
    await t.start();
    const tok1 = t.opened[0]!.modelApi!.token;
    t.sessions[0]!.exit();
    expect(t.tokens.lookup(tok1)).toBeNull();
    // ensure_session（第 2 代）发新令牌
    t.sim.state.applyEvent({ type: "agent.updated", payload: { ...t.sim.get("agents", t.agentId)!, nativeThreadId: "thr-1" } as Agent });
    const ensure = (gen: number) => {
      t.sim.state.applyEvent({ type: "agent.updated", payload: { ...t.sim.get("agents", t.agentId), generation: gen } });
      return t.sup.handlers()["agent.ensure_session"]({ body: { type: "agent.ensure_session", payload: { agentId: t.agentId, generation: gen, turn: null } } } as never, t.ctx);
    };
    await ensure(2);
    const tok2 = t.opened[1]!.modelApi!.token;
    expect(tok2).not.toBe(tok1);
    expect(t.opened[1]!.resume).toEqual({ nativeThreadId: "thr-1" });
    expect(t.tokens.lookup(tok2)).toMatchObject({ generation: 2 });
    // 换代：旧会话关掉，旧令牌作废
    await ensure(3);
    const tok3 = t.opened[2]!.modelApi!.token;
    expect(t.tokens.lookup(tok2)).toBeNull();
    expect(t.sessions[1]!.closed).toBe(1);
    // 停止、归档：process.terminate 之前 forgetIf
    t.sup.forgetIf(t.agentId, null);
    expect(t.tokens.lookup(tok3)).toBeNull();
    expect(t.mcpRevoked).toContain(t.agentId);
    expect(t.tokens.size).toBe(0);
    // 关闭空闲进程
    await ensure(4);
    const tok4 = t.opened[3]!.modelApi!.token;
    await t.sup.handlers()["agent.close_idle"]({ body: { type: "agent.close_idle", payload: { agentId: t.agentId, generation: 4 } } } as never, t.ctx);
    expect(t.tokens.lookup(tok4)).toBeNull();
    // 没有活着的会话时 forget 也作废
    await ensure(5);
    t.sup.forget(t.agentId);
    expect(t.tokens.size).toBe(0);
  });

  it("开会话失败：令牌作废、进程结束；像是程序不在了的，检测一次这个条目", async () => {
    const t = setup(DSH, {}, { openError: Object.assign(new Error("spawn dsh ENOENT"), { code: "ENOENT" }) });
    await expect(t.start()).rejects.toThrow("ENOENT");
    expect(t.tokens.size).toBe(0);
    expect(t.terminated).toEqual(["prc_1"]);
    expect(t.probes).toEqual([DEEPSEEK_HARNESS_RUNTIME_ID]);
    const t2 = setup(DSH, {}, { openError: new Error("模型不对") });
    await expect(t2.start()).rejects.toThrow();
    expect(t2.probes).toEqual([]);
  });

  it("没设密钥：不开进程，按 auth 失败", async () => {
    const t = setup(CLAUDE, {}, { secrets: {} });
    await expect(t.start()).rejects.toMatchObject({ failureKind: "auth" });
    expect(t.opened).toHaveLength(0);
    expect(t.tokens.size).toBe(0);
  });

  it("走代理时真密钥不进环境变量；关了代理才按 secretEnv 放进去（唯一的例外）", async () => {
    const t = setup(DSH);
    await t.start();
    expect(JSON.stringify(t.opened[0]!.env)).not.toContain("sk-ds-real");
    const acp = runtime({
      id: "rt_custom",
      kind: "acp",
      source: "local",
      launch: { command: "x", args: [], env: {}, secretEnv: { OPENAI_API_KEY: "openai" }, registryId: null, registryVersion: null, levels: {} },
      modelApi: { upstreamUrl: "https://api.example.com", secretName: "openai", useProxy: false },
    });
    const t2 = setup(acp, {}, { secrets: { openai: "sk-openai-real" } });
    await t2.start();
    expect(t2.opened[0]!.env.OPENAI_API_KEY).toBe("sk-openai-real");
    expect(t2.opened[0]!.modelApi).toBeNull();
    expect(t2.tokens.size).toBe(0);
    const t3 = setup(acp, {}, { secrets: {} });
    await expect(t3.start()).rejects.toMatchObject({ failureKind: "auth" });
  });

  it("订阅登录的 Claude：不发令牌、不放密钥", async () => {
    const sub = { ...CLAUDE, claude: { auth: "subscription" as const, configDir: "/home/me/.claude-od", executable: null } };
    const t = setup(sub, {}, { secrets: {} });
    await t.start();
    expect(t.opened[0]!.modelApi).toBeNull();
    expect(t.opened[0]!.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(t.tokens.size).toBe(0);
    // 没有按 Agent 分的状态目录（用条目自己的配置目录）
    expect(t.opened[0]!.stateDir).toBeNull();
    expect(existsSync(join(t.dataDir, "agents", tmpName(t.agentId)))).toBe(false);
  });

  it("条目不存在：config_mismatch，不开进程", async () => {
    const t = setup(CLAUDE);
    t.sim.state.applyEvent({ type: "runtime.deleted", payload: { id: CLAUDE_RUNTIME_ID } });
    await expect(t.start()).rejects.toMatchObject({ failureKind: "config_mismatch" });
    expect(t.opened).toHaveLength(0);
  });

  it("不支持 MCP 的：开发者指令里汇报改成写最后一条回复", async () => {
    const caps = codexCapabilities();
    caps.reports.supportsMcp = false;
    const t = setup(DSH, { capabilities: caps });
    await t.start();
    const di = t.opened[0]!.developerInstructions;
    expect(di).not.toContain("submit_report");
    expect(di).toContain("【汇报】");
    expect(developerInstructionsFor("codex", true)).toBe(DEVELOPER_INSTRUCTIONS);
    // 里程碑 5 之前开始的会话（reportServerName 是 opendots）：只把服务名换回去（m5-spec 5.10 第 1 点）
    const legacy = developerInstructionsFor("codex", true, "opendots");
    expect(legacy).toContain("必须调用 MCP 服务 opendots 的工具 submit_report");
    expect(legacy).not.toContain("opendots_agent");
    expect(legacy.replace("MCP 服务 opendots 的", "MCP 服务 opendots_agent 的")).toBe(DEVELOPER_INSTRUCTIONS);
  });

  it("电脑任务的 Node 说明：Windows 才提 PowerShell/CIM 受限，Linux（含服务器上的）不提", () => {
    const linux = developerInstructionsFor("codex", true, undefined, "host", "/usr/bin/node", "linux");
    expect(linux).toContain('"/usr/bin/node"');
    expect(linux).toContain("statfsSync");
    expect(linux).toContain("查询失败或空值不能当成零容量");
    expect(linux).not.toContain("PowerShell");
    const win = developerInstructionsFor("codex", true, undefined, "host", "C:\\node.exe", "win32");
    expect(win).toContain("Windows 沙箱中的 PowerShell/CIM 可能受限");
    expect(developerInstructionsFor("codex", true, undefined, "workspace", "/usr/bin/node", "win32")).toBe(DEVELOPER_INSTRUCTIONS);
  });
});

describe("事件按原生顺序入库（第 15 节第 8 条）", () => {
  const item = (nativeId: string, type: "command" | "assistant_message", output: string | null) => ({
    id: `itm:${nativeId}`,
    nativeId,
    type,
    status: "completed" as const,
    text: type === "assistant_message" ? "看完了" : null,
    command: type === "command" ? "cat big.log" : null,
    cwd: null,
    exitCode: null,
    output,
    files: null,
    requestId: null,
  });

  it("长输出要先写文件：后面同一刻到的事件等它提交完再提交；idle 等排着的都提交完", async () => {
    const t = setup(DSH);
    await t.start();
    const s = t.sessions[0]!;
    t.submitted.length = 0;
    const big = "x".repeat(20 * 1024);
    s.emit({ type: "item.updated", turnId: "turn-1", item: item("tc-1", "command", big) }, 1);
    s.emit({ type: "item.updated", turnId: "turn-1", item: item("msg-1", "assistant_message", null) }, 2);
    s.emit({ type: "turn.terminal", turnId: "turn-1", nativeTurnId: null, status: "completed", failure: null }, 3);
    await t.sup.idle();
    const seqs = t.submitted.map((c) => (c.body.payload as { seq: number }).seq);
    expect(seqs).toEqual([1, 2, 3]);
    const first = (t.submitted[0]!.body.payload as { event: { item: { outputFile: string | null; output: string } } }).event.item;
    expect(first.outputFile).not.toBeNull();
    expect(first.output.length).toBe(8 * 1024);
  });
});

describe("按 Agent 分的目录", () => {
  it("启动时删掉已归档、不认识的 Agent 的状态目录，留下还在用的", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "od-sup4-dirs-"));
    await ensureAgentStateDir(agentStateDir(dataDir, "agt_keep"));
    await ensureAgentStateDir(agentStateDir(dataDir, "agt_gone"));
    await cleanupAgentStateDirsOnStart(dataDir, ["agt_keep"]);
    expect(existsSync(agentStateDir(dataDir, "agt_keep"))).toBe(true);
    expect(existsSync(agentStateDir(dataDir, "agt_gone"))).toBe(false);
    await cleanupAgentStateDirsOnStart(join(dataDir, "nope"), []);
  });

  it("looksLikeMissingProgramOrVersion", () => {
    expect(looksLikeMissingProgramOrVersion(Object.assign(new Error("x"), { name: "CommandNotFoundError" }))).toBe(true);
    expect(looksLikeMissingProgramOrVersion(new Error("ACP 协议版本是 2，不是 1"))).toBe(true);
    expect(looksLikeMissingProgramOrVersion(new Error("超时"))).toBe(false);
  });
});
