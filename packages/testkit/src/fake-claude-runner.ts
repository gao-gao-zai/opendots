// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Claude runner（m4-spec 12.1）：说第 5.4 节的 runner 协议，按脚本发事件，测的是真的 adapter-claude。和 SDK 无关。
// 进程照样通过进程管理器启动（一个什么都不做的子进程），这样进程登记、停止、残留清理走的都是真代码；
// 适配器写给 runner 的行由这里在进程内接住、回话。汇报照样走真实的 MCP 服务。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createClaudeDriver, probeClaudeRuntime, RUNNER_ERRORS, type ClaudeDriverDeps, type ProbeChild, type ProbeSpawn } from "@opendots/adapter-claude";
import type {
  InitializeResult,
  ProbeResult,
  RunnerAgentEvent,
  RunnerDriverItem,
  RunnerDriverRequest,
  RunnerRequestResponse,
  SessionOpenParams,
} from "@opendots/adapter-claude";
import { ids, type AgentDriver, type AgentRuntime, type ManagedChild, type ProcessManager, type Report } from "@opendots/contracts";

/** 假 runner 的入口和 SDK 入口：进程管理器的包装认这个入口，换成假进程。 */
export const FAKE_CLAUDE_RUNNER_ENTRY = "/opendots-fake/claude-runner/main.ts";
export const FAKE_CLAUDE_SDK_ENTRY = "/opendots-fake/claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs";

/** 每开一轮调用一次；不给就停在 running，由测试自己推进。 */
export type ClaudeTurnScript = (s: FakeClaudeSession, turn: { turnId: string; text: string; uuid: string; index: number }) => Promise<void> | void;

export interface FakeClaudeRunnerOptions {
  script?: ClaudeTurnScript;
  /** initialize 的结果（改协议版本、SDK、claude 的版本）。 */
  initialize?: Partial<InitializeResult>;
  /** probe 的结果；每次检测都调用。 */
  probe?: (params: { configDir: string | null; auth: "api_key" | "subscription" }) => Partial<ProbeResult>;
  /** session.open 时出错（模拟 CLI 起不来）。 */
  openError?: (params: SessionOpenParams) => string | null;
}

/** 子进程：读到 crash 以退出码 1 退出，读到 exit 以 0 退出（runner 标准输入关闭时的样子），否则一直睡。 */
const CHILD_SRC = `process.stdin.on("data", (d) => { const s = String(d); if (s.includes("crash")) process.exit(1); if (s.includes("exit")) process.exit(0); }); setInterval(() => {}, 3600_000);`;

type Frame = { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: unknown };

interface PendingRequest {
  request: RunnerDriverRequest;
  turnId: string | null;
  resolve(r: RunnerRequestResponse): void;
}

/** 一个假 runner 进程（会话或检测）：接适配器写来的行，回话、发通知。 */
class FakeRunnerProcess {
  readonly fake: FakeClaudeRunner;
  private readonly stdoutL: ((c: string) => void)[] = [];
  private readonly stderrL: ((c: string) => void)[] = [];
  private buffer = "";
  gone = false;
  session: FakeClaudeSession | null = null;

  constructor(fake: FakeClaudeRunner) {
    this.fake = fake;
  }

  onStdout(l: (c: string) => void): void {
    this.stdoutL.push(l);
  }
  onStderr(l: (c: string) => void): void {
    this.stderrL.push(l);
  }

  /** runner → 核心的一行（异步送达，像真的管道）。 */
  send(frame: Record<string, unknown>): void {
    if (this.gone) return;
    const line = `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`;
    setImmediate(() => {
      if (!this.gone) for (const l of this.stdoutL) l(line);
    });
  }

  notify(method: "event" | "output" | "log", params: unknown): void {
    this.send({ method, params });
  }

  stderr(text: string): void {
    for (const l of this.stderrL) l(text);
  }

