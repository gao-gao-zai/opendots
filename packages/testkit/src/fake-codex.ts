// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Codex 适配器：场景测试里代替真实的 app-server。进程照样通过进程管理器启动（一个什么都不做的子进程），
// 这样进程登记、停止、残留清理走的都是真代码；汇报照样走真实的 MCP 服务。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { dotConfigFingerprint } from "@opendots/adapter-codex";
import type {
  AgentCapabilities,
  AgentDriver,
  AgentEvent,
  AgentSession,
  DotToolCheck,
  DriverProbe,
  DriverRequest,
  ManagedChild,
  OpenSessionInput,
  OutputDelta,
  ProcessManager,
  Report,
  RequestResponse,
  SpawnSpec,
  SpendSource,
  SteerResult,
  TurnFailureKind,
} from "@opendots/contracts";
import { FAKE_CHILD_SRC } from "./fake-child.ts";
import { processTestHome } from "./test-home.ts";

export const FAKE_CAPABILITIES: AgentCapabilities = {
  execution: { hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: true },
  turns: { steering: "immediate", steeringMergesMessages: true, interruptStopsCommands: false, steerDuringCompaction: false },
  sessions: { resumable: true, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
  context: { canCompact: true, compactAcceptsInstructions: false },
  workspace: { agentCanCommit: false },
  reports: { supportsMcp: true },
  usage: { reportsContextUsage: "exact" },
};

/** 每开一轮调用一次；不给就停在 running，由测试自己推进。 */
export type TurnScript = (s: FakeAgentSession, turn: { turnId: string; text: string; index: number }) => Promise<void> | void;

export interface FakeCodexOptions {
  processManager: ProcessManager;
  /** 每个子进程执行的命令；默认 node 睡一个小时。 */
  childCommand?: { command: string; args: string[] };
  script?: TurnScript;
  /** 模拟沙箱核对不一致。 */
  sandboxMismatch?: (input: OpenSessionInput) => boolean;
  /** 探测结果（版本、登录、模型列表）；不给就是已登录的 0.169.0。每次探测都调用。 */
  probe?: () => DriverProbe | Promise<DriverProbe>;
  /**
   * 开线程后读出的花费来源（m5-spec 2.15，真驱动按 account/read 读），写进 session.updated。不给就不带（平台不按它记账）。
   * 假驱动模拟不了 account/read，只给结果。
   */
  costSource?: SpendSource;
}

export class FakeAgentSession implements AgentSession {
  readonly nativeThreadId: string;
  readonly input: OpenSessionInput;
  readonly openedModel: string;
  readonly child: ManagedChild;
  readonly turns: { turnId: string; text: string }[] = [];
  readonly steers: { turnId: string; text: string }[] = [];
  readonly interrupts: string[] = [];
  readonly responses: { requestId: string; response: RequestResponse }[] = [];
  readonly pendingResponses = new Map<string, (r: RequestResponse) => void>();
  activeTurnId: string | null = null;
  closed = false;
  private seq = 0;
  private readonly evL: ((e: AgentEvent, seq: number) => void)[] = [];
  private readonly outL: ((d: OutputDelta) => void)[] = [];
  private readonly exitL: ((i: { code: number | null; signal: string | null }) => void)[] = [];
  private readonly buffered: AgentEvent[] = [];
  private readonly driver: FakeCodex;
  private itemSeq = 0;

  constructor(driver: FakeCodex, input: OpenSessionInput, child: ManagedChild, threadId: string) {
    this.driver = driver;
    this.input = input;
    this.openedModel = input.model ?? "gpt-fake";
    this.child = child;
    this.nativeThreadId = threadId;
    void child.exited.then((info) => {
      this.activeTurnId = null;
      for (const l of this.exitL) l(info);
    });
  }

  onEvent(l: (e: AgentEvent, seq: number) => void): void {
    this.evL.push(l);
    // 监听器挂上之前产生的事件（比如 session.updated）先存着，挂上后按顺序补发。
    for (const e of this.buffered.splice(0)) this.emit(e);
  }
  onOutput(l: (d: OutputDelta) => void): void {
    this.outL.push(l);
  }
  onExit(l: (i: { code: number | null; signal: string | null }) => void): void {
    this.exitL.push(l);
  }

  emit(e: AgentEvent): void {
    if (this.evL.length === 0) {
      this.buffered.push(e);
      return;
    }
    this.seq += 1;
    for (const l of this.evL) l(e, this.seq);
  }

  output(itemId: string, chunk: string): void {
    for (const l of this.outL) l({ itemId, kind: "command_output", chunk });
  }

  async startTurn(input: { turnId: string; text: string }): Promise<void> {
    if (this.closed) throw new Error("session closed");
    this.turns.push(input);
    this.activeTurnId = input.turnId;
    this.emit({ type: "turn.updated", turnId: input.turnId, status: "running", nativeTurnId: `nt-${this.turns.length}` });
    const script = this.driver.options.script;
    if (script) this.driver.track(Promise.resolve().then(() => script(this, { ...input, index: this.turns.length - 1 })));
  }

  async steer(input: { turnId: string; text: string }): Promise<SteerResult> {
    if (!this.activeTurnId) return "no_active_turn";
    this.steers.push(input);
    return "steered";
  }

  async interrupt(input: { turnId: string }): Promise<void> {
    this.interrupts.push(input.turnId);
    if (this.activeTurnId === input.turnId) this.endTurn("interrupted");
  }

  async respond(input: { requestId: string; response: RequestResponse }): Promise<void> {
    this.responses.push(input);
    const w = this.pendingResponses.get(input.requestId);
    if (w) {
      this.pendingResponses.delete(input.requestId);
      w(input.response);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  // ---------- 测试用的动作 ----------

  message(text: string): void {
    this.itemSeq += 1;
    this.emit({
      type: "item.updated",
      turnId: this.activeTurnId,
      item: {
        id: `itm:codex:${this.input.agentId}:m${this.input.generation}-${this.itemSeq}`,
        nativeId: `m${this.itemSeq}`,
        type: "assistant_message",
        status: "completed",
        text,
        command: null,
        cwd: null,
        exitCode: null,
        output: null,
        files: null,
        requestId: null,
      },
    });
  }

  command(cmd: string, status: "in_progress" | "completed", output: string | null = null, nativeId?: string): string {
    const nid = nativeId ?? `c${++this.itemSeq}`;
    this.emit({
      type: "item.updated",
      turnId: this.activeTurnId,
      item: {
        id: `itm:codex:${this.input.agentId}:${nid}`,
        nativeId: nid,
        type: "command",
        status,
        text: null,
        command: cmd,
        cwd: this.input.cwd,
        exitCode: status === "completed" ? 0 : null,
        output,
        files: null,
        requestId: null,
      },
    });
    return nid;
  }

  /** 发一个审批或提问，等回复。 */
  request(r: Partial<DriverRequest> & Pick<DriverRequest, "kind" | "body">): { id: string; answered: Promise<RequestResponse> } {
    this.itemSeq += 1;
    const id = `req:codex:${this.input.agentId}:${this.input.generation}:${this.itemSeq}`;
    const answered = new Promise<RequestResponse>((resolve) => this.pendingResponses.set(id, resolve));
    this.emit({
      type: "request.updated",
      turnId: this.activeTurnId,
      request: {
        id,
        status: "pending",
        nativeMethod: r.kind === "agent_approval" ? "item/commandExecution/requestApproval" : "item/tool/requestUserInput",
        nativeParams: {},
        title: r.title ?? (r.kind === "agent_approval" ? "运行命令" : "提问"),
        hasFullText: true,
        isBlocking: r.kind === "agent_approval",
        options: r.kind === "agent_approval" ? [{ id: "accept", label: "允许" }, { id: "decline", label: "拒绝" }] : [],
        itemNativeId: null,
        grantsNetwork: false,
        ...r,
      },
    });
    void answered.then(() => this.emit({ type: "request.updated", turnId: this.activeTurnId, request: { ...this.lastRequest(id, r), status: "resolved" } }));
    return { id, answered };
  }

  private lastRequest(id: string, r: Partial<DriverRequest> & Pick<DriverRequest, "kind" | "body">): DriverRequest {
    return {
      id,
      status: "pending",
      nativeMethod: "x",
      nativeParams: {},
      title: r.title ?? "",
      hasFullText: true,
      isBlocking: r.kind === "agent_approval",
      options: [],
      itemNativeId: null,
      grantsNetwork: false,
      ...r,
    };
  }

  /** 通过真实的 MCP 服务交回汇报（4.7）。 */
  async submitReport(report: Partial<Report> & Pick<Report, "summary">): Promise<string> {
    const spec = this.input.mcpServers[0];
    if (!spec) throw new Error("没有注入 MCP 服务");
    const client = new Client({ name: "fake-codex", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: { Authorization: `Bearer ${spec.bearerToken}` } } });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "submit_report", arguments: { status: "done", changes: "", openIssues: "", decisionsNeeded: "", ...report } });
      const content = (res.content as { type: string; text?: string }[] | undefined) ?? [];
      if (res.isError) throw new Error(content.map((c) => c.text ?? "").join("\n"));
      return content.map((c) => c.text ?? "").join("\n");
    } finally {
      await client.close().catch(() => {});
    }
  }

  /** 一次采样结束（Codex 的 thread/tokenUsage/updated）：带上这一次的 token（inputTokens 不含缓存命中）。 */
  usage(t: { input: number; output: number; cacheRead?: number; cacheWrite?: number; contextTokens?: number }): void {
    const turnId = this.activeTurnId;
    const cacheRead = t.cacheRead ?? 0;
    this.emit({
      type: "usage.updated",
      contextTokens: t.contextTokens ?? t.input + cacheRead + t.output,
      isEstimate: false,
      totalTokens: null,
      window: 258_400,
      costUsd: null,
      ...(turnId ? { sample: { turnId, inputTokens: t.input, cacheReadTokens: cacheRead, cacheWriteTokens: t.cacheWrite ?? 0, outputTokens: t.output } } : {}),
    });
  }

  endTurn(status: "completed" | "interrupted" | "failed" = "completed", failure: { kind: TurnFailureKind; message: string } | null = null): void {
    const turnId = this.activeTurnId;
    if (!turnId) return;
    this.activeTurnId = null;
    this.emit({ type: "turn.terminal", turnId, nativeTurnId: null, status, failure });
  }

  /** 模拟进程意外退出。 */
  crash(): void {
    this.child.write("crash\n");
  }
}

