// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Dot 的运行时（m1-spec 3.1–3.10）：包一个 pi Agent，负责投递和抽水、消息落库、工具调用、
// 失控保护、上下文估算、退避重试、换会话和重启恢复。数据库是唯一的事实来源，内存里只记
// "pi 队列里那条消息"和"在途的投递"（3.2 第 6 步）。
import {
  Agent as PiAgent,
  type AgentEvent,
  type AgentMessage,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  cleanupSessionResources,
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  MEMORY_USAGE_MAX_PER_TURN,
  ids,
  type Actor,
  type BoardSnapshot,
  type Command,
  type CommandBody,
  type CommandOutcome,
  type CommandPayload,
  type Delivery,
  type Dot,
  type DotPauseReason,
  type DotRole,
  type DotSession,
  type DotStatus,
  type ModelRef,
} from "@opendots/contracts";
import { buildBoard, diffBoard, dotCostOnDay, nonceFromBytes, type BoardExtra } from "@opendots/core";
import { readInfoResultText } from "../info/files.ts";
import { buildBatchMessage, localDayRange, localTimeWithOffset, sameIds, selectBatch } from "./batch.ts";
import { consoleLogger, realTimers, type DotLogger, type DotRuntimeDeps, type Timers } from "./deps.ts";
import { buildSessionContent } from "./prompt.ts";
import { runReadTool } from "./read-tools.ts";
import type { ReadToolContext } from "./read-tools.ts";
import { abortedStream, costOf, estimateContextTokens, usageTokens } from "./stream.ts";
import {
  MEMO_TOOLS,
  NO_CHANGE_TEXT,
  buildAgentTools,
  isDotTool,
  isMutatingTool,
  prepareToolCommand,
  toolErrorText,
  toolResultText,
  type PreparedToolCommand,
} from "./tools.ts";

/** 这几种状态下不拼、不入队、不续跑（3.2 第 3 步、3.10 第 4 步）。 */
export const BLOCKED_STATUSES: readonly DotStatus[] = ["paused", "error", "context_full"];
/** 重启后补给没有执行的工具调用（3.10 第 2 步）。 */
export const RESTART_TOOL_TEXT = "平台重启，这个工具调用没有执行，需要的话请重新调用";
/** 运行中途被中止、没有执行的工具调用。 */
export const ABORTED_TOOL_TEXT = "运行被中止，这个工具调用没有执行，需要的话请重新调用";
/** 清除泄露内容时中止了运行，补给没有执行的工具调用（D-134 第 5 点）。 */
export const PURGE_TOOL_TEXT = "清除泄露内容时运行被中止，这个工具调用没有执行，需要的话请重新调用";
/** 清除泄露内容时中止的那一轮，记在轮次的错误信息里。 */
export const PURGE_ABORT_TEXT = "清除泄露内容，运行被中止";
export const DEFAULT_RETRY_DELAYS_MS = [2000, 8000, 30000];

const RUNAWAY_TEXT: Record<Exclude<DotPauseReason, "user">, string> = {
  runaway_tool_calls: "失控保护：这一批投递的工具调用次数达到上限，Dot 已暂停",
  runaway_model_requests: "失控保护：这一批投递的模型请求次数达到上限，Dot 已暂停",
  daily_cost: "失控保护：今天的花费达到上限，Dot 已暂停",
};

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 拼进一条消息的东西：投递，和这一批带的状态板快照（没有附加状态更新时为 null）。 */
interface Carried {
  deliveryIds: string[];
  board: BoardSnapshot | null;
}

type TurnErrorKind = CommandPayload<"dot.turn.record">["errorKind"];

interface TurnAcc {
  id: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  toolCalls: number;
  modelRequests: number;
  contextTokens: number | null;
  /** 这一轮 memory_view 读过的记忆（m3-spec 4.6）：去重，最多 MEMORY_USAGE_MAX_PER_TURN 条，endTurn 时提交 memory.usage。 */
  memoryIds: string[];
}

function newTurnAcc(id: string): TurnAcc {
  return { id, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, toolCalls: 0, modelRequests: 0, contextTokens: null, memoryIds: [] };
}

type RunAbort =
  | { kind: "context_overflow"; message: string }
  | { kind: "runaway"; reason: Exclude<DotPauseReason, "user">; message: string };

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isFailedAssistant(m: AgentMessage | undefined): m is AssistantMessage {
  return m?.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted");
}

