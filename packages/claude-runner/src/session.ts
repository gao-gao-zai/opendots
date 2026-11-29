// SPDX-License-Identifier: MIT
// 一个 runner 承载的那个会话：把 SDK 的 query、canUseTool、映射和轮次边界接在一起（m4-spec 5.4、5.8）。
// SDK 由调用方注入（main.ts 动态 import，测试给假的），这里不 import 它。
import { randomUUID } from "node:crypto";
import { SdkMapper, resultOutcome, type MapOutput } from "./map.ts";
import { composedUserMessage, plainUserMessage, steerUserMessage } from "./messages.ts";
import { buildQueryOptions } from "./options.ts";
import { decideToolUse, InvalidResponseError, type PermissionContext } from "./permissions.ts";
import {
  RUNNER_ERRORS,
  type RunnerAccountInfo,
  type RunnerAgentEvent,
  type RunnerDriverRequest,
  type RunnerLog,
  type RunnerOutputDelta,
  type RunnerRequestResponse,
  type RunnerSteerResult,
  type SessionCompactParams,
  type SessionOpenParams,
  type SessionOpenResult,
  type TurnInterruptParams,
  type TurnStartParams,
  type TurnSteerParams,
} from "./protocol.ts";
import type { SdkAccountInfo, SdkCanUseTool, SdkMessage, SdkModule, SdkPermissionResult, SdkQuery, SdkResultMessage, SdkUserMessageIn } from "./sdk-types.ts";
import { DROPPED_STEERS_NOTICE, INTERRUPT_TIMEOUT_MS, TurnTracker, type TrackerAction } from "./turns.ts";

/** 带 JSON-RPC 错误码的错误，rpc.ts 原样回给核心。`exitAfter`：回完这个错 runner 就退出（Dot 的工具锁定核对不过，m5-spec 4.4）。 */
export class RunnerError extends Error {
  readonly code: number;
  readonly data: unknown;
  readonly exitAfter: boolean;
  constructor(code: number, message: string, opts: { data?: unknown; exitAfter?: boolean } = {}) {
    super(message);
    this.name = "RunnerError";
    this.code = code;
    this.data = opts.data;
    this.exitAfter = opts.exitAfter ?? false;
  }
}