/** 子进程：读到 crash 就以退出码 1 退出，否则一直睡；测试进程没了就自己退出（fake-child.ts）。 */
const CHILD_SRC = FAKE_CHILD_SRC;

export class FakeCodex implements AgentDriver {
  readonly kind = "codex" as const;
  readonly capabilities = FAKE_CAPABILITIES;
  readonly options: FakeCodexOptions;
  readonly sessions: FakeAgentSession[] = [];
  readonly errors: unknown[] = [];
  private threads = 0;
  private readonly waiters: { agentId: string; resolve: (s: FakeAgentSession) => void }[] = [];

  constructor(options: FakeCodexOptions) {
    this.options = options;
  }

  async probe(): Promise<DriverProbe> {
    if (this.options.probe) return this.options.probe();
    return { version: "0.169.0", loggedIn: true, models: ["gpt-fake"], windowsSandbox: null, message: null };
  }

  async openSession(input: OpenSessionInput): Promise<AgentSession> {
    const cmd = this.options.childCommand ?? { command: process.execPath, args: ["-e", CHILD_SRC] };
    const child = await this.options.processManager.spawn({
      machine: { kind: "local" },
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: cmd.command,
      args: cmd.args,
      cwd: input.cwd,
      // 假的子进程也不给真的主目录
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: processTestHome() },
    });
    const threadId = input.resume?.nativeThreadId ?? `thr-fake-${++this.threads}`;
    const s = new FakeAgentSession(this, input, child, threadId);
    this.sessions.push(s);
    const mismatch = this.options.sandboxMismatch?.(input) ?? false;
    s.emit({
      type: "session.updated",
      status: "ready",
      nativeThreadId: threadId,
      model: input.model ?? "gpt-fake",
      sandbox: { preset: input.preset },
      sandboxMatches: !mismatch,
      message: mismatch ? "模拟的沙箱核对不一致" : null,
      ...(this.options.costSource ? { costSource: this.options.costSource } : {}),
    });
    for (const w of this.waiters.splice(0)) {
      if (w.agentId === input.agentId) w.resolve(s);
      else this.waiters.push(w);
    }
    return s;
  }

  private readonly running = new Set<Promise<void>>();

  /** 记下一段异步的脚本，出错的记进 errors。 */
  track(p: Promise<unknown>): void {
    const t: Promise<void> = p.then(
      () => {},
      (e: unknown) => {
        this.errors.push(e);
      },
    );
    this.running.add(t);
    void t.finally(() => this.running.delete(t));
  }

  /** 等所有轮次脚本跑完（场景测试的 settle 用）。 */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  session(agentId: string): FakeAgentSession | null {
    for (let i = this.sessions.length - 1; i >= 0; i--) if (this.sessions[i]!.input.agentId === agentId) return this.sessions[i]!;
    return null;
  }

  /** 等这个 Agent 开出会话（不轮询）。 */
  waitSession(agentId: string): Promise<FakeAgentSession> {
    const s = this.session(agentId);
    if (s) return Promise.resolve(s);
    return new Promise((resolve) => this.waiters.push({ agentId, resolve }));
  }
}

