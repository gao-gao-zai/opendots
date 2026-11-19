// SPDX-License-Identifier: MIT
// Dot 模式的会话（m5-spec 4.2～4.11）：工具锁定和 init 核对、client_composed、只插你的话、不发请求的追加、
// 压缩和 SessionStart 钩子补回、按采样分的用量、花费差值。SDK 由调用方注入，这里不 import 它。
// 钩子回调和核对只处理 JSON；OpenDots 的提示词原文（系统提示词、PreCompact 的要求、核对消息）都由核心传进来（m5-spec 4.1）。
import { randomUUID } from "node:crypto";
import { DotMapper } from "./dot-map.ts";
import { resultOutcome } from "./map.ts";
import { buildDotQueryOptions, checkDotInit, type InitCheckFailure } from "./options.ts";
import {
  DOT_MCP_SERVER,
  RESEED_FALLBACK_TEXT,
  RUNNER_ERRORS,
  type DotSessionOpenParams,
  type HookRespondParams,
  type RunnerContextUsage,
  type RunnerDotEvent,
  type RunnerLog,
  type RunnerSteerResult,
  type RunnerTurnFailureKind,
  type SessionAppendParams,
  type SessionCompactParams,
  type SessionOpenResult,
  type TurnInterruptParams,
  type TurnStartParams,
  type TurnSteerParams,
} from "./protocol.ts";
import type { SdkHookCallback, SdkHookCallbackMatcher, SdkMessage, SdkModule, SdkQuery, SdkResultMessage, SdkUserMessageIn } from "./sdk-types.ts";
import { errorText, MessageQueue, RunnerError, type Timers } from "./session.ts";
import { INTERRUPT_TIMEOUT_MS, TurnTracker, uuidsOf, type TrackerAction } from "./turns.ts";

/** 自动压缩后问核心补什么，最多等这么久（m5-spec 4.2）。 */
export const HOOK_WAIT_MS = 10_000;
/** 钩子在 CLI 那边的超时（秒）：比 runner 等核心的时间长，免得 CLI 先放弃。 */
export const HOOK_CLI_TIMEOUT_SEC = 30;
/** 开会话核对：推了核对消息以后等 init、等它的 result 的上限。 */
export const OPEN_CHECK_TIMEOUT_MS = 60_000;
/** session.append 等它的 result 的上限（不发请求，正常一下就回）。 */
export const APPEND_TIMEOUT_MS = 30_000;
const STDERR_TAIL_CHARS = 4096;
/** CLI 恢复不存在的会话时的报错（M4 见过：`No conversation found with session ID: <编号>`）。 */
const NOT_FOUND_RE = /No conversation found/i;

export interface DotSessionSink {
  event(e: RunnerDotEvent): void;
  log(l: RunnerLog): void;
}

export interface DotSessionDeps {
  sdk: SdkModule;
  executablePath: string | null;
  sink: DotSessionSink;
  /** 结束 runner 进程（中断超时、CLI 意外退出、会话中途核对不过）。正常关闭不调它。 */
  exit(code: number): void;
  timers?: Timers;
  uuid?: () => string;
  stderr?: (data: string) => void;
}

interface Waiter<T> {
  resolve(v: T): void;
  reject(e: unknown): void;
}

