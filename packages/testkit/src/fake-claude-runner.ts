// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Claude runner（m4-spec 12.1）：说第 5.4 节的 runner 协议，按脚本发事件，测的是真的 adapter-claude。和 SDK 无关。
// 进程照样通过进程管理器启动（一个什么都不做的子进程），这样进程登记、停止、残留清理走的都是真代码；
// 适配器写给 runner 的行由这里在进程内接住、回话。汇报照样走真实的 MCP 服务。
//
// 协议 v2（m5-spec 4.2、12.1）：Dot 模式的会话（FakeClaudeDotSession）和 oneshot.run。参数校验、query 参数、init 核对、
// 每条消息的拼法用的是 claude-runner 真的纯函数（adapter-claude 转出来的），所以记下的 `client_composed`、插话的 `next`
// 是 runner 真的拼法。Dot 的工具清单从真的 /dot-mcp 列出来（连不上就是 MCP 没连上），工具调用也走它。
// 能编排的故障：init 多一个工具、MCP 没连上（dotInit）；oneshot.run 的 init 多一个工具（oneshot）；恢复时会话记录不在
// （loseTranscript，没在这个假 runner 里开过的会话也算不在）；协议版本 1（initialize: {protocolVersion: 1}）。
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  buildDotQueryOptions,
  buildOneshotOptions,
  checkDotInit,
  composedUserMessage,
  createClaudeDotDriver,
  createClaudeDriver,
  DOT_MCP_SERVER,
  DOT_TOOL_PREFIX,
  plainUserMessage,
  probeClaudeRuntime,
  RESEED_FALLBACK_TEXT,
  RUNNER_ERRORS,
  RUNNER_FEATURES,
  RUNNER_PROTOCOL_VERSION,
  steerUserMessage,
  validateDotOpen,
  validateOneshot,
  type ClaudeDotDriverDeps,
  type ClaudeDriverDeps,
  type InitCheckFailure,
  type ProbeChild,
  type ProbeSpawn,
  type SdkMessage,
  type SdkOptions,
  type SdkUserMessageIn,
} from "@opendots/adapter-claude";
import type {
  DotSessionOpenParams,
  InitializeResult,
  OneshotRunParams,
  OneshotRunResult,
  ProbeResult,
  RunnerAgentEvent,
  RunnerContextUsage,
  RunnerDotEvent,
  RunnerDotItem,
  RunnerDriverItem,
  RunnerDriverRequest,
  RunnerRequestResponse,
  RunnerTurnFailureKind,
  SessionOpenParams,
  SessionOpenResult,
} from "@opendots/adapter-claude";
import { ids, type AgentDriver, type AgentRuntime, type DotBrainDriver, type ManagedChild, type ProcessManager, type Report } from "@opendots/contracts";
import { FAKE_CHILD_PARENT_WATCH } from "./fake-child.ts";
import { processTestHome } from "./test-home.ts";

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
  /** Dot 模式每开一轮（turn.start）调用一次；不给就停在 running，由测试自己推进。 */
  dotScript?: ClaudeDotTurnScript;
  /** Dot 模式开会话（包括恢复）时 init 的样子：多出来的工具、MCP 的状态、权限模式。不给就照真的：工具是 /dot-mcp 列出来的。 */
  dotInit?: (params: DotSessionOpenParams) => FakeClaudeDotInit | null;
  /** Dot 模式 session.open 时 CLI 起不来（openFailed）。 */
  dotOpenError?: (params: DotSessionOpenParams) => string | null;
  /** Dot 模式 session.compact：不给就自动做完；"hold" 时等测试调 finishCompact；也能直接给结果（失败）。 */
  dotCompact?: (s: FakeClaudeDotSession, p: { instructions: string | null; reseed: string | null }) => "hold" | FakeClaudeCompactOutcome | void;
  /** oneshot.run 怎么回（摘要文字、init 多出来的工具、失败）。 */
  oneshot?: (params: OneshotRunParams) => FakeClaudeOneshot | Promise<FakeClaudeOneshot>;
  /** 钩子等核心回答的时间（真的 runner 是 10 秒）。 */
  hookWaitMs?: number;
}

/** Dot 模式每开一轮调用一次。 */
export type ClaudeDotTurnScript = (s: FakeClaudeDotSession, turn: { turnId: string; text: string; uuid: string; index: number }) => Promise<void> | void;