  write(data: string): void {
    if (this.gone) return;
    this.buffer += data;
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim()) this.onLine(line);
      nl = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let f: Frame;
    try {
      f = JSON.parse(line) as Frame;
    } catch {
      this.send({ id: null, error: { code: RUNNER_ERRORS.parseError, message: "无法解析的行" } });
      return;
    }
    const id = f.id ?? null;
    const params = (f.params ?? {}) as Record<string, unknown>;
    try {
      const result = this.dispatch(String(f.method), params);
      if (id !== null) this.send({ id, result: result === undefined ? null : result });
    } catch (e) {
      const err = e instanceof FakeRunnerError ? e : new FakeRunnerError(RUNNER_ERRORS.internal, e instanceof Error ? e.message : String(e));
      if (id !== null) this.send({ id, error: { code: err.code, message: err.message } });
    }
  }

  private dispatch(method: string, p: Record<string, unknown>): unknown {
    const o = this.fake.options;
    switch (method) {
      case "initialize":
        return { protocolVersion: 1, runnerVersion: "0.1.0-fake", sdkVersion: "0.3.326", cliVersion: "2.1.326", ...o.initialize };
      case "probe": {
        const q = p as { configDir: string | null; auth: "api_key" | "subscription" };
        this.fake.probes.push(q);
        return {
          models: [
            { id: "default", displayName: "Default", efforts: ["low", "medium", "high", "xhigh", "max"] },
            { id: "sonnet", displayName: "Sonnet", efforts: ["low", "medium", "high"] },
          ],
          apiKeySource: q.auth === "api_key" ? "ANTHROPIC_API_KEY" : "none",
          tokenSource: q.auth === "subscription" ? "claude.ai" : "none",
          authenticated: true,
          message: null,
          ...o.probe?.(q),
        };
      }
      case "session.open": {
        if (this.session) throw new FakeRunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经打开过会话");
        const sp = p as unknown as SessionOpenParams;
        const err = o.openError?.(sp) ?? null;
        if (err) throw new FakeRunnerError(RUNNER_ERRORS.openFailed, err);
        const threadId = sp.resume?.nativeThreadId ?? sp.sessionId ?? `fake-claude-session-${this.fake.sessions.length + 1}`;
        const s = new FakeClaudeSession(this, sp, threadId);
        this.session = s;
        s.event({
          type: "session.updated",
          status: "ready",
          nativeThreadId: threadId,
          model: sp.model,
          sandbox: { preset: sp.preset, network: sp.network },
          sandboxMatches: null,
          message: null,
        });
        this.fake.opened(s);
        return { nativeThreadId: threadId };
      }
      case "session.close":
        if (this.session) this.session.closed = true;
        return null;
    }
    const s = this.session;
    if (!s || s.closed) throw new FakeRunnerError(RUNNER_ERRORS.notReady, "会话还没有打开，或者已经关闭");
    switch (method) {
      case "turn.start":
        return s.onTurnStart(p as { turnId: string; text: string; uuid: string });
      case "turn.steer":
        return s.onSteer(p as { turnId: string; text: string; uuid: string });
      case "turn.interrupt":
        return s.onInterrupt(p as { turnId: string });
      case "request.respond":
        return s.onRespond(p as { requestId: string; response: RunnerRequestResponse });
      case "session.compact":
        return s.onCompact(p as { instructions: string | null });
      default:
        throw new FakeRunnerError(RUNNER_ERRORS.methodNotFound, `没有这个方法：${method}`);
    }
  }
}

class FakeRunnerError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** runner 里的一个会话：测试用它发事件、推进轮次。 */
export class FakeClaudeSession {
  readonly proc: FakeRunnerProcess;
  /** session.open 的参数（环境变量、配置目录、代理、档位都在里面）。 */
  readonly params: SessionOpenParams;
  readonly nativeThreadId: string;
  /** 真进程（进程管理器起的那个）；检测时没有。 */
  child: ManagedChild | null = null;
  readonly turns: { turnId: string; text: string; uuid: string }[] = [];
  readonly steers: { turnId: string; text: string; uuid: string }[] = [];
  readonly interrupts: string[] = [];
  readonly responses: { requestId: string; response: RunnerRequestResponse }[] = [];
  readonly compactions: (string | null)[] = [];
  activeTurnId: string | null = null;
  private activeUuid: string | null = null;
  closed = false;
  private readonly pending = new Map<string, PendingRequest>();
  private n = 0;