// ======================================================================
// 里程碑 5 A 块（m5-spec 12.1"假 Codex 加 Dot 模式"）：Codex 当 Dot 的大脑时的假 `codex app-server`。
// 后面是真的 adapter-codex Dot 驱动（dot-driver.ts）：它照常起进程、说 JSON-RPC。进程经真的进程管理器起一个睡觉的 node
// （登记、结束、残留清理走真代码），标准输入输出接到进程内的这个假 app-server。线程（rollout）记在 FakeCodexAppServer 上，
// 跨进程、跨 OpenDots 重启都在。Dot 的工具调用照 Codex 的样子用真的 MCP 客户端连平台的 /dot-mcp（带 Bearer）。
// 不调模型、不连外网、不碰 ~/.codex。用法：OpenDotsOptions.dotBrains.codex = fake.brainOverrides()。
// ======================================================================

/** config/read 默认返回的生效配置：内置 openai、窗口 258400、你配了一个 MCP 服务 github（Dot 线程里要被关掉）。 */
export const FAKE_DOT_CODEX_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({
  model: "gpt-5.5",
  model_provider: "openai",
  model_context_window: 258_400,
  mcp_servers: { github: { url: "https://github.invalid/mcp" } },
  features: {},
});

/** 处理函数抛它：回一个 JSON-RPC 错误（message、data 照 Codex 的样子）。 */
export class FakeRpcError extends Error {
  readonly data: unknown;
  constructor(message: string, data: unknown = null) {
    super(message);
    this.name = "FakeRpcError";
    this.data = data;
  }
}

/** 假 app-server 收到的一个请求。after 里的动作在响应发出之后做（推通知用）。 */
export interface FakeAppServerRequest {
  proc: FakeAppServerProcess;
  id: number | string;
  method: string;
  params: Record<string, unknown>;
  after: (() => void | Promise<void>)[];
}

/** 一个方法的替换：next() 跑默认的处理并返回它的结果。返回值作为结果；抛 FakeRpcError 回错误。 */
export type FakeAppServerOverride = (req: FakeAppServerRequest, next: () => Promise<unknown>) => unknown;

/** 每个 Dot 线程上新开的一轮（turn/start）调用一次；为 null 时这一轮停在进行中，由测试推进。 */
export type FakeCodexTurnScript = (t: FakeCodexTurn) => Promise<void> | void;

type JsonObject = Record<string, unknown>;