/** init 的编排（m5-spec 4.4）。 */
export interface FakeClaudeDotInit {
  /** init 里多出来的工具（自带工具没关干净），比如 ["Bash"]。 */
  extraTools?: string[];
  /** opendots_dot 的状态；不给时连得上 /dot-mcp 就是 connected，连不上是 failed。 */
  mcpStatus?: string;
  /** 默认 dontAsk。 */
  permissionMode?: string;
}

/** 一次 session.compact 的结果。 */
export interface FakeClaudeCompactOutcome {
  ok?: boolean;
  message?: string;
  preTokens?: number | null;
  postTokens?: number | null;
}

/** oneshot.run 的编排。 */
export interface FakeClaudeOneshot {
  text?: string;
  /** init 里多出来的工具：不发提示词，报 dotToolsNotLocked（m5-spec 4.2）。 */
  extraTools?: string[];
  permissionMode?: string;
  /** 请求出错（比如花费上限 budget）。 */
  failure?: { kind: RunnerTurnFailureKind; message: string };
  costUsd?: number | null;
}

/** 一次 oneshot.run：参数、照真的 runner 拼出来的 query 参数、推给 CLI 的消息（核对那条、提示词）。 */
export interface FakeClaudeOneshotRecord {
  params: OneshotRunParams;
  options: SdkOptions;
  messages: SdkUserMessageIn[];
}

/** Dot 会话推给 CLI 的一条消息（照真的 runner 拼）。 */
export interface FakeClaudeDotMessage {
  via: "check" | "turn" | "steer" | "append" | "compact";
  message: SdkUserMessageIn;
}

/** 子进程：读到 crash 以退出码 1 退出，读到 exit 以 0 退出（runner 标准输入关闭时的样子），否则一直睡；测试进程没了就自己退出（fake-child.ts）。 */
const CHILD_SRC = `process.stdin.on("data", (d) => { const s = String(d); if (s.includes("crash")) process.exit(1); if (s.includes("exit")) process.exit(0); }); ${FAKE_CHILD_PARENT_WATCH}`;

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
  /** Dot 模式的会话。 */
  dot: FakeClaudeDotSession | null = null;
  /** 进程管理器真起的那个子进程（检测时没有）。 */
  real: ManagedChild | null = null;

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
    const ok = (result: unknown): void => {
      if (id !== null) this.send({ id, result: result === undefined ? null : result });
    };
    const fail = (e: unknown): void => {
      const err = asRunnerError(e);
      if (id !== null) this.send({ id, error: { code: err.code, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) } });
      // 真的 runner 回完这个错就退出（Dot 的工具锁定核对不过）。
      if (err.exitAfter) setImmediate(() => setImmediate(() => this.exit(1)));
    };
    try {
      const result = this.dispatch(String(f.method), params);
      if (result instanceof Promise) void result.then(ok, fail);
      else ok(result);
    } catch (e) {
      fail(e);
    }
  }

  /** runner 进程退出（经真的子进程，进程管理器照样看到退出码）。 */
  exit(code: 0 | 1): void {
    this.real?.write(code === 0 ? "exit\n" : "crash\n");
  }

  private dispatch(method: string, p: Record<string, unknown>): unknown {
    const o = this.fake.options;
    switch (method) {
      case "initialize":
        return { protocolVersion: RUNNER_PROTOCOL_VERSION, features: [...RUNNER_FEATURES], runnerVersion: "0.1.0-fake", sdkVersion: "0.3.326", cliVersion: "2.1.326", ...o.initialize };
      case "oneshot.run":
        return this.fake.runOneshot(p);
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
        if (this.session || this.dot) throw new FakeRunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经打开过会话");
        if (p.role === "dot") return this.openDot(p);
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
        if (this.dot) return this.dot.shutdown().then(() => null);
        return null;
    }
    if (this.dot) return this.dot.dispatch(method, p);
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

  /** Dot 模式开会话（m5-spec 4.3、4.4、4.10）：照真的 runner 校验参数、核对 init；恢复的会话记录不在时报 sessionNotFound，runner 不退出。 */
  private async openDot(raw: Record<string, unknown>): Promise<SessionOpenResult> {
    const p = validateDotOpen(raw);
    const f = this.fake;
    const err = f.options.dotOpenError?.(p) ?? null;
    if (err) throw new FakeRunnerError(RUNNER_ERRORS.openFailed, `Claude CLI 没有起来：${err}`);
    const resume = p.resume?.nativeThreadId ?? null;
    if (resume !== null && !f.transcripts.has(resume)) {
      throw new FakeRunnerError(RUNNER_ERRORS.sessionNotFound, `找不到要恢复的 Claude 会话 ${resume}（会话记录不在或读不出来）`);
    }
    const id = resume ?? p.sessionId ?? randomUUID();
    const s = new FakeClaudeDotSession(this, p, id, resume !== null);
    s.messages.push({ via: "check", message: composedUserMessage(p.dot.checkText, randomUUID(), id, false) });
    const init = await s.initMessage(f.options.dotInit?.(p) ?? {});
    const fail = checkDotInit(init, new Set(p.dot.allowedTools), DOT_MCP_SERVER);
    if (fail) {
      await s.shutdown();
      throw lockError(fail);
    }
    this.dot = s;
    f.transcripts.add(id);
    f.dotOpened(s);
    return { nativeThreadId: id, tools: init.tools as string[] };
  }
}