function toolCallsOf(m: AssistantMessage): ToolCall[] {
  return m.content.filter((c): c is ToolCall => c.type === "toolCall");
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

function sameModel(a: ModelRef | null, b: ModelRef): boolean {
  return a !== null && stableStringify(a) === stableStringify(b);
}

let compatStreamSimple: StreamFn | null = null;
/** 默认的发请求函数：pi-ai 按模型的 api 分发（compat 入口）。按需加载。 */
async function defaultStreamSimple(): Promise<StreamFn> {
  if (!compatStreamSimple) {
    const mod = await import("@earendil-works/pi-ai/compat");
    compatStreamSimple = (model, context, options) => mod.streamSimple(model, context, options);
  }
  return compatStreamSimple;
}

export class DotRuntime {
  readonly dotId: string;
  private readonly deps: DotRuntimeDeps;
  private readonly timers: Timers;
  private readonly log: DotLogger;
  private readonly delays: number[];

  /** 每次拆掉 Agent 加一；旧 Agent 的事件、工具调用、请求一律作废。 */
  private gen = 0;
  private stopped = false;
  private agent: PiAgent | null = null;
  private session: DotSession | null = null;
  private modelRef: ModelRef | null = null;
  private model: Model<any> | null = null;
  private apiKey: string | undefined;
  private contextWindow = 0;
  private nextOrdinal = 0;
  private needsRebuild = false;
  private brokenCount = 0;
  /** 清除泄露内容期间为 true（D-134 第 5 点）：不建 Agent、不投递、不换会话，等 resume 按改写后的数据库重建。 */
  private suspended = false;
  /** 停下期间排着的换会话，resume（或 stop）时放行。 */
  private resumeWaiters: (() => void)[] = [];

  // 投递（3.2 第 3 步）。queued.board 就是 m2-spec 3.3 的 queuedBoard。
  private queued: ({ message: AgentMessage } & Carried) | null = null;
  private readonly inFlight = new Set<string>();
  private carried = new WeakMap<object, Carried>();

  // 状态板的基线（m2-spec 3.3）
  /**
   * 已经落库的基线：这个会话里最后一条带快照、没有被排除的消息上的那份；没有的话是系统提示词里那份
   * （DotSession.board）；M1 留下的会话两样都没有，为 null，第一批放完整版。build() 从数据库读，落库成功时前进。
   */
  private baseBoard: BoardSnapshot | null = null;
  /** takenBoard：pi 已经取走、还没写进上下文的那一批带的快照（D-163 第 1 点）。那批的 dot.message.append 提交后清掉。 */
  private takenBoard: BoardSnapshot | null = null;
  /** assistant 消息对象 → 它在 dot_messages 里的序号（工具调用的命令编号要用）。 */
  private ordinals = new WeakMap<object, number>();
  /** beforeToolCall 记下的调用位置，execute 按"工具名 + toolCallId"先进先出取。 */
  private readonly positions = new Map<string, { ordinal: number; index: number }[]>();

  // 抽水（3.2 第 4 步）
  private pumping: Promise<void> | null = null;
  private pumpAgain = false;
  /** 不等新投递直接续跑（3.10 第 5 步、退避重试）。 */
  private forceContinue = false;

  // 一轮和每批的计数（3.7）
  private turn: TurnAcc | null = null;
  private batch = { toolCalls: 0, modelRequests: 0 };
  private pendingRunaway: Exclude<DotPauseReason, "user"> | null = null;
  private runAbort: RunAbort | null = null;
  /** noteInfoCost 提交的日花费暂停还没提交完：同一段时间里多次用量更新只提交一次。 */
  private costPausing = false;
  /** noteInfoCost 已经排了一次检查、还没跑：同一个 tick 里的多次用量更新（命令总线一次处理一串命令）只算一次今天的花费。 */
  private infoCostQueued = false;
  /** 抽水期间来过信息搜集的用量更新、noteInfoCost 跳过了：抽水结束时补查一次（只为这个，不改里程碑 1 的检查时机）。 */
  private infoCostDeferred = false;
  /**
   * 这次抽水发过模型请求（花了钱）：抽水结束时，有排着的信息搜集就补查一次日花费（第三轮审查 core-cap-1）。
   * 只是被唤醒、什么都没发的（比如你刚恢复它）不算，不当场又暂停。
   */
  private spentInPump = false;
  private retryAttempt = 0;
  private sleeping: { handle: unknown; resolve: (ok: boolean) => void } | null = null;
  private readonly pendingSubmits = new Set<Promise<unknown>>();
  private chain: Promise<void> = Promise.resolve();

  // "没有变化"（D-140）：查询的键 → 查询时的变化计数
  private memo = new Map<string, number>();
  private changeSeq = 0;

  constructor(dotId: string, deps: DotRuntimeDeps) {
    this.dotId = dotId;
    this.deps = deps;
    this.timers = deps.timers ?? realTimers;
    this.log = deps.logger ?? consoleLogger;
    this.delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  // ================= 对外 =================

  /** 按数据库里 Dot 的当前状态对齐：拆掉、重建或者只是投递（3.10、2.3）。串行执行。 */
  reconcile(): Promise<void> {
    return this.serial(() => this.doReconcile()).catch((err) => this.log.error(`Dot ${this.dotId} 对齐失败`, err));
  }

  /**
   * dot.session.rotate 动作（3.8 第 3 步）。被拒绝时抛错，让执行器重试。
   * 清除泄露内容期间（停下了）不换会话：新会话的系统提示词要按改写后的数据库算，等 resume 之后再做；
   * 等的时候不占这个 Dot 的串行队列，也不算执行器的一次失败。
   */
  async rotate(oldSessionId: string | null): Promise<void> {
    while (!(await this.serial(() => this.doRotate(oldSessionId)))) {
      await this.untilResumed();
      if (this.stopped) throw new Error("DotRuntime 已经停止");
    }
    await this.reconcile();
  }

  /** 这个 Dot 的 Agent 或任务单有了新事件（D-140）。 */
  noteChange(): void {
    this.changeSeq++;
  }

  /**
   * 它发起的信息搜集用量变了（m2-spec 3.7）：Dot 空闲时，在跑的信息搜集让今天的花费到了上限，当场暂停，
   * 不等下次被唤醒才发现。在跑的那一轮不管：发下一次请求前 checkBeforeRequest 自己会查；
   * 这一轮没再发请求就结束的，抽水结束时（kick）再补查一次。只有抽水期间真的来过用量更新才补查：
   * Dot 自己这一轮花过了上限、没有信息搜集的，照里程碑 1 等下一次请求前再查。
   *
   * "挡住"和"暂停并通知你"成对（第三轮审查 core-cap-1）：schedule 的 dailyCostCap 不启动今天已经到上限的 Dot
   * 排着的信息搜集，这个 Dot 也要暂停（dot.pause 写 dot_auto_paused 通知），不能只是一声不响地一直排着。
   * 所以下面几处也调它，都只对还有排着的信息搜集的 Dot：Dot 自己这一轮花到了上限（抽水结束时，kick）、
   * 名额空出来、改了设置、启动对齐之后（后三处在 manager.ts）。你恢复它不算：恢复时今天仍到上限的照 3.7 留在 queued，
   * 等上面这几处下一次检查，或者它下一次请求前再暂停。
   *
   * 在事件发布的回调里调用：检查和提交都放到微任务里，不在别的命令的处理中途嵌套提交；同一个 tick 里来的多次用量更新
   * （每次模型请求一次 info.usage，几个任务并发）合并成一次检查，查的是那时最新的用量。
   */
  noteInfoCost(): void {
    if (this.infoCostQueued) return;
    this.infoCostQueued = true;
    queueMicrotask(() => {
      this.infoCostQueued = false;
      try {
        this.checkInfoCost();
      } catch (err) {
        // 微任务里抛出去就成了未捕获的异常；这里只记下，下一次用量更新或请求前再查。
        this.log.error(`Dot ${this.dotId} 检查日花费出错`, err);
      }
    });
  }

  private checkInfoCost(): void {
    if (this.stopped || this.suspended || this.costPausing) return;
    if (this.pumping) {
      this.infoCostDeferred = true;
      return;
    }
    const daily = this.deps.store.settings().runaway.dailyCostUsd;
    if (daily === null) return;
    const dot = this.dot();
    if (!dot || dot.status !== "idle" || dot.rotating) return;
    if (this.costToday() < daily) return;
    this.costPausing = true;
    void this.submit(ids.dotPause(this.deps.ids.newId("dotTurn")), "runtime", {
      type: "dot.pause",
      payload: { dotId: this.dotId, reason: "daily_cost", dotTurnId: null },
    })
      .then((out) => {
        if (out.status === "rejected") this.log.error(`Dot ${this.dotId} 自动暂停被拒绝：${out.message}`);
      })
      .finally(() => {
        this.costPausing = false;
      });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.releaseResumeWaiters();
    await this.serial(() => this.teardown());
  }

  private untilResumed(): Promise<void> {
    if (!this.suspended || this.stopped) return Promise.resolve();
    return new Promise((resolve) => this.resumeWaiters.push(resolve));
  }

  private releaseResumeWaiters(): void {
    for (const w of this.resumeWaiters.splice(0)) w();
  }

  /**
   * 清除泄露内容之前（D-134 第 5 点）：中止当前运行，等在途的命令都提交完，丢掉内存里的上下文和
   * pi-ai 按会话留着的请求状态；之后不再重建、不再投递，直到 resume。
   */
  suspend(): Promise<void> {
    return this.serial(async () => {
      this.suspended = true;
      const sessionIds = new Set([this.session?.id, this.dot()?.currentSessionId]);
      await this.teardown(PURGE_ABORT_TEXT);
      // pi-ai 按会话留着上一次请求（OpenAI Codex 的 WebSocket 续接、Anthropic 的线程续接），里面有旧的上下文；
      // 清掉后下一次请求按改写后的上下文整段重发。
      for (const id of sessionIds) if (id) forgetSessionResources(id, this.log);
    });
  }

  /** 清除之后：按改写过的数据库重建，和重启恢复走同一条路（3.10），再投递或续跑。 */
  resume(): Promise<void> {
    return this.serial(async () => {
      this.suspended = false;
      // 排着的换会话在这次重建之后进串行队列，按改写后的数据库算系统提示词。
      this.releaseResumeWaiters();
      this.needsRebuild = true;
      await this.doReconcile(PURGE_TOOL_TEXT);
    }).catch((err) => this.log.error(`Dot ${this.dotId} 清除泄露内容后重建失败`, err));
  }

  /** 等抽水、命令提交、对齐都停下来（测试和集成用）。 */
  async whenIdle(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c;
      const p = this.pumping;
      if (p) {
        await p;
        continue;
      }
      if (this.pendingSubmits.size > 0) {
        await this.settleSubmits();
        continue;
      }
      await Promise.resolve();
      if (c === this.chain && !this.pumping && this.pendingSubmits.size === 0) return;
    }
  }

  /** 测试用：看内部的 pi Agent、当前会话和状态板的几份基线。 */
  inspect(): {
    agent: PiAgent | null;
    sessionId: string | null;
    queuedDeliveryIds: string[] | null;
    inFlight: string[];
    queuedBoard: BoardSnapshot | null;
    takenBoard: BoardSnapshot | null;
    baseBoard: BoardSnapshot | null;
  } {
    return {
      agent: this.agent,
      sessionId: this.session?.id ?? null,
      queuedDeliveryIds: this.queued?.deliveryIds ?? null,
      inFlight: [...this.inFlight],
      queuedBoard: this.queued?.board ?? null,
      takenBoard: this.takenBoard,
      baseBoard: this.baseBoard,
    };
  }

  /**
   * 新投递到达（3.2 第 3 步）：判断 pi 队列里那条还在不在，拼新的一批，替换队列里的那条，然后抽水。
   * 同步执行，不会和 pi 取队列交错。
   */
  deliver(): void {
    const agent = this.agent;
    const session = this.session;
    if (!agent || !session || !this.model || this.stopped || this.runAbort || this.isBlocked()) return;
    if (this.queued && !agent.peekQueuedMessages().includes(this.queued.message)) {
      // pi 已经取走，正要写进上下文：这些投递在途，不再拼进新的一批；它带的快照成了在途的基线（takenBoard）。
      for (const id of this.queued.deliveryIds) this.inFlight.add(id);
      if (this.queued.board) this.takenBoard = this.queued.board;
      this.queued = null;
    }
    const rows = selectBatch(this.undelivered(), this.inFlight);
    if (!rows) {
      if (this.queued) {
        agent.clearSteeringQueue();
        this.queued = null;
      }
      return;
    }
    const deliveryIds = rows.map((r) => r.id);
    if (this.queued && sameIds(this.queued.deliveryIds, deliveryIds)) {
      this.kick();
      return;
    }
    // 队列里那一批要换掉（D-163 第 3 点清空插话队列）：它带的快照模型不会看到，跟着丢掉，基线退回 takenBoard ?? 落库的基线。
    if (this.queued) agent.clearSteeringQueue();
    this.queued = null;
    const nowMs = this.deps.clock.nowMs();
    const { extras, board } = this.boardExtra(nowMs);
    const message = buildBatchMessage(session.nonce, nowMs, rows, this.model, extras);
    agent.steer(message);
    const carried: Carried = { deliveryIds, board };
    this.carried.set(message, carried);
    this.queued = { message, ...carried };
    this.kick();
  }

  /**
   * 这一批末尾要附的状态更新（m2-spec 3.3）：当前快照和基线比，有变化才附，返回这一批带的快照；没有变化不附，快照为 null。
   * 基线是 m2-spec 的 `queuedBoard ?? takenBoard ?? 读出的基线`。拼新的一批之前，队列里那一批总是先被清掉（deliver），
   * queuedBoard 已经丢掉，所以这里只剩 takenBoard ?? baseBoard。
   */
  private boardExtra(nowMs: number): { extras: BoardExtra[]; board: BoardSnapshot | null } {
    const dot = this.dot();
    if (!dot) return { extras: [], board: null };
    const prev = this.takenBoard ?? this.baseBoard;
    try {
      const next = buildBoard(this.deps.store, dot, localTimeWithOffset(nowMs), { prev });
      const extra = diffBoard(prev, next.snapshot, next.full);
      return extra ? { extras: [extra], board: next.snapshot } : { extras: [], board: null };
    } catch (err) {
      // 投递照常送；基线不动，下一批再比，变化不会丢。
      this.log.error(`Dot ${this.dotId} 生成状态更新出错，这一批不附`, err);
      return { extras: [], board: null };
    }
  }

  // ================= 对齐、重建、拆掉 =================

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private dot(): Dot | null {
    return this.deps.store.get("dots", this.dotId);
  }

  private isBlocked(): boolean {
    const dot = this.dot();
    return !dot || dot.rotating || BLOCKED_STATUSES.includes(dot.status) || dot.currentSessionId !== this.session?.id;
  }

  private undelivered(): Delivery[] {
    return this.deps.store.find("deliveries", { dotId: this.dotId, status: ["pending", "held"] });
  }

  private async doReconcile(missingToolText = RESTART_TOOL_TEXT): Promise<void> {
    if (this.stopped || this.suspended) return;
    const dot = this.dot();
    if (!dot || dot.rotating || dot.currentSessionId === null || BLOCKED_STATUSES.includes(dot.status)) {
      // 进入 paused / error / context_full、正在换会话：中止，清空内存里的两份记录（3.2 第 7 步）。
      await this.teardown();
      return;
    }
    if (!this.agent || this.needsRebuild || this.session?.id !== dot.currentSessionId) {
      await this.teardown();
      await this.build(dot, missingToolText);
      return;
    }
    if (!sameModel(this.modelRef, dot.model)) await this.switchModel(dot);
    this.deliver();
  }

  /** 换模型不换会话：下一次运行起生效，系统提示词和工具集不变。 */
  private async switchModel(dot: Dot): Promise<void> {
    try {
      const r = await this.deps.resolveModel(dot.model);
      if (!this.agent) return;
      this.agent.state.model = r.model;
      this.agent.state.thinkingLevel = thinkingLevelOf(dot.model.reasoning);
      this.model = r.model;
      this.apiKey = r.apiKey;
      this.modelRef = dot.model;
      this.contextWindow = dot.model.contextWindow ?? r.model.contextWindow;
    } catch (err) {
      this.log.error(`Dot ${this.dotId} 的新模型配置不可用，继续用旧的`, err);
    }
  }

  /**
   * 3.10：按存下的系统提示词、工具集和消息重建 pi 的 Agent，补齐工具结果，再投递或续跑。
   * missingToolText：没有回执的工具调用补的结果（重启时是"平台重启"，清除泄露内容时另有说法）。
   */
  private async build(dot: Dot, missingToolText: string): Promise<void> {
    const store = this.deps.store;
    const session = dot.currentSessionId ? store.get("dotSessions", dot.currentSessionId) : null;
    if (!session) {
      this.log.warn(`Dot ${this.dotId} 的会话 ${dot.currentSessionId} 不存在`);
      return;
    }
    const gen = this.gen;
    let resolved: { model: Model<any>; apiKey?: string };
    try {
      resolved = await this.deps.resolveModel(dot.model);
    } catch (err) {
      await this.failBuild(session, err);
      return;
    }
    const base = this.deps.streamSimple ?? (await defaultStreamSimple());
    if (gen !== this.gen || this.stopped) return;

    const tools = buildAgentTools(session.tools, (name, toolCallId, params, signal) =>
      this.execTool(gen, name, toolCallId, params, signal),
    );
    const agent = new PiAgent({
      initialState: {
        systemPrompt: session.systemPrompt,
        model: resolved.model,
        tools,
        thinkingLevel: thinkingLevelOf(dot.model.reasoning),
      },
      streamFn: (model, context, options) => this.streamRequest(gen, base, model, context, options),
      getApiKey: () => this.apiKey,
      beforeToolCall: async (ctx) => this.beforeToolCall(gen, ctx),
      sessionId: session.id,
      toolExecution: "parallel",
    });

    // 第 1 步：按顺序读出消息，跳过不进入上下文的。
    const rows = [];
    for (let after = -1; ; ) {
      const page = store.dotMessages(session.id, after, 500);
      if (page.length === 0) break;
      rows.push(...page);
      after = page[page.length - 1]!.ordinal;
    }
    this.ordinals = new WeakMap();
    this.carried = new WeakMap();
    const restored: AgentMessage[] = [];
    // 读基线（m2-spec 3.3）：最后一条带快照、没有被排除的消息；没有的话取系统提示词里那份。重启后照这个接着比。
    let saved: BoardSnapshot | null = session.board ?? null;
    for (const row of rows) {
      if (row.excluded) continue;
      const m = row.message as AgentMessage;
      if (m.role === "assistant") this.ordinals.set(m, row.ordinal);
      if (row.board) saved = row.board;
      restored.push(m);
    }
    this.baseBoard = saved;
    this.takenBoard = null;
    agent.state.messages = [...agent.state.messages, ...restored];

    this.agent = agent;
    this.session = session;
    this.modelRef = dot.model;
    this.model = resolved.model;
    this.apiKey = resolved.apiKey;
    this.contextWindow = dot.model.contextWindow ?? resolved.model.contextWindow;
    this.nextOrdinal = rows.length === 0 ? 0 : rows[rows.length - 1]!.ordinal + 1;
    this.needsRebuild = false;
    this.forceContinue = false;
    this.runAbort = null;
    this.pendingRunaway = null;
    this.retryAttempt = 0;
    this.resetBatch();
    agent.subscribe((e) => this.onAgentEvent(gen, e));

    // 第 3 步：以出错或中断结尾的 assistant 消息标为不进入上下文；第 2 步：补工具结果。
    await this.excludeTrailingFailures(gen);
    if (gen !== this.gen) return;
    if (!(await this.fillMissingToolResults(gen, missingToolText))) return;

    // 第 4、5 步
    if (this.isBlocked()) return;
    this.deliver();
    if (this.endsWithInput()) this.forceContinue = true;
    this.kick();
  }

  /** 模型配置有问题：有活要干时记一轮错误，让 Dot 进入 error、通知你；没活就等下次唤醒再试。 */
  private async failBuild(session: DotSession, err: unknown): Promise<void> {
    const message = `模型不可用：${errText(err)}`;
    this.log.error(`Dot ${this.dotId} ${message}`);
    const rows = this.deps.store.dotMessages(session.id, -1, 100_000).filter((m) => !m.excluded);
    const last = rows[rows.length - 1]?.message as AgentMessage | undefined;
    const hasWork = selectBatch(this.undelivered(), new Set()) !== null || (last !== undefined && last.role !== "assistant");
    if (!hasWork) return;
    const turnId = this.deps.ids.newId("dotTurn");
    const acc = newTurnAcc(turnId);
    const start = await this.submit(ids.dotTurnStart(turnId), "runtime", this.turnRecord(session.id, "start", acc, null, null));
    if (start.status === "rejected") return;
    await this.submit(ids.dotTurnEnd(turnId), "runtime", this.turnRecord(session.id, "end", acc, "other", message));
  }

  /** 中止当前运行，清空内存里的记录，等在途的提交都完成（3.2 第 7 步、3.8 第 3 步）。abortText：中止的那一轮记下的原因。 */
  private async teardown(abortText = "运行被中止"): Promise<void> {
    this.gen++;
    const agent = this.agent;
    this.agent = null;
    if (agent) {
      agent.clearSteeringQueue();
      agent.abort();
    }
    this.queued = null;
    this.inFlight.clear();
    this.positions.clear();
    this.cancelSleep();
    if (agent) await agent.waitForIdle();
    while (this.pumping) await this.pumping;
    await this.settleSubmits();
    // 基线下次 build() 从数据库重新读。
    this.baseBoard = null;
    this.takenBoard = null;
    if (this.turn && this.session) {
      const info = this.runAbort;
      await this.endTurn(info?.kind === "context_overflow" ? "context_overflow" : "aborted", info?.message ?? abortText);
    }
    this.turn = null;
    this.runAbort = null;
    this.pendingRunaway = null;
    this.session = null;
    this.model = null;
    this.modelRef = null;
    this.forceContinue = false;
  }

  /** 换会话。停下了（清除泄露内容期间）返回 false，什么都不做；其余情况返回 true。 */
  private async doRotate(oldSessionId: string | null): Promise<boolean> {
    // 停下期间算出的系统提示词可能带着还没改写掉的泄露值，而提交可能落在改写之后（D-134 第 5 点）。
    if (this.suspended) return false;
    const store = this.deps.store;
    const dot = this.dot();
    if (!dot) return true;
    // 已经换过（动作重放）：什么都不做。
    if (dot.currentSessionId !== oldSessionId) return true;
    // 先停下：abort，等在途的命令都提交完成（3.8 第 3 步）。
    await this.teardown();
    const fresh = this.dot() ?? dot;
    // 系统提示词（含用户档案、记忆索引、完整状态板）、工具集、状态板快照和档案版本（m2-spec 3.3、3.4、3.6，m3-spec 6.1、6.2）。
    // 和压缩换会话共用 buildSessionContent；手动新开会话换新的信封标记。
    const nonce = nonceFromBytes(this.deps.randomBytes(8));
    const content = buildSessionContent(store, fresh, { nonce, nowMs: this.deps.clock.nowMs() });
    const out = await this.submit(ids.dotRotate(oldSessionId ?? `init:${this.dotId}`), "runtime", {
      type: "dot.session.rotated",
      payload: { dotId: this.dotId, oldSessionId, newSession: { nonce, ...content } },
    });
    if (out.status === "rejected") {
      if (this.dot()?.currentSessionId !== oldSessionId) return true;
      throw new Error(`换会话被拒绝：${out.message}`);
    }
    if (oldSessionId) cleanupSessionResources(oldSessionId);
    return true;
  }

  // ================= 抽水 =================

  private endsWithInput(): boolean {
    const msgs = this.agent?.state.messages ?? [];
    const last = msgs[msgs.length - 1];
    return last !== undefined && last.role !== "assistant" && msgs.some((m) => m.role !== "system");
  }

  /** 同一时间只有一个抽水在跑（3.2 第 4 步）。 */
  private kick(): void {
    if (!this.agent || this.stopped) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    const gen = this.gen;
    this.pumpAgain = false;
    const p: Promise<void> = this.pump(gen)
      .catch((err) => this.log.error(`Dot ${this.dotId} 抽水出错`, err))
      .then(() => {
        if (this.pumping === p) this.pumping = null;
        if (this.pumpAgain && gen === this.gen) {
          this.kick();
          return;
        }
        const spent = this.spentInPump;
        this.spentInPump = false;
        if (this.infoCostDeferred || (spent && this.hasQueuedInfoTasks())) {
          // 在跑的这一轮期间信息搜集的用量变了（noteInfoCost 那时跳过了），这一轮又没再发请求就结束了：
          // 现在空闲了，补查一次，免得超了上限的 Dot 一直不暂停、它排着的任务照常启动（m2-spec 3.7）。
          // 或者这一轮自己花到了上限、它还有排着的信息搜集：schedule 已经不启动它们了，这里补上暂停和通知
          // （第三轮审查 core-cap-1）。没有排着的照里程碑 1，等下一次请求前再查。
          this.infoCostDeferred = false;
          this.noteInfoCost();
        }
      });
    this.pumping = p;
  }

  private async pump(gen: number): Promise<void> {
    const agent = this.agent;
    if (!agent) return;
    await agent.waitForIdle();
    while (gen === this.gen && !this.stopped) {
      this.pumpAgain = false;
      if (this.isBlocked()) return;
      const fromContext = this.forceContinue && this.endsWithInput();
      if (!agent.hasQueuedMessages() && !fromContext) return;
      this.forceContinue = false;
      try {
        if (agent.state.messages.every((m) => m.role === "system")) {
          // 新会话的第一批：continue() 不接受只有系统消息的上下文，改用 prompt() 送进队列里的那条。
          // 它已不在 pi 的队列里，按 3.2 第 3 步算"在途"。
          const first = agent.peekQueuedMessages();
          agent.clearSteeringQueue();
          await agent.prompt(first);
        } else await agent.continue();
      } catch (err) {
        this.log.warn(`Dot ${this.dotId} continue() 失败`, errText(err));
        return;
      }
      if (!(await this.afterRun(gen))) return;
    }
  }

  /**
   * 一次运行结束后：移出出错或中断的 assistant 消息、补齐工具结果，再决定退避重试还是结束这一轮。
   * 返回 false 表示不再继续抽水。
   */
  private async afterRun(gen: number): Promise<boolean> {
    if (gen !== this.gen) return false;
    await this.settleSubmits();
    const failure = await this.excludeTrailingFailures(gen);
    if (gen !== this.gen) return false;
    if (!(await this.fillMissingToolResults(gen, ABORTED_TOOL_TEXT))) return false;
    const info = this.runAbort;
    let kind: TurnErrorKind = null;
    let message: string | null = null;
    if (info) {
      kind = info.kind === "context_overflow" ? "context_overflow" : "aborted";
      message = info.message;
    } else if (failure) {
      message = failure.errorMessage ?? (failure.stopReason === "aborted" ? "运行被中止" : "模型调用失败");
      if (failure.stopReason === "aborted") kind = "aborted";
      else if (isContextOverflow(failure, this.contextWindow)) kind = "context_overflow";
      else if (isRetryableAssistantError(failure)) {
        const delay = this.delays[this.retryAttempt];
        if (delay !== undefined) {
          // 退避重试：同一轮，计数清零（3.7）。
          this.retryAttempt++;
          const ok = await this.sleep(delay);
          if (!ok || gen !== this.gen) return false;
          this.resetBatch();
          this.forceContinue = true;
          return true;
        }
        kind = "retry_exhausted";
      } else kind = "other";
    }
    this.retryAttempt = 0;
    await this.endTurn(kind, message);
    return kind === null;
  }

  private sleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const handle = this.timers.setTimeout(() => {
        this.sleeping = null;
        resolve(true);
      }, ms);
      this.sleeping = { handle, resolve };
    });
  }

  private cancelSleep(): void {
    const s = this.sleeping;
    if (!s) return;
    this.sleeping = null;
    this.timers.clearTimeout(s.handle);
    s.resolve(false);
  }

  private resetBatch(): void {
    this.batch = { toolCalls: 0, modelRequests: 0 };
    this.memo.clear();
  }

  // ================= 消息落库 =================

  private async onAgentEvent(gen: number, e: AgentEvent): Promise<void> {
    if (gen !== this.gen) return;
    try {
      if (e.type === "agent_start") await this.ensureTurn(gen);
      else if (e.type === "message_end") await this.onMessageEnd(gen, e.message);
    } catch (err) {
      this.log.error(`Dot ${this.dotId} 处理 ${e.type} 出错`, err);
    }
  }

  private async ensureTurn(gen: number): Promise<void> {
    const session = this.session;
    if (this.turn || !session) return;
    const id = this.deps.ids.newId("dotTurn");
    this.turn = newTurnAcc(id);
    const out = await this.submit(ids.dotTurnStart(id), "runtime", this.turnRecord(session.id, "start", this.turn, null, null));
    if (out.status === "rejected") this.broken(gen, `记录轮次开始被拒绝：${out.message}`);
  }

  /** pi 发出 message_end：提交 dot.message.append，同时把拼进它的投递标为送达（3.2 第 5 步、D-163）。 */
  private async onMessageEnd(gen: number, message: AgentMessage): Promise<void> {
    const session = this.session;
    if (!session) return;
    // 落库、进下一次请求之前（这里是 message_end 的同步部分，pi 还没发下一次请求）转义 pi 自己写的出错结果。
    if (message.role === "toolResult" && message.isError) escapeToolError(message);
    const ordinal = this.nextOrdinal++;
    const carried = this.carried.get(message);
    const deliveryIds = carried?.deliveryIds ?? [];
    const board = carried?.board ?? null;
    if (this.queued?.message === message) this.queued = null;
    for (const id of deliveryIds) this.inFlight.add(id);
    // 落库之前，这一批带的快照就是在途的基线（takenBoard）：这期间拼的新一批相对于它比。
    if (board) this.takenBoard = board;
    // 一批投递送进上下文：每批的计数清零（D-157）。
    if (deliveryIds.length > 0) this.resetBatch();
    if (message.role === "assistant") {
      this.ordinals.set(message, ordinal);
      this.accumulate(message);
    }
    // 快照随这条消息落库，和标记送达在同一个事务里（m2-spec 3.3，D-163 第 2 点）；没附状态更新的不带。
    const out = await this.submit(ids.dotMessageAppend(session.id, ordinal), "runtime", {
      type: "dot.message.append",
      payload: { dotId: this.dotId, sessionId: session.id, ordinal, role: message.role, message, deliveryIds, excluded: false, ...(board ? { board } : {}) },
    });
    if (out.status === "accepted") {
      for (const id of deliveryIds) this.inFlight.delete(id);
      this.brokenCount = 0;
      if (board && gen === this.gen) {
        this.baseBoard = board;
        if (this.takenBoard === board) this.takenBoard = null;
      }
    } else this.broken(gen, `消息 ${ordinal} 落库被拒绝：${out.message}`);
  }

  private accumulate(m: AssistantMessage): void {
    const t = this.turn;
    const u = m.usage;
    if (!t || !u) return;
    t.input += u.input;
    t.output += u.output;
    t.cacheRead += u.cacheRead;
    t.cacheWrite += u.cacheWrite;
    if (this.model) t.cost += costOf(this.model, u);
    if (!isFailedAssistant(m)) {
      const tokens = usageTokens(u);
      if (tokens > 0) t.contextTokens = tokens;
    }
  }

  /** 内存和数据库对不上了：中止，下次从数据库重建。连续出错时不再自动重建，等下次唤醒。 */
  private broken(gen: number, reason: string): void {
    this.log.error(`Dot ${this.dotId} ${reason}`);
    if (gen !== this.gen) return;
    this.needsRebuild = true;
    this.agent?.abort();
    this.brokenCount++;
    if (this.brokenCount <= 3) void this.reconcile();
  }

  /** 移出末尾以出错或中断结尾的 assistant 消息，在 dot_messages 里标为不进入上下文（D-163）。返回最后那条。 */
  private async excludeTrailingFailures(gen: number): Promise<AssistantMessage | null> {
    let failure: AssistantMessage | null = null;
    for (;;) {
      const agent = this.agent;
      const session = this.session;
      if (!agent || !session || gen !== this.gen) return failure;
      const msgs = agent.state.messages;
      const last = msgs[msgs.length - 1];
      if (!isFailedAssistant(last)) return failure;
      failure ??= last;
      agent.state.messages = msgs.slice(0, -1);
      const ordinal = this.ordinals.get(last);
      if (ordinal === undefined) continue;
      const out = await this.submit(ids.dotMessageExclude(session.id, ordinal), "runtime", {
        type: "dot.message.exclude",
        payload: { dotId: this.dotId, sessionId: session.id, ordinal },
      });
      if (out.status === "rejected") this.log.warn(`Dot ${this.dotId} 标记消息 ${ordinal} 不进入上下文被拒绝：${out.message}`);
    }
  }

  /**
   * 最后一条带工具调用的 assistant 消息缺工具结果时补上（3.10 第 2 步）：
   * 查命令回执，查到了补真实结果，查不到补 missingText。返回 false 表示中途作废。
   */
  private async fillMissingToolResults(gen: number, missingText: string): Promise<boolean> {
    const agent = this.agent;
    const session = this.session;
    if (!agent || !session) return false;
    const msgs = agent.state.messages;
    let i = msgs.length - 1;
    while (i >= 0 && msgs[i]!.role === "toolResult") i--;
    const a = msgs[i];
    if (!a || a.role !== "assistant") return true;
    const calls = toolCallsOf(a);
    const have = msgs.length - 1 - i;
    const ordinal = this.ordinals.get(a);
    if (calls.length <= have || ordinal === undefined) return true;
    for (let k = have; k < calls.length; k++) {
      const call = calls[k]!;
      const receipt = this.deps.store.receipt(ids.dotToolCommand(session.id, ordinal, k));
      let text = missingText;
      let isError = true;
      if (receipt?.status === "accepted") {
        const prepared = this.reparse(call);
        text = toolResultText(call.name, receipt.result, prepared?.body ?? null, prepared?.redactions ?? 0, prepared?.knownSecrets ?? 0);
        isError = false;
      } else if (receipt?.status === "rejected") text = toolErrorText(receipt.error ?? "命令被拒绝");
      const result = {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text }],
        details: {},
        isError,
        timestamp: this.deps.clock.nowMs(),
      } as AgentMessage;
      agent.state.messages = [...agent.state.messages, result];
      const ord = this.nextOrdinal++;
      const out = await this.submit(ids.dotMessageAppend(session.id, ord), "runtime", {
        type: "dot.message.append",
        payload: { dotId: this.dotId, sessionId: session.id, ordinal: ord, role: "toolResult", message: result, deliveryIds: [], excluded: false },
      });
      if (out.status === "rejected") {
        this.broken(gen, `补工具结果 ${ord} 被拒绝：${out.message}`);
        return false;
      }
      if (gen !== this.gen) return false;
    }
    return true;
  }

  /** 重启补结果时按原来的参数再解析一遍命令（结果文字要用命令里的编号和隐去的处数）。解析不了的返回 null。 */
  private reparse(call: ToolCall): PreparedToolCommand | null {
    if (!isMutatingTool(call.name)) return null;
    try {
      return prepareToolCommand(call.name, this.dotId, call.arguments, this.deps.redactText ? { redactText: this.deps.redactText } : {});
    } catch {
      return null;
    }
  }

  private turnRecord(
    sessionId: string,
    phase: "start" | "end",
    t: TurnAcc,
    errorKind: TurnErrorKind,
    errorMessage: string | null,
  ): CommandBody {
    const end = phase === "end";
    return {
      type: "dot.turn.record",
      payload: {
        dotId: this.dotId,
        sessionId,
        dotTurnId: t.id,
        phase,
        inputTokens: end ? t.input : null,
        outputTokens: end ? t.output : null,
        cacheReadTokens: end ? t.cacheRead : null,
        cacheWriteTokens: end ? t.cacheWrite : null,
        costUsd: end ? t.cost : null,
        toolCalls: end ? t.toolCalls : 0,
        modelRequests: end ? t.modelRequests : 0,
        contextTokens: end ? t.contextTokens : null,
        contextWindow: end && this.contextWindow > 0 ? this.contextWindow : null,
        errorKind: end ? errorKind : null,
        errorMessage: end ? errorMessage : null,
        purpose: "batch",
      },
    };
  }

  private async endTurn(kind: TurnErrorKind, message: string | null): Promise<void> {
    const t = this.turn;
    const session = this.session;
    this.turn = null;
    this.runAbort = null;
    if (!t || !session) return;
    await this.submit(ids.dotTurnEnd(t.id), "runtime", this.turnRecord(session.id, "end", t, kind, message));
    await this.submitMemoryUsage(t);
  }

  /**
   * 这一轮 memory_view 读过的记忆记一次使用（m3-spec 4.6）：命令编号按轮次（ids.memoryUsage），重放不会重复计数。
   * 没读过的不提交。被拒绝只记日志：使用次数只影响索引的排序，不该让这一轮出错。
   */
  private async submitMemoryUsage(t: TurnAcc): Promise<void> {
    if (t.memoryIds.length === 0) return;
    const out = await this.submit(ids.memoryUsage(t.id), "runtime", {
      type: "memory.usage",
      payload: { dotId: this.dotId, memoryIds: [...t.memoryIds], at: this.deps.clock.now() },
    });
    if (out.status === "rejected") this.log.warn(`Dot ${this.dotId} 记录记忆使用次数被拒绝：${out.message}`);
  }

  /** memory_view 读到了自己的一条记忆：记进这一轮（去重，最多 MEMORY_USAGE_MAX_PER_TURN 条，再多的忽略）。 */
  private noteMemoryUsed(memoryId: string): void {
    const t = this.turn;
    if (!t || t.memoryIds.includes(memoryId) || t.memoryIds.length >= MEMORY_USAGE_MAX_PER_TURN) return;
    t.memoryIds.push(memoryId);
  }

  // ================= 请求前的检查（3.7、3.8） =================

  private streamRequest(
    gen: number,
    base: StreamFn,
    model: Model<any>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
  ): ReturnType<StreamFn> {
    const now = this.deps.clock.nowMs();
    if (gen !== this.gen) return abortedStream(model, "运行已中止", now);
    const refusal = this.checkBeforeRequest(context);
    if (refusal) return abortedStream(model, refusal, now);
    this.spentInPump = true;
    this.batch.modelRequests++;
    if (this.turn) this.turn.modelRequests++;
    return base(model, context, { ...options, cacheRetention: "long" });
  }

  /** 返回拒绝的原因（这次请求不发），或者 null。 */
  private checkBeforeRequest(context: TranscriptContext): string | null {
    const s = this.deps.store.settings();
    if (this.runAbort) return this.runAbort.message;
    if (this.pendingRunaway) return this.triggerRunaway(this.pendingRunaway);
    if (this.batch.modelRequests >= s.runaway.modelRequestsPerBatch) return this.triggerRunaway("runaway_model_requests");
    const daily = s.runaway.dailyCostUsd;
    if (daily !== null && this.costToday() >= daily) return this.triggerRunaway("daily_cost");
    if (this.contextWindow > 0) {
      const estimate = estimateContextTokens(context.messages);
      const hard = s.usage.hardFraction * this.contextWindow;
      if (estimate > hard) {
        const message = `上下文估算约 ${estimate} token，超过上限 ${Math.floor(hard)}（窗口 ${this.contextWindow} 的 ${Math.round(s.usage.hardFraction * 100)}%），请新开会话`;
        this.runAbort = { kind: "context_overflow", message };
        return message;
      }
    }
    return null;
  }

  /** 触发失控保护：先 abort()，再提交 dot.pause（3.7）。 */
  private triggerRunaway(reason: Exclude<DotPauseReason, "user">): string {
    const message = RUNAWAY_TEXT[reason];
    this.runAbort = { kind: "runaway", reason, message };
    this.pendingRunaway = null;
    const agent = this.agent;
    if (agent) {
      agent.clearSteeringQueue();
      agent.abort();
    }
    this.queued = null;
    this.inFlight.clear();
    const turnId = this.turn?.id ?? this.deps.ids.newId("dotTurn");
    void this.submit(ids.dotPause(turnId), "runtime", {
      type: "dot.pause",
      payload: { dotId: this.dotId, reason, dotTurnId: this.turn?.id ?? null },
    }).then((out) => {
      if (out.status === "rejected") this.log.error(`Dot ${this.dotId} 自动暂停被拒绝：${out.message}`);
    });
    return message;
  }

  /**
   * 今天（本地日期）这个 Dot 已经花的钱，加上这一轮到目前为止的，再加上它发起的信息搜集任务今天的花费
   * （m2-spec 3.7）：按 InfoTask.startedAt 的本地日期算，结束的是最终用量，在跑的是最新一次 info.usage 带的值。
   * 那一天的算法是 core 的 dotCostOnDay（schedule 启动排着的信息搜集前也用它）：只对今天开始的求和（本地 0 点到次日 0 点，
   * localDayRange），走 dot_turns(dot_id, started_at)、info_tasks(dot_id, started_at, cost_usd) 索引，不读出行（005），
   * 每次请求前、每次信息搜集用量更新都要算，不能随几个月的历史、结果全文的长短变慢（D-03）。
   * 在跑的这一轮用手上的值（比存下的新），存下的那一版跳过。
   */
  private costToday(): number {
    const today = localDayRange(this.deps.clock.nowMs());
    return (this.turn?.cost ?? 0) + dotCostOnDay(this.deps.store, this.dotId, today, { skipTurnId: this.turn?.id ?? null });
  }

  /**
   * 设了日花费上限，这个 Dot 还有排着的信息搜集（按 info_tasks(dot_id, status) 索引数个数）。
   * 在抽水结束的回调（kick）里同步调用，不在 noteInfoCost 那个带 try 的微任务里：读出错只记下、按没有算，
   * 抛出去就成了没人接的 rejection（进程按未处理的 rejection 退出）；停了的不再读库，关停时也不会再查。
   */
  private hasQueuedInfoTasks(): boolean {
    if (this.stopped) return false;
    try {
      if (this.deps.store.settings().runaway.dailyCostUsd === null) return false;
      return this.deps.store.count("infoTasks", { dotId: this.dotId, status: "queued" }) > 0;
    } catch (err) {
      this.log.error(`Dot ${this.dotId} 查排着的信息搜集出错`, err);
      return false;
    }
  }

  // ================= 工具 =================

  private async beforeToolCall(gen: number, ctx: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> {
    if (gen !== this.gen) return { block: true, reason: "运行已中止，这个调用没有执行" };
    const limit = this.deps.store.settings().runaway.toolCallsPerBatch;
    if (this.batch.toolCalls >= limit) {
      // 这一批的工具调用到了上限：不执行，等这批工具结束、下一次请求前 abort 并暂停。
      this.pendingRunaway ??= "runaway_tool_calls";
      return { block: true, reason: `失控保护：这一批投递的工具调用已达上限（${limit} 次），这个调用没有执行，Dot 将暂停` };
    }
    const ordinal = this.ordinals.get(ctx.assistantMessage);
    const index = toolCallsOf(ctx.assistantMessage).indexOf(ctx.toolCall);
    if (ordinal === undefined || index < 0) return { block: true, reason: "内部错误：找不到这个工具调用所在的消息，没有执行" };
    this.batch.toolCalls++;
    if (this.turn) this.turn.toolCalls++;
    const key = `${ctx.toolCall.name}\0${ctx.toolCall.id}`;
    const list = this.positions.get(key) ?? [];
    list.push({ ordinal, index });
    this.positions.set(key, list);
    return undefined;
  }

  private takePosition(name: string, toolCallId: string): { ordinal: number; index: number } | null {
    const key = `${name}\0${toolCallId}`;
    const list = this.positions.get(key);
    const pos = list?.shift() ?? null;
    if (list && list.length === 0) this.positions.delete(key);
    return pos;
  }

  /**
   * 执行一个工具调用。出错时抛出的文字会原样成为工具结果（pi 的 createErrorToolResult）：命令被拒绝的理由、
   * 参数解析错误、查询工具的出错常回显 Dot 自己写的参数（编号、名字、标题），一律转义信封标记再抛（m1-spec 3.3）。
   */
  private async execTool(gen: number, name: string, toolCallId: string, params: unknown, signal: AbortSignal | undefined): Promise<string> {
    try {
      return await this.execToolUnsafe(gen, name, toolCallId, params, signal);
    } catch (err) {
      throw new Error(toolErrorText(errText(err)));
    }
  }

  private async execToolUnsafe(gen: number, name: string, toolCallId: string, params: unknown, _signal: AbortSignal | undefined): Promise<string> {
    const pos = this.takePosition(name, toolCallId);
    const session = this.session;
    const dot = this.dot();
    if (gen !== this.gen || !session || !dot) throw new Error("运行已中止，这个调用没有执行");
    // 按调用方的身份查工具表（m2-spec 3.1）。M1 留下的 Dot 没有 role，一律是专业 Dot。
    const role = dot.role ?? "specialist";
    if (!isDotTool(role, name)) throw new Error(`没有工具 ${name}`);
    if (isMutatingTool(name)) {
      if (!pos) throw new Error("内部错误：找不到这个工具调用的位置，没有执行");
      const { body, redactions, knownSecrets } = prepareToolCommand(name, this.dotId, params, this.deps.redactText ? { redactText: this.deps.redactText } : {});
      // 命令编号由平台生成：会话编号 + 消息序号 + 调用序号（3.6、D-163）。同一编号再提交命中回执。
      const out = await this.submit(ids.dotToolCommand(session.id, pos.ordinal, pos.index), "dot", body);
      if (out.status === "rejected") throw new Error(out.message);
      return toolResultText(name, out.result, body, redactions, knownSecrets);
    }
    let text: string;
    if (MEMO_TOOLS.includes(name)) {
      const key = `${name}\0${stableStringify(params)}`;
      const seq = this.changeSeq;
      if (this.memo.get(key) === seq) text = NO_CHANGE_TEXT;
      else {
        text = await this.runRead(role, name, params, dot, session);
        this.memo.set(key, seq);
      }
    } else text = await this.runRead(role, name, params, dot, session);
    // memory_view 读到了（出错的已经抛出去了）：这一轮记一次使用（m3-spec 4.6）。"没有变化"也算：它在这一轮又用了这条。
    if (name === "memory_view") {
      const memoryId = (params as { memoryId?: unknown } | null)?.memoryId;
      if (typeof memoryId === "string") this.noteMemoryUsed(memoryId);
    }
    return text;
  }

  /** 查询工具：转调 read-tools.ts 的 runReadTool，两种身份都走这里；工具表和参数按身份核对（m2-spec 3.1、3.2）。 */
  private async runRead(role: DotRole, name: string, params: unknown, dot: Dot, session: DotSession): Promise<string> {
    const ctx: ReadToolContext = {
      store: this.deps.store,
      dot,
      role,
      nonce: session.nonce,
      nowMs: this.deps.clock.nowMs(),
      workspaceRead: this.deps.workspaceRead,
      docDiff: this.deps.docDiff,
      readTextFile: this.deps.readTextFile,
    };
    const dataDir = this.deps.dataDir;
    if (dataDir !== undefined) ctx.readInfoResult = (infoTaskId) => readInfoResultText(dataDir, infoTaskId);
    return runReadTool(ctx, name, params);
  }

  // ================= 提交命令 =================

  /** 提交一条命令。不会抛错：提交本身失败也当作被拒绝。在途的提交记下来，拆掉和换会话时等它们完成。 */
  private submit(commandId: string, actor: Actor, body: CommandBody): Promise<CommandOutcome> {
    const cmd: Command = { commandId, actor, issuedAt: this.deps.clock.now(), body };
    const p = (async (): Promise<CommandOutcome> => {
      try {
        return await this.deps.sink.submit(cmd);
      } catch (err) {
        return { status: "rejected", commandId, code: "internal", message: errText(err), duplicate: false };
      }
    })();
    this.pendingSubmits.add(p);
    void p.then(() => this.pendingSubmits.delete(p));
    return p;
  }

  private async settleSubmits(): Promise<void> {
    while (this.pendingSubmits.size > 0) await Promise.allSettled([...this.pendingSubmits]);
  }
}

/**
 * pi 自己生成的出错结果（参数不合 JSON Schema 时附上"Received arguments"原样回显参数、工具不存在、被 beforeToolCall 挡下）
 * 不经过 execTool：在 message_end 时原地转义信封标记。execTool 抛出的已经转义过，再转义一次不变。
 * 出错结果里没有平台包的信封，整段转义不会误伤。
 */
function escapeToolError(message: AgentMessage & { role: "toolResult" }): void {
  for (const c of message.content) if (c.type === "text") c.text = toolErrorText(c.text);
}

/** 丢掉 pi-ai 按会话编号留着的资源；出错只记日志。 */
function forgetSessionResources(sessionId: string, log: DotLogger): void {
  try {
    cleanupSessionResources(sessionId);
  } catch (err) {
    log.warn(`清理会话 ${sessionId} 的请求状态失败`, errText(err));
  }
}

function thinkingLevelOf(reasoning: string | null): ThinkingLevel {
  return reasoning && (THINKING_LEVELS as readonly string[]).includes(reasoning) ? (reasoning as ThinkingLevel) : "off";
}