function isObj(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** turn/start、turn/steer 的输入里的文字（文本段按换行连起来）。 */
export function fakeInputText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input
    .filter((c): c is { type: "text"; text: string } => isObj(c) && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/** 一个线程（相当于 Codex 的 rollout）：跨进程、跨重启都在。 */
export class FakeCodexThread {
  readonly id: string;
  readonly ephemeral: boolean;
  /** thread/start 的参数。 */
  readonly startParams: JsonObject;
  /** 之后每次 thread/resume 的参数，按顺序。 */
  readonly resumes: JsonObject[] = [];
  /** 记进 rollout 的轮次（thread/turns/list 返回它们）。 */
  readonly turns: FakeCodexTurn[] = [];
  /** 丢了（rollout 不在了）：thread/resume 回 "no rollout found for thread id …"。 */
  lost = false;
  /** 退订了（thread/unsubscribe）几次。 */
  unsubscribed = 0;
  active: FakeCodexTurn | null = null;
  lastUsage: JsonObject | null = null;

  constructor(id: string, params: JsonObject) {
    this.id = id;
    this.ephemeral = params.ephemeral === true;
    this.startParams = params;
  }

  /** 现在生效的参数：最近一次 resume 的，没有就是 start 的。 */
  get params(): JsonObject {
    return this.resumes.at(-1) ?? this.startParams;
  }

  get config(): JsonObject {
    const c = this.params.config;
    return isObj(c) ? c : {};
  }

  /** 线程配置里 OpenDots 的 MCP 服务（opendots_dot）的地址和凭据；没挂为 null。 */
  get mcp(): { url: string; token: string } | null {
    const servers = this.config.mcp_servers;
    const s = isObj(servers) ? servers.opendots_dot : undefined;
    if (!isObj(s) || typeof s.url !== "string") return null;
    const headers = isObj(s.http_headers) ? s.http_headers : {};
    const auth = typeof headers.Authorization === "string" ? headers.Authorization : "";
    const m = /^Bearer\s+(\S+)$/.exec(auth);
    return { url: s.url, token: m ? m[1]! : "" };
  }

  /** rollout 里的全部用户消息文字（按顺序）。 */
  userMessages(): string[] {
    const out: string[] = [];
    for (const t of this.turns) for (const it of t.items) if (it.type === "userMessage") out.push(fakeInputText(it.content));
    return out;
  }
}

/** 一轮：turn/start 开的、thread/compact/start 开的，或者一次性摘要临时线程上的。 */
export class FakeCodexTurn {
  readonly id: string;
  readonly thread: FakeCodexThread;
  readonly proc: FakeAppServerProcess;
  readonly kind: "turn" | "compact" | "summary";
  /** turn/start 的输入文字（压缩轮次为空串）。 */
  readonly input: string;
  /** 记进 rollout 的条目。 */
  readonly items: JsonObject[] = [];
  /** 这一轮收到的插话（turn/steer 的文字），按顺序。 */
  readonly steers: string[] = [];
  status: "inProgress" | "completed" | "interrupted" | "failed" = "inProgress";
  /** 正在跑的 MCP 工具调用数。 */
  toolsInFlight = 0;
  /** 正在压缩（contextCompaction 的 item/started 之后、item/completed 之前）。 */
  compacting = false;
  readonly ended: Promise<void>;
  private resolveEnded!: () => void;
  private heldSteerMessages: string[] = [];
  private compactionItemId: string | null = null;
  private readonly steerWaiters: (() => void)[] = [];

  constructor(id: string, thread: FakeCodexThread, proc: FakeAppServerProcess, kind: FakeCodexTurn["kind"], input: string) {
    this.id = id;
    this.thread = thread;
    this.proc = proc;
    this.kind = kind;
    this.input = input;
    this.ended = new Promise((r) => (this.resolveEnded = r));
  }

  get server(): FakeCodexAppServer {
    return this.proc.server;
  }

  get active(): boolean {
    return this.status === "inProgress";
  }

  /** 存记忆那一轮（输入里带 kind=compaction_flush 的平台条目）。 */
  get isFlush(): boolean {
    return /kind=compaction_flush/.test(this.input);
  }

  private note(method: string, params: JsonObject): void {
    this.proc.send({ method, params: { threadId: this.thread.id, ...params } });
  }

  private itemId(prefix: string): string {
    return `${prefix}_${this.server.nextSeq()}`;
  }

  /** 推一条 userMessage 的 item/completed；rollout 为 false 时不记进 rollout，emit 为 false 时不推。 */
  userMessage(text: string, o: { emit?: boolean; rollout?: boolean } = {}): void {
    const item = { type: "userMessage", id: this.itemId("um"), content: [{ type: "text", text, text_elements: [] }] };
    if (o.rollout !== false) this.items.push(item);
    if (o.emit !== false) this.note("item/completed", { turnId: this.id, item });
  }

  /** 推一段回复文字（agentMessage）。 */
  say(text: string): void {
    const item = { type: "agentMessage", id: this.itemId("msg"), text, phase: null };
    this.items.push(item);
    this.note("item/completed", { turnId: this.id, item });
  }

  /** 推一个自带工具的条目（item/started）：Dot 不该有，驱动推 builtin_tool。 */
  builtinItem(item: JsonObject): void {
    this.note("item/started", { turnId: this.id, item: { id: this.itemId("b"), ...item } });
  }

  /**
   * 调一次 Dot 的工具（照 Codex：item/started mcpToolCall → 经 MCP 客户端调 /dot-mcp 的 tools/call → item/completed）。
   * 工具在跑时收到的插话，用户消息在工具的 item/completed 之后推（V3：插话照常被接收，工具照常返回）。
   * usageFirst：慢的工具（V4）——这次采样的读数在 item/started 之后、工具返回之前就推出去。
   */
  async callTool(name: string, args: JsonObject = {}, o: { usageFirst?: number } = {}): Promise<{ text: string; isError: boolean }> {
    const id = this.itemId("call");
    const base = { type: "mcpToolCall", id, server: "opendots_dot", tool: name, arguments: args, durationMs: null };
    this.note("item/started", { turnId: this.id, item: { ...base, status: "inProgress", result: null, error: null } });
    if (o.usageFirst !== undefined) this.usage(o.usageFirst);
    this.toolsInFlight++;
    let item: JsonObject;
    let out: { text: string; isError: boolean };
    try {
      const client = await this.proc.mcpClient(this.thread);
      const r = await client.callTool({ name, arguments: args });
      const content = (r.content as JsonObject[] | undefined) ?? [];
      const text = content.map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : JSON.stringify(c))).join("\n");
      const isError = r.isError === true;
      out = { text, isError };
      item = { ...base, status: isError ? "failed" : "completed", result: { content, structuredContent: null }, error: null };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      out = { text: message, isError: true };
      item = { ...base, status: "failed", result: null, error: { message } };
    } finally {
      this.toolsInFlight--;
    }
    this.items.push(item);
    this.note("item/completed", { turnId: this.id, item });
    if (this.toolsInFlight === 0) this.releaseSteers();
    return out;
  }

  /**
   * 推一条用量（thread/tokenUsage/updated），读 last：inputTokens 为输入，totalTokens 为 input + output（驱动按它算上下文）。
   * inputTokens 为 0 时驱动当估计读数。
   */
  usage(inputTokens: number, o: { output?: number; cached?: number; total?: number } = {}): void {
    const output = o.output ?? (inputTokens > 0 ? 200 : 0);
    const last = {
      inputTokens,
      cachedInputTokens: o.cached ?? 0,
      outputTokens: output,
      reasoningOutputTokens: 0,
      totalTokens: o.total ?? inputTokens + output,
    };
    const tokenUsage = { total: last, last, modelContextWindow: this.server.contextWindow };
    this.thread.lastUsage = { turnId: this.id, tokenUsage };
    this.note("thread/tokenUsage/updated", { turnId: this.id, tokenUsage });
  }

  /** 开始压缩（contextCompaction 的 item/started）：这期间插话回 activeTurnNotSteerable（照 Codex）。 */
  startCompaction(): void {
    this.compactionItemId = this.itemId("cc");
    this.compacting = true;
    this.note("item/started", { turnId: this.id, item: { type: "contextCompaction", id: this.compactionItemId } });
  }

  /** 压缩做完：先推一条只有 totalTokens 的估计读数（post），再推 item/completed。 */
  finishCompaction(post = 30_000): void {
    const id = this.compactionItemId ?? this.itemId("cc");
    this.usage(0, { output: 0, total: post });
    this.compacting = false;
    this.compactionItemId = null;
    const item = { type: "contextCompaction", id };
    this.items.push(item);
    this.note("item/completed", { turnId: this.id, item });
  }

  /** 一口气压缩完。 */
  compactNow(post = 30_000): void {
    this.startCompaction();
    this.finishCompaction(post);
  }

  /** 结束这一轮（turn/completed）。error 照 Codex 的 TurnError（message、codexErrorInfo）。 */
  end(status: "completed" | "interrupted" | "failed" = "completed", error: { message: string; codexErrorInfo?: unknown } | null = null): void {
    if (!this.active) return;
    this.releaseSteers();
    this.status = status;
    if (this.thread.active === this) this.thread.active = null;
    const err = status === "failed" ? { message: error?.message ?? "失败了", codexErrorInfo: error?.codexErrorInfo ?? null, additionalDetails: null } : null;
    this.note("turn/completed", { turn: { id: this.id, status, error: err, items: [] } });
    this.resolveEnded();
  }

  /** 进程没了：rollout 里这一轮记打断，不推通知。 */
  abandon(): void {
    if (!this.active) return;
    this.status = "interrupted";
    if (this.thread.active === this) this.thread.active = null;
    this.resolveEnded();
  }

  /**
   * 收下一次插话（turn/steer 已经回了成功之后调用）。工具在跑时用户消息等工具返回后再推：这是假定，没有核对过（真的 Codex
   * 在 code mode 下确认插话后约 20 ms 就推，docs/spikes/codex-app-server.md 3.1）。core 的 triggerOf 不靠这个先后。
   */
  acceptSteer(text: string): void {
    this.steers.push(text);
    if (this.toolsInFlight > 0) this.heldSteerMessages.push(text);
    else this.userMessage(text);
    for (const w of this.steerWaiters.splice(0)) w();
  }

  /** 等到这一轮收到第 n 次插话。 */
  async waitSteer(n = 1): Promise<string> {
    while (this.steers.length < n) await new Promise<void>((r) => this.steerWaiters.push(r));
    return this.steers[n - 1]!;
  }

  private releaseSteers(): void {
    for (const text of this.heldSteerMessages.splice(0)) this.userMessage(text);
  }
}