class FakeRunnerError extends Error {
  readonly code: number;
  readonly data: unknown;
  readonly exitAfter: boolean;
  constructor(code: number, message: string, opts: { data?: unknown; exitAfter?: boolean } = {}) {
    super(message);
    this.code = code;
    this.data = opts.data;
    this.exitAfter = opts.exitAfter ?? false;
  }
}

/** 真的 runner 的 RunnerError（参数校验抛的）也带 code、data。 */
function asRunnerError(e: unknown): FakeRunnerError {
  if (e instanceof FakeRunnerError) return e;
  const x = e as { code?: unknown; message?: unknown; data?: unknown; exitAfter?: unknown } | null;
  if (x && typeof x.code === "number") {
    return new FakeRunnerError(x.code, typeof x.message === "string" ? x.message : String(e), { data: x.data, exitAfter: x.exitAfter === true });
  }
  return new FakeRunnerError(RUNNER_ERRORS.internal, e instanceof Error ? e.message : String(e));
}

/** 工具锁定核对不过（照真的 runner 的 lockError）：回完就退出。 */
function lockError(f: InitCheckFailure): FakeRunnerError {
  const code = f.code === "mcp_not_connected" ? RUNNER_ERRORS.mcpNotConnected : RUNNER_ERRORS.dotToolsNotLocked;
  return new FakeRunnerError(code, `${f.code}：${f.message}`, { data: { code: f.code, tools: f.tools }, exitAfter: true });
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
  /** 推给 CLI 的消息，照真的 runner 拼（场景 129：都带 client_composed，只有 /compact 不带）。 */
  readonly messages: SdkUserMessageIn[] = [];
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
    this.messages.push(composedUserMessage(p.text, p.uuid, this.nativeThreadId));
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
    this.messages.push(steerUserMessage(p.text, p.uuid, this.nativeThreadId));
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
    const instr = p.instructions?.trim();
    this.messages.push(plainUserMessage(instr ? `/compact ${instr}` : "/compact", randomUUID(), this.nativeThreadId));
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
    for (const [id, w] of Array.from(this.pending)) {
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
    for (const [id, w] of Array.from(this.pending)) {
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
 * Dot 模式的会话（m5-spec 4.2～4.11）：测试用它推进轮次、调 Dot 的工具（经真的 /dot-mcp）、压缩、出故障。
 * 协议上的行为照真的 runner（claude-runner/src/dot-session.ts）：一轮在跑或正在压缩时 turn.start、session.append、
 * session.compact 报 turnActive；压缩中插话回 not_steerable；插话（next）等当前工具结束后才送达。
 */
export class FakeClaudeDotSession {
  readonly proc: FakeRunnerProcess;
  /** session.open 的参数（照真的 runner 校验过）。 */
  readonly params: DotSessionOpenParams;
  /** 照真的 runner 拼出来的 query 参数（场景 122：tools 为空、只允许 mcp__opendots_dot__*、dontAsk）。 */
  readonly options: SdkOptions;
  readonly nativeThreadId: string;
  /** 是恢复开的。 */
  readonly resumed: boolean;
  /** 推给 CLI 的每条消息（核对、轮次、插话、追加、/compact），照真的 runner 拼。 */
  readonly messages: FakeClaudeDotMessage[] = [];
  readonly turns: { turnId: string; text: string; uuid: string }[] = [];
  readonly steers: { turnId: string; text: string; uuid: string }[] = [];
  readonly appends: { uuid: string; text: string }[] = [];
  readonly interrupts: string[] = [];
  readonly compactions: { instructions: string | null; reseed: string | null }[] = [];
  readonly hookResponses: { hookRequestId: string; text: string }[] = [];
  /** SessionStart 钩子交给 CLI 的补回内容（超过 reseedMaxChars 的只有兜底的一句）。 */
  readonly reseeds: { trigger: "manual" | "auto"; text: string }[] = [];
  /** 自动压缩时 PreCompact 钩子交给 CLI 的保留要求。 */
  readonly preCompacts: string[] = [];
  /** 工具调用（经 /dot-mcp）的结果。 */
  readonly toolCalls: { name: string; args: Record<string, unknown>; isError: boolean; text: string }[] = [];
  /** session.contextUsage 回的窗口和自动压缩阈值。 */
  window = 200_000;
  autoCompactThreshold: number | null = 167_000;
  activeTurnId: string | null = null;
  compacting: { turnId: string | null; trigger: "manual" | "auto"; reseed: string | null } | null = null;
  closed = false;
  private pendingSteers: string[] = [];
  private readonly hooks = new Map<string, (text: string) => void>();
  private client: Promise<Client> | null = null;
  private n = 0;

  constructor(proc: FakeRunnerProcess, params: DotSessionOpenParams, threadId: string, resumed: boolean) {
    this.proc = proc;
    this.params = params;
    this.nativeThreadId = threadId;
    this.resumed = resumed;
    this.options = buildDotQueryOptions(params, { executablePath: null, hooks: { PreCompact: [], SessionStart: [] } });
  }

  get dotId(): string {
    return this.params.dotId;
  }

  /** 真进程（进程管理器起的那个）。 */
  get child(): ManagedChild | null {
    return this.proc.real;
  }

  event(e: RunnerDotEvent): void {
    if (!this.closed) this.proc.notify("event", e);
  }

  /** CLI 的 system/init（照真的：工具是 MCP 服务列出来的，连不上就是 failed）。 */
  async initMessage(o: FakeClaudeDotInit): Promise<SdkMessage> {
    let tools: string[] = [];
    let status = "connected";
    try {
      const c = await this.mcp();
      tools = (await c.listTools()).tools.map((t) => `${DOT_TOOL_PREFIX}${t.name}`);
    } catch {
      status = "failed";
    }
    return {
      type: "system",
      subtype: "init",
      tools: [...tools, ...(o.extraTools ?? [])],
      permissionMode: o.permissionMode ?? "dontAsk",
      mcp_servers: [{ name: DOT_MCP_SERVER, status: o.mcpStatus ?? status }],
    };
  }

  // ---------- 协议方法 ----------

  dispatch(method: string, p: Record<string, unknown>): unknown {
    if (method === "hook.respond") return this.onHookRespond(p as { hookRequestId: string; text: string });
    if (this.closed) throw new FakeRunnerError(RUNNER_ERRORS.notReady, "会话还没有打开，或者已经关闭");
    switch (method) {
      case "turn.start":
        return this.onTurnStart(p as { turnId: string; text: string; uuid: string });
      case "turn.steer":
        return this.onSteer(p as { turnId: string; text: string; uuid: string });
      case "turn.interrupt":
        return this.onInterrupt(p as { turnId: string });
      case "session.append":
        return this.onAppend(p as { uuid: string; text: string });
      case "session.compact":
        return this.onCompact(p as { instructions: string | null; reseed?: string | null });
      case "session.contextUsage":
        return this.onContextUsage();
      default:
        throw new FakeRunnerError(RUNNER_ERRORS.methodNotFound, `没有这个方法：${method}`);
    }
  }

  private busy(): boolean {
    return this.activeTurnId !== null || this.compacting !== null;
  }

  private onTurnStart(p: { turnId: string; text: string; uuid: string }): null {
    if (this.compacting) throw new FakeRunnerError(RUNNER_ERRORS.turnActive, "正在压缩上下文，压缩完再开新一轮");
    if (this.activeTurnId) throw new FakeRunnerError(RUNNER_ERRORS.turnActive, "已经有一轮在跑");
    this.turns.push(p);
    this.messages.push({ via: "turn", message: composedUserMessage(p.text, p.uuid, this.nativeThreadId) });
    this.activeTurnId = p.turnId;
    this.event({ type: "turn.started", turnId: p.turnId, uuid: p.uuid });
    this.event({ type: "delivered", uuid: p.uuid });
    const script = this.proc.fake.options.dotScript;
    const index = this.turns.length - 1;
    if (script) this.proc.fake.track(new Promise<void>((r) => setImmediate(r)).then(() => script(this, { ...p, index })));
    return null;
  }

  private onSteer(p: { turnId: string; text: string; uuid: string }): "steered" | "no_active_turn" | "not_steerable" {
    if (this.compacting) return this.activeTurnId === p.turnId ? "not_steerable" : "no_active_turn";
    if (!this.activeTurnId || this.activeTurnId !== p.turnId) return "no_active_turn";
    this.steers.push(p);
    this.messages.push({ via: "steer", message: steerUserMessage(p.text, p.uuid, this.nativeThreadId) });
    this.pendingSteers.push(p.uuid);
    return "steered";
  }

  private onInterrupt(p: { turnId: string }): null {
    this.interrupts.push(p.turnId);
    if (this.activeTurnId === p.turnId) setImmediate(() => this.endTurn("interrupted"));
    return null;
  }

  private onAppend(p: { uuid: string; text: string }): null {
    if (this.busy()) throw new FakeRunnerError(RUNNER_ERRORS.turnActive, "有一轮在跑或者正在压缩，这一轮结束后再追加");
    this.appends.push(p);
    this.messages.push({ via: "append", message: composedUserMessage(p.text, p.uuid, this.nativeThreadId, false) });
    return null;
  }

  private onCompact(p: { instructions: string | null; reseed?: string | null }): null {
    if (this.busy()) throw new FakeRunnerError(RUNNER_ERRORS.turnActive, "有一轮在跑或者正在压缩");
    const reseed = typeof p.reseed === "string" ? p.reseed : null;
    this.compactions.push({ instructions: p.instructions, reseed });
    const uuid = randomUUID();
    const turnId = `compact-${uuid}`;
    const instr = p.instructions?.trim();
    this.messages.push({ via: "compact", message: plainUserMessage(instr ? `/compact ${instr}` : "/compact", uuid, this.nativeThreadId) });
    this.activeTurnId = turnId;
    this.compacting = { turnId, trigger: "manual", reseed };
    this.event({ type: "turn.started", turnId, uuid });
    const how = this.proc.fake.options.dotCompact?.(this, { instructions: p.instructions, reseed });
    if (how !== "hold") this.proc.fake.track(new Promise<void>((r) => setImmediate(r)).then(() => this.finishCompact(how ?? {})));
    return null;
  }

  private onHookRespond(p: { hookRequestId: string; text: string }): null {
    const h = this.hooks.get(p.hookRequestId);
    if (!h) throw new FakeRunnerError(RUNNER_ERRORS.requestNotLive, `钩子请求 ${p.hookRequestId} 已经不在等待（超时后已经回了兜底的一句）`);
    this.hookResponses.push(p);
    h(p.text);
    return null;
  }

  private onContextUsage(): RunnerContextUsage {
    return { maxTokens: this.window, rawMaxTokens: this.window, autoCompactThreshold: this.autoCompactThreshold, isAutoCompactEnabled: true, totalTokens: null };
  }

  // ---------- 测试用的动作 ----------

  private item(kind: RunnerDotItem["kind"], nativeId: string, over: Partial<RunnerDotItem> = {}): void {
    this.event({ type: "item", turnId: this.activeTurnId, item: { kind, nativeId, text: null, tool: null, data: null, ...over } });
  }

  /** 一段回复文字。 */
  text(t: string): string {
    const nid = `msg_dot_${++this.n}:0`;
    this.item("assistant_text", nid, { text: t });
    return nid;
  }

  reasoning(t: string): string {
    const nid = `msg_dot_${++this.n}:r`;
    this.item("reasoning", nid, { text: t });
    return nid;
  }

  /** 调一个 Dot 的工具（短名字），经真的 /dot-mcp；之后等着的插话送达（next）。 */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; content: unknown[] }> {
    const nid = `toolu_dot_${++this.n}`;
    this.item("tool_call", nid, { tool: name, data: args });
    let isError = false;
    let content: unknown[];
    if (!this.params.dot.allowedTools.includes(`${DOT_TOOL_PREFIX}${name}`)) {
      // dontAsk：不在允许名单里的直接拒绝。
      isError = true;
      content = [{ type: "text", text: `Permission to use ${DOT_TOOL_PREFIX}${name} has been denied.` }];
    } else {
      try {
        const res = await (await this.mcp()).callTool({ name, arguments: args });
        isError = res.isError === true;
        content = (res.content as unknown[] | undefined) ?? [];
      } catch (e) {
        isError = true;
        content = [{ type: "text", text: e instanceof Error ? e.message : String(e) }];
      }
    }
    const text = content.map((c) => (c as { text?: unknown }).text).filter((t): t is string => typeof t === "string").join("\n");
    this.toolCalls.push({ name, args, isError, text });
    this.item("tool_result", nid, { tool: name, text, data: { isError, content } });
    this.deliverSteers();
    return { isError, text, content };
  }

  /** 冒出一个自带工具（锁定没关干净）。 */
  builtinTool(name: string, input: Record<string, unknown> = {}): string {
    const nid = `toolu_dot_${++this.n}`;
    this.item("builtin_tool", nid, { tool: name, data: input });
    return nid;
  }

  /** 一次采样结束的用量（真实读数）。 */
  usage(
    u: Partial<{ contextTokens: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number | null }> = {},
  ): void {
    this.event({
      type: "usage.updated",
      source: "assistant",
      contextTokens: u.contextTokens ?? 1234,
      inputTokens: u.inputTokens ?? 1000,
      outputTokens: u.outputTokens ?? 50,
      cacheReadTokens: u.cacheReadTokens ?? 200,
      cacheWriteTokens: u.cacheWriteTokens ?? 34,
      window: this.window,
      autoCompactThreshold: this.autoCompactThreshold,
      costUsd: u.costUsd ?? null,
    });
  }

  /** 等着的插话进了 CLI 的上下文（next：当前工具结束后）。 */
  deliverSteers(): void {
    for (const uuid of this.pendingSteers.splice(0)) this.event({ type: "delivered", uuid });
  }

  /** 结束这一轮。正常结束前先送达等着的插话；中断、失败时没送达的插话随这一轮停下。 */
  endTurn(status: "completed" | "interrupted" | "failed" = "completed", failure: { kind: RunnerTurnFailureKind; message: string } | null = null, costUsd: number | null = null): void {
    const turnId = this.activeTurnId;
    if (!turnId) return;
    if (status === "completed") this.deliverSteers();
    else this.pendingSteers = [];
    this.activeTurnId = null;
    if (this.compacting?.turnId === turnId) this.compacting = null;
    this.event({ type: "turn.ended", turnId, status, failure: status === "failed" ? (failure ?? { kind: "other", message: "这一轮失败了" }) : null, costUsd });
  }

  /** 订阅额度到上限（m4-spec 5.8）：先 limit.reached，再按 usage_limit 结束这一轮。 */
  limit(message = "Claude 额度受限", resetsAt: string | null = null): void {
    this.event({ type: "limit.reached", resetsAt, message });
    this.endTurn("failed", { kind: "usage_limit", message });
  }

  /** 到花费上限（代理回 402，m5-spec 4.11）。 */
  budget(message = "已到 Dot 的花费上限"): void {
    this.endTurn("failed", { kind: "budget", message });
  }

  /** CLI 在重试接口错误。 */
  retrying(attempt = 1, errorStatus: number | null = 529): void {
    this.event({ type: "retrying", attempt, maxRetries: 10, delayMs: 500, errorStatus });
  }

  /** 做完手动压缩（session.compact）：钩子补回（有 reseed 用它，没有就问核心），再报 compaction、结束这一轮。 */
  async finishCompact(o: FakeClaudeCompactOutcome = {}): Promise<void> {
    const c = this.compacting;
    if (!c || c.trigger !== "manual") return;
    const ok = o.ok !== false;
    const preTokens = o.preTokens === undefined ? 150_000 : o.preTokens;
    const postTokens = o.postTokens === undefined ? 3000 : o.postTokens;
    if (ok) {
      const text = c.reseed ?? (await this.askCore("manual"));
      if (this.closed) return;
      this.reseeds.push({ trigger: "manual", text: this.reseedText(text) });
      if (postTokens !== null) this.compactEstimate(postTokens);
    }
    const message = ok ? null : (o.message ?? "压缩上下文失败：没有看到压缩完成");
    this.event({ type: "compaction", trigger: "manual", ok, preTokens, postTokensEstimate: ok ? postTokens : null, message });
    this.endTurn(ok ? "completed" : "failed", ok ? null : { kind: "other", message: message! });
  }

  /**
   * CLI 自己压缩（第一层兜底，m5-spec 4.8）：PreCompact 交出保留要求，SessionStart 钩子问核心补什么（hook.requested），
   * 再报估计的用量和 compaction（auto）。返回钩子交给 CLI 的补回内容。
   */
  async autoCompact(o: { preTokens?: number; postTokens?: number } = {}): Promise<string> {
    this.preCompacts.push(this.params.dot.preserveInstructions);
    this.compacting = { turnId: this.activeTurnId, trigger: "auto", reseed: null };
    const text = this.reseedText(await this.askCore("auto"));
    this.compacting = null;
    if (this.closed) return text;
    this.reseeds.push({ trigger: "auto", text });
    const post = o.postTokens ?? 3000;
    this.compactEstimate(post);
    this.event({ type: "compaction", trigger: "auto", ok: true, preTokens: o.preTokens ?? 170_000, postTokensEstimate: post, message: null });
    return text;
  }

  /** 等着的钩子全回兜底的一句（模拟核心 10 秒内没回答）。 */
  expireHooks(): void {
    for (const h of Array.from(this.hooks.values())) h(RESEED_FALLBACK_TEXT);
  }

  /** CLI 中途又发了 init（每一段轮次开头）：照真的 runner 核对，不过就结束这一轮、报 check.failed、退出（m5-spec 4.4）。 */
  async recheck(o: FakeClaudeDotInit): Promise<InitCheckFailure | null> {
    const fail = checkDotInit(await this.initMessage(o), new Set(this.params.dot.allowedTools), DOT_MCP_SERVER);
    if (!fail) return null;
    const turnId = this.activeTurnId;
    if (turnId !== null) this.event({ type: "turn.ended", turnId, status: "failed", failure: { kind: "other", message: `${fail.code}：${fail.message}` }, costUsd: null });
    this.event({ type: "check.failed", code: fail.code, message: fail.message, tools: fail.tools });
    this.activeTurnId = null;
    this.compacting = null;
    this.proc.exit(1);
    return fail;
  }

  /** runner 意外退出（退出码 1）。 */
  crash(): void {
    this.proc.exit(1);
  }

  /** 会话关了或者进程没了：等着的钩子回兜底的一句，断开 MCP。 */
  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.expireHooks();
    this.closed = true;
    const c = this.client;
    this.client = null;
    if (c) await c.then((x) => x.close()).catch(() => {});
  }

  // ---------- 内部 ----------

  private compactEstimate(postTokens: number): void {
    this.event({
      type: "usage.updated",
      source: "compact_estimate",
      contextTokens: postTokens,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      window: this.window,
      autoCompactThreshold: this.autoCompactThreshold,
      costUsd: null,
    });
  }

  private reseedText(text: string): string {
    return text.length > this.params.dot.reseedMaxChars ? RESEED_FALLBACK_TEXT : text;
  }

  /** 问核心压缩后补什么（hook.requested）；等不到就回兜底的一句。 */
  private askCore(trigger: "manual" | "auto"): Promise<string> {
    const id = `hook-${randomUUID()}`;
    return new Promise<string>((resolve) => {
      const timer = setTimeout(() => finish(RESEED_FALLBACK_TEXT), this.proc.fake.options.hookWaitMs ?? 10_000);
      timer.unref?.();
      const finish = (text: string): void => {
        if (!this.hooks.delete(id)) return;
        clearTimeout(timer);
        resolve(text);
      };
      this.hooks.set(id, finish);
      this.event({ type: "hook.requested", hookRequestId: id, hook: "session_start_compact", trigger });
    });
  }

  /** CLI 和 opendots_dot 的 MCP 连接（一个进程一个，和真的一样）。 */
  private mcp(): Promise<Client> {
    if (!this.client) {
      const spec = this.params.mcpServers[0]!;
      const p = (async () => {
        const client = new Client({ name: "fake-claude-dot", version: "0" });
        const transport = new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers: { Authorization: `Bearer ${spec.bearerToken}` } } });
        await client.connect(transport);
        return client;
      })();
      this.client = p;
      p.catch(() => {
        if (this.client === p) this.client = null;
      });
    }
    return this.client;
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
  /** Dot 模式的会话（按开的先后）。 */
  readonly dotSessions: FakeClaudeDotSession[] = [];
  /** 每次 oneshot.run。 */
  readonly oneshots: FakeClaudeOneshotRecord[] = [];
  /** 在这个假 runner 里开过的 Dot 会话（会话记录在）；恢复不在这里的报 sessionNotFound。 */
  readonly transcripts = new Set<string>();
  private readonly waiters: { agentId: string; resolve: (s: FakeClaudeSession) => void }[] = [];
  private readonly dotWaiters: { dotId: string; n: number; resolve: (s: FakeClaudeDotSession) => void }[] = [];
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
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: processTestHome() },
        });
        const proc = new FakeRunnerProcess(this);
        proc.real = real;
        void real.exited.then(() => {
          proc.gone = true;
          if (proc.session) proc.session.closed = true;
          if (proc.dot) void proc.dot.shutdown();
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

  // ---------- Dot 模式（m5-spec 4） ----------

  /** createClaudeDotBrain 的替换（server 的 ClaudeDotBrainOverrides）：runner 和 SDK 指向假的，进程照样经真的进程管理器。 */
  dotOverrides(): { processManager: (real: ProcessManager) => ProcessManager; runnerEntry: string; sdkEntry: () => string } {
    return { processManager: (real) => this.wrap(real), runnerEntry: FAKE_CLAUDE_RUNNER_ENTRY, sdkEntry: () => FAKE_CLAUDE_SDK_ENTRY };
  }

  /** 直接用 adapter-claude 的 createClaudeDotDriver（不经 server）：给驱动这一层的测试用。 */
  dotDriver(processes: ProcessManager, launch: ClaudeDotDriverDeps["launch"], extra: Partial<ClaudeDotDriverDeps> = {}): DotBrainDriver {
    return createClaudeDotDriver({
      processes: this.wrap(processes),
      nodePath: process.execPath,
      runnerEntry: FAKE_CLAUDE_RUNNER_ENTRY,
      sdkEntry: () => FAKE_CLAUDE_SDK_ENTRY,
      launch,
      ...extra,
    });
  }

  /** 会话记录没了（下次恢复报 sessionNotFound，场景 126）。 */
  loseTranscript(nativeThreadId: string): void {
    this.transcripts.delete(nativeThreadId);
  }

  /** Dot 会话开好了（FakeRunnerProcess 调）。 */
  dotOpened(s: FakeClaudeDotSession): void {
    this.dotSessions.push(s);
    const count = this.dotSessions.filter((x) => x.dotId === s.dotId).length;
    for (const w of this.dotWaiters.splice(0)) {
      if (w.dotId === s.dotId && count >= w.n) w.resolve(s);
      else this.dotWaiters.push(w);
    }
  }

  /** 这个 Dot 最近开的会话。 */
  dotSession(dotId: string): FakeClaudeDotSession | null {
    for (let i = this.dotSessions.length - 1; i >= 0; i--) if (this.dotSessions[i]!.dotId === dotId) return this.dotSessions[i]!;
    return null;
  }

  /** 等这个 Dot 开出第 n 个会话（从 1 数，默认 1；重启、换会话后等新的那个用更大的 n）。不轮询。 */
  waitDotSession(dotId: string, n = 1): Promise<FakeClaudeDotSession> {
    const mine = this.dotSessions.filter((x) => x.dotId === dotId);
    if (mine.length >= n) return Promise.resolve(mine[n - 1]!);
    return new Promise((resolve) => this.dotWaiters.push({ dotId, n, resolve }));
  }

  /** oneshot.run（m5-spec 4.2）：照真的 runner 校验参数、拼 query 参数、核对 init；init 不对就不发提示词。 */
  async runOneshot(raw: Record<string, unknown>): Promise<OneshotRunResult> {
    const p = validateOneshot(raw);
    const rec: FakeClaudeOneshotRecord = { params: p, options: buildOneshotOptions(p, { executablePath: null }), messages: [] };
    this.oneshots.push(rec);
    const b = (await this.options.oneshot?.(p)) ?? {};
    const sessionId = randomUUID();
    rec.messages.push(composedUserMessage(p.checkText, randomUUID(), sessionId, false));
    const init: SdkMessage = { type: "system", subtype: "init", tools: [...(b.extraTools ?? [])], permissionMode: b.permissionMode ?? "dontAsk", mcp_servers: [] };
    const fail = checkDotInit(init, new Set(), null);
    if (fail) {
      throw new FakeRunnerError(RUNNER_ERRORS.dotToolsNotLocked, `dot_tools_not_locked：${fail.message}`, {
        data: { code: "dot_tools_not_locked", tools: fail.tools },
        exitAfter: true,
      });
    }
    rec.messages.push(composedUserMessage(p.prompt, randomUUID(), sessionId, true));
    if (b.failure) throw new FakeRunnerError(RUNNER_ERRORS.oneshotFailed, b.failure.message, { data: { kind: b.failure.kind } });
    return {
      text: b.text ?? "（假摘要）在办的事和下一步。",
      usage: { inputTokens: 5000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: b.costUsd ?? null,
    };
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
    while (this.running.size > 0) await Promise.all(this.running);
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
