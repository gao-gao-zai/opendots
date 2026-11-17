// SPDX-License-Identifier: GPL-3.0-or-later
// 脚本化的假 ACP 智能体（m4-spec 12.1）：用 SDK 自己的 agent 端（acp.agent()，acp 验证 3.3）写，
// 在内存里的标准输入输出上说真正的 ACP，所以测的是真的 adapter-acp。不调模型，不连网。
// 能回放：分片、工具调用、权限请求、usage_update、各种 stopReason、JSON-RPC 错误、乱序到达的更新、
// session/resume 和 session/load 的回放、不支持 HTTP MCP 的智能体。
import * as acp from "@agentclientprotocol/sdk";
import type { ManagedChild, ProcessManager, SpawnSpec, TerminateReason } from "@opendots/contracts";
import type { ProbeChild, ProbeSpawn } from "../probe.ts";

// ---------- 内存里的进程 ----------

type ExitInfo = { code: number | null; signal: string | null };

/** 内存里的智能体进程：adapter 写进来的行交给假智能体，假智能体写出的行交给 adapter。 */
export class FakeAcpChild implements ManagedChild {
  readonly processId: string;
  readonly pid: number;
  readonly exited: Promise<ExitInfo>;
  /** 假智能体那一端的流。 */
  readonly agentStream: acp.Stream;
  /** adapter 写进来的原始文本（按行）。 */
  readonly written: string[] = [];
  /** 把每一行拆成两半分别送出（测试半行的拼接）。 */
  splitChunks = false;
  stdinClosed = false;
  private readonly stdoutL: ((c: string) => void)[] = [];
  private readonly stderrL: ((c: string) => void)[] = [];
  private readonly inboundL: ((m: { method?: unknown }) => void)[] = [];
  private inbound: ReadableStreamDefaultController<acp.AnyMessage> | null = null;
  private partial = "";
  private resolveExit!: (i: ExitInfo) => void;
  private exitInfo: ExitInfo | null = null;
  private readonly exitOnStdinClose: boolean;

  constructor(opts: { processId: string; pid: number; exitOnStdinClose?: boolean }) {
    this.processId = opts.processId;
    this.pid = opts.pid;
    this.exitOnStdinClose = opts.exitOnStdinClose ?? true;
    this.exited = new Promise<ExitInfo>((r) => (this.resolveExit = r));
    const readable = new ReadableStream<acp.AnyMessage>({
      start: (c) => {
        this.inbound = c;
      },
    });
    const writable = new WritableStream<acp.AnyMessage>({
      write: (m) => this.stdout(`${JSON.stringify(m)}\n`),
    });
    this.agentStream = { readable, writable };
  }

  get isExited(): boolean {
    return this.exitInfo !== null;
  }

  write(data: string): void {
    if (this.stdinClosed || this.exitInfo) return;
    const parts = (this.partial + data).split("\n");
    this.partial = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim() === "") continue;
      this.written.push(line);
      let msg: acp.AnyMessage;
      try {
        msg = JSON.parse(line) as acp.AnyMessage;
      } catch {
        continue;
      }
      for (const l of this.inboundL) l(msg as { method?: unknown });
      try {
        this.inbound?.enqueue(msg);
      } catch {
        // 流已经关了
      }
    }
  }

  /** 假智能体收到的每条消息（在交给 SDK 之前，按到达顺序）。 */
  onInbound(l: (m: { method?: unknown }) => void): void {
    this.inboundL.push(l);
  }

  closeStdin(): void {
    if (this.stdinClosed) return;
    this.stdinClosed = true;
    try {
      this.inbound?.close();
    } catch {
      // 已经关了
    }
    // 真的智能体读到标准输入结束就退出。
    if (this.exitOnStdinClose) queueMicrotask(() => this.exit(0, null));
  }

  onStdout(l: (chunk: string) => void): void {
    this.stdoutL.push(l);
  }

  onStderr(l: (chunk: string) => void): void {
    this.stderrL.push(l);
  }

  /** 假智能体写到标准输出（adapter 读）。 */
  stdout(text: string): void {
    if (this.exitInfo) return;
    if (this.splitChunks && text.length > 1) {
      const mid = Math.floor(text.length / 2);
      for (const l of this.stdoutL) l(text.slice(0, mid));
      for (const l of this.stdoutL) l(text.slice(mid));
      return;
    }
    for (const l of this.stdoutL) l(text);
  }

  /** 直接写一行原始 JSON（认不出的变体、手搓的帧）。要和 SDK 发的消息保持先后，先等前面的发送完成。 */
  rawLine(frame: unknown): void {
    this.stdout(`${JSON.stringify(frame)}\n`);
  }

  stderr(text: string): void {
    for (const l of this.stderrL) l(text);
  }

  /** 进程退出（崩溃、被结束）。 */
  exit(code: number | null, signal: string | null): void {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal };
    this.stdinClosed = true;
    try {
      this.inbound?.close();
    } catch {
      // 已经关了
    }
    this.resolveExit(this.exitInfo);
  }
}

