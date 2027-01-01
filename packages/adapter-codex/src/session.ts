// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Codex 线程会话（m1-spec 4.2、4.4）：翻译通知、处理服务端请求、记下轮次编号的对应。
// 适配器只翻译协议，不做编排决定；控制方法返回时只表示请求已经送达，结果从事件流回来。
import type {
  AgentEvent,
  AgentPreset,
  AgentSession,
  DriverItem,
  DriverRequest,
  ManagedChild,
  OutputDelta,
  RequestResponse,
  SpendSource,
  SteerResult,
} from "@opendots/contracts";
import { ids, TurnPreflightError } from "@opendots/contracts";
import { checkSandbox, type SandboxExpectation } from "./config.ts";
import { JsonRpcConnection, RpcClosedError, RpcError, type InboundNotification, type InboundRequest } from "./jsonrpc.ts";
import { errorMessage, type AdapterLogger } from "./logger.ts";
import type { NotificationParams, RequestId, ThreadOpenResponse } from "./protocol.ts";
import { textInput } from "./protocol.ts";
import { classifyServerRequest, InvalidResponseError } from "./requests.ts";
import { errorText, steerErrorKind, translateItem, translateRateLimits, translateTokenUsage, turnOutcome } from "./translate.ts";

type EventListener = (event: AgentEvent, seq: number) => void;
type ExitInfo = { code: number | null; signal: string | null };

/** 回复的请求已经不在等待（轮次结束、进程退出、已经回复过）。 */
export class RequestNotLiveError extends Error {
  constructor(requestId: string) {
    super(`请求 ${requestId} 已经不在等待回复`);
    this.name = "RequestNotLiveError";
  }
}

export interface CodexSessionOptions {
  agentId: string;
  generation: number;
  child: ManagedChild;
  model: string | null;
  logger: AdapterLogger;
  executionKind?: "workspace" | "host";
  preset?: AgentPreset;
  nativeAutoReview?: boolean;
  /** 保留多少行 stderr，用在出错信息里。 */
  stderrTailLines?: number;
  /** usage.updated 带上每次采样的 token（sample），平台按轮次算花费（m5-spec 2.15）。默认不带。 */
  trackSpend?: boolean;
}

interface LiveRequest {
  jsonrpcId: RequestId;
  request: DriverRequest;
  nativeTurnId: string | null;
  format(response: RequestResponse): unknown;
}

function threadIdOf(params: unknown): string | null {
  if (typeof params !== "object" || params === null) return null;
  const t = (params as { threadId?: unknown }).threadId;
  return typeof t === "string" ? t : null;
}

export class CodexSession implements AgentSession {
  readonly agentId: string;
  readonly generation: number;
  readonly child: ManagedChild;
  readonly connection: JsonRpcConnection;
  /** 受管双模型分工必须在当前连接上核对登录后才能发送。 */
  verifyLogin?: () => Promise<void>;
  private readonly logger: AdapterLogger;
  private readonly trackSpend: boolean;
  private readonly nativeAutoReview: boolean;
  private readonly completedReviews = new Set<string>();
  private readonly completedApprovalRequests = new Set<string>();
  private readonly requestPolicy: Pick<CodexSessionOptions, "executionKind" | "preset">;
  private threadId: string | null = null;
  private model: string | null;

  private seq = 0;
  private readonly eventListeners: EventListener[] = [];
  private backlog: [AgentEvent, number][] = [];
  private readonly outputListeners: ((d: OutputDelta) => void)[] = [];
  private readonly exitListeners: ((info: ExitInfo) => void)[] = [];
  private exitInfo: ExitInfo | null = null;

  /** 原生轮次编号 ↔ OpenDots 的轮次编号。 */
  private readonly turnOfNative = new Map<string, string>();
  private readonly nativeOfTurn = new Map<string, string>();
  /** 已经发出 turn/start、还不知道原生编号的轮次。 */
  private awaitingTurn: string | null = null;
  private activeNativeTurn: string | null = null;
  private readonly completedNative = new Set<string>();
  private readonly startedEmitted = new Set<string>();
  private compactPending = false;

  private readonly live = new Map<string, LiveRequest>();
  private readonly itemFiles = new Map<string, { path: string; kind: string }[]>();
  private syntheticCount = 0;
  private lastLimitKey: string | null = null;
  private readonly stderrTail: string[] = [];
  private readonly stderrMax: number;
  private stderrPartial = "";

