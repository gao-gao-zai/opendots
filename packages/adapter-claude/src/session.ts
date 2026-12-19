// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Claude 会话（m4-spec 5.4）：把 AgentSession 的方法转成 runner 的请求，把 runner 的通知转成统一事件。
// SDK 消息的映射在 runner 里做，这里只转发、编序号、记下挂着的请求（进程退出时转为过期，D-155）。
import { randomUUID } from "node:crypto";
import type { AgentEvent, AgentSession, SpendSource, DriverRequest, ManagedChild, OutputDelta, RequestResponse, SteerResult } from "@opendots/contracts";
import { classifyClaudeAccount, RUNNER_ERRORS, type RunnerAccountInfo, type RunnerLog } from "@opendots/claude-runner/protocol";
import { RunnerClosedError, RunnerRpc, RunnerRpcError } from "./rpc.ts";
import { errorMessage, type AdapterLogger } from "./versions.ts";

type EventListener = (event: AgentEvent, seq: number) => void;
type ExitInfo = { code: number | null; signal: string | null };

/** 回复的请求已经不在等待（轮次结束、进程退出、已经回复过）。 */
export class RequestNotLiveError extends Error {
  constructor(requestId: string) {
    super(`请求 ${requestId} 已经不在等待回复`);
    this.name = "RequestNotLiveError";
  }
}

/** 回复格式不对（审批要选项、选项不存在），请求保持等待。 */
export class InvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidResponseError";
  }
}

export interface ClaudeSessionOptions {
  agentId: string;
  generation: number;
  child: ManagedChild;
  model: string | null;
  logger: AdapterLogger;
  /** 推入消息的 uuid（也是 nativeTurnId）；测试可以换成固定的。 */
  uuid?: () => string;
  /** 保留多少行 stderr，用在出错信息里。 */
  stderrTailLines?: number;
  /** 服务器上的会话（m7-spec 8.2）：按 runner 在 session.updated 里带的账号信息定花费来源。 */
  remote?: boolean;
  /** stderr 的每一行存下、记日志之前先过一遍（服务器上的会话：去掉地址里的 `user:pass@`，m7-spec 8.2）。 */
  redactStderr?: (line: string) => string;
}

/** 服务器上的 Claude 的花费来源（m7-spec 8.2）：订阅不计费、API 密钥按 SDK 报的美元、读不出来未知。 */
export function remoteClaudeCostSource(account: Parameters<typeof classifyClaudeAccount>[0]): SpendSource {
  const kind = classifyClaudeAccount(account);
  return kind === "subscription" ? "unmetered" : kind === "api_key" ? "agent_reported" : "unknown_auth";
}

export class ClaudeSession implements AgentSession {
  readonly agentId: string;
  readonly generation: number;
  readonly child: ManagedChild;
  readonly rpc: RunnerRpc;
  private readonly logger: AdapterLogger;
  private readonly uuid: () => string;
  private threadId: string | null = null;
  private readonly model: string | null;
  private readonly remote: boolean;
  private readonly redactStderr: (line: string) => string;

  private seq = 0;
  private readonly eventListeners: EventListener[] = [];
  private backlog: [AgentEvent, number][] = [];
  private readonly outputListeners: ((d: OutputDelta) => void)[] = [];
  private readonly exitListeners: ((info: ExitInfo) => void)[] = [];
  private exitInfo: ExitInfo | null = null;
  /** runner 报上来、还在等回复的请求。 */
  private readonly live = new Map<string, { request: DriverRequest; turnId: string | null }>();
  private readonly stderrTail: string[] = [];
  private readonly stderrMax: number;
  private stderrPartial = "";

  constructor(opts: ClaudeSessionOptions) {
    this.agentId = opts.agentId;
    this.generation = opts.generation;
    this.child = opts.child;
    this.model = opts.model;
    this.remote = opts.remote ?? false;
    this.redactStderr = opts.redactStderr ?? ((l) => l);
    this.logger = opts.logger;
    this.uuid = opts.uuid ?? randomUUID;
    this.stderrMax = opts.stderrTailLines ?? 40;
    this.rpc = new RunnerRpc(opts.child, {
      onNotification: (method, params) => {
        try {
          if (method === "event") this.onRunnerEvent(params as AgentEvent);
          else if (method === "output") this.output(params as OutputDelta);
          else this.onRunnerLog(params as RunnerLog);
        } catch (e) {
          this.logger.warn(`处理 claude-runner 通知时出错：${errorMessage(e)}`, { agentId: this.agentId, method });
        }
      },
      onProtocolError: (message, detail) => this.logger.warn(`claude-runner：${message}`, { agentId: this.agentId, detail }),
    });
    opts.child.onStderr((chunk) => this.onStderr(chunk));
    void this.rpc.closed.then((info) => this.onProcessExit(info));
  }

  get nativeThreadId(): string {
    if (this.threadId === null) throw new Error("会话还没有打开");
    return this.threadId;
  }

  /** session.open 的结果到了（由 driver 调用）。 */
  attach(nativeThreadId: string): void {
    this.threadId = nativeThreadId;
  }

  /** 最近的 stderr，用在出错信息里。 */
  stderrText(): string {
    return [...this.stderrTail, this.redactStderr(this.stderrPartial)].filter((l) => l !== "").join("\n");
  }

  // ---------- 监听 ----------

  /** 第一个监听器会先收到注册之前攒下的事件（比如 session.updated）。 */
  onEvent(listener: EventListener): void {
    this.eventListeners.push(listener);
    if (this.backlog.length) {
      const b = this.backlog;
      this.backlog = [];
      for (const [e, s] of b) this.callListener(listener, e, s);
    }
  }