// ---------- 假智能体 ----------

/** dsh 0.2.2-rc.1 那样的配置项（acp 验证 4.2）：模型的值是 JSON 字符串，显示名另给。 */
export function dshLikeConfigOptions(): acp.SessionConfigOption[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: '{"model":"deepseek-v4-flash"}',
      options: [
        { value: '{"model":"deepseek-v4-flash"}', name: "DeepSeek-V4-Flash" },
        { value: '{"model":"deepseek-v4.1-flash"}', name: "DeepSeek-V4.1-Flash" },
        { value: '{"model":"deepseek-v4-pro"}', name: "DeepSeek-V4-Pro" },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "off", name: "Off" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
  ];
}

/** dsh 那样的能力：HTTP MCP、resume、close，没有 loadSession。 */
export function dshLikeCapabilities(): acp.AgentCapabilities {
  return {
    loadSession: false,
    mcpCapabilities: { http: true, sse: false },
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    sessionCapabilities: { close: {}, list: {}, resume: {} },
  };
}

/** 结束原因：ACP 的五种之一；也可以给一个别的字符串，测试智能体回了不认识的原因。 */
export type FakeStopReason = acp.StopReason | (string & {});

/** 每个 prompt 调一次。返回结束原因（不给就是 end_turn，被取消了就是 cancelled）；抛 acp.RequestError 就回 JSON-RPC 错误。 */
export type FakePromptScript = (turn: FakeTurn) => Promise<FakeStopReason | void> | FakeStopReason | void;

/** 跨进程共享的会话存储：换代后 resume、load 能找到上一代的会话。 */
export class FakeAcpStore {
  readonly sessions = new Map<
    string,
    { cwd: string; history: acp.SessionUpdate[]; configOptions: acp.SessionConfigOption[]; modes: acp.SessionModeState | null; mcpServers: acp.McpServer[] }
  >();
  private n = 0;
  nextSessionId(): string {
    this.n += 1;
    return `0f${String(this.n).padStart(6, "0")}-fake-acp-session`;
  }
}

export interface FakeAcpAgentOptions {
  protocolVersion?: number;
  agentInfo?: acp.Implementation;
  capabilities?: acp.AgentCapabilities;
  authMethods?: acp.AuthMethod[];
  configOptions?: acp.SessionConfigOption[];
  modes?: acp.SessionModeState | null;
  /** session/new 回这个错误。 */
  failNew?: acp.RequestError | null;
  /** initialize 回这个错误。 */
  failInitialize?: acp.RequestError | null;
  prompt?: FakePromptScript;
  store?: FakeAcpStore;
  /** session/load 时回放的更新；不给就回放这个会话记下的历史。 */
  replay?: (sessionId: string) => acp.SessionUpdate[];
  /** 每收到一个请求或通知调用一次（测试记先后用）。 */
  onMethod?: (method: string) => void;
}

export interface FakeCall<P> {
  params: P;
}

export class FakeTurn {
  readonly sessionId: string;
  readonly text: string;
  readonly index: number;
  readonly signal: AbortSignal;
  /** 收到 session/cancel 时 resolve。 */
  readonly cancelled: Promise<void>;
  readonly mcpServers: acp.McpServer[];
  private readonly client: acp.AgentContext;
  private readonly agent: FakeAcpAgent;

  constructor(o: { agent: FakeAcpAgent; client: acp.AgentContext; sessionId: string; text: string; index: number; signal: AbortSignal; mcpServers: acp.McpServer[] }) {
    this.agent = o.agent;
    this.client = o.client;
    this.sessionId = o.sessionId;
    this.text = o.text;
    this.index = o.index;
    this.signal = o.signal;
    this.mcpServers = o.mcpServers;
    this.cancelled = o.signal.aborted ? Promise.resolve() : new Promise((r) => o.signal.addEventListener("abort", () => r(), { once: true }));
  }

  /** 发一条 session/update，记进会话历史（load 时回放）。 */
  update(update: acp.SessionUpdate): Promise<void> {
    this.agent.store.sessions.get(this.sessionId)?.history.push(update);
    return this.client.notify(acp.methods.client.session.update, { sessionId: this.sessionId, update });
  }

