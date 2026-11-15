// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Codex 适配器：场景测试里代替真实的 app-server。进程照样通过进程管理器启动（一个什么都不做的子进程），
// 这样进程登记、停止、残留清理走的都是真代码；汇报照样走真实的 MCP 服务。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  AgentCapabilities,
  AgentDriver,
  AgentEvent,
  AgentSession,
  DriverProbe,
  DriverRequest,
  ManagedChild,
  OpenSessionInput,
  OutputDelta,
  ProcessManager,
  Report,
  RequestResponse,
  SteerResult,
} from "@opendots/contracts";

export const FAKE_CAPABILITIES: AgentCapabilities = {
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
}

export class FakeAgentSession implements AgentSession {
  readonly nativeThreadId: string;
  readonly input: OpenSessionInput;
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

  endTurn(status: "completed" | "interrupted" | "failed" = "completed", failure: { kind: "usage_limit" | "context" | "other"; message: string } | null = null): void {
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

/** 子进程：读到 crash 就以退出码 1 退出，否则一直睡。 */
const CHILD_SRC = `process.stdin.on("data", (d) => { if (String(d).includes("crash")) process.exit(1); }); setInterval(() => {}, 3600_000);`;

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
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: cmd.command,
      args: cmd.args,
      cwd: input.cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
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
    while (this.running.size > 0) await Promise.all([...this.running]);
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