/** 一个假 app-server 进程（对应一次 spawn）。 */
export class FakeAppServerProcess {
  readonly server: FakeCodexAppServer;
  /** 驱动要起的进程（原样记下；实际起的是睡觉的 node）。 */
  readonly spec: SpawnSpec;
  readonly child: ManagedChild;
  readonly requests: FakeAppServerRequest[] = [];
  /** 客户端发来的通知（initialized）。 */
  readonly notifications: string[] = [];
  alive = true;
  /** 这个进程连 /dot-mcp 时 tools/list 看到的工具（原样）。 */
  toolsList: JsonObject[] | null = null;
  private readonly outL: ((c: string) => void)[] = [];
  private queue: string[] = [];
  private scheduled = false;
  private mcp: { token: string; client: Client } | null = null;

  constructor(server: FakeCodexAppServer, spec: SpawnSpec, child: ManagedChild) {
    this.server = server;
    this.spec = spec;
    this.child = child;
    void child.exited.then(() => this.died());
  }

  /** 给驱动的 ManagedChild：写进来的是我们的 JSON-RPC，读出去的是假 app-server 的响应和通知。 */
  managed(): ManagedChild {
    return {
      processId: this.child.processId,
      pid: this.child.pid,
      write: (data) => this.receive(data),
      closeStdin: () => this.child.closeStdin(),
      onStdout: (l) => void this.outL.push(l),
      onStderr: (l) => this.child.onStderr(l),
      exited: this.child.exited,
    };
  }

  /** 模拟 codex app-server 意外退出（真的子进程退出码 1）。 */
  crash(): void {
    this.child.write("crash\n");
  }

  /** 按顺序推一帧（下一拍和同一拍排着的一起推出去）。 */
  send(frame: JsonObject): void {
    if (!this.alive) return;
    this.queue.push(`${JSON.stringify(frame)}\n`);
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      const q = this.queue.splice(0);
      if (!this.alive) return;
      for (const line of q) for (const l of this.outL) l(line);
    });
  }

  /** 这个进程连 /dot-mcp 的 MCP 客户端（照线程配置里的地址和凭据，凭据变了重连）。 */
  async mcpClient(thread: FakeCodexThread): Promise<Client> {
    const spec = thread.mcp;
    if (!spec) throw new Error(`线程 ${thread.id} 没有挂 opendots_dot`);
    if (this.mcp && this.mcp.token === spec.token) return this.mcp.client;
    await this.mcp?.client.close().catch(() => {});
    const client = new Client({ name: "codex-mcp-client", version: this.server.version });
    const transport = new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: { Authorization: `Bearer ${spec.token}` } } });
    await client.connect(transport);
    this.mcp = { token: spec.token, client };
    return client;
  }

  private receive(data: string): void {
    for (const line of data.split("\n")) {
      if (!line.trim()) continue;
      let f: JsonObject;
      try {
        f = JSON.parse(line) as JsonObject;
      } catch {
        continue;
      }
      if (typeof f.method !== "string") continue;
      if (f.id === undefined) {
        this.notifications.push(f.method);
        continue;
      }
      const req: FakeAppServerRequest = { proc: this, id: f.id as number | string, method: f.method, params: isObj(f.params) ? f.params : {}, after: [] };
      this.requests.push(req);
      this.server.track(this.answer(req));
    }
  }

  private async answer(req: FakeAppServerRequest): Promise<void> {
    try {
      const result = await this.server.dispatch(req);
      this.send({ id: req.id, result: result ?? {} });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.send({ id: req.id, error: { code: -32000, message, data: e instanceof FakeRpcError ? e.data : null } });
      return;
    }
    for (const a of req.after) await a();
  }

  private died(): void {
    this.alive = false;
    this.queue = [];
    for (const t of this.server.threads.values()) if (t.active && t.active.proc === this) t.active.abandon();
    const m = this.mcp;
    this.mcp = null;
    void m?.client.close().catch(() => {});
  }
}