  /** 一口气发几条，不等前一条处理完（SDK 的客户端会并发处理它们，acp 验证 3.1）。 */
  burst(updates: acp.SessionUpdate[]): Promise<void> {
    return Promise.all(updates.map((u) => this.update(u))).then(() => {});
  }

  /** 发一条 SDK 不认识的 session/update（直接写原始帧）。 */
  raw(update: Record<string, unknown>): void {
    this.agent.child()?.rawLine({ jsonrpc: "2.0", method: "session/update", params: { sessionId: this.sessionId, update } });
  }

  chunk(text: string, messageId?: string | null, kind: "message" | "thought" = "message"): Promise<void> {
    return this.update({
      sessionUpdate: kind === "message" ? "agent_message_chunk" : "agent_thought_chunk",
      content: { type: "text", text },
      ...(messageId ? { messageId } : {}),
    });
  }

  toolCall(toolCallId: string, title: string, fields: Partial<acp.ToolCall> = {}): Promise<void> {
    return this.update({ sessionUpdate: "tool_call", toolCallId, title, kind: "other", status: "in_progress", ...fields });
  }

  toolUpdate(toolCallId: string, fields: Partial<acp.ToolCallUpdate> = {}): Promise<void> {
    return this.update({ sessionUpdate: "tool_call_update", toolCallId, ...fields });
  }