interface Compaction {
  trigger: "manual" | "auto";
  /** 手动：session.compact 开的那一轮（runner 自己编的轮次编号）。 */
  turnId: string | null;
  /** 手动：session.compact 带来的补回内容；null 时问核心。 */
  reseed: string | null;
  /** system/status 上的 compact_result（V22：完成信号在这里，不在 result 上）。 */
  result: "success" | "failed" | null;
  error: string | null;
  boundary: boolean;
  preTokens: number | null;
  postTokens: number | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function deferred<T>(): { promise: Promise<T> } & Waiter<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export class DotRunnerSession {
  private readonly deps: DotSessionDeps;
  private readonly timers: Timers;
  private readonly uuid: () => string;
  private params: DotSessionOpenParams | null = null;
  private allowed: ReadonlySet<string> = new Set();
  private query: SdkQuery | null = null;
  private readonly queue = new MessageQueue();
  private readonly mapper = new DotMapper();
  private readonly tracker = new TurnTracker();
  private sessionId = "";
  private opening = false;
  private closing = false;
  private pumpDone: Promise<void> | null = null;
  private ended = deferred<never>();
  private initWaiter: Waiter<SdkMessage> | null = null;
  private readonly silentWaiters = new Map<string, Waiter<SdkResultMessage>>();
  private readonly hooks = new Map<string, { finish(text: string): void }>();
  /** turn.start、turn.steer 推进去、还没确认送达的 uuid。 */
  private readonly deliverable = new Set<string>();
  private compaction: Compaction | null = null;
  private interruptTimer: unknown = null;
  /** 上一轮结束（或开会话核对）时的 total_cost_usd，下一轮的花费是和它的差。 */
  private costBase: number | null = null;
  private checkFailed = false;
  private stderrTail = "";

  constructor(deps: DotSessionDeps) {
    this.deps = deps;
    this.timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    this.uuid = deps.uuid ?? randomUUID;
  }

  /** 开会话核对通过、还没关。 */
  get isOpen(): boolean {
    return this.query !== null && !this.opening && !this.closing;
  }

  /**
   * 开会话或恢复（m5-spec 4.3、4.4、4.10）。CLI 只有推了消息才发 system/init，所以推一条不发请求的核对消息
   * （`shouldQuery: false`，原文是 `dot.checkText`）拿 init：核对不过就关掉 query、报错（runner 回完就退出），不调模型。
   * 恢复的会话找不到时报 sessionNotFound，runner 不退出。
   */
  async open(p: DotSessionOpenParams): Promise<SessionOpenResult> {
    if (this.params) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经打开过会话");
    this.params = p;
    this.allowed = new Set(p.dot.allowedTools);
    this.sessionId = p.resume?.nativeThreadId ?? p.sessionId ?? this.uuid();
    const options = buildDotQueryOptions(p, { executablePath: this.deps.executablePath, hooks: this.hookOptions(), stderr: (d) => this.onStderr(d) });
    if (!p.resume && !p.sessionId) options.sessionId = this.sessionId;
    let q: SdkQuery;
    try {
      q = this.deps.sdk.query({ prompt: this.queue, options });
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.openFailed, `启动 Claude 失败：${errorText(e)}`);
    }
    this.query = q;
    this.opening = true;
    this.pumpDone = this.pump(q);
    try {
      // 等 CLI 起来（MCP 连上，alwaysLoad 会等它）。
      await Promise.race([q.initializationResult(), this.ended.promise]);
      const probe = this.uuid();
      const init = deferred<SdkMessage>();
      const done = this.waitSilent(probe);
      this.initWaiter = init;
      this.tracker.addSilent(probe);
      this.queue.push(this.composed(p.dot.checkText, probe, false));
      const initMsg = await this.within(Promise.race([init.promise, this.ended.promise]), OPEN_CHECK_TIMEOUT_MS, "推了核对消息以后没等到 system/init");
      const fail = checkDotInit(initMsg, this.allowed, DOT_MCP_SERVER);
      if (fail) throw this.lockError(fail);
      const r = await this.within(Promise.race([done, this.ended.promise]), OPEN_CHECK_TIMEOUT_MS, "核对消息没有处理完");
      this.costBase = numOrNull(r.total_cost_usd);
      this.opening = false;
      const tools = Array.isArray(initMsg.tools) ? initMsg.tools.filter((t): t is string => typeof t === "string") : [];
      return { nativeThreadId: this.sessionId, tools };
    } catch (e) {
      await this.abortOpen();
      if (e instanceof RunnerError) throw e;
      const text = errorText(e);
      const tail = this.stderrTail.trim();
      if (p.resume && (NOT_FOUND_RE.test(text) || NOT_FOUND_RE.test(tail))) {
        throw new RunnerError(RUNNER_ERRORS.sessionNotFound, `找不到要恢复的 Claude 会话 ${this.sessionId}（会话记录不在或读不出来）：${text}`);
      }
      throw new RunnerError(RUNNER_ERRORS.openFailed, `Claude CLI 没有起来：${text}${tail ? `\n${tail.slice(-1000)}` : ""}`);
    }
  }