/** 照 Codex 的线程响应：只读沙箱、断网、权限配置取线程配置的 default_permissions、审批照参数（驱动按 DOT_SANDBOX_EXPECTATION 核对）。 */
function threadResponse(thread: FakeCodexThread): JsonObject {
  const p = thread.params;
  const cfg = thread.config;
  const profile = typeof cfg.default_permissions === "string" ? cfg.default_permissions : null;
  return {
    thread: { id: thread.id, preview: "", ephemeral: thread.ephemeral, turns: [] },
    model: typeof p.model === "string" ? p.model : "gpt-5.5",
    cwd: p.cwd ?? null,
    approvalPolicy: p.approvalPolicy ?? null,
    approvalsReviewer: p.approvalsReviewer ?? null,
    sandbox: { type: "readOnly", networkAccess: false },
    activePermissionProfile: profile ? { id: profile } : null,
    reasoningEffort: null,
  };
}

export interface FakeCodexAppServerOptions {
  /** config/read 返回的生效配置，默认 FAKE_DOT_CODEX_CONFIG。 */
  config?: Record<string, unknown>;
  /** initialize 报的版本，默认 0.169.0（和 FakeCodex 探测出的一样）。 */
  version?: string;
}

/** OpenDotsOptions.dotBrains.codex 要的三样（和 server 的 CodexDotBrainOverrides 同形）。 */
export interface FakeCodexBrainOverrides {
  processManager: (real: ProcessManager) => ProcessManager;
  runToolCheck: (o: { version: string | null; model: string | null; now: () => string }) => Promise<DotToolCheck>;
  bundledModels: (version: string) => Promise<string>;
}

/** noRealCodexBrain 拒绝时的说明。 */
export const NO_REAL_CODEX_MESSAGE = "测试里不起真的 codex：要用 Codex 大脑、dotToolCheck，给 dotBrains.codex（FakeCodexAppServer.brainOverrides()）";

/**
 * OpenDotsOptions.dotBrains.codex 的默认替换（场景外壳和直接建服务的测试、干跑用）：Codex 大脑这一块一律不起真的 codex。
 * FakeCodex 探测出 rt:codex 就绪、带版本，平台照真代码在后台跑 dotToolCheck（m5-spec 3.3）：先 `codex debug models --bundled`
 * 生成模型目录，再从 CODEX_HOME（没设置时是开发机真的 ~/.codex）复制 config.toml、起两次 `codex app-server`。
 * 不换掉的话跑的是 PATH 里真的 codex，HOME 也是真的主目录。这里三样都直接报错：dotToolCheck 记不下结论（平台只记一条警告），
 * 不起进程、不提交事件；有 Codex 大脑的 Dot 也起不了 app-server（要测的给 FakeCodexAppServer.brainOverrides()）。
 */
export function noRealCodexBrain(): FakeCodexBrainOverrides {
  const refuse = () => Promise.reject(new Error(NO_REAL_CODEX_MESSAGE));
  return {
    processManager: (real) => ({ spawn: refuse, terminate: (id, reason) => real.terminate(id, reason) }),
    runToolCheck: refuse,
    bundledModels: refuse,
  };
}

/** 假 app-server 的全部状态：线程、进程、收到的请求，和测试改的行为。 */
export class FakeCodexAppServer {
  config: Record<string, unknown>;
  readonly version: string;
  /** 报给驱动的窗口（thread/tokenUsage/updated 的 modelContextWindow）。 */
  contextWindow = 258_400;
  /** 默认的轮次脚本（回一句、报一条读数、结束）；设成 null 让轮次停在进行中，由测试推进。 */
  script: FakeCodexTurnScript | null = (t) => FakeCodexAppServer.reply(t);
  /** 默认脚本每轮报的上下文读数。 */
  tokens = 20_000;
  /** thread/compact/start 起的压缩轮次怎么走；默认压缩成功（contextCompaction 条目、估计读数）后结束。 */
  compaction: FakeCodexTurnScript = (t) => {
    t.compactNow();
    t.end();
  };
  /** 一次性摘要（临时线程上那一轮）回的文字；抛错让这一轮失败。 */
  summary: (prompt: string, t: FakeCodexTurn) => string | Promise<string> = () => "（假摘要）目标：帮用户管项目。进展：聊过几句。下一步：等用户的新消息。";
  /** 异步脚本也交给它等（比如场景的 Scenario.codex，这样 settle 也等假 app-server）。 */
  tracker: { track(p: Promise<unknown>): void } | null = null;
  readonly threads = new Map<string, FakeCodexThread>();
  readonly processes: FakeAppServerProcess[] = [];
  readonly errors: unknown[] = [];
  private seq = 0;
  private readonly overrides = new Map<string, FakeAppServerOverride[]>();
  private readonly running = new Set<Promise<void>>();
  private turnWaiters: ((t: FakeCodexTurn) => boolean)[] = [];
  private readonly spawnWaiters: ((p: FakeAppServerProcess) => void)[] = [];