  constructor(opts: CodexSessionOptions) {
    this.agentId = opts.agentId;
    this.generation = opts.generation;
    this.child = opts.child;
    this.model = opts.model;
    this.logger = opts.logger;
    this.stderrMax = opts.stderrTailLines ?? 40;
    this.trackSpend = opts.trackSpend ?? false;
    this.nativeAutoReview = opts.nativeAutoReview === true;
    this.requestPolicy = { executionKind: opts.executionKind, preset: opts.preset };
    this.connection = new JsonRpcConnection(opts.child, {
      onNotification: (n) => this.guard("通知", () => this.onNotification(n)),
      onRequest: (r) => this.guard("服务端请求", () => this.onServerRequest(r)),
      // 畸形回包可能包含 account/read 的账号资料，日志只记录类别。
      onProtocolError: (message) => this.logger.warn(`codex app-server：${message}`, { agentId: this.agentId }),
    });
    opts.child.onStderr((chunk) => this.onStderr(chunk));
    void this.connection.closed.then((info) => this.onProcessExit(info));
  }

  get nativeThreadId(): string {
    if (this.threadId === null) throw new Error("线程还没有打开");
    return this.threadId;
  }

  get openedModel(): string | null {
    return this.threadId === null ? null : this.model;
  }

  /** 最近的 stderr，用在出错信息里。 */
  stderrText(): string {
    return [...this.stderrTail, this.stderrPartial].filter((l) => l !== "").join("\n");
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

  // ---------- 打开线程（由 driver 调用） ----------

  /** 记下 thread/start 或 thread/resume 的响应，核对沙箱，发 session.updated。在响应到达时同步调用。返回沙箱核对的结论。 */
  attachThread(resp: ThreadOpenResponse, expect: SandboxExpectation): boolean | null {
    this.threadId = resp.thread.id;
    this.model = resp.model;
    const check = checkSandbox(resp, expect);
    this.emit({
      type: "session.updated",
      status: "ready",
      nativeThreadId: resp.thread.id,
      model: resp.model,
      sandbox: check.reported,
      sandboxMatches: check.matches,
      message: check.message,
    });
    return check.matches;
  }

  /**
   * 花费来源（m5-spec 2.15）：驱动开完线程、读出登录方式后补进那条 session.updated。驱动在 openSession 返回之前调用，
   * 那时还没有监听器，事件都在 backlog 里，直接改那一条，事件的先后不变。
   */
  setCostSource(source: SpendSource): void {
    for (let i = this.backlog.length - 1; i >= 0; i--) {
      const [e, seq] = this.backlog[i]!;
      if (e.type === "session.updated" && e.status === "ready") {
        this.backlog[i] = [{ ...e, costSource: source }, seq];
        return;
      }
    }
    this.logger.warn("花费来源读出来时 session.updated 已经送出，这个会话不按它记账", { agentId: this.agentId, source });
  }

  // ---------- 控制方法 ----------

  async startTurn(input: { turnId: string; text: string; signal?: AbortSignal }): Promise<void> {
    const threadId = this.nativeThreadId;
    if (this.connection.isClosed) throw new RpcClosedError();
    // turn/start 碰上进行中的轮次会变成往里追加输入；新一轮一律由决策函数在轮次结束后发起。
    if (this.activeNativeTurn !== null) throw new Error("已有进行中的轮次，不能开新一轮");
    if (this.awaitingTurn !== null) throw new Error("上一次 turn/start 还没有响应");
    this.awaitingTurn = input.turnId;
    try {
      if (this.verifyLogin) {
        try { await this.verifyLogin(); }
        catch (error) {
          if (error instanceof TurnPreflightError) throw error;
          throw new TurnPreflightError(error instanceof Error ? error.message : "无法核对登录或批准，未发送检查。");
        }
      }
      if (input.signal?.aborted) throw new TurnPreflightError("原受管尝试已停止，未发送 turn/start");
      await this.connection.request(
        "turn/start",
        { threadId, input: textInput(input.text) },
        { onResult: (r) => this.bindTurn(input.turnId, r.turn.id) },
      );
    } finally {
      if (this.awaitingTurn === input.turnId) this.awaitingTurn = null;
    }
  }

  async steer(input: { turnId: string; text: string }): Promise<SteerResult> {
    const threadId = this.nativeThreadId;
    const expected = this.nativeOfTurn.get(input.turnId) ?? this.activeNativeTurn;
    if (expected === null || this.completedNative.has(expected)) return "no_active_turn";
    if (this.verifyLogin) await this.verifyLogin();
    try {
      await this.connection.request("turn/steer", { threadId, input: textInput(input.text), expectedTurnId: expected });
      return "steered";
    } catch (e) {
      if (e instanceof RpcError) {
        const kind = steerErrorKind(e.message, e.data);
        if (kind) return kind;
      }
      throw e;
    }
  }

  async interrupt(input: { turnId: string }): Promise<void> {
    const threadId = this.nativeThreadId;
    const native = this.nativeOfTurn.get(input.turnId) ?? this.activeNativeTurn;
    if (native === null || this.completedNative.has(native)) return;
    try {
      await this.connection.request("turn/interrupt", { threadId, turnId: native });
    } catch (e) {
      // 中断和轮次结束撞上了：已经结束就不算错。
      if (this.completedNative.has(native)) return;
      throw e;
    }
  }

  async respond(input: { requestId: string; response: RequestResponse }): Promise<void> {
    const lr = this.live.get(input.requestId);
    if (!lr) throw new RequestNotLiveError(input.requestId);
    const result = lr.format(input.response); // 格式不对时抛 InvalidResponseError，请求保持等待
    if (this.connection.isClosed) throw new RpcClosedError();
    this.live.delete(input.requestId);
    this.connection.respond(lr.jsonrpcId, result);
    this.emit({ type: "request.updated", turnId: this.turnIdOf(lr.nativeTurnId), request: { ...lr.request, status: "resolved" } });
  }

  async compact(): Promise<void> {
    const threadId = this.nativeThreadId;
    this.compactPending = true;
    try {
      await this.connection.request("thread/compact/start", { threadId });
    } catch (e) {
      this.compactPending = false;
      throw e;
    }
  }

  async close(): Promise<void> {
    if (this.threadId === null || this.connection.isClosed) return;
    try {
      await this.connection.request("thread/unsubscribe", { threadId: this.threadId });
    } catch (e) {
      if (e instanceof RpcClosedError) return;
      throw e;
    }
  }

  // ---------- 内部 ----------

  private guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.logger.warn(`处理 Codex ${what}时出错：${errorMessage(e)}`, { agentId: this.agentId });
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

  private bindTurn(turnId: string, native: string): void {
    if (this.turnOfNative.has(native)) return;
    this.turnOfNative.set(native, turnId);
    this.nativeOfTurn.set(turnId, native);
    if (this.awaitingTurn === turnId) this.awaitingTurn = null;
    if (!this.completedNative.has(native)) this.activeNativeTurn = native;
  }

  private turnIdOf(native: string | null): string | null {
    if (native === null) return null;
    return this.turnOfNative.get(native) ?? null;
  }

  /** 自动审核不能把冷恢复重放、未知轮次或迟到结果补记到当前任务。 */
  private liveReviewTurnId(native: string | null): string | null {
    if (native === null || native !== this.activeNativeTurn || this.completedNative.has(native)) return null;
    return this.turnIdOf(native);
  }

  private requestNativeTurn(req: InboundRequest): string | null {
    if (this.isForeign(req.params)) return null;
    const conversation = req.params && typeof req.params === "object" && "conversationId" in req.params ? req.params.conversationId : null;
    if (typeof conversation === "string" && this.threadId !== null && conversation !== this.threadId) return null;
    if (req.params && typeof req.params === "object" && "turnId" in req.params) {
      const native = (req.params as { turnId?: unknown }).turnId;
      return typeof native === "string" ? native : null;
    }
    // 只有旧版审批缺少 turnId；必须匹配本线程，现代请求缺字段不能借用当前轮次。
    return ["execCommandApproval", "applyPatchApproval"].includes(req.method) && conversation === this.threadId ? this.activeNativeTurn : null;
  }

  private emitItem(nativeTurnId: string | null, item: DriverItem): void {
    this.emit({ type: "item.updated", turnId: this.turnIdOf(nativeTurnId), item });
  }

  /** 平台自己记的条目（说明、错误），没有原生编号，按代次和计数编一个。 */
  private syntheticItem(nativeTurnId: string | null, type: "notice" | "error", text: string): void {
    const nativeId = `od-${type}-g${this.generation}-${++this.syntheticCount}`;
    this.emitItem(nativeTurnId, {
      id: ids.codexItem(this.agentId, nativeId),
      nativeId,
      type,
      status: type === "error" ? "failed" : "completed",
      text,
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
    });
  }

  private isForeign(params: unknown): boolean {
    const t = threadIdOf(params);
    return this.threadId !== null && t !== null && t !== this.threadId;
  }

  private onNotification(n: InboundNotification): void {
    if (this.isForeign(n.params)) {
      this.logger.debug?.("忽略别的线程的通知", { agentId: this.agentId, method: n.method });
      return;
    }
    switch (n.method) {
      case "turn/started":
        return this.onTurnStarted(n.params as NotificationParams<"turn/started">);
      case "turn/completed":
        return this.onTurnCompleted(n.params as NotificationParams<"turn/completed">);
      case "item/started":
      case "item/completed": {
        const p = n.params as NotificationParams<"item/started">;
        const item = translateItem(this.agentId, p.item, n.method === "item/started" ? "started" : "completed");
        if (!item) return;
        if (item.files) this.itemFiles.set(item.nativeId, item.files);
        return this.emitItem(p.turnId, item);
      }
      case "item/agentMessage/delta":
      case "item/plan/delta":
        return this.onDelta(n.params as NotificationParams<"item/agentMessage/delta">, "assistant_text");
      case "item/commandExecution/outputDelta":
        return this.onDelta(n.params as NotificationParams<"item/commandExecution/outputDelta">, "command_output");
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.onDelta(n.params as NotificationParams<"item/reasoning/textDelta">, "reasoning");
      case "thread/tokenUsage/updated": {
        const p = n.params as NotificationParams<"thread/tokenUsage/updated">;
        const ev = translateTokenUsage(p);
        const sample = this.trackSpend ? this.spendSample(p) : null;
        return this.emit(sample ? { ...ev, sample } : ev);
      }
      case "account/rateLimits/updated":
        return this.onRateLimits(n.params as NotificationParams<"account/rateLimits/updated">);
      case "error": {
        const p = n.params as NotificationParams<"error">;
        // 这一轮怎么结束以 turn/completed 为准；这里只记一条（4.4）。
        return this.syntheticItem(p.turnId, p.willRetry ? "notice" : "error", errorText(p.error));
      }
      case "serverRequest/resolved": {
        const p = n.params as NotificationParams<"serverRequest/resolved">;
        // 我们还没回复、Codex 已经不等了（比如轮次被中断）。
        return this.expireWhere((lr) => lr.jsonrpcId === p.requestId);
      }
      case "item/autoApprovalReview/completed":
        if (this.nativeAutoReview) this.onNativeReview(n.params as NotificationParams<"item/autoApprovalReview/completed">);
        return;
      case "autoApprovalReview/strictReviewRequired": {
        if (!this.nativeAutoReview) return;
        const p = n.params as NotificationParams<"autoApprovalReview/strictReviewRequired">;
        if (!this.liveReviewTurnId(p.turnId)) return;
        this.syntheticItem(p.turnId, "notice", "Codex 要求严格审核；当前会话不转人工审批，未获得原生批准的操作将被拒绝。");
        return;
      }
      case "guardianWarning": {
        if (!this.nativeAutoReview) return;
        const p = n.params as NotificationParams<"guardianWarning">;
        if (!this.liveReviewTurnId(this.activeNativeTurn)) return;
        this.syntheticItem(this.activeNativeTurn, "notice", p.message);
        return;
      }
      case "configWarning":
      case "warning":
        this.logger.warn(`Codex ${n.method}`, { agentId: this.agentId, params: n.params });
        return;
      default:
        return;
    }
  }

  private onNativeReview(p: NotificationParams<"item/autoApprovalReview/completed">): void {
    const turnId = this.liveReviewTurnId(p.turnId);
    if (turnId === null) return;
    if (this.completedReviews.has(p.reviewId)) return;
    this.completedReviews.add(p.reviewId);
    const decision = p.review.status === "approved" ? "allow_once" : "deny";
    const reason = (p.review.rationale?.trim() || `Codex 原生审核${decision === "allow_once" ? "已批准" : "未批准"}（${p.review.status}），未提供详细理由。`).slice(0, 2000);
    this.emit({
      type: "request.updated", turnId,
      request: {
        id: ids.codexRequest(this.agentId, this.generation, `auto-review:${p.reviewId}`),
        kind: "agent_approval", status: "resolved", nativeMethod: "item/autoApprovalReview/completed", nativeParams: p,
        title: "Codex 原生自动审核", body: JSON.stringify(p.action), hasFullText: true, isBlocking: false,
        options: [{ id: "accept", label: "批准一次" }, { id: "decline", label: "拒绝" }],
        itemNativeId: p.targetItemId, grantsNetwork: p.action.type === "networkAccess" || (p.action.type === "requestPermissions" && p.action.permissions.network?.enabled === true),
        nativeReview: { source: "native_codex", decision, reason },
      },
    });
  }

  /**
   * 一次采样的 token（m5-spec 2.15、3.8）：只取真实读数（last.inputTokens > 0；压缩后的估计只有 totalTokens），
   * 而且对得上 OpenDots 的轮次（恢复后的第一条是重放，压缩轮次不对应轮次，都不算）。Codex 的 inputTokens 含缓存命中，
   * 这里减掉，和代理记的口径一样。
   */
  private spendSample(p: NotificationParams<"thread/tokenUsage/updated">): NonNullable<Extract<AgentEvent, { type: "usage.updated" }>["sample"]> | null {
    const turnId = this.turnOfNative.get(p.turnId);
    const last = p.tokenUsage.last;
    if (turnId === undefined || !(last.inputTokens > 0)) return null;
    const cacheRead = Math.max(0, last.cachedInputTokens);
    return {
      turnId,
      inputTokens: Math.max(0, last.inputTokens - cacheRead),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: Math.max(0, last.cacheWriteInputTokens ?? 0),
      outputTokens: Math.max(0, last.outputTokens),
    };
  }

  private onDelta(p: { itemId: string; delta: string }, kind: OutputDelta["kind"]): void {
    if (p.delta === "") return;
    this.output({ itemId: ids.codexItem(this.agentId, p.itemId), kind, chunk: p.delta });
  }

  private onTurnStarted(p: NotificationParams<"turn/started">): void {
    const native = p.turn.id;
    if (!this.turnOfNative.has(native)) {
      if (this.awaitingTurn !== null) this.bindTurn(this.awaitingTurn, native);
      else if (this.compactPending) this.compactPending = false; // 压缩轮次，不对应 OpenDots 的轮次
      else this.logger.debug?.("不对应 OpenDots 轮次的 turn/started", { agentId: this.agentId, native });
    }
    if (!this.completedNative.has(native)) this.activeNativeTurn = native;
    const turnId = this.turnOfNative.get(native);
    if (turnId === undefined || this.startedEmitted.has(native)) return;
    this.startedEmitted.add(native);
    this.emit({ type: "turn.updated", turnId, status: "running", nativeTurnId: native });
  }

  private onTurnCompleted(p: NotificationParams<"turn/completed">): void {
    const native = p.turn.id;
    if (this.completedNative.has(native)) return;
    this.completedNative.add(native);
    if (this.activeNativeTurn === native) this.activeNativeTurn = null;
    // 轮次结束，这一轮的审批和提问都失效（D-155：有完整文字的提问由决策函数转为用新消息回答）。
    this.expireWhere((lr) => lr.nativeTurnId === native);
    const turnId = this.turnOfNative.get(native);
    if (turnId === undefined) return;
    const { status, failure } = turnOutcome(p.turn);
    this.emit({ type: "turn.terminal", turnId, nativeTurnId: native, status, failure });
  }

  private onRateLimits(p: NotificationParams<"account/rateLimits/updated">): void {
    const { account, limit } = translateRateLimits(p);
    this.emit(account);
    if (!limit) {
      this.lastLimitKey = null;
      return;
    }
    const key = `${p.rateLimits.rateLimitReachedType}|${limit.resetsAt}`;
    if (key === this.lastLimitKey) return;
    this.lastLimitKey = key;
    this.emit(limit);
  }

  private onServerRequest(req: InboundRequest): void {
    const reviewNativeTurn = this.requestNativeTurn(req);
    const reviewTurnId = this.liveReviewTurnId(reviewNativeTurn);
    const disp = classifyServerRequest(
      { agentId: this.agentId, generation: this.generation, ...this.requestPolicy, nativeAutoReview: this.nativeAutoReview, filesOfItem: (id) => this.itemFiles.get(id) ?? null },
      req,
    );
    if (disp.action === "reject") {
      if (disp.error) this.connection.respondError(req.id, disp.error.code, disp.error.message);
      else this.connection.respond(req.id, disp.result);
      if (disp.log) this.logger.warn(`Codex 发来不认识的服务端请求 ${req.method}`, { agentId: this.agentId, params: req.params });
      const approval = disp.approval === true || ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "execCommandApproval", "applyPatchApproval", "mcpServer/elicitation/request"].includes(req.method);
      if (this.nativeAutoReview && approval && disp.notice) {
        const recorded = this.recordNativeDenial(req, reviewNativeTurn, {
          id: ids.codexRequest(this.agentId, this.generation, req.id), kind: "agent_approval", status: "resolved",
          nativeMethod: req.method, nativeParams: req.params, title: disp.approval ? "Codex MCP 审批回落" : "平台权限边界检查", body: disp.notice,
          hasFullText: true, isBlocking: false, options: [{ id: "decline", label: "拒绝" }], itemNativeId: null, grantsNetwork: false,
        }, disp.notice);
        if (recorded) this.syntheticItem(reviewNativeTurn, "notice", disp.notice);
      } else if (disp.notice && (!this.nativeAutoReview || reviewTurnId !== null)) {
        this.syntheticItem(this.nativeAutoReview ? reviewNativeTurn : this.activeNativeTurn, "notice", disp.notice);
      }
      return;
    }
    const nativeTurnId = disp.nativeTurnId ?? this.activeNativeTurn;
    if (this.nativeAutoReview && disp.request.kind === "agent_approval") {
      const optionId = disp.request.options.find((o) => ["decline", "denied"].includes(o.id))?.id;
      const reason = "Codex 原生自动审核未给出批准结果，已拒绝该操作；未提供详细理由。";
      if (!optionId) {
        this.connection.respondError(req.id, -32603, reason);
        if (reviewTurnId !== null) this.syntheticItem(reviewNativeTurn, "notice", reason);
        return;
      }
      this.connection.respond(req.id, disp.format({ kind: "decision", optionId, reason }));
      this.recordNativeDenial(req, reviewNativeTurn, disp.request, reason);
      return;
    }
    this.live.set(disp.request.id, { jsonrpcId: req.id, request: disp.request, nativeTurnId, format: disp.format });
    this.emit({ type: "request.updated", turnId: this.turnIdOf(nativeTurnId), request: disp.request });
  }