export interface SessionSink {
  event(e: RunnerAgentEvent): void;
  output(d: RunnerOutputDelta): void;
  log(l: RunnerLog): void;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RunnerSessionDeps {
  sdk: SdkModule;
  /** 解析好的 `claude` 程序路径。 */
  executablePath: string | null;
  isRoot: boolean;
  sink: SessionSink;
  /** 结束 runner 进程（中断超时、CLI 意外退出）。正常关闭不调它。 */
  exit(code: number): void;
  timers?: Timers;
  realpath?: (p: string) => string;
  uuid?: () => string;
  /** CLI 的 stderr。 */
  stderr?: (data: string) => void;
  /** 服务器上的会话（remote）从 runner 自己的环境里挑出来的变量（options.inheritedEnv）；本机的为空。 */
  inherited?: Readonly<Record<string, string>>;
}

/** 流式输入：推进去的 user 消息排队，query 读完一条再要下一条。 */
export class MessageQueue implements AsyncIterable<SdkUserMessageIn> {
  private readonly items: SdkUserMessageIn[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(m: SdkUserMessageIn): void {
    if (this.closed) throw new RunnerError(RUNNER_ERRORS.notReady, "会话已经关闭");
    this.items.push(m);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SdkUserMessageIn> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

interface LiveRequest {
  request: RunnerDriverRequest;
  turnId: string | null;
  toolUseId: string | null;
  answer(r: RunnerRequestResponse): SdkPermissionResult;
  resolve(r: SdkPermissionResult): void;
}

/** SDK 的 AccountInfo → 协议里的那几项（缺的为 null）；整个没有为 null。 */
export function accountInfoOf(a: SdkAccountInfo | null | undefined): RunnerAccountInfo | null {
  if (!a || typeof a !== "object") return null;
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v.slice(0, 200) : null);
  return { apiKeySource: str(a.apiKeySource), tokenSource: str(a.tokenSource), apiProvider: str(a.apiProvider), subscriptionType: str(a.subscriptionType) };
}

export class RunnerSession {
  private readonly deps: RunnerSessionDeps;
  private readonly timers: Timers;
  private readonly uuid: () => string;
  private params: SessionOpenParams | null = null;
  private query: SdkQuery | null = null;
  private readonly queue = new MessageQueue();
  private mapper: SdkMapper | null = null;
  private readonly tracker = new TurnTracker();
  private sessionId = "";
  private readonly live = new Map<string, LiveRequest>();
  private interruptTimer: unknown = null;
  private closing = false;
  private pumpDone: Promise<void> | null = null;
  private readonly unknownTypes = new Set<string>();
  private requestCount = 0;

  constructor(deps: RunnerSessionDeps) {
    this.deps = deps;
    this.timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    this.uuid = deps.uuid ?? randomUUID;
  }

  get isOpen(): boolean {
    return this.query !== null;
  }

  async open(p: SessionOpenParams): Promise<SessionOpenResult> {
    if (this.params) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经打开过会话");
    this.params = p;
    this.mapper = new SdkMapper({ agentId: p.agentId, generation: p.generation, cwd: p.cwd });
    this.sessionId = p.resume?.nativeThreadId ?? p.sessionId ?? this.uuid();
    const options = buildQueryOptions(p, {
      executablePath: this.deps.executablePath,
      isRoot: this.deps.isRoot,
      canUseTool: this.canUseTool,
      ...(this.deps.stderr ? { stderr: this.deps.stderr } : {}),
      ...(this.deps.inherited ? { inherited: this.deps.inherited } : {}),
    });
    if (!p.resume && !p.sessionId) options.sessionId = this.sessionId;
    let q: SdkQuery;
    try {
      q = this.deps.sdk.query({ prompt: this.queue, options });
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.openFailed, `启动 Claude 失败：${errorText(e)}`);
    }
    this.query = q;
    let ended: (e: unknown) => void = () => {};
    const endedEarly = new Promise<never>((_, reject) => (ended = reject));
    endedEarly.catch(() => {});
    this.pumpDone = this.pump(q, ended);
    let init: Awaited<ReturnType<SdkQuery["initializationResult"]>>;
    try {
      // 等 CLI 起来（MCP 连上，alwaysLoad 会等它），不发消息、不调模型。
      init = await Promise.race([q.initializationResult(), endedEarly]);
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.openFailed, `Claude CLI 没有起来：${errorText(e)}`);
    }
    this.event({
      type: "session.updated",
      status: "ready",
      nativeThreadId: this.sessionId,
      model: p.model,
      sandbox: { preset: p.preset, network: p.network },
      sandboxMatches: null,
      message: null,
      // 服务器上的：初始化结果里的账号信息（不额外调模型），平台据此记花费（m7-spec 8.2，字段 X10 待实测）
      ...(p.remote ? { account: accountInfoOf(init?.account) } : {}),
    });
    return { nativeThreadId: this.sessionId };
  }

  turnStart(p: TurnStartParams): void {
    const mapper = this.ready();
    try {
      this.tracker.startTurn(p.turnId, p.uuid, p.text);
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.invalidRequest, errorText(e));
    }
    this.event({ type: "turn.updated", turnId: p.turnId, status: "running", nativeTurnId: p.uuid });
    this.event(mapper.userMessage(p.turnId, p.uuid, p.text));
    this.queue.push(composedUserMessage(p.text, p.uuid, this.sessionId));
  }

  steer(p: TurnSteerParams): RunnerSteerResult {
    const mapper = this.ready();
    const r = this.tracker.steer(p.turnId, p.uuid, p.text);
    if (r !== "steered") return r;
    this.event(mapper.userMessage(p.turnId, p.uuid, p.text));
    // next：等当前工具结束后送达；不用 now，它会杀掉正在跑的命令（m4-spec 5.8）。
    this.queue.push(steerUserMessage(p.text, p.uuid, this.sessionId));
    return "steered";
  }