  /** 新的一轮（m5-spec 4.6）。已经有一轮在跑、正在压缩时报 turnActive。 */
  turnStart(p: TurnStartParams): void {
    this.ready();
    if (this.compaction) throw new RunnerError(RUNNER_ERRORS.turnActive, "正在压缩上下文，压缩完再开新一轮");
    try {
      this.tracker.startTurn(p.turnId, p.uuid, p.text);
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.turnActive, errorText(e));
    }
    this.deliverable.add(p.uuid);
    this.event({ type: "turn.started", turnId: p.turnId, uuid: p.uuid });
    this.queue.push(this.composed(p.text, p.uuid));
  }

  /**
   * 插话（m5-spec 4.6）：优先级 next，等当前工具结束后送达；不用会打断的 now。只插来源为"你"的消息由核心把关。
   * 压缩进行中回 not_steerable，核心等这一轮结束再作为新的一轮送。
   */
  steer(p: TurnSteerParams): RunnerSteerResult {
    this.ready();
    if (this.compaction) return this.tracker.activeTurnId === p.turnId ? "not_steerable" : "no_active_turn";
    const r = this.tracker.steer(p.turnId, p.uuid, p.text);
    if (r !== "steered") return r;
    this.deliverable.add(p.uuid);
    this.queue.push({ ...this.composed(p.text, p.uuid), priority: "next" });
    return "steered";
  }

  /** 只写进记录、不开新的一轮（m5-spec 4.2、V21）：等它那条 num_turns 为 0 的 result 才回。有一轮在跑时报 turnActive。 */
  async append(p: SessionAppendParams): Promise<void> {
    this.ready();
    if (this.tracker.activeTurnId !== null || this.compaction) throw new RunnerError(RUNNER_ERRORS.turnActive, "有一轮在跑或者正在压缩，这一轮结束后再追加");
    const done = this.waitSilent(p.uuid);
    this.tracker.addSilent(p.uuid);
    this.queue.push(this.composed(p.text, p.uuid, false));
    await this.within(Promise.race([done, this.ended.promise]), APPEND_TIMEOUT_MS, "追加的消息没有处理完");
  }

  /**
   * 主动压缩（m5-spec 4.8）：推 `/compact <要求>`（不带 client_composed）。这也算一轮：发 turn.started，
   * 完成时先发 compaction，再发 turn.ended。有一轮在跑时报 turnActive。
   */
  compact(p: SessionCompactParams): void {
    this.ready();
    if (this.tracker.activeTurnId !== null || this.compaction) throw new RunnerError(RUNNER_ERRORS.turnActive, "有一轮在跑或者正在压缩");
    const uuid = this.uuid();
    const turnId = `compact-${uuid}`;
    const instructions = p.instructions && p.instructions.trim() ? p.instructions.trim() : null;
    const text = instructions ? `/compact ${instructions}` : "/compact";
    this.tracker.startTurn(turnId, uuid, text);
    this.compaction = { trigger: "manual", turnId, reseed: typeof p.reseed === "string" ? p.reseed : null, result: null, error: null, boundary: false, preTokens: null, postTokens: null };
    this.event({ type: "turn.started", turnId, uuid });
    this.queue.push(this.plain(text, uuid));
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

  /** 核心回答 SessionStart 钩子（hook.requested）。已经超时用了兜底文字的，报 requestNotLive。 */
  hookRespond(p: HookRespondParams): void {
    const h = this.hooks.get(p.hookRequestId);
    if (!h) throw new RunnerError(RUNNER_ERRORS.requestNotLive, `钩子请求 ${p.hookRequestId} 已经不在等待（超时后已经回了兜底的一句）`);
    h.finish(p.text);
  }

  /** getContextUsage({detail: "summary"})，不发请求（V23）。顺手记下自动压缩阈值，之后的用量事件带上。 */
  async contextUsage(): Promise<RunnerContextUsage> {
    this.ready();
    const q = this.query!;
    if (typeof q.getContextUsage !== "function") throw new RunnerError(RUNNER_ERRORS.internal, "这个版本的 SDK 没有 getContextUsage");
    let u: unknown;
    try {
      u = await q.getContextUsage({ detail: "summary" });
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.internal, `查上下文用量失败：${errorText(e)}`);
    }
    if (!isRecord(u) || numOrNull(u.maxTokens) === null) throw new RunnerError(RUNNER_ERRORS.internal, "getContextUsage 返回的格式不对");
    const maxTokens = u.maxTokens as number;
    const threshold = numOrNull(u.autoCompactThreshold);
    this.mapper.autoCompactThreshold = threshold;
    if (this.mapper.window === null && maxTokens > 0) this.mapper.window = maxTokens;
    return {
      maxTokens,
      rawMaxTokens: numOrNull(u.rawMaxTokens) ?? maxTokens,
      autoCompactThreshold: threshold,
      isAutoCompactEnabled: u.isAutoCompactEnabled === true,
      totalTokens: numOrNull(u.totalTokens),
    };
  }

  /** 关掉 query，等消息流结束。等着的钩子回兜底文字。 */
  async close(): Promise<void> {
    this.closing = true;
    this.finishHooks();
    this.queue.close();
    try {
      this.query?.close();
    } catch {
      // 已经关了
    }
    if (this.pumpDone) await this.pumpDone;
  }

  // ---------- 内部 ----------

  private ready(): void {
    if (!this.query || this.opening || this.closing) throw new RunnerError(RUNNER_ERRORS.notReady, "会话还没有打开，或者已经关闭");
  }

  private plain(text: string, uuid: string): SdkUserMessageIn {
    return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid, session_id: this.sessionId };
  }

  /** 核心给的文字：带 client_composed（m5-spec 4.5）。`query` 为 false 时只写进记录、不发请求。 */
  private composed(text: string, uuid: string, query = true): SdkUserMessageIn {
    const m: SdkUserMessageIn = { ...this.plain(text, uuid), client_composed: true };
    if (!query) m.shouldQuery = false;
    return m;
  }

  private event(e: RunnerDotEvent): void {
    this.deps.sink.event(e);
  }

  private log(level: RunnerLog["level"], message: string, data?: unknown): void {
    this.deps.sink.log(data === undefined ? { level, message } : { level, message, data });
  }

  private onStderr(d: string): void {
    this.stderrTail = (this.stderrTail + d).slice(-STDERR_TAIL_CHARS);
    this.deps.stderr?.(d);
  }

  private within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = this.timers.setTimeout(() => reject(new Error(`${what}（等了 ${ms / 1000} 秒）`)), ms);
      p.then(
        (v) => {
          this.timers.clearTimeout(t);
          resolve(v);
        },
        (e: unknown) => {
          this.timers.clearTimeout(t);
          reject(e);
        },
      );
    });
  }

  private waitSilent(uuid: string): Promise<SdkResultMessage> {
    const d = deferred<SdkResultMessage>();
    this.silentWaiters.set(uuid, d);
    return d.promise;
  }

  private lockError(f: InitCheckFailure): RunnerError {
    const code = f.code === "mcp_not_connected" ? RUNNER_ERRORS.mcpNotConnected : RUNNER_ERRORS.dotToolsNotLocked;
    this.log("error", `Dot 的工具锁定核对不过：${f.message}`, { code: f.code, tools: f.tools });
    return new RunnerError(code, `${f.code}：${f.message}`, { data: { code: f.code, tools: f.tools }, exitAfter: true });
  }

  /** 开会话失败：关掉 query，等消息流结束（这时消息流结束不算意外退出）。 */
  private async abortOpen(): Promise<void> {
    this.closing = true;
    this.initWaiter = null;
    this.finishHooks();
    this.queue.close();
    try {
      this.query?.close();
    } catch {
      // 已经关了
    }
    if (this.pumpDone) await Promise.race([this.pumpDone, new Promise<void>((r) => this.timers.setTimeout(r, 5000))]);
  }

  private async pump(q: SdkQuery): Promise<void> {
    let error: unknown = null;
    try {
      for await (const m of q) this.handle(m);
    } catch (e) {
      error = e;
    }
    this.finishHooks();
    const why = error === null ? "Claude 进程意外结束" : `Claude 进程出错：${errorText(error)}`;
    const err = new Error(why);
    this.ended.reject(err);
    for (const w of this.silentWaiters.values()) w.reject(err);
    this.silentWaiters.clear();
    // 正常关闭、开会话失败：由调用方收尾。
    if (this.closing || this.opening || this.checkFailed) return;
    this.log("error", why);
    this.deps.exit(1);
  }

  /** 一条 SDK 消息。处理出错只记日志，不让消息流断掉。 */
  handle(m: SdkMessage): void {
    if (this.checkFailed) return;
    try {
      if (m.type === "result") {
        this.onResult(m as SdkResultMessage);
        return;
      }
      this.apply(this.tracker.observe(m));
      this.noteDelivered(m);
      if (m.type === "system") this.onSystem(m);
      if (this.checkFailed) return;
      const evs = this.mapper.map(m, this.tracker.turnIdForItems());
      if (!this.tracker.isForeign) for (const e of evs) this.event(e);
    } catch (e) {
      this.log("warn", `处理 SDK 消息出错：${errorText(e)}`, { type: m.type });
    }
  }

  private onResult(r: SdkResultMessage): void {
    const foreign = this.tracker.isForeign;
    const evs = this.mapper.map(r, this.tracker.turnIdForItems());
    this.noteDelivered(r);
    const outcome = resultOutcome(r, this.mapper.lastError, { auth: this.params!.auth, rateLimitResetsAt: this.mapper.rateLimitResetsAt() });
    const actions = this.tracker.onResult(r, outcome);
    // 不发请求的消息的 result 整个吞掉（V21）；CLI 自己开的轮次不映射。
    if (!foreign && !actions.some((a) => a.type === "silent_done")) for (const e of evs) this.event(e);
    const c = this.compaction;
    if (c && c.trigger === "auto") {
      // 一段 CLI 轮次结束了，自动压缩还没收尾（没有边界）：按 compact_result 收尾，免得一直算"压缩进行中"。
      this.compaction = null;
      const ok = c.result === "success";
      this.event({ type: "compaction", trigger: "auto", ok, preTokens: c.preTokens, postTokensEstimate: c.postTokens, message: ok ? null : "压缩上下文失败：没有看到压缩完成" });
    }
    this.apply(actions);
  }

  /** 送达（m5-spec 2.8）：command_lifecycle 到 started，或者出现在 user_message_uuids 里。 */
  private noteDelivered(m: SdkMessage): void {
    if (this.deliverable.size === 0) return;
    const hits = uuidsOf(m);
    if (m.type === "command_lifecycle" && m.state === "started" && typeof m.command_uuid === "string") hits.push(m.command_uuid);
    for (const u of hits) if (this.deliverable.delete(u)) this.event({ type: "delivered", uuid: u });
  }

  private onSystem(m: SdkMessage): void {
    switch (m.subtype) {
      case "init": {
        const w = this.initWaiter;
        if (w) {
          // 开会话核对的那一次，open() 自己核对。
          this.initWaiter = null;
          w.resolve(m);
          return;
        }
        // CLI 每一段轮次开头都发 init，每次都核对；中途不符就停下这一轮、报错、退出（m5-spec 4.4）。
        const fail = checkDotInit(m, this.allowed, DOT_MCP_SERVER);
        if (fail) this.lockViolation(fail);
        return;
      }
      case "status": {
        if (m.status === "compacting") this.startCompaction("auto");
        const cr = m.compact_result;
        const c = this.compaction;
        if (typeof cr === "string" && c) {
          c.result = cr === "success" ? "success" : "failed";
          if (cr !== "success") c.error = typeof m.compact_error === "string" ? m.compact_error : cr;
          // 自动压缩失败（没有 compact_boundary）：这里就报。手动的等 /compact 的 result。
          if (c.trigger === "auto" && cr !== "success") {
            this.compaction = null;
            this.event({ type: "compaction", trigger: "auto", ok: false, preTokens: c.preTokens, postTokensEstimate: null, message: `压缩上下文失败：${c.error}` });
          }
        }
        return;
      }
      case "compact_boundary": {
        const pending: RunnerDotEvent[] = [];
        this.mapper.flush(pending);
        for (const e of pending) this.event(e);
        const meta = isRecord(m.compact_metadata) ? m.compact_metadata : {};
        const c = this.startCompaction(meta.trigger === "manual" ? "manual" : "auto");
        c.boundary = true;
        c.preTokens = numOrNull(meta.pre_tokens);
        c.postTokens = numOrNull(meta.post_tokens);
        if (c.postTokens !== null) this.event(this.mapper.compactEstimate(c.postTokens));
        if (c.trigger === "auto") {
          // 对方自己的自动压缩（第一层兜底）：边界到了就算压缩完（补回走钩子）。之后不再算"压缩进行中"，插话照常收；
          // 后到的 compact_result 找不到压缩记录，不再重复报。
          this.compaction = null;
          this.event({ type: "compaction", trigger: "auto", ok: true, preTokens: c.preTokens, postTokensEstimate: c.postTokens, message: null });
        }
        return;
      }
      default:
        return;
    }
  }

  /** 记下一次压缩开始（已经有就沿用）。 */
  private startCompaction(trigger: "manual" | "auto"): Compaction {
    if (!this.compaction) {
      this.compaction = { trigger, turnId: null, reseed: null, result: null, error: null, boundary: false, preTokens: null, postTokens: null };
    }
    return this.compaction;
  }

  /** 会话中途 init 核对不过：这一轮按失败结束，发 check.failed，关掉 query，退出（m5-spec 4.4）。 */
  private lockViolation(f: InitCheckFailure): void {
    this.checkFailed = true;
    this.log("error", `Dot 的工具锁定核对不过，停下这一轮：${f.message}`, { code: f.code, tools: f.tools });
    const turnId = this.tracker.activeTurnId;
    if (turnId !== null) {
      this.event({ type: "turn.ended", turnId, status: "failed", failure: { kind: "other", message: `${f.code}：${f.message}` }, costUsd: null });
    }
    this.event({ type: "check.failed", code: f.code, message: f.message, tools: f.tools });
    this.tracker.reset();
    this.closing = true;
    this.finishHooks();
    this.queue.close();
    try {
      this.query?.close();
    } catch {
      // 已经关了
    }
    this.deps.exit(1);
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
        case "silent_done": {
          const w = this.silentWaiters.get(a.uuid);
          this.silentWaiters.delete(a.uuid);
          w?.resolve(a.result);
          break;
        }
        case "terminal":
          this.terminal(a);
          break;
      }
    }
  }

  private terminal(a: Extract<TrackerAction, { type: "terminal" }>): void {
    let status = a.status;
    let failure: { kind: RunnerTurnFailureKind; message: string } | null = a.failure;
    const c = this.compaction;
    if (c && c.trigger === "manual" && c.turnId === a.turnId) {
      // 手动压缩：看到 compact_result success（或者至少有边界）再等到那条 result 才算完成（V22）。
      this.compaction = null;
      const ok = status === "completed" && c.result !== "failed" && (c.result === "success" || c.boundary);
      if (status === "completed" && !ok) {
        status = "failed";
        failure = { kind: "other", message: c.error ? `压缩上下文失败：${c.error}` : "压缩上下文失败：没有看到压缩完成" };
      }
      const message = ok ? null : (failure?.message ?? "压缩被打断");
      this.event({ type: "compaction", trigger: "manual", ok, preTokens: c.preTokens, postTokensEstimate: c.postTokens, message });
    }
    if (a.limit) this.event({ type: "limit.reached", resetsAt: a.limit.resetsAt, message: a.limit.message });
    this.event({ type: "turn.ended", turnId: a.turnId, status, failure, costUsd: this.turnCost() });
  }

  /** 这一轮的花费：result 的 total_cost_usd（SDK 按 query 累计）和上一轮结束时的差；恢复后的起点是开会话核对那条消息的 result。 */
  private turnCost(): number | null {
    const total = this.mapper.costUsd;
    if (total === null) return null;
    const base = this.costBase ?? 0;
    this.costBase = total;
    const d = Math.round((total - base) * 1e10) / 1e10;
    return d >= 0 ? d : null;
  }

  // ---------- 钩子（m5-spec 4.8） ----------

  private hookOptions(): { PreCompact: SdkHookCallbackMatcher[]; SessionStart: SdkHookCallbackMatcher[] } {
    const preCompact: SdkHookCallback = (input) => {
      if (input.hook_event_name !== "PreCompact") return Promise.resolve({});
      if (input.trigger !== "auto") return Promise.resolve({});
      // 自动压缩：OpenDots 的要求作为 Additional Instructions 并进压缩请求（V22）。从不返回 decision: "block"。
      this.startCompaction("auto");
      const text = this.params?.dot.preserveInstructions ?? "";
      return Promise.resolve(text ? { systemMessage: text } : {});
    };
    const sessionStart: SdkHookCallback = async (input, _toolUseId, opts) => {
      if (input.hook_event_name !== "SessionStart" || input.source !== "compact") return {};
      const c = this.compaction;
      const manual = c?.trigger === "manual";
      const text = manual && c.reseed !== null ? c.reseed : await this.askCore(manual ? "manual" : "auto", opts.signal);
      const ctx = this.reseedText(text);
      return ctx === "" ? {} : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } };
    };
    return {
      PreCompact: [{ hooks: [preCompact], timeout: HOOK_CLI_TIMEOUT_SEC }],
      SessionStart: [{ matcher: "compact", hooks: [sessionStart], timeout: HOOK_CLI_TIMEOUT_SEC }],
    };
  }

  /** 超过 reseedMaxChars 的只回兜底的一句（CLI 会把超过 1 万字的存成文件，Dot 打不开），核心这一轮结束后用 session.append 追加全文。 */
  private reseedText(text: string): string {
    const max = this.params?.dot.reseedMaxChars ?? 0;
    return text.length > max ? RESEED_FALLBACK_TEXT : text;
  }

  /** 问核心压缩后补什么（hook.requested），最多等 HOOK_WAIT_MS，等不到、CLI 不等了、会话关了都回兜底的一句。 */
  private askCore(trigger: "manual" | "auto", signal: AbortSignal): Promise<string> {
    const id = `hook-${this.uuid()}`;
    return new Promise<string>((resolve) => {
      let timer: unknown = null;
      const finish = (text: string): void => {
        if (!this.hooks.has(id)) return;
        this.hooks.delete(id);
        if (timer !== null) this.timers.clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(text);
      };
      const onAbort = (): void => finish(RESEED_FALLBACK_TEXT);
      this.hooks.set(id, { finish });
      timer = this.timers.setTimeout(() => {
        this.log("warn", `核心 ${HOOK_WAIT_MS / 1000} 秒内没有回答压缩后补什么，先回兜底的一句`, { hookRequestId: id });
        finish(RESEED_FALLBACK_TEXT);
      }, HOOK_WAIT_MS);
      if (signal.aborted) {
        finish(RESEED_FALLBACK_TEXT);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.event({ type: "hook.requested", hookRequestId: id, hook: "session_start_compact", trigger });
    });
  }

  private finishHooks(): void {
    for (const h of [...this.hooks.values()]) h.finish(RESEED_FALLBACK_TEXT);
  }
}