  constructor(proc: FakeRunnerProcess, params: SessionOpenParams, threadId: string) {
    this.proc = proc;
    this.params = params;
    this.nativeThreadId = threadId;
  }

  get agentId(): string {
    return this.params.agentId;
  }

  event(e: RunnerAgentEvent): void {
    this.proc.notify("event", e);
  }

  // ---------- 协议方法 ----------

  onTurnStart(p: { turnId: string; text: string; uuid: string }): null {
    if (this.activeTurnId) throw new FakeRunnerError(RUNNER_ERRORS.invalidRequest, "已有进行中的轮次，不能开新一轮");
    this.turns.push(p);
    this.activeTurnId = p.turnId;
    this.activeUuid = p.uuid;
    this.event({ type: "turn.updated", turnId: p.turnId, status: "running", nativeTurnId: p.uuid });
    this.userMessage(p.turnId, p.uuid, p.text);
    const script = this.proc.fake.options.script;
    const index = this.turns.length - 1;
    // 回复 turn.start 之后再跑脚本，事件顺序和真的一样。
    if (script) this.proc.fake.track(new Promise<void>((r) => setImmediate(r)).then(() => script(this, { ...p, index })));
    return null;
  }

  onSteer(p: { turnId: string; text: string; uuid: string }): "steered" | "no_active_turn" {
    if (!this.activeTurnId || this.activeTurnId !== p.turnId) return "no_active_turn";
    this.steers.push(p);
    this.userMessage(p.turnId, p.uuid, p.text);
    return "steered";
  }

  onInterrupt(p: { turnId: string }): null {
    this.interrupts.push(p.turnId);
    if (this.activeTurnId === p.turnId) setImmediate(() => this.endTurn("interrupted"));
    return null;
  }

  onRespond(p: { requestId: string; response: RunnerRequestResponse }): null {
    const w = this.pending.get(p.requestId);
    if (!w) throw new FakeRunnerError(RUNNER_ERRORS.requestNotLive, `请求 ${p.requestId} 已经不在等待回复`);
    if (w.request.options.length && w.request.kind === "agent_approval" && p.response.kind !== "decision") {
      throw new FakeRunnerError(RUNNER_ERRORS.invalidResponse, "审批只能选一个选项");
    }
    if (p.response.kind === "decision" && !w.request.options.some((o) => o.id === (p.response as { optionId: string }).optionId)) {
      throw new FakeRunnerError(RUNNER_ERRORS.invalidResponse, `没有这个选项：${p.response.optionId}`);
    }
    this.pending.delete(p.requestId);
    this.responses.push(p);
    this.event({ type: "request.updated", turnId: w.turnId, request: { ...w.request, status: "resolved" } });
    w.resolve(p.response);
    return null;
  }

  onCompact(p: { instructions: string | null }): null {
    this.compactions.push(p.instructions);
    const nid = `compact-${++this.n}`;
    this.event({ type: "item.updated", turnId: this.activeTurnId, item: this.item(nid, "compaction", "in_progress", { text: null }) });
    setImmediate(() => {
      this.event({ type: "item.updated", turnId: this.activeTurnId, item: this.item(nid, "compaction", "completed", { text: null }) });
      this.event({ type: "usage.updated", contextTokens: 1000, isEstimate: true, totalTokens: null, window: 200_000, costUsd: null });
    });
    return null;
  }

  // ---------- 测试用的动作 ----------

  private item(nativeId: string, type: RunnerDriverItem["type"], status: RunnerDriverItem["status"], over: Partial<RunnerDriverItem> = {}): RunnerDriverItem {
    return {
      id: ids.driverItem("claude", this.agentId, nativeId),
      nativeId,
      type,
      status,
      text: null,
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
      ...over,
    };
  }

  private userMessage(turnId: string, uuid: string, text: string): void {
    this.event({ type: "item.updated", turnId, item: this.item(`user-${uuid}`, "user_message", "completed", { text }) });
  }

  /** 一条回复（带一段流式输出）。 */
  message(text: string): string {
    const nid = `msg_${++this.n}:0`;
    const item = this.item(nid, "assistant_message", "in_progress", { text: "" });
    this.event({ type: "item.updated", turnId: this.activeTurnId, item });
    this.proc.notify("output", { itemId: item.id, kind: "assistant_text", chunk: text });
    this.event({ type: "item.updated", turnId: this.activeTurnId, item: { ...item, status: "completed", text } });
    return nid;
  }