  constructor(o: FakeCodexAppServerOptions = {}) {
    this.config = structuredClone(o.config ?? FAKE_DOT_CODEX_CONFIG) as Record<string, unknown>;
    this.version = o.version ?? "0.169.0";
  }

  /** 默认脚本：回一句"收到。"，报一条读数（tokens），结束。 */
  static reply(t: FakeCodexTurn, text = "收到。", tokens = t.server.tokens): void {
    t.say(text);
    t.usage(tokens);
    t.end();
  }

  nextSeq(): number {
    return ++this.seq;
  }

  /**
   * OpenDotsOptions.dotBrains.codex：进程管理器包一层（Dot 的 app-server 换成这个假的）、dotToolCheck 换成按这份配置算指纹的
   * 通过结果、`codex debug models --bundled` 换成一个模型的目录。别的进程（Agent 的 FakeCodex 等）照样走真的进程管理器。
   */
  brainOverrides(): FakeCodexBrainOverrides {
    return {
      processManager: (real) => this.processManager(real),
      runToolCheck: async (o) => ({
        version: o.version,
        model: o.model ?? (typeof this.config.model === "string" ? this.config.model : null),
        configFingerprint: dotConfigFingerprint(this.config),
        ok: true,
        visibleTools: ["mcp__opendots_dot__capabilities"],
        message: null,
        checkedAt: o.now(),
      }),
      bundledModels: async () => JSON.stringify({ models: [{ slug: "gpt-5.5", display_name: "GPT-5.5", shell_type: "local", tool_mode: "default", context_window: 272_000 }] }),
    };
  }

  /** 包一层进程管理器：Dot 的 `codex app-server` 照样经真的进程管理器起（一个睡觉的 node），输入输出接到这里。 */
  processManager(real: ProcessManager): ProcessManager {
    return {
      spawn: async (spec) => {
        if (spec.owner.kind !== "dot" || spec.args[0] !== "app-server") return real.spawn(spec);
        const child = await real.spawn({ ...spec, command: process.execPath, args: ["-e", CHILD_SRC] });
        const proc = new FakeAppServerProcess(this, spec, child);
        this.processes.push(proc);
        for (const w of this.spawnWaiters.splice(0)) w(proc);
        return proc.managed();
      },
      terminate: (id, reason) => real.terminate(id, reason),
    };
  }

  /** 换掉一个方法的处理（一直有效，直到调用返回的函数）。后加的先跑；next() 跑下一个（最后是默认的）。 */
  override(method: string, fn: FakeAppServerOverride): () => void {
    const list = this.overrides.get(method) ?? [];
    list.unshift(fn);
    this.overrides.set(method, list);
    return () => {
      const l = this.overrides.get(method);
      const i = l ? l.indexOf(fn) : -1;
      if (l && i >= 0) l.splice(i, 1);
    };
  }

  /** 只换下一次。 */
  overrideOnce(method: string, fn: FakeAppServerOverride): void {
    const off = this.override(method, (req, next) => {
      off();
      return fn(req, next);
    });
  }

  /** 所有进程收到的请求（按方法名筛）。 */
  requests(method?: string): FakeAppServerRequest[] {
    return this.processes.flatMap((p) => p.requests).filter((r) => !method || r.method === method);
  }

  /** Dot 线程（不是一次性摘要的临时线程），按开的先后。 */
  dotThreads(): FakeCodexThread[] {
    return [...this.threads.values()].filter((t) => !t.ephemeral);
  }

  /** 一次性摘要的临时线程，按开的先后。 */
  summaryThreads(): FakeCodexThread[] {
    return [...this.threads.values()].filter((t) => t.ephemeral);
  }

  /** Dot 线程上 turn/start 的输入文字，按先后。 */
  turnInputs(): string[] {
    return this.requests("turn/start")
      .filter((r) => !this.threads.get(String(r.params.threadId))?.ephemeral)
      .map((r) => fakeInputText(r.params.input));
  }

  /** turn/steer 的输入文字，按先后。 */
  steerInputs(): string[] {
    return this.requests("turn/steer").map((r) => fakeInputText(r.params.input));
  }

  /** 等下一个满足条件的新轮次（turn/start、thread/compact/start 开的；不轮询）。 */
  waitTurn(pred: (t: FakeCodexTurn) => boolean = () => true): Promise<FakeCodexTurn> {
    return new Promise((resolve) => {
      this.turnWaiters.push((t) => {
        if (!pred(t)) return false;
        resolve(t);
        return true;
      });
    });
  }

  /** 等下一次 spawn。 */
  waitSpawn(): Promise<FakeAppServerProcess> {
    return new Promise((resolve) => this.spawnWaiters.push(resolve));
  }

  /** 记下一段异步的工作（出错记进 errors），也交给 tracker。 */
  track(p: Promise<unknown>): void {
    const t: Promise<void> = p.then(
      () => {},
      (e: unknown) => {
        this.errors.push(e);
      },
    );
    this.running.add(t);
    void t.finally(() => this.running.delete(t));
    this.tracker?.track(t);
  }

  /** 等所有脚本、请求处理跑完。 */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  /** 测试结束：还活着的假 app-server 子进程（都是这里起的）结束掉。正常情况下平台关闭时已经结束了。 */
  dispose(): void {
    for (const p of this.processes) {
      if (!p.alive) continue;
      try {
        process.kill(p.child.pid, "SIGKILL");
      } catch {
        // 已经没了
      }
    }
  }

  /** 先跑替换，最后跑默认的处理。 */
  dispatch(req: FakeAppServerRequest): Promise<unknown> {
    const list = [...(this.overrides.get(req.method) ?? [])];
    const run = (i: number): Promise<unknown> => {
      const fn = list[i];
      if (!fn) return this.handle(req);
      return Promise.resolve().then(() => fn(req, () => run(i + 1)));
    };
    return run(0);
  }

  private thread(params: JsonObject): FakeCodexThread {
    const id = String(params.threadId ?? "");
    const t = this.threads.get(id);
    if (!t) throw new FakeRpcError(`thread not found: ${id}`);
    return t;
  }