  async interrupt(p: TurnInterruptParams): Promise<void> {
    this.ready();
    if (!this.tracker.requestInterrupt(p.turnId)) return;
    if (this.interruptTimer === null) {
      this.interruptTimer = this.timers.setTimeout(() => {
        this.log("error", `中断后 ${INTERRUPT_TIMEOUT_MS / 1000} 秒这一轮还没结束，结束 runner 进程`);
        this.deps.exit(1);
      }, INTERRUPT_TIMEOUT_MS);
    }
    await this.callInterrupt();
  }

  respond(p: { requestId: string; response: RunnerRequestResponse }): void {
    const lr = this.live.get(p.requestId);
    if (!lr) throw new RunnerError(RUNNER_ERRORS.requestNotLive, `请求 ${p.requestId} 已经不在等待回复`);
    let result: SdkPermissionResult;
    try {
      result = lr.answer(p.response);
    } catch (e) {
      if (e instanceof InvalidResponseError) throw new RunnerError(RUNNER_ERRORS.invalidResponse, e.message);
      throw e;
    }
    this.live.delete(p.requestId);
    if (result.behavior === "deny" && lr.toolUseId) this.mapper?.noteDenied(lr.toolUseId);
    this.event({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "resolved" } });
    lr.resolve(result);
  }

  compact(p: SessionCompactParams): void {
    const mapper = this.ready();
    const uuid = this.uuid();
    this.tracker.startCompact(uuid);
    this.event(mapper.startCompaction(this.tracker.turnIdForItems(), uuid));
    const text = p.instructions && p.instructions.trim() ? `/compact ${p.instructions.trim()}` : "/compact";
    // runner 自己推的 /compact 不带 client_composed，要 CLI 当命令执行（m5-spec 4.5）。
    this.queue.push(plainUserMessage(text, uuid, this.sessionId));
  }

  /** 关掉 query，等消息流结束。 */
  async close(): Promise<void> {
    this.closing = true;
    this.queue.close();
    try {
      this.query?.close();
    } catch {
      // 已经关了
    }
    if (this.pumpDone) await this.pumpDone;
  }

  // ---------- 内部 ----------

  private ready(): SdkMapper {
    if (!this.query || !this.mapper || this.closing) throw new RunnerError(RUNNER_ERRORS.notReady, "会话还没有打开，或者已经关闭");
    return this.mapper;
  }

  private event(e: RunnerAgentEvent): void {
    this.deps.sink.event(e);
  }

  private log(level: RunnerLog["level"], message: string, data?: unknown): void {
    this.deps.sink.log(data === undefined ? { level, message } : { level, message, data });
  }

  private emitMapped(out: MapOutput): void {
    for (const e of out.events) this.event(e);
    for (const d of out.outputs) this.deps.sink.output(d);
  }

  private async callInterrupt(): Promise<void> {
    const q = this.query;
    if (!q) return;
    try {
      const r = await q.interrupt();
      const still = r && Array.isArray(r.still_queued) ? r.still_queued : [];
      this.apply(this.tracker.interruptReceipt(still));
    } catch (e) {
      this.log("warn", `调用 interrupt 失败：${errorText(e)}`);
    }
  }

  private canUseTool: SdkCanUseTool = (toolName, input, opts) => {
    const p = this.params!;
    const ctx: PermissionContext = {
      agentId: p.agentId,
      generation: p.generation,
      preset: p.preset,
      cwd: p.cwd,
      denyRead: p.denyRead,
      tmpDir: p.tmpDir,
      stateDir: p.stateDir ?? null,
      ...(this.deps.realpath ? { realpath: this.deps.realpath } : {}),
    };
    let nativeId = opts.toolUseID ?? opts.requestId ?? `cu-${this.requestCount + 1}`;
    if (this.live.has(`req:claude:${p.agentId}:${p.generation}:${nativeId}`)) nativeId = `${nativeId}-${this.requestCount + 1}`;
    this.requestCount += 1;
    const d = decideToolUse(ctx, nativeId, toolName, input, opts);
    if (d.action === "allow") return Promise.resolve(d.result);
    if (d.action === "deny") {
      if (opts.toolUseID) this.mapper?.noteDenied(opts.toolUseID);
      this.log("info", `自动拒绝 ${toolName}`, { reason: d.result.behavior === "deny" ? d.result.message : null });
      return Promise.resolve(d.result);
    }
    return new Promise<SdkPermissionResult>((resolve) => {
      const id = d.request.id;
      const turnId = this.tracker.turnIdForItems();
      this.live.set(id, { request: d.request, turnId, toolUseId: opts.toolUseID ?? null, answer: d.answer, resolve });
      this.event({ type: "request.updated", turnId, request: d.request });
      // CLI 不再等了（轮次被中断等）：请求转为过期（D-142）。
      const onAbort = (): void => void this.expire(id);
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  /** 请求转为过期，给 SDK 一个拒绝。 */
  private expire(id: string): boolean {
    const lr = this.live.get(id);
    if (!lr) return false;
    this.live.delete(id);
    this.event({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "expired" } });
    lr.resolve({ behavior: "deny", message: "请求已过期" });
    return true;
  }

  private async pump(q: SdkQuery, ended: (e: unknown) => void): Promise<void> {
    let error: unknown = null;
    try {
      for await (const m of q) this.handle(m);
    } catch (e) {
      error = e;
    }
    for (const id of [...this.live.keys()]) this.expire(id);
    if (this.closing) {
      // 正常关闭：进程由调用方在回复 session.close 之后结束。
      ended(new Error("会话已关闭"));
      return;
    }
    const why = error === null ? "Claude 进程意外结束" : `Claude 进程出错：${errorText(error)}`;
    ended(new Error(why));
    this.log("error", why);
    this.deps.exit(1);
  }

  /** 一条 SDK 消息。处理出错只记日志，不让消息流断掉。 */
  handle(m: SdkMessage): void {
    const mapper = this.mapper;
    if (!mapper) return;
    try {
      if (m.type === "result") {
        const r = m as SdkResultMessage;
        const foreign = this.tracker.isForeign;
        const out = mapper.map(r, this.tracker.turnIdForItems());
        if (!foreign) this.emitMapped(out);
        const outcome = resultOutcome(r, mapper.lastError, { auth: this.params!.auth, rateLimitResetsAt: mapper.rateLimitResetsAt() });
        this.apply(this.tracker.onResult(r, outcome));
        return;
      }
      this.apply(this.tracker.observe(m));
      const out = mapper.map(m, this.tracker.turnIdForItems());
      if (!this.tracker.isForeign) this.emitMapped(out);
      if (!KNOWN_TYPES.has(m.type) && !this.unknownTypes.has(m.type)) {
        // 不认识的消息类型只记日志（m4-spec 5.10）。
        this.unknownTypes.add(m.type);
        this.log("debug", `不认识的 SDK 消息类型 ${m.type}`);
      }
    } catch (e) {
      this.log("warn", `处理 SDK 消息出错：${errorText(e)}`, { type: m.type });
    }
  }

  private apply(actions: TrackerAction[]): void {
    for (const a of actions) {
      switch (a.type) {
        case "interrupt":
          void this.callInterrupt();
          break;
        case "log":
          this.log(a.level, a.message, a.data);
          break;
        case "clear_interrupt_timer":
          if (this.interruptTimer !== null) this.timers.clearTimeout(this.interruptTimer);
          this.interruptTimer = null;
          break;
        case "terminal": {
          for (const [id, lr] of [...this.live]) if (lr.turnId === a.turnId) this.expire(id);
          if (a.dropped.length) {
            const list = a.dropped.map((t) => `- ${t.length > 200 ? `${t.slice(0, 200)}…` : t}`).join("\n");
            this.event(this.mapper!.notice(a.turnId, `${DROPPED_STEERS_NOTICE}：\n${list}`));
          }
          if (a.limit) this.event({ type: "limit.reached", resetsAt: a.limit.resetsAt, message: a.limit.message });
          this.event({ type: "turn.terminal", turnId: a.turnId, nativeTurnId: a.nativeTurnId, status: a.status, failure: a.failure });
          break;
        }
      }
    }
  }
}

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  "assistant",
  "user",
  "result",
  "system",
  "stream_event",
  "command_lifecycle",
  "rate_limit_event",
  "tool_progress",
  "tool_use_summary",
  "auth_status",
  "prompt_suggestion",
]);

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}