  private recordNativeDenial(req: InboundRequest, nativeTurnId: string | null, request: DriverRequest, reason: string): boolean {
    const turnId = this.liveReviewTurnId(nativeTurnId);
    if (turnId === null) return false;
    const key = JSON.stringify([nativeTurnId, req.id]);
    if (this.completedApprovalRequests.has(key)) return false;
    this.completedApprovalRequests.add(key);
    this.emit({ type: "request.updated", turnId, request: { ...request, status: "resolved", nativeReview: { source: "platform", decision: "deny", reason: reason.trim().slice(0, 2000) } } });
    return true;
  }

  /** 丢掉等待对象，发 expired（提问保留 hasFullText，由决策函数决定是否改用新消息回答）。 */
  private expireWhere(pred: (lr: LiveRequest) => boolean): void {
    for (const [id, lr] of Array.from(this.live)) {
      if (!pred(lr)) continue;
      this.live.delete(id);
      this.emit({ type: "request.updated", turnId: this.turnIdOf(lr.nativeTurnId), request: { ...lr.request, status: "expired" } });
    }
  }

  private onStderr(chunk: string): void {
    const parts = (this.stderrPartial + chunk).split("\n");
    this.stderrPartial = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim() === "") continue;
      this.stderrTail.push(line);
      if (this.stderrTail.length > this.stderrMax) this.stderrTail.shift();
      this.logger.debug?.("codex stderr", { agentId: this.agentId, line });
    }
  }

  private onProcessExit(info: ExitInfo): void {
    this.expireWhere(() => true);
    this.emit({
      type: "session.updated",
      status: "exited",
      nativeThreadId: this.threadId,
      model: this.model,
      sandbox: null,
      sandboxMatches: null,
      message: `codex app-server 已退出（code=${String(info.code)}，signal=${String(info.signal)}）`,
    });
    this.exitInfo = info;
    const ls = this.exitListeners.splice(0);
    for (const l of ls) {
      try {
        l(info);
      } catch (err) {
        this.logger.warn(`退出监听器出错：${errorMessage(err)}`, { agentId: this.agentId });
      }
    }
  }
}

export { InvalidResponseError };