  /** 一条命令（Bash 工具）。 */
  command(cmd: string, status: "in_progress" | "completed" | "failed" | "declined", output: string | null = null, nativeId?: string): string {
    const nid = nativeId ?? `toolu_fake_${++this.n}`;
    this.event({
      type: "item.updated",
      turnId: this.activeTurnId,
      item: this.item(nid, "command", status, {
        command: cmd,
        cwd: this.params.cwd,
        exitCode: status === "completed" ? 0 : status === "failed" ? 1 : null,
        output,
      }),
    });
    return nid;
  }

  /** 发一个审批（canUseTool），等回复。选项照真的 runner：允许、（本会话都允许）、拒绝、拒绝并停止。 */
  approval(r: { title: string; body?: string; toolName?: string; allowSession?: boolean; grantsNetwork?: boolean; itemNativeId?: string | null }): {
    id: string;
    answered: Promise<RunnerRequestResponse>;
  } {
    const nid = `toolu_fake_${++this.n}`;
    return this.ask({
      id: ids.driverRequest("claude", this.agentId, this.params.generation, nid),
      kind: "agent_approval",
      status: "pending",
      nativeMethod: "can_use_tool",
      nativeParams: { toolName: r.toolName ?? "Bash", input: {} },
      title: r.title,
      body: r.body ?? r.title,
      hasFullText: true,
      isBlocking: true,
      options: [
        { id: "allow", label: "允许" },
        ...(r.allowSession ? [{ id: "allow_session", label: "本会话都允许" }] : []),
        { id: "deny", label: "拒绝" },
        { id: "deny_stop", label: "拒绝并停止" },
      ],
      itemNativeId: r.itemNativeId ?? nid,
      grantsNetwork: r.grantsNetwork ?? false,
    });
  }

  /**
   * AskUserQuestion（m4-spec 5.7）：一个带选项的单选题直接给选项；几个问题按 q0～q3 回答。
   * `answers` 是 runner 交给 SDK 的、按问题原文的答案（多选用 ", " 连）。
   */
  question(questions: { question: string; header?: string; multiSelect?: boolean; options?: string[] }[]): {
    id: string;
    answered: Promise<RunnerRequestResponse>;
    answers: Promise<Record<string, string>>;
  } {
    const nid = `toolu_fake_${++this.n}`;
    const qs = questions.slice(0, 4);
    const single = qs.length === 1 ? qs[0] : undefined;
    const options = single?.options?.length && !single.multiSelect ? single.options.map((label, i) => ({ id: `opt:${i}`, label })) : [];
    const body = qs
      .map((q, i) => `${qs.length > 1 ? `q${i}. ` : ""}${q.header ? `【${q.header}】` : ""}${q.question}${q.options?.length ? `\n${q.options.map((o) => `- ${o}`).join("\n")}` : ""}`)
      .join("\n\n");
    const r = this.ask({
      id: ids.driverRequest("claude", this.agentId, this.params.generation, nid),
      kind: "agent_question",
      status: "pending",
      nativeMethod: "can_use_tool",
      nativeParams: { toolName: "AskUserQuestion", input: { questions: qs } },
      title: qs[0]?.header || "Agent 提问",
      body,
      hasFullText: true,
      isBlocking: true,
      options,
      itemNativeId: nid,
      grantsNetwork: false,
    });
    const answers = r.answered.then((resp) => {
      const out: Record<string, string> = {};
      if (resp.kind === "decision") {
        const opt = options.find((o) => o.id === resp.optionId);
        if (single && opt) out[single.question] = opt.label;
        return out;
      }
      qs.forEach((q, i) => {
        const a = resp.answers?.[`q${i}`] ?? resp.answers?.[q.question] ?? resp.text;
        const parts = a.split("\n").map((x) => x.trim()).filter(Boolean);
        out[q.question] = q.multiSelect && parts.length > 1 && parts.every((x) => q.options?.includes(x)) ? parts.join(", ") : a;
      });
      return out;
    });
    return { ...r, answers };
  }