  /** dsh 那样只带 toolCallId 的权限请求（acp 验证 4.4）。 */
  async permission(toolCall: acp.ToolCallUpdate, options?: acp.PermissionOption[]): Promise<acp.RequestPermissionResponse> {
    const r = await this.client.request(acp.methods.client.session.requestPermission, {
      sessionId: this.sessionId,
      toolCall,
      options: options ?? [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    this.agent.permissionOutcomes.push({ toolCallId: toolCall.toolCallId, outcome: r.outcome });
    return r;
  }

  usage(used: number, size: number, cost?: acp.Cost): Promise<void> {
    return this.update({ sessionUpdate: "usage_update", used, size, ...(cost ? { cost } : {}) });
  }

  notice(title: string, description?: string): Promise<void> {
    return this.update({ sessionUpdate: "notice", severity: "warning", title, ...(description ? { description } : {}) });
  }
}

/** 一个进程里的假智能体。 */
export class FakeAcpAgent {
  readonly options: FakeAcpAgentOptions;
  readonly store: FakeAcpStore;
  readonly initializes: acp.InitializeRequest[] = [];
  readonly newSessions: acp.NewSessionRequest[] = [];
  readonly resumes: acp.ResumeSessionRequest[] = [];
  readonly loads: acp.LoadSessionRequest[] = [];
  readonly prompts: { sessionId: string; text: string }[] = [];
  readonly cancels: string[] = [];
  readonly closes: string[] = [];
  readonly setModes: acp.SetSessionModeRequest[] = [];
  readonly setConfigs: { configId: string; value: unknown }[] = [];
  readonly permissionOutcomes: { toolCallId: string; outcome: acp.RequestPermissionOutcome }[] = [];
  readonly errors: unknown[] = [];
  connection: acp.AgentConnection | null = null;
  private fakeChild: FakeAcpChild | null = null;
  private readonly running = new Map<string, AbortController>();
  private readonly turnWaiters: ((t: FakeTurn) => void)[] = [];
  readonly turns: FakeTurn[] = [];

  constructor(options: FakeAcpAgentOptions = {}) {
    this.options = options;
    this.store = options.store ?? new FakeAcpStore();
  }

  child(): FakeAcpChild | null {
    return this.fakeChild;
  }

  /** 接到一个内存进程上。 */
  attach(child: FakeAcpChild): this {
    this.fakeChild = child;
    child.onInbound((m) => {
      if (typeof m.method === "string") this.options.onMethod?.(m.method);
    });
    this.connection = this.app().connect(child.agentStream);
    return this;
  }

  /** 等下一个（或第 n 个）prompt 开始。 */
  waitTurn(index = this.turns.length): Promise<FakeTurn> {
    const t = this.turns[index];
    if (t) return Promise.resolve(t);
    return new Promise((resolve) => {
      const w = (x: FakeTurn) => {
        if (x.index === index) resolve(x);
        else this.turnWaiters.push(w);
      };
      this.turnWaiters.push(w);
    });
  }

  private caps(): acp.AgentCapabilities {
    return this.options.capabilities ?? dshLikeCapabilities();
  }

  private session(id: string) {
    const s = this.store.sessions.get(id);
    if (!s) throw acp.RequestError.invalidParams({ sessionId: id }, "session not found");
    return s;
  }

  private app(): acp.AgentApp {
    return acp
      .agent({ name: "fake-acp-agent" })
      .onRequest(acp.methods.agent.initialize, ({ params }) => {
        this.initializes.push(params);
        if (this.options.failInitialize) throw this.options.failInitialize;
        return {
          protocolVersion: this.options.protocolVersion ?? acp.PROTOCOL_VERSION,
          agentInfo: this.options.agentInfo ?? { name: "fake-acp", version: "0.0.1" },
          agentCapabilities: this.caps(),
          authMethods: this.options.authMethods ?? [],
        };
      })
      .onRequest(acp.methods.agent.session.new, ({ params }) => {
        this.newSessions.push(params);
        if (this.options.failNew) throw this.options.failNew;
        const sessionId = this.store.nextSessionId();
        const configOptions = structuredClone(this.options.configOptions ?? dshLikeConfigOptions());
        const modes = this.options.modes ? structuredClone(this.options.modes) : null;
        this.store.sessions.set(sessionId, { cwd: params.cwd, history: [], configOptions, modes, mcpServers: params.mcpServers });
        return { sessionId, configOptions, ...(modes ? { modes } : {}) };
      })
      .onRequest(acp.methods.agent.session.resume, ({ params }) => {
        if (!this.caps().sessionCapabilities?.resume) throw acp.RequestError.methodNotFound(acp.methods.agent.session.resume);
        this.resumes.push(params);
        const s = this.session(params.sessionId);
        s.mcpServers = params.mcpServers ?? [];
        return { configOptions: s.configOptions, ...(s.modes ? { modes: s.modes } : {}) };
      })
      .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
        if (!this.caps().loadSession) throw acp.RequestError.methodNotFound(acp.methods.agent.session.load);
        this.loads.push(params);
        const s = this.session(params.sessionId);
        s.mcpServers = params.mcpServers;
        const updates = this.options.replay?.(params.sessionId) ?? [...s.history];
        for (const update of updates) await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update });
        return { configOptions: s.configOptions, ...(s.modes ? { modes: s.modes } : {}) };
      })
      .onRequest(acp.methods.agent.session.close, ({ params }) => {
        this.closes.push(params.sessionId);
        this.running.get(params.sessionId)?.abort();
        return {};
      })
      .onRequest(acp.methods.agent.session.setMode, ({ params }) => {
        this.setModes.push(params);
        const s = this.session(params.sessionId);
        if (!s.modes?.availableModes.some((m) => m.id === params.modeId)) throw acp.RequestError.invalidParams(undefined, `unknown mode ${params.modeId}`);
        s.modes.currentModeId = params.modeId;
        return {};
      })
      .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
        const p = params as { sessionId: string; configId: string; value: unknown };
        this.setConfigs.push({ configId: p.configId, value: p.value });
        const s = this.session(p.sessionId);
        const o = s.configOptions.find((x) => x.id === p.configId);
        if (!o || o.type !== "select") throw acp.RequestError.invalidParams(undefined, `unknown config ${p.configId}`);
        o.currentValue = String(p.value);
        return { configOptions: s.configOptions };
      })
      .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
        this.cancels.push(params.sessionId);
        this.running.get(params.sessionId)?.abort();
      })
      .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
        const sid = params.sessionId;
        const sess = this.session(sid);
        if (this.running.has(sid)) throw acp.RequestError.invalidParams(undefined, "a prompt is already in flight");
        const ac = new AbortController();
        this.running.set(sid, ac);
        const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
        this.prompts.push({ sessionId: sid, text });
        const turn = new FakeTurn({ agent: this, client, sessionId: sid, text, index: this.turns.length, signal: ac.signal, mcpServers: sess.mcpServers });
        this.turns.push(turn);
        for (const w of this.turnWaiters.splice(0)) w(turn);
        try {
          const script = this.options.prompt;
          let r: FakeStopReason | void;
          if (script) r = await script(turn);
          else {
            await turn.cancelled;
            r = "cancelled";
          }
          return { stopReason: (r ?? (ac.signal.aborted ? "cancelled" : "end_turn")) as acp.StopReason };
        } catch (e) {
          if (!(e instanceof acp.RequestError)) this.errors.push(e);
          throw e;
        } finally {
          this.running.delete(sid);
        }
      });
  }
}