  onOutput(listener: (delta: OutputDelta) => void): void {
    this.outputListeners.push(listener);
  }

  onExit(listener: (info: ExitInfo) => void): void {
    if (this.exitInfo) {
      listener(this.exitInfo);
      return;
    }
    this.exitListeners.push(listener);
  }

  // ---------- 控制方法 ----------

  async startTurn(input: { turnId: string; text: string }): Promise<void> {
    this.requireOpen();
    await this.call(() => this.rpc.request("turn.start", { turnId: input.turnId, text: input.text, uuid: this.uuid() }));
  }

  async steer(input: { turnId: string; text: string }): Promise<SteerResult> {
    this.requireOpen();
    return this.call(() => this.rpc.request("turn.steer", { turnId: input.turnId, text: input.text, uuid: this.uuid() }));
  }

  async interrupt(input: { turnId: string }): Promise<void> {
    this.requireOpen();
    await this.call(() => this.rpc.request("turn.interrupt", { turnId: input.turnId }));
  }

  async respond(input: { requestId: string; response: RequestResponse }): Promise<void> {
    if (!this.live.has(input.requestId)) throw new RequestNotLiveError(input.requestId);
    try {
      await this.rpc.request("request.respond", { requestId: input.requestId, response: input.response });
    } catch (e) {
      if (e instanceof RunnerRpcError && e.code === RUNNER_ERRORS.requestNotLive) throw new RequestNotLiveError(input.requestId);
      if (e instanceof RunnerRpcError && e.code === RUNNER_ERRORS.invalidResponse) throw new InvalidResponseError(e.message);
      throw e;
    }
  }

  /** 推一条 `/compact <要求>`（m4-spec 5.8）。 */
  async compact(input?: { instructions?: string | null }): Promise<void> {
    this.requireOpen();
    await this.call(() => this.rpc.request("session.compact", { instructions: input?.instructions ?? null }));
  }

  /** 关掉 query；进程由进程管理器结束（m1-spec 4.5）。 */
  async close(): Promise<void> {
    if (this.threadId === null || this.rpc.isClosed) return;
    try {
      await this.rpc.request("session.close", {});
    } catch (e) {
      if (e instanceof RunnerClosedError) return;
      throw e;
    }
  }

  // ---------- 内部 ----------

  private requireOpen(): void {
    if (this.threadId === null) throw new Error("会话还没有打开");
  }

  /** runner 回的错误换成带原因的 Error。 */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof RunnerRpcError) throw new Error(e.message);
      throw e;
    }
  }

  private callListener(l: EventListener, e: AgentEvent, seq: number): void {
    try {
      l(e, seq);
    } catch (err) {
      this.logger.warn(`事件监听器出错：${errorMessage(err)}`, { agentId: this.agentId, type: e.type });
    }
  }

  private emit(event: AgentEvent): void {
    const seq = ++this.seq;
    if (this.eventListeners.length === 0) {
      this.backlog.push([event, seq]);
      return;
    }
    for (const l of this.eventListeners) this.callListener(l, event, seq);
  }

  private output(delta: OutputDelta): void {
    for (const l of this.outputListeners) {
      try {
        l(delta);
      } catch (err) {
        this.logger.warn(`输出监听器出错：${errorMessage(err)}`, { agentId: this.agentId });
      }
    }
  }

  private onRunnerEvent(e: AgentEvent): void {
    if (e.type === "session.updated") {
      // 账号信息只用来定花费来源，不往外传（统一事件里没有这一项）
      const { account, ...rest } = e as AgentEvent & { type: "session.updated"; account?: RunnerAccountInfo | null };
      e = this.remote && rest.status === "ready" ? { ...rest, costSource: remoteClaudeCostSource(account) } : rest;
    }
    if (e.type === "request.updated") {
      if (e.request.status === "pending") this.live.set(e.request.id, { request: e.request, turnId: e.turnId });
      else this.live.delete(e.request.id);
    }
    this.emit(e);
  }

  private onRunnerLog(l: RunnerLog): void {
    const meta: Record<string, unknown> = { agentId: this.agentId };
    if (l.data !== undefined) meta.data = l.data;
    const msg = `claude-runner：${l.message}`;
    if (l.level === "error") (this.logger.error ?? this.logger.warn).call(this.logger, msg, meta);
    else if (l.level === "warn") this.logger.warn(msg, meta);
    else this.logger.debug?.(msg, meta);
  }

  private onStderr(chunk: string): void {
    const parts = (this.stderrPartial + chunk).split("\n");
    this.stderrPartial = parts.pop() ?? "";
    for (const raw of parts) {
      if (raw.trim() === "") continue;
      const line = this.redactStderr(raw);
      this.stderrTail.push(line);
      if (this.stderrTail.length > this.stderrMax) this.stderrTail.shift();
      this.logger.debug?.("claude stderr", { agentId: this.agentId, line });
    }
  }

  private onProcessExit(info: ExitInfo): void {
    // 挂着的审批、提问随进程一起失效（m4-spec 5.9 pendingRequestsSurviveRestart: false，D-155）。
    for (const [id, lr] of Array.from(this.live)) {
      this.live.delete(id);
      this.emit({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "expired" } });
    }
    this.emit({
      type: "session.updated",
      status: "exited",
      nativeThreadId: this.threadId,
      model: this.model,
      sandbox: null,
      sandboxMatches: null,
      message: `claude-runner 已退出（code=${String(info.code)}，signal=${String(info.signal)}）`,
    });
    this.exitInfo = info;
    for (const l of this.exitListeners.splice(0)) {
      try {
        l(info);
      } catch (err) {
        this.logger.warn(`退出监听器出错：${errorMessage(err)}`, { agentId: this.agentId });
      }
    }
  }
}