  private ask(request: RunnerDriverRequest): { id: string; answered: Promise<RunnerRequestResponse> } {
    const turnId = this.activeTurnId;
    const answered = new Promise<RunnerRequestResponse>((resolve) => this.pending.set(request.id, { request, turnId, resolve }));
    this.event({ type: "request.updated", turnId, request });
    return { id: request.id, answered };
  }

  /** 挂着的请求转为过期（SDK 的 signal 中止了）。 */
  expireRequests(): void {
    for (const [id, w] of [...this.pending]) {
      this.pending.delete(id);
      this.event({ type: "request.updated", turnId: w.turnId, request: { ...w.request, status: "expired" } });
    }
  }

  usage(u: { contextTokens?: number | null; totalTokens?: number | null; window?: number | null; costUsd?: number | null; isEstimate?: boolean } = {}): void {
    this.event({
      type: "usage.updated",
      contextTokens: u.contextTokens ?? 1234,
      isEstimate: u.isEstimate ?? false,
      totalTokens: u.totalTokens ?? 2345,
      window: u.window ?? 200_000,
      costUsd: u.costUsd ?? 0.01,
    });
  }

  /** 额度受限（m4-spec 5.8）：先 limit.reached，再按 usage_limit 结束这一轮。 */
  limit(message = "Claude 额度受限", resetsAt: string | null = null): void {
    this.event({ type: "limit.reached", resetsAt, message });
    this.endTurn("failed", { kind: "usage_limit", message });
  }

  /** 通过真实的 MCP 服务交回汇报。 */
  async submitReport(report: Partial<Report> & Pick<Report, "summary">): Promise<string> {
    const spec = this.params.mcpServers[0];
    if (!spec) throw new Error("没有注入 MCP 服务");
    const client = new Client({ name: "fake-claude", version: "0" });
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

  /** 结束这一轮；这一轮挂着的请求转为过期（和真的 runner 一样）。 */
  endTurn(status: "completed" | "interrupted" | "failed" = "completed", failure: { kind: "usage_limit" | "context" | "other"; message: string } | null = null): void {
    const turnId = this.activeTurnId;
    if (!turnId) return;
    for (const [id, w] of [...this.pending]) {
      if (w.turnId !== turnId) continue;
      this.pending.delete(id);
      this.event({ type: "request.updated", turnId, request: { ...w.request, status: "expired" } });
    }
    this.activeTurnId = null;
    this.event({ type: "turn.terminal", turnId, nativeTurnId: this.activeUuid, status, failure: status === "failed" ? failure : null });
    this.activeUuid = null;
  }

  /** 模拟 runner 意外退出（退出码 1）。 */
  crash(): void {
    this.child?.write("crash\n");
  }
}

/**
 * 假 Claude runner 的总控：给场景的 createDrivers.claude 用（`fake.factory()`），也给后台的检测用（`fake.probeSpawn`）。
 * 驱动是真的 createClaudeDriver；进程管理器被包一层，认出 runner 的启动就换成假进程。
 */
export class FakeClaudeRunner {
  readonly options: FakeClaudeRunnerOptions;
  readonly sessions: FakeClaudeSession[] = [];
  readonly probes: { configDir: string | null; auth: "api_key" | "subscription" }[] = [];
  /** 每次起 runner 时进程管理器收到的参数。 */
  readonly spawns: { command: string; args: string[]; env: Record<string, string> }[] = [];
  readonly errors: unknown[] = [];
  private readonly waiters: { agentId: string; resolve: (s: FakeClaudeSession) => void }[] = [];
  private readonly running = new Set<Promise<void>>();

  constructor(options: FakeClaudeRunnerOptions = {}) {
    this.options = options;
  }

  /** createDrivers.claude：用真的 adapter-claude 建驱动。 */
  factory(extra: Partial<ClaudeDriverDeps> = {}): (processes: ProcessManager, runtime: AgentRuntime) => AgentDriver {
    return (processes, runtime) => createClaudeDriver(this.deps(processes, runtime, extra));
  }