  private startTurn(req: FakeAppServerRequest, thread: FakeCodexThread, kind: FakeCodexTurn["kind"], input: string): FakeCodexTurn {
    const t = new FakeCodexTurn(`turn_${this.nextSeq()}`, thread, req.proc, kind, input);
    thread.turns.push(t);
    thread.active = t;
    this.turnWaiters = this.turnWaiters.filter((w) => !w(t));
    return t;
  }

  /** 默认的处理（照 codex app-server 0.169.0 的样子，只做 Dot 驱动用到的）。 */
  private async handle(req: FakeAppServerRequest): Promise<unknown> {
    const p = req.params;
    switch (req.method) {
      case "initialize":
        return { userAgent: `codex_cli_rs/${this.version} (fake)` };
      case "config/read":
        return { config: structuredClone(this.config), origins: {} };
      case "thread/start": {
        const thread = new FakeCodexThread(`thr_${this.nextSeq()}`, p);
        this.threads.set(thread.id, thread);
        return threadResponse(thread);
      }
      case "thread/resume": {
        const id = String(p.threadId ?? "");
        const thread = this.threads.get(id);
        if (!thread || thread.lost) throw new FakeRpcError(`no rollout found for thread id ${id}`);
        thread.resumes.push(p);
        // 照 Codex：恢复后马上推一次上一轮的读数（turnId 是旧的，驱动当 replay）。
        const last = thread.lastUsage;
        if (last) req.after.push(() => req.proc.send({ method: "thread/tokenUsage/updated", params: { threadId: thread.id, ...last } }));
        return threadResponse(thread);
      }
      case "mcpServerStatus/list": {
        const thread = this.thread(p);
        const data: JsonObject[] = [];
        const mine = isObj(this.config.mcp_servers) ? Object.keys(this.config.mcp_servers) : [];
        const threadServers = isObj(thread.config.mcp_servers) ? thread.config.mcp_servers : {};
        for (const name of mine) {
          const s = threadServers[name];
          const off = isObj(s) && s.enabled === false;
          data.push({ name, runtimeStatus: off ? "disabled" : "connected", tools: {}, toolsError: null });
        }
        if (thread.mcp) {
          const client = await req.proc.mcpClient(thread);
          const r = await client.listTools();
          req.proc.toolsList = r.tools as unknown as JsonObject[];
          data.push({ name: "opendots_dot", runtimeStatus: "connected", tools: Object.fromEntries(r.tools.map((t) => [t.name, t])), toolsError: null });
        }
        return { data, nextCursor: null };
      }
      case "account/read":
        return { account: { type: "chatgpt", email: "dot@example.invalid", planType: "plus" }, requiresOpenaiAuth: true };
      case "turn/start": {
        const thread = this.thread(p);
        if (thread.active) throw new FakeRpcError(`thread ${thread.id} already has an active turn`);
        const text = fakeInputText(p.input);
        const t = this.startTurn(req, thread, thread.ephemeral ? "summary" : "turn", text);
        req.after.push(() => {
          t.proc.send({ method: "turn/started", params: { threadId: thread.id, turn: { id: t.id, status: "inProgress", items: [], error: null } } });
          if (t.kind === "summary") {
            this.track(this.runSummary(t));
            return;
          }
          t.userMessage(text);
          const script = this.script;
          if (script) this.track(Promise.resolve().then(() => script(t)));
        });
        return { turn: { id: t.id, status: "inProgress", items: [], error: null } };
      }
      case "turn/steer": {
        const thread = this.thread(p);
        const t = thread.active;
        if (!t || t.proc !== req.proc) throw new FakeRpcError("no active turn to steer");
        if (typeof p.expectedTurnId === "string" && p.expectedTurnId !== t.id) throw new FakeRpcError(`expected active turn id ${p.expectedTurnId} but found ${t.id}`);
        if (t.kind !== "turn" || t.compacting) {
          throw new FakeRpcError("active turn is not steerable", { codexErrorInfo: { activeTurnNotSteerable: { turnKind: t.kind === "turn" ? "compact" : t.kind } } });
        }
        const text = fakeInputText(p.input);
        req.after.push(() => t.acceptSteer(text));
        return { turnId: t.id };
      }
      case "turn/interrupt": {
        const thread = this.thread(p);
        const t = thread.active;
        if (t && t.id === p.turnId) req.after.push(() => t.end("interrupted"));
        return {};
      }
      case "thread/compact/start": {
        const thread = this.thread(p);
        if (thread.active) throw new FakeRpcError(`thread ${thread.id} already has an active turn`);
        const t = this.startTurn(req, thread, "compact", "");
        req.after.push(() => {
          t.proc.send({ method: "turn/started", params: { threadId: thread.id, turn: { id: t.id, status: "inProgress", items: [], error: null } } });
          const run = this.compaction;
          this.track(Promise.resolve().then(() => run(t)));
        });
        return {};
      }
      case "thread/turns/list": {
        const thread = this.thread(p);
        return { data: thread.turns.map((t) => ({ id: t.id, status: t.status, error: null, items: t.items })), nextCursor: null };
      }
      case "thread/unsubscribe": {
        const thread = this.threads.get(String(p.threadId ?? ""));
        if (thread) thread.unsubscribed++;
        return { status: "unsubscribed" };
      }
      default:
        throw new FakeRpcError(`假 app-server 没有 ${req.method}`);
    }
  }

  /** 一次性摘要的临时线程上那一轮：回 summary 的文字；summary 抛错时这一轮失败。 */
  private async runSummary(t: FakeCodexTurn): Promise<void> {
    t.userMessage(t.input);
    let text: string;
    try {
      text = await this.summary(t.input, t);
    } catch (e) {
      t.end("failed", { message: e instanceof Error ? e.message : String(e) });
      return;
    }
    t.say(text);
    t.usage(5_000);
    t.end();
  }
}