// ---------- 假的进程管理器和检测进程 ----------

/** 单元测试用的进程管理器：每次 spawn 起一个内存进程，接上一个假智能体。 */
export class FakeAcpProcesses implements ProcessManager {
  readonly spawns: SpawnSpec[] = [];
  readonly children: FakeAcpChild[] = [];
  readonly agents: FakeAcpAgent[] = [];
  readonly terminated: { processId: string; reason: TerminateReason }[] = [];
  private readonly makeAgent: (spec: SpawnSpec, index: number) => FakeAcpAgent;
  private n = 0;

  constructor(makeAgent: (spec: SpawnSpec, index: number) => FakeAcpAgent) {
    this.makeAgent = makeAgent;
  }

  async spawn(spec: SpawnSpec): Promise<ManagedChild> {
    this.spawns.push(spec);
    const i = this.n++;
    const child = new FakeAcpChild({ processId: `proc-fake-acp-${i + 1}`, pid: 40_000 + i });
    const agent = this.makeAgent(spec, i).attach(child);
    this.children.push(child);
    this.agents.push(agent);
    return child;
  }

  async terminate(processId: string, reason: TerminateReason): Promise<void> {
    this.terminated.push({ processId, reason });
    this.children.find((c) => c.processId === processId)?.exit(null, "SIGTERM");
  }

  lastAgent(): FakeAcpAgent {
    const a = this.agents.at(-1);
    if (!a) throw new Error("还没有起过进程");
    return a;
  }

  lastChild(): FakeAcpChild {
    const c = this.children.at(-1);
    if (!c) throw new Error("还没有起过进程");
    return c;
  }
}

/**
 * 检测用的假子进程：`--version` 打印版本；别的命令接上一个假智能体。
 * 记下每次启动的命令、参数、环境和目录。
 */
export function fakeProbeSpawn(opts: { version?: string | null; makeAgent?: () => FakeAcpAgent; notFound?: boolean } = {}): ProbeSpawn & {
  calls: { command: string; args: string[]; env: Record<string, string>; cwd: string }[];
  agents: FakeAcpAgent[];
  children: FakeAcpChild[];
} {
  const calls: { command: string; args: string[]; env: Record<string, string>; cwd: string }[] = [];
  const agents: FakeAcpAgent[] = [];
  const children: FakeAcpChild[] = [];
  const spawn = ((command: string, args: string[], o: { env: Record<string, string>; cwd: string }) => {
    calls.push({ command, args, env: o.env, cwd: o.cwd });
    const dataL: { out: ((c: string) => void)[]; err: ((c: string) => void)[] } = { out: [], err: [] };
    const exitL: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
    const errorL: ((e: Error & { code?: string }) => void)[] = [];
    const pc: ProbeChild = {
      stdout: { on: (_e, cb) => void dataL.out.push((c) => cb(c)) },
      stderr: { on: (_e, cb) => void dataL.err.push((c) => cb(c)) },
      stdin: { write: () => true, end: () => undefined },
      on: ((event: "exit" | "error", cb: never) => {
        if (event === "exit") exitL.push(cb);
        else errorL.push(cb);
      }) as ProbeChild["on"],
      kill: () => true,
    };
    if (opts.notFound) {
      queueMicrotask(() => {
        const e = Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
        for (const l of errorL) l(e);
      });
      return pc;
    }
    if (args.includes("--version")) {
      queueMicrotask(() => {
        for (const l of dataL.out) l(`${opts.version ?? "0.2.2-rc.1"}\n`);
        for (const l of exitL) l(0, null);
      });
      return pc;
    }
    const child = new FakeAcpChild({ processId: `probe-${calls.length}`, pid: 50_000 + calls.length });
    const agent = (opts.makeAgent?.() ?? new FakeAcpAgent()).attach(child);
    agents.push(agent);
    children.push(child);
    child.onStdout((c) => {
      for (const l of dataL.out) l(c);
    });
    child.onStderr((c) => {
      for (const l of dataL.err) l(c);
    });
    void child.exited.then((i) => {
      for (const l of exitL) l(i.code, i.signal as NodeJS.Signals | null);
    });
    pc.stdin = { write: (d: string) => child.write(d), end: () => child.closeStdin() };
    pc.kill = () => child.exit(null, "SIGTERM");
    return pc;
  }) as ProbeSpawn & { calls: typeof calls; agents: FakeAcpAgent[]; children: FakeAcpChild[] };
  spawn.calls = calls;
  spawn.agents = agents;
  spawn.children = children;
  return spawn;
}