  /** 给 createClaudeDriver、probeClaudeRuntime 的依赖：runner 和 SDK 指向假的。 */
  deps(processes: ProcessManager, runtime: AgentRuntime, extra: Partial<ClaudeDriverDeps> = {}): ClaudeDriverDeps {
    return {
      processes: this.wrap(processes),
      runtime,
      nodePath: process.execPath,
      runnerEntry: FAKE_CLAUDE_RUNNER_ENTRY,
      sdkEntry: FAKE_CLAUDE_SDK_ENTRY,
      probeSpawn: this.probeSpawn,
      probeEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      ...extra,
    };
  }

  /** 后台的 probeClaudeRuntime 换成这个（RuntimeBindings 的同名函数）：真的检测流程，假的 runner。 */
  readonly probeClaudeRuntime = (deps: Pick<ClaudeDriverDeps, "processes" | "runtime">): ReturnType<typeof probeClaudeRuntime> =>
    probeClaudeRuntime(this.deps(deps.processes, deps.runtime));

  /** 检测直接起的短命 runner：进程内的假 runner。 */
  readonly probeSpawn: ProbeSpawn = () => {
    const proc = new FakeRunnerProcess(this);
    let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
    const child: ProbeChild = {
      stdout: { on: (_e: "data", cb: (c: Buffer | string) => void) => proc.onStdout(cb) },
      stderr: { on: (_e: "data", cb: (c: Buffer | string) => void) => proc.onStderr(cb) },
      stdin: {
        write: (d: string) => proc.write(d),
        end: () => {
          proc.gone = true;
          setImmediate(() => exitCb?.(0, null));
        },
      },
      on: (e: "exit" | "error", cb: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((err: Error) => void)) => {
        if (e === "exit") exitCb = cb as (code: number | null, signal: NodeJS.Signals | null) => void;
      },
      kill: () => {
        proc.gone = true;
        setImmediate(() => exitCb?.(null, "SIGKILL"));
      },
    };
    return child;
  };

  /** 包一层进程管理器：起 runner 时照样经真的进程管理器起一个子进程（登记、停止、清理走真代码），协议由假 runner 接。 */
  wrap(processes: ProcessManager): ProcessManager {
    return {
      spawn: async (spec) => {
        if (spec.args[0] !== FAKE_CLAUDE_RUNNER_ENTRY) return processes.spawn(spec);
        this.spawns.push({ command: spec.command, args: [...spec.args], env: { ...spec.env } });
        const real = await processes.spawn({
          ...spec,
          command: process.execPath,
          args: ["-e", CHILD_SRC],
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
        });
        const proc = new FakeRunnerProcess(this);
        void real.exited.then(() => {
          proc.gone = true;
          if (proc.session) proc.session.closed = true;
        });
        const facade: ManagedChild = {
          processId: real.processId,
          pid: real.pid,
          write: (d) => proc.write(d),
          // runner 的标准输入关了就退出（退出码 0）。
          closeStdin: () => real.write("exit\n"),
          onStdout: (l) => proc.onStdout(l),
          onStderr: (l) => proc.onStderr(l),
          exited: real.exited,
        };
        this.childOf.set(proc, real);
        return facade;
      },
      terminate: (processId, reason) => processes.terminate(processId, reason),
    };
  }

  private readonly childOf = new WeakMap<FakeRunnerProcess, ManagedChild>();

  /** 会话打开了（FakeRunnerProcess 调）。 */
  opened(s: FakeClaudeSession): void {
    s.child = this.childOf.get(s.proc) ?? null;
    this.sessions.push(s);
    for (const w of this.waiters.splice(0)) {
      if (w.agentId === s.agentId) w.resolve(s);
      else this.waiters.push(w);
    }
  }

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

  session(agentId: string): FakeClaudeSession | null {
    for (let i = this.sessions.length - 1; i >= 0; i--) if (this.sessions[i]!.agentId === agentId) return this.sessions[i]!;
    return null;
  }

  /** 等这个 Agent 开出会话（不轮询）。 */
  waitSession(agentId: string): Promise<FakeClaudeSession> {
    const s = this.session(agentId);
    if (s) return Promise.resolve(s);
    return new Promise((resolve) => this.waiters.push({ agentId, resolve }));
  }
}
