// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Dot 的运行时（m1-spec 3.1–3.10）：包一个 pi Agent，负责投递和抽水、消息落库、工具调用、
// 失控保护、上下文估算、退避重试、换会话和重启恢复。数据库是唯一的事实来源，内存里只记
// "pi 队列里那条消息"和"在途的投递"（3.2 第 6 步）。
import {
  Agent as PiAgent,
  type AgentEvent,
  type AgentMessage,
  type AgentOptions,
  type AgentTurnContext,
  type AgentTurnDecision,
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
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  COMPACTION_TERMINAL,
  MEMORY_USAGE_MAX_PER_TURN,
  REPLY_STYLE_VERSION,
  apiModelOf,
  ids,
  type Actor,
  type BoardSnapshot,
  type Command,
  type CommandBody,
  type CommandOutcome,
  type CommandPayload,
  type Delivery,
  type Dot,
  type DotCompaction,
  type DotMessage,
  type DotPauseReason,
  type DotSession,
  type DotStatus,
  type DotTurnPurpose,
  type ModelRef,
} from "@opendots/contracts";
import { buildBoard, capStatus, diffBoard, hasManagedTurn, nonceFromBytes, renderBatch, type BoardExtra, type CapHit } from "@opendots/core";
import { compactionTriggerOf, windowOfModel } from "../http/memory-reads.ts";
import { cleanText } from "../info/scan.ts";
import {
  collectUserMessages,
  messagesForSummary,
  emergencyStartOrdinal,
  prepareNewSession,
  previousSummaryOf,
  type EmergencyInput,
} from "./compaction/prepare.ts";
import { buildSummaryPrompt } from "./compaction/pi-prompts.ts";
import { generateInPrefixSummary, type ShadowHooks } from "./compaction/summarize-in-prefix.ts";
import { generateSerializedSummary } from "./compaction/summarize-serialized.ts";
import { buildBatchMessage, localTimeWithOffset, sameIds, selectBatch } from "./batch.ts";
import { ReportBatcher } from "./report-batcher.ts";
import { consoleLogger, realTimers, type DotLogger, type DotRuntimeDeps, type Timers } from "./deps.ts";
import { buildSessionContent, DEFAULT_DOT_BEHAVIOR } from "./prompt.ts";
import { replyStyleUpdateText, skillReadReferences, withSkillReadReferences } from "./skill-context.ts";
import { dispatchDotTool, stableStringify, type DotToolDeps } from "./tool-dispatch.ts";
import { abortedStream, costOf, estimateContextTokens, usageTokens } from "./stream.ts";
import {
  buildAgentTools,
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

/** 存记忆那一轮的平台通知（m3-spec 7.4，kind=compaction_flush）。 */
export const COMPACTION_FLUSH_TEXT = [
  "上下文快满了，平台马上要压缩：压缩后你只看得到系统提示词、你写的摘要和最近的一段原文。",
  "在这之前，把以后还用得上、还没有记下的东西存进记忆（memory_create、memory_update）：",
  '用户的偏好和约定、做过的决定和理由、踩过的坑、项目的情况。没有要存的就直接说"没有要存的"。',
  "这一轮只能用记忆工具，其他工具会被拒绝；不要回复用户、不要派活。",
].join("\n");
/**
 * 要接着做（resume）的压缩在存记忆那一轮之后失败：旧会话以存记忆那一轮结尾，平台追加这条通知再 continue()，
 * 让 Dot 接着做被打断的事，而不是停在存记忆那一轮的回复上、或者接着存记忆的对话（m3-spec 7.8，kind=compaction）。
 */
export const COMPACTION_FAILED_RESUME_TEXT = "这次压缩没有成功，上下文没有变。存记忆那一轮已经结束，现在所有工具都能用了：接着做压缩前没做完的事。";
/** 存记忆那一轮挡下记忆工具以外的调用时的理由（m3-spec 7.4）。 */
export const FLUSH_TOOL_BLOCK_TEXT = "压缩前这一轮只能用记忆工具";
/** 序列化的摘要请求在旧会话上留的占位（请求正文是整段对话的文字，不再存一遍）。 */
export const SERIALIZED_REQUEST_NOTE = "[平台] 用序列化的办法另发了一次摘要请求（系统提示词是摘要专用的，正文是这段对话的文字，这里不再存一遍）。";

const RUNAWAY_TEXT: Record<Exclude<DotPauseReason, "user">, string> = {
  runaway_tool_calls: "失控保护：这一批投递的工具调用次数达到上限，Dot 已暂停",
  runaway_model_requests: "失控保护：这一批投递的模型请求次数达到上限，Dot 已暂停",
  daily_cost: "失控保护：今天的花费达到上限，Dot 已暂停",
  // 里程碑 5（m5-spec 6.5）：花费上限的三种原因；后两种是外部大脑的（A 块），这个运行时不会用到。
  monthly_cost: "这个月的花费达到上限，Dot 已暂停",
  total_cost: "平台总的花费达到上限，Dot 已暂停",
  account_limit: "大脑的额度用完了，Dot 已暂停",
  builtin_tool: "大脑自带的工具被调用了，Dot 已暂停",
  // 里程碑 6（m6-spec 4.7）：全局暂停由 platform.pause 设，这个运行时不会用到。
  platform: "平台暂停了所有工作，Dot 已暂停",
};

/** 到了花费上限时 dot.pause 带的周期（m5-spec 6.5）；骨架的 capStatus 不给周期，就不带。 */
function capPeriod(cap: CapHit): { period?: string } {
  return cap.period === null ? {} : { period: cap.period };
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 拼进一条消息的东西：投递，和这一批带的状态板快照（没有附加状态更新时为 null）。 */
interface Carried {
  deliveryIds: string[];
  board: BoardSnapshot | null;
  replyStyleVersion?: number;
}

type TurnErrorKind = CommandPayload<"dot.turn.record">["errorKind"];

interface TurnAcc {
  id: string;
  /** 这一轮的用途（m3-spec 7.11、7.14 第 4 条）。 */
  purpose: DotTurnPurpose;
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

function newTurnAcc(id: string, purpose: DotTurnPurpose = "batch"): TurnAcc {
  return { id, purpose, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, toolCalls: 0, modelRequests: 0, contextTokens: null, memoryIds: [] };
}

type RunAbort =
  | { kind: "context_overflow"; message: string; tokens: number | null }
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

/**
 * 静默超长（m3-spec 7.9 第 3 种）：pi-ai 的 isContextOverflow 只认停止原因 stop（和 length 且没有输出）；
 * 带工具调用的回复（停止原因 toolUse）读数超过窗口同样算，spec 要求这时 resume=true。
 */
function silentOverflow(m: AssistantMessage, contextWindow: number): boolean {
  if (m.stopReason === "error" || m.stopReason === "aborted") return false;
  if (isContextOverflow(m, contextWindow)) return true;
  return m.stopReason === "toolUse" && m.usage.input + m.usage.cacheRead > contextWindow;
}

/** 记忆工具（m3-spec 5.2）：存记忆那一轮只放行它们（7.4）。 */
function isMemoryTool(name: string): boolean {
  return name.startsWith("memory_");
}

/**
 * 压缩打断了一段没有回复的输入（整体审查 races-1、races-2）：旧会话里存记忆那一批之前（没有存记忆的到末尾），
 * 最后一条进入上下文的消息（跳过 excluded 的、出错或中断的回复，种子不算）不是助手的回复。输入已经标为送达，
 * 却因为压缩没有回复：退避重试被打断、你暂停了正在跑的一轮、硬上限停下了这一轮、要接着做的自动压缩被手动压缩顶掉。
 * 返回那段输入从第几条开始（最后一条成功的助手回复之后；以工具结果开头时连同发出调用的助手消息，emergencyStartOrdinal）；
 * 没有这样的输入时为 null。只看库里的行，重启后算出来一样。
 * earlierFlushFrom：这个会话上早先失败的压缩的存记忆那一轮从第几条起。那一轮被截停时以存记忆的通知或工具结果结尾，
 * 不是没有回复的输入，跳过；它也是一道边界，它之前没有回复的输入归那次压缩的失败处理管（afterFailedCompaction）。
 */
export function interruptedInputFrom(
  rows: readonly DotMessage[],
  seedCount: number,
  flushFromOrdinal: number | null,
  earlierFlushFrom: readonly number[] = [],
): number | null {
  const skipped = earlierFlushFrom.filter((f) => f >= seedCount && (flushFromOrdinal === null || f < flushFromOrdinal)).map((f) => [f, flushRangeEnd(rows, f)] as const);
  let last: DotMessage | null = null;
  let lastGood = seedCount - 1;
  for (const r of rows) {
    if (r.ordinal < seedCount || r.excluded || (flushFromOrdinal !== null && r.ordinal >= flushFromOrdinal)) continue;
    if (skipped.some(([from, to]) => r.ordinal >= from && r.ordinal < to)) continue;
    if (r.role === "assistant" && isFailedAssistant(r.message as AgentMessage)) continue;
    if (!last || r.ordinal > last.ordinal) last = r;
    if (r.role === "assistant" && r.ordinal > lastGood) lastGood = r.ordinal;
  }
  for (const [, to] of skipped) lastGood = Math.max(lastGood, to - 1);
  if (!last || last.role === "assistant" || last.ordinal <= lastGood) return null;
  return emergencyStartOrdinal(rows, lastGood + 1, seedCount);
}

/**
 * 存记忆那一轮（从 from 那条通知起）在哪儿结束：之后第一条进入上下文的、不是助手回复也不是工具结果的消息
 * （失败后接着做的通知、新的一批投递）；一直到末尾的为 Infinity。
 */
function flushRangeEnd(rows: readonly DotMessage[], from: number): number {
  let end = Infinity;
  for (const r of rows) {
    if (r.ordinal > from && r.ordinal < end && !r.excluded && r.role !== "assistant" && r.role !== "toolResult") end = r.ordinal;
  }
  return end;
}

/** 一条消息的文字（字符串内容或各段文字连起来）。 */
function plainText(m: unknown): string {
  const content = (m as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: { type?: string; text?: unknown }) => (c.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
}

/** 存记忆那一批之后已经有压缩失败后接着做的平台通知（COMPACTION_FAILED_RESUME_TEXT，进入上下文的）。 */
function hasResumeNotice(rows: readonly DotMessage[], flushFromOrdinal: number): boolean {
  return rows.some((r) => r.ordinal >= flushFromOrdinal && !r.excluded && r.role !== "assistant" && plainText(r.message).includes(COMPACTION_FAILED_RESUME_TEXT));
}

/** runtime 自己发起的压缩（m3-spec 7.1、7.9）：触发原因、要不要在新会话上接着做、发起时的估算。 */
interface PendingCompact {
  trigger: "threshold" | "emergency";
  resume: boolean;
  tokens: number | null;
}

/** 存记忆那一轮的计数和上限（m3-spec 7.4）。cut：被截停（到了上限、硬上限、暂停）。 */
interface FlushRun {
  requests: number;
  toolCalls: number;
  maxRequests: number;
  maxToolCalls: number;
  cut: boolean;
}

/** 压缩的一步做完了怎么办：接着看下一步、等清除泄露内容做完再来、整个结束。 */
type StepOutcome = "next" | "suspended" | "done";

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
  private readonly reportBatcher: ReportBatcher;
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
  /** 正式 Agent 的 state.messages 开头几条是 pi 自己的（系统提示词和工具集那条），之后才是会话的消息。 */
  private leading = 0;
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

  // 压缩（m3-spec 第 7 节、7.14）
  /** 这一轮里决定要压缩（finishTurn 停下、静默超长、请求前超过硬上限、供应商报超长）：一轮结束后提交 dot.compact。 */
  private pendingCompact: PendingCompact | null = null;
  /** 到触发点的自动压缩被拒绝了（每小时上限、失败次数）：这一批里不再试，下一批投递进来、或者换了会话再试。 */
  private thresholdSuppressed = false;
  /** 下一轮（ensureTurn）的用途：存记忆那一轮是 memory_flush。 */
  private turnPurpose: DotTurnPurpose = "batch";
  /** 存记忆那一轮正在跑（m3-spec 7.4）。 */
  private flush: FlushRun | null = null;
  /** 正在发摘要请求的影子 Agent（停止时中止它）。 */
  private shadow: PiAgent | null = null;
  /** 序列化的摘要请求的中止开关（停止时中止它）。 */
  private summaryAbort: AbortController | null = null;
  /** 正在执行的 dot.compact 动作的中止信号（执行器关停时中止）。 */
  private compactSignal: AbortSignal | null = null;
  /** 正在执行的 dot.compact 动作（whenSettled 等它）。 */
  private readonly compactTasks = new Set<Promise<unknown>>();
  /**
   * 压缩期间花过钱（存记忆那一轮、摘要请求）：压缩结束时，有排着的信息搜集就补查一次日花费（整体审查 races-3），
   * 和 spentInPump 一个意思（压缩的请求不在抽水里）。
   */
  private compactionSpent = false;
  /**
   * 上一次拆掉时正式 Agent 所在的会话（teardown 记下；因为 paused / error / context_full 拆掉时清空）。
   * build() 建的是它压缩出来的新会话时，同一批投递接着做，每批的计数不清零（整体审查 cost-1，D-157）。
   */
  private lastSessionId: string | null = null;
  /** 为哪个会话发起过"大脑不一致"的接替（每个会话每次启动一次，和外部大脑的运行时一样，m5-spec 2.3）。 */
  private handoverAsked: string | null = null;

  // "没有变化"（D-140）：查询的键 → 查询时的变化计数
  private memo = new Map<string, number>();
  private changeSeq = 0;

  constructor(dotId: string, deps: DotRuntimeDeps) {
    this.dotId = dotId;
    this.deps = deps;
    this.reportBatcher = new ReportBatcher(deps.sink, () => {
      try { this.deliverBatch(false); }
      catch (err) { this.log.error(`Dot ${this.dotId} 合并汇报失败`, err); }
    });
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

  /**
   * dot.compact 动作（m3-spec 7.2、7.10、8.5）：先等这一轮和它的提交都结束（Dot.compacting=true 以后不再取新批，7.14），
   * 再按 DotCompaction 的 status 一步步做：存记忆（7.4）→ 生成摘要（7.5）→ 换会话（7.6）。重启后照 status 接着做。
   * 每一步在串行队列里做，清除泄露内容（suspend）只会落在两步之间；停下期间等 resume 再接着做（7.14 第 7 条）。
   * 失败时提交 dot.compaction.fail 后正常返回，不让执行器重试（8.5）。停止了（关机）抛错：执行器放弃这次执行，重启后重跑。
   */
  async compact(compactionId: string, signal?: AbortSignal): Promise<void> {
    const task = this.runCompaction(compactionId, signal);
    this.compactTasks.add(task);
    try {
      await task;
    } finally {
      this.compactTasks.delete(task);
    }
  }

  private async runCompaction(compactionId: string, signal: AbortSignal | undefined): Promise<void> {
    const onAbort = () => {
      this.shadow?.abort();
      this.summaryAbort?.abort();
      if (this.flush) this.agent?.abort();
    };
    signal?.addEventListener("abort", onAbort);
    this.compactSignal = signal ?? null;
    try {
      // 手动压缩时可能正跑着一轮：等它自然结束（不中途打断，7.12）。自动压缩是一轮结束时自己提交的，马上返回。
      // 执行器关停（signal 中止）时不再等：抛错，执行器放弃这次执行，重启后重跑；那一轮由随后的 DotRuntime.stop() 中止。
      await untilAborted(this.whenIdle(), signal);
      for (;;) {
        if (this.stopped || signal?.aborted) throw new Error("DotRuntime 已经停止");
        await untilAborted(this.untilResumed(), signal);
        if (this.stopped) throw new Error("DotRuntime 已经停止");
        const step = await this.serial(async () => {
          const r = await this.compactStep(compactionId);
          // 结束了（换完会话、失败，或者别处已经记了失败）：失败的在同一步里补上接着做的通知（afterFailedCompaction），
          // 不让中途的对齐（dot.wake）先在旧会话上取新批。
          if (r === "done") {
            const c = this.deps.store.get("dotCompactions", compactionId);
            if (c?.status === "failed") await this.afterFailedCompaction(c.sessionId);
          }
          return r;
        });
        if (step === "done") break;
      }
    } catch (err) {
      // 不是关停，是这次动作失败（执行器重试，最后由结果处理记失败，m3-spec 8.5）：内存里的正式 Agent 不一定和库对得上，
      // 下一次对齐按库重建，重建时补上接着做的通知（整体审查 restart-resume-notice-lost）。
      if (!this.stopped && !signal?.aborted) this.needsRebuild = true;
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (this.compactSignal === signal) this.compactSignal = null;
    }
    // 换完会话或失败、compacting 回到 false：照常对齐（新会话建 Agent 续跑，失败的在旧会话上接着做，暂停的拆掉）。
    await this.reconcile();
    // 压缩期间信息搜集的用量变了（checkInfoCost 那时跳过了），或者压缩自己花了钱、还有排着的信息搜集：补查一次日花费
    // （整体审查 races-3，"挡住"和"暂停并通知你"成对）。对齐后接着跑的，checkInfoCost 再推迟到抽水结束。
    const spent = this.compactionSpent;
    this.compactionSpent = false;
    if (this.infoCostDeferred || (spent && this.hasQueuedInfoTasks())) {
      this.infoCostDeferred = false;
      this.noteInfoCost();
    }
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
    const dot = this.dot();
    // 压缩期间不因日花费暂停（m3-spec 7.7、7.14 第 5 条）：记下，压缩结束时（runCompaction）补查（整体审查 races-3）。
    if (dot?.compacting) {
      this.infoCostDeferred = true;
      return;
    }
    if (!dot || dot.status !== "idle" || dot.rotating) return;
    const cap = this.capHit();
    if (!cap) return;
    this.costPausing = true;
    void this.submit(ids.dotPause(this.deps.ids.newId("dotTurn")), "runtime", {
      type: "dot.pause",
      payload: { dotId: this.dotId, reason: cap.reason, dotTurnId: null, ...capPeriod(cap) },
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
    // 正在做的压缩：中止摘要请求和存记忆那一轮，压缩那一步结束后 compact() 抛错，重启后接着做（7.10）。
    this.shadow?.abort();
    this.summaryAbort?.abort();
    if (this.flush) this.agent?.abort();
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

  /** 等抽水、命令提交、对齐都停下来，正在做的压缩也做完（测试和集成用）。 */
  async whenSettled(): Promise<void> {
    for (;;) {
      await this.whenIdle();
      if (this.compactTasks.size === 0) return;
      await Promise.allSettled(this.compactTasks);
    }
  }

  /** 等抽水、命令提交、对齐都停下来（压缩开始前等这一轮跑完，m3-spec 7.2）。 */
  async whenIdle(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c;
      if (this.reportBatcher.pending) {
        await this.reportBatcher.pending;
        continue;
      }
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
    this.deliverBatch(true);
  }

  private deliverBatch(coalesceReports: boolean): void {
    const agent = this.agent;
    const session = this.session;
    if (!agent || !session || !this.model || this.stopped || this.runAbort || this.isBlocked()) return;
    if (this.dot()?.compacting) {
      // 压缩期间不取新批（m3-spec 7.14 第 1 条）：还在 pi 插话队列里的那一批拿回来，投递留在库里，换完会话后送进新会话。
      if (this.queued && agent.peekQueuedMessages().includes(this.queued.message)) {
        agent.clearSteeringQueue();
        this.queued = null;
      }
      return;
    }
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
    if (coalesceReports && this.reportBatcher.hold(rows)) return;
    if (this.queued && sameIds(this.queued.deliveryIds, deliveryIds)) {
      this.kick();
      return;
    }
    // 队列里那一批要换掉（D-163 第 3 点清空插话队列）：它带的快照模型不会看到，跟着丢掉，基线退回 takenBoard ?? 落库的基线。
    if (this.queued) agent.clearSteeringQueue();
    this.queued = null;
    const nowMs = this.deps.clock.nowMs();
    const { extras, board } = this.boardExtra(nowMs);
    const replyStyleVersion = this.pendingReplyStyleVersion();
    const message = buildBatchMessage(session.nonce, nowMs, rows, this.model, replyStyleVersion ? [...extras, { kind: "platform_notice", text: replyStyleUpdateText(DEFAULT_DOT_BEHAVIOR) }] : extras);
    agent.steer(message);
    const carried: Carried = { deliveryIds, board, ...(replyStyleVersion ? { replyStyleVersion } : {}) };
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
    return !dot || dot.rotating || BLOCKED_STATUSES.includes(dot.status) || dot.currentSessionId !== this.session?.id ||
      ((dot.status === "running" || dot.role === "chief") && hasManagedTurn(this.deps.store, dot.id));
  }

  private undelivered(): Delivery[] {
    return this.deps.store.find("deliveries", { dotId: this.dotId, status: ["pending", "held"] });
  }

  private async doReconcile(missingToolText = RESTART_TOOL_TEXT): Promise<void> {
    if (this.stopped || this.suspended) return;
    const dot = this.dot();
    if (dot?.compacting && !dot.rotating && dot.currentSessionId !== null) {
      // 压缩期间（m3-spec 7.14 第 2 条）：不拆 Agent（暂停了也先不拆，存记忆那一轮自己截停），不投递；
      // 没有正式 Agent 的（重启）照常重建、补工具结果，但不续跑（7.10）。从 paused / error / context_full 开始的不建。
      if (this.flush) return;
      // 命令一提交就不再取新批（7.12、7.14 第 1 条）：还在 pi 插话队列里的那一批拿回来，投递留在库里，换完会话后送进新会话。
      // deliver() 也会这样做，但它只在下一次投递变化时才被调用。
      const agent = this.agent;
      if (agent && this.queued && agent.peekQueuedMessages().includes(this.queued.message)) {
        agent.clearSteeringQueue();
        this.queued = null;
      }
      // 手动压缩时这一轮正在退避重试：不再等、不再重试，这一轮在抽水退出时记 aborted，输入留在上下文末尾（yieldToCompaction）。
      this.cancelSleep();
      // 手动压缩时还在跑的普通一轮，你暂停了（或被自动暂停）：中止它（压缩期间不拆 Agent，7.14 第 2 条），
      // 存记忆那一轮随后看到 paused 记 cut_short（7.7）。
      if (agent && this.turn && dot.status === "paused") agent.abort();
      const stale = !agent || this.needsRebuild || this.session?.id !== dot.currentSessionId;
      if (stale && !BLOCKED_STATUSES.includes(dot.status)) {
        await this.teardown();
        await this.build(dot, missingToolText);
      }
      return;
    }
    if (!dot || dot.rotating || dot.currentSessionId === null || BLOCKED_STATUSES.includes(dot.status)) {
      // 进入 paused / error / context_full、正在换会话：中止，清空内存里的两份记录（3.2 第 7 步）。
      await this.teardown();
      // 恢复以后是新的开始：每批的计数照常清零，不当成压缩后接着做的同一批（cost-1）。
      this.lastSessionId = null;
      return;
    }
    if (await this.askHandover(dot, dot.currentSessionId)) return;
    if (!this.agent || this.needsRebuild || this.session?.id !== dot.currentSessionId) {
      await this.teardown();
      await this.build(dot, missingToolText);
      return;
    }
    if (!sameModel(this.modelRef, apiModelOf(dot))) await this.switchModel(dot);
    this.deliver();
    // 压缩失败、resume 的在旧会话上接着做（m3-spec 7.8）。
    if (this.forceContinue) this.kick();
  }

  /**
   * 会话的大脑快照是 API、Dot 已经换成了外部大脑（换大脑时排的接替没做完，比如换会话那一步失败了）：发起接替
   * （m5-spec 2.3："新运行时发现会话的 brain 快照和 Dot 不一致，就发起接替"），每个会话每次启动一次。
   * 发起了返回 true（压缩期间不投递）；被拒绝、已经发起过的照常在旧会话上接着做。
   */
  private async askHandover(dot: Dot, sessionId: string): Promise<boolean> {
    if (dot.brain.kind === "api" || this.handoverAsked === sessionId) return false;
    const session = this.deps.store.get("dotSessions", sessionId);
    if (!session || session.brain.kind !== "api") return false;
    this.handoverAsked = sessionId;
    // 编号每次启动不同（重启后可以再发起一次）。
    const out = await this.submit(`cmd:dothandover:${sessionId}:${this.deps.ids.newId("dotTurn")}`, "runtime", {
      type: "dot.compact",
      payload: { dotId: this.dotId, trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null },
    });
    if (out.status === "accepted") return true;
    this.log.warn(`Dot ${this.dotId} 的大脑换成了 ${dot.brain.kind}，发起接替被拒绝，先在旧会话上接着做：${out.message}`);
    return false;
  }

  /** 换模型不换会话：下一次运行起生效，系统提示词和工具集不变。 */
  private async switchModel(dot: Dot): Promise<void> {
    try {
      const r = await this.deps.resolveModel(apiModelOf(dot));
      if (!this.agent) return;
      this.agent.state.model = r.model;
      this.agent.state.thinkingLevel = thinkingLevelOf(apiModelOf(dot).reasoning);
      this.model = r.model;
      this.apiKey = r.apiKey;
      this.modelRef = apiModelOf(dot);
      this.contextWindow = windowOfModel(apiModelOf(dot), r.model);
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
      resolved = await this.deps.resolveModel(apiModelOf(dot));
    } catch (err) {
      await this.failBuild(session, err);
      return;
    }
    const base = this.deps.streamSimple ?? (await defaultStreamSimple());
    if (gen !== this.gen || this.stopped) return;

    const agent = new PiAgent(this.agentOptions(gen, session, dot, resolved.model, base, () => this.apiKey, null));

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
    this.leading = agent.state.messages.length;
    agent.state.messages = [...agent.state.messages, ...restored];

    this.agent = agent;
    this.session = session;
    this.modelRef = apiModelOf(dot);
    this.model = resolved.model;
    this.apiKey = resolved.apiKey;
    this.contextWindow = windowOfModel(apiModelOf(dot), resolved.model);
    this.nextOrdinal = rows.length === 0 ? 0 : rows[rows.length - 1]!.ordinal + 1;
    this.needsRebuild = false;
    this.forceContinue = false;
    this.runAbort = null;
    this.pendingRunaway = null;
    this.retryAttempt = 0;
    this.pendingCompact = null;
    this.thresholdSuppressed = false;
    this.flush = null;
    this.turnPurpose = "batch";
    // 压缩出来的新会话、正式 Agent 刚才就在它的旧会话上：同一批投递接着做（要接着做的、带过去了没回复的输入），
    // 每批的计数不清零，一批投递仍受 modelRequestsPerBatch / toolCallsPerBatch 管（D-157，整体审查 cost-1）；
    // 下一批投递送进上下文时照常清零（onMessageEnd）。"没有变化"的缓存照样清掉：新会话里没有之前读到的结果。
    const continuing = session.compactionId !== null && session.parentSessionId !== null && session.parentSessionId === this.lastSessionId;
    if (continuing) this.memo.clear();
    else this.resetBatch();
    agent.subscribe((e) => this.onAgentEvent(gen, e));

    // 第 3 步：以出错或中断结尾的 assistant 消息标为不进入上下文；第 2 步：补工具结果。
    await this.excludeTrailingFailures(gen);
    if (gen !== this.gen) return;
    if (!(await this.fillMissingToolResults(gen, missingToolText))) return;

    // 第 4、5 步。压缩期间到此为止（m3-spec 7.10、7.14 第 6 条）：旧会话归 dot.compact 动作管。
    if (this.isBlocked() || this.dot()?.compacting) return;
    // 这个会话上最近一次压缩失败了、要接着做却还没有平台通知（重启前没来得及追加、由重启对账或结果处理记的失败）：补上（7.8）。
    await this.afterFailedCompaction(session.id);
    if (gen !== this.gen) return;
    this.deliver();
    // 压缩出来的新会话：resume 时直接 continue()（7.6），不是 resume 的（手动压缩、一轮结束时的自动压缩）等新投递。
    if (this.endsWithInput() && !this.holdAfterCompaction(session) && !this.endsInFailedFlush(session.id)) this.forceContinue = true;
    this.kick();
  }

  /**
   * 新会话是不接着做（resume=false）的压缩产生的、没有保留原文（cutOrdinal 为 null，只有种子），还没成功过一次请求：
   * 不因为以种子消息结尾就 continue()。例外是压缩打断了一段没有回复的输入（手动压缩打断了退避重试、从 error / context_full
   * 手动压缩、手动压缩时你暂停了正在跑的一轮、硬上限停下了这一轮；interruptedInputFrom 按旧会话的行算，重启后一样）：
   * 那段输入放得下时已经带进新会话（stepSwap，cutOrdinal 不为 null）；太大带不过去的，只以用户原话、摘要的形式在种子里。
   * 两种都照 m1-spec 3.10 第 5 步接着做（整体审查 races-1），不然这段输入已经标为送达、却要等下一条投递才有回复。
   */
  private holdAfterCompaction(session: DotSession): boolean {
    if (!session.compactionId || !session.contextTokensEstimated) return false;
    // 种子之后已经有了别的消息（新的投递；它的第一个请求被暂停、重启、出错打断了）：上下文不再以种子结尾，
    // 照 m1-spec 3.10 第 5 步接着做（整体审查的修正）。
    if (this.sessionRows(session.id).some((r) => r.ordinal >= session.seedCount && !r.excluded)) return false;
    const store = this.deps.store;
    const c = store.get("dotCompactions", session.compactionId);
    if (c === null || c.resume || c.cutOrdinal !== null) return false;
    const old = c.trigger === "emergency" ? null : store.get("dotSessions", c.sessionId);
    if (old === null) return true;
    return interruptedInputFrom(this.sessionRows(c.sessionId), old.seedCount, c.flushFromOrdinal, this.earlierFlushStarts(c.sessionId, c.id)) === null;
  }

  /**
   * 上下文以失败了的压缩的存记忆那一轮结尾（被截停时存记忆的通知或工具结果在最后）：要不要接着做归 afterFailedCompaction 管
   * （要接着做的、打断了输入的，追加通知后接着做；其他的等下一条投递），不照 m1-spec 3.10 第 5 步 continue()（整体审查的修正）。
   */
  private endsInFailedFlush(sessionId: string): boolean {
    const rows = this.sessionRows(sessionId);
    let lastLive = -1;
    for (const r of rows) if (!r.excluded && r.ordinal > lastLive) lastLive = r.ordinal;
    for (const x of this.deps.store.find("dotCompactions", { sessionId })) {
      const f = x.flushFromOrdinal;
      if (x.status === "failed" && f !== null && lastLive >= f && flushRangeEnd(rows, f) === Infinity) return true;
    }
    return false;
  }

  /** 这个会话上别的压缩（只可能是失败了的）存记忆那一轮从第几条起，给 interruptedInputFrom 跳过（整体审查的修正）。 */
  private earlierFlushStarts(sessionId: string, exceptId: string): number[] {
    const out: number[] = [];
    for (const x of this.deps.store.find("dotCompactions", { sessionId })) {
      if (x.id !== exceptId && x.flushFromOrdinal !== null) out.push(x.flushFromOrdinal);
    }
    return out;
  }

  /**
   * 正式 Agent 的选项（m3-spec 7.5 第 1 步）：影子 Agent 用同一个拼法，只换发请求的函数和 beforeToolCall，
   * 系统提示词、工具集、模型、思考级别、sessionId 都一样，请求负载逐字节一样（除了 disableContinuation）。
   */
  private agentOptions(
    gen: number,
    session: DotSession,
    dot: Dot,
    model: Model<any>,
    base: StreamFn,
    getApiKey: () => string | undefined,
    hooks: ShadowHooks | null,
  ): AgentOptions {
    const tools = buildAgentTools(session.tools, (name, toolCallId, params, signal) => this.execTool(gen, name, toolCallId, params, signal));
    return {
      initialState: {
        systemPrompt: session.systemPrompt,
        model,
        tools,
        thinkingLevel: thinkingLevelOf(apiModelOf(dot).reasoning),
      },
      streamFn: hooks?.streamFn ?? ((m, context, options) => this.streamRequest(gen, base, m, context, options)),
      getApiKey,
      beforeToolCall: hooks?.beforeToolCall ?? (async (ctx) => this.beforeToolCall(gen, ctx)),
      finishTurn: hooks?.finishTurn ?? ((turn: AgentTurnContext) => this.finishTurn(gen, turn)),
      sessionId: session.id,
      toolExecution: "parallel",
    };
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
    this.reportBatcher.cancel();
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
    this.pendingCompact = null;
    if (this.session) this.lastSessionId = this.session.id;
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

  private pendingReplyStyleVersion(): number | null {
    const session = this.session;
    if (!session || (this.deps.store.get("dotSessions", session.id)?.replyStyleVersion ?? 0) >= REPLY_STYLE_VERSION) return null;
    if (this.agent?.state.messages.some((message) => this.carried.get(message)?.replyStyleVersion === REPLY_STYLE_VERSION)) return null;
    return REPLY_STYLE_VERSION;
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
      // 压缩期间不开始普通的一轮（m3-spec 7.14 第 1 条）。
      if (this.dot()?.compacting) return this.yieldToCompaction();
      if (this.isBlocked()) return;
      const fromContext = this.forceContinue && this.endsWithInput();
      if (!agent.hasQueuedMessages() && !fromContext) return;
      this.forceContinue = false;
      try {
        // 重启后继续未完的正常任务也要收到更新；没有工作时不会为规则单独开请求。
        const replyStyleVersion = !agent.hasQueuedMessages() && fromContext ? this.pendingReplyStyleVersion() : null;
        if (replyStyleVersion && this.session && this.model) {
          const message = buildBatchMessage(this.session.nonce, this.deps.clock.nowMs(), [], this.model, [{ kind: "platform_notice", text: replyStyleUpdateText(DEFAULT_DOT_BEHAVIOR) }]);
          this.carried.set(message, { deliveryIds: [], board: null, replyStyleVersion });
          agent.state.messages = [...agent.state.messages, message];
          await this.onMessageEnd(gen, message);
          if (gen !== this.gen || this.isBlocked()) return;
        }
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
      const go = await this.afterRun(gen);
      if (gen !== this.gen) return;
      // 一轮结束时（m3-spec 7.1 第 1 处）、finishTurn 停下或者超长之后：要压缩就提交 dot.compact，不取下一批。
      if (await this.compactCheck(gen, go)) return;
      if (!go) {
        // 退避重试被压缩打断（doReconcile 取消了等待）：这一轮还开着，结束它。
        if (gen === this.gen && this.dot()?.compacting) await this.yieldToCompaction();
        return;
      }
    }
  }

  /**
   * 压缩开始了，普通的一轮停在这里（m3-spec 7.12、7.14 第 1、4 条）。正在退避重试的那一轮还开着（afterRun 重试时不结束它）：
   * 不再重试，记 aborted，不然存记忆那一轮会跑在这一轮里（ensureTurn 看到它还开着），记不成 memory_flush。
   * 没有回复的输入留在上下文末尾，换完会话后照"以输入结尾就接着做"处理（holdAfterCompaction）。
   */
  private async yieldToCompaction(): Promise<void> {
    this.forceContinue = false;
    this.retryAttempt = 0;
    if (this.turn && !this.flush) await this.endTurn("aborted", "开始压缩，这一轮停在这里，压缩后接着做");
  }

  /** 到了触发点的自动压缩这时候能不能发起（m3-spec 7.1、7.8）。 */
  private thresholdAllowed(): boolean {
    if (this.thresholdSuppressed || this.flush || this.runAbort || this.pendingRunaway) return false;
    const dot = this.dot();
    return dot !== null && !dot.compacting && !dot.rotating && !BLOCKED_STATUSES.includes(dot.status);
  }

  /** 触发点（m3-spec 7.1）：和网页上显示的同一个算法（http/memory-reads.ts）。 */
  private triggerTokens(): number {
    return compactionTriggerOf(this.deps.store.settings().usage, this.contextWindow);
  }

  /** 正式 Agent 现在的上下文估算（最近一次读数加上之后的消息，m3-spec 7.1）。 */
  private estimateNow(): number {
    return estimateContextTokens((this.agent?.state.messages ?? []) as Message[]);
  }

  /**
   * pi-agent-core 的 finishTurn（m3-spec 7.1 第 2 处、7.9 静默超长）：一次模型回复和它的工具结果都处理完以后调用。
   * 已经决定要压缩（静默超长）、或者估算到了触发点而这一轮还要继续（回复里有工具调用），让这一轮在这里停下。
   * 存记忆那一轮不检查（7.1）。
   */
  private finishTurn(gen: number, turn: AgentTurnContext): AgentTurnDecision | undefined {
    if (gen !== this.gen || this.flush) return undefined;
    if (this.pendingCompact) return { action: "end" };
    if (toolCallsOf(turn.message).length === 0 || !this.thresholdAllowed()) return undefined;
    const tokens = this.estimateNow();
    if (tokens < this.triggerTokens()) return undefined;
    this.pendingCompact = { trigger: "threshold", resume: true, tokens };
    return { action: "end" };
  }

  /**
   * 一次运行结束后看要不要压缩（m3-spec 7.1、7.9）：这一轮里决定了的（finishTurn、静默超长、超长）提交；
   * 这一轮正常结束（turnEnded）时估算到了触发点也提交。提交了（或者已经在压缩）返回 true：不取下一批。
   */
  private async compactCheck(gen: number, turnEnded: boolean): Promise<boolean> {
    const session = this.session;
    if (!session || gen !== this.gen) return false;
    let pc = this.pendingCompact;
    this.pendingCompact = null;
    if (!pc && turnEnded && !this.turn && this.thresholdAllowed()) {
      const tokens = this.estimateNow();
      if (tokens >= this.triggerTokens()) pc = { trigger: "threshold", resume: false, tokens };
    }
    if (!pc) return false;
    const dot = this.dot();
    if (!dot || dot.rotating) return false;
    // 你手动压缩的已经在做：它会处理（7.12）。
    if (dot.compacting) return true;
    // 编号用旧会话最后一条消息的序号（在库里，重启后不变，8.1）。
    const ordinal = Math.max(this.nextOrdinal - 1, 0);
    const out = await this.submit(ids.dotCompactRequest(session.id, ordinal), "runtime", {
      type: "dot.compact",
      payload: {
        dotId: this.dotId,
        trigger: pc.trigger,
        resume: pc.resume,
        tokensEstimate: pc.tokens === null ? null : Math.max(0, Math.round(pc.tokens)),
        contextWindow: this.contextWindow > 0 ? this.contextWindow : null,
      },
    });
    if (out.status === "accepted") return true;
    this.log.warn(`Dot ${this.dotId} 发起压缩被拒绝：${out.message}`);
    if (pc.trigger === "threshold") {
      // 每小时上限、失败次数到了：这一批里不再试（下一批投递进来、换了会话再试），照常接着做。
      this.thresholdSuppressed = true;
      if (pc.resume && this.endsWithInput()) this.forceContinue = true;
      return false;
    }
    return true;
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
      // 请求前估算超过硬上限（m3-spec 7.9 第 2 种）：这一轮中止，接着紧急压缩，换完会话接着做。
      if (info.kind === "context_overflow") this.pendingCompact = { trigger: "emergency", resume: true, tokens: info.tokens };
    } else if (failure) {
      message = failure.errorMessage ?? (failure.stopReason === "aborted" ? "运行被中止" : "模型调用失败");
      if (failure.stopReason === "aborted") kind = "aborted";
      else if (isContextOverflow(failure, this.contextWindow)) {
        // 供应商报超长（m3-spec 7.9 第 1 种）：Dot 不再进 context_full，接着紧急压缩。
        kind = "context_overflow";
        this.pendingCompact = { trigger: "emergency", resume: true, tokens: this.estimateNow() };
      } else if (isRetryableAssistantError(failure)) {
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
    this.turn = newTurnAcc(id, this.turnPurpose);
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
    // 一批投递送进上下文：每批的计数清零（D-157）；被拒绝过的自动压缩这一批再试（m3-spec 7.8）。
    if (deliveryIds.length > 0) {
      this.resetBatch();
      this.thresholdSuppressed = false;
    }
    if (message.role === "assistant") {
      this.ordinals.set(message, ordinal);
      // 静默超长（m3-spec 7.9 第 3 种）：正常结束的回复，读数却超过窗口。回复照常保留，finishTurn 让这一轮停下，紧急压缩。
      // 它的读数不算"成功过一次请求"（不记 contextTokens）：不然这一轮结束时 contextTokensEstimated 变成 false，
      // 紧急压缩出来的新会话第一次请求就静默超长时绕过"一次输入只试一次"，一直紧急压缩下去（整体审查 cost-2）。
      const overflow = this.contextWindow > 0 && silentOverflow(message, this.contextWindow);
      this.accumulate(message, !overflow);
      if (!this.flush && !this.pendingCompact && overflow) {
        this.pendingCompact = { trigger: "emergency", resume: toolCallsOf(message).length > 0, tokens: usageTokens(message.usage) };
      }
    }
    // 快照随这条消息落库，和标记送达在同一个事务里（m2-spec 3.3，D-163 第 2 点）；没附状态更新的不带。
    const out = await this.submit(ids.dotMessageAppend(session.id, ordinal), "runtime", {
      type: "dot.message.append",
      payload: { dotId: this.dotId, sessionId: session.id, ordinal, role: message.role, message, deliveryIds, excluded: false, ...(board ? { board } : {}), ...(carried?.replyStyleVersion ? { replyStyleVersion: carried.replyStyleVersion } : {}) },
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

  /** 把一次回复的用量记进这一轮。reading=false：读数不记（静默超长的回复）。 */
  private accumulate(m: AssistantMessage, reading = true): void {
    const t = this.turn;
    const u = m.usage;
    if (!t || !u) return;
    t.input += u.input;
    t.output += u.output;
    t.cacheRead += u.cacheRead;
    t.cacheWrite += u.cacheWrite;
    if (this.model) t.cost += costOf(this.model, u);
    if (reading && !isFailedAssistant(m)) {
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
        purpose: t.purpose,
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
    // 存记忆那一轮走压缩用的请求检查（m3-spec 7.14 第 5 条）：不查失控保护和日花费，不写 runAbort。
    // 手动压缩时还在跑的普通一轮不是压缩的请求，照常查失控保护、日花费和暂停（checkBeforeRequest）。
    const refusal = this.flush ? this.checkFlushRequest(this.flush, context) : this.checkBeforeRequest(context);
    if (refusal) return abortedStream(model, refusal, now);
    this.spentInPump = true;
    if (this.flush) this.compactionSpent = true;
    if (!this.flush) this.batch.modelRequests++;
    if (this.turn) this.turn.modelRequests++;
    return base(model, context, { ...options, cacheRetention: "long" });
  }

  /** 估算超过硬上限时返回估算和上限（窗口为 0 时不查，m3-spec 7.1）。 */
  private hardLimit(context: TranscriptContext): { estimate: number; hard: number } | null {
    if (this.contextWindow <= 0) return null;
    const estimate = estimateContextTokens(context.messages);
    const hard = this.deps.store.settings().usage.hardFraction * this.contextWindow;
    return estimate > hard ? { estimate, hard } : null;
  }

  private hardLimitText(context: TranscriptContext): string | null {
    const h = this.hardLimit(context);
    if (!h) return null;
    const pct = Math.round(this.deps.store.settings().usage.hardFraction * 100);
    return `上下文估算约 ${h.estimate} token，超过上限 ${Math.floor(h.hard)}（窗口 ${this.contextWindow} 的 ${pct}%）`;
  }

  /**
   * 存记忆那一轮的请求检查（m3-spec 7.4）：暂停了、请求次数到了 flushMaxModelRequests、超过硬上限就截停（cut_short），
   * 不写 runAbort、不转紧急压缩。
   */
  private checkFlushRequest(f: FlushRun, context: TranscriptContext): string | null {
    if (f.cut) return "存记忆那一轮已经截停";
    if (this.dot()?.status === "paused") {
      f.cut = true;
      return "Dot 已暂停，存记忆那一轮截停";
    }
    if (f.requests >= f.maxRequests) {
      f.cut = true;
      return `存记忆那一轮的模型请求达到上限（${f.maxRequests} 次），截停`;
    }
    const hard = this.hardLimitText(context);
    if (hard) {
      f.cut = true;
      return `${hard}，存记忆那一轮截停`;
    }
    f.requests++;
    return null;
  }

  /** 返回拒绝的原因（这次请求不发），或者 null。 */
  private checkBeforeRequest(context: TranscriptContext): string | null {
    const s = this.deps.store.settings();
    if (this.runAbort) return this.runAbort.message;
    if (this.pendingRunaway) return this.triggerRunaway(this.pendingRunaway);
    if (this.batch.modelRequests >= s.runaway.modelRequestsPerBatch) return this.triggerRunaway("runaway_model_requests");
    // 花费上限一律问 core 的 capStatus（m5-spec 6.3、6.5）：骨架只有日上限，C 块扩成日、月、总三种。
    const cap = this.capHit();
    if (cap) return this.triggerRunaway(cap.reason, cap);
    const dot = this.dot();
    if (dot?.compacting) {
      // 手动压缩时还在跑的普通一轮（7.12）：压缩期间不拆 Agent，暂停了在这里停下（doReconcile 也会中止它）；
      // 超过硬上限只停下这一轮，不写 runAbort、不转紧急压缩：已经在压缩了，摘要会按 7.5 选办法。
      if (dot.status === "paused") return "Dot 已暂停，这一轮停在这里";
      const hard = this.hardLimitText(context);
      if (hard) return `${hard}，正在压缩，这一轮停在这里`;
      return null;
    }
    const h = this.hardLimit(context);
    if (h) {
      // 取完一批、发出之前超过硬上限（m3-spec 7.1 第 3 处、7.9 第 2 种）：这一轮中止，紧急压缩。
      const message = `${this.hardLimitText(context)}，转紧急压缩`;
      this.runAbort = { kind: "context_overflow", message, tokens: Math.round(h.estimate) };
      return message;
    }
    return null;
  }

  /** 触发失控保护：先 abort()，再提交 dot.pause（3.7）。 */
  private triggerRunaway(reason: Exclude<DotPauseReason, "user">, cap: CapHit | null = null): string {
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
      payload: { dotId: this.dotId, reason, dotTurnId: this.turn?.id ?? null, ...(cap ? capPeriod(cap) : {}) },
    }).then((out) => {
      if (out.status === "rejected") this.log.error(`Dot ${this.dotId} 自动暂停被拒绝：${out.message}`);
    });
    return message;
  }

  /**
   * 这个 Dot 到了哪一种花费上限（m5-spec 6.3）：core 的 capStatus，加上这一轮到目前为止的花费（手上的值比存下的新，
   * 存下的那一版跳过）。骨架里 capStatus 只看今天的花费（m2-spec 3.7：Dot 自己的轮次加它发起的信息搜集，按开始时间的本地日期，
   * 走 dot_turns(dot_id, started_at)、info_tasks(dot_id, started_at, cost_usd) 索引，不读出行，D-03）。
   */
  private capHit(): CapHit | null {
    return capStatus(this.deps.store, this.dotId, this.deps.clock.nowMs(), { extraUsd: this.turn?.cost ?? 0, skipTurnId: this.turn?.id ?? null });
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
    const f = this.flush;
    const limit = this.deps.store.settings().runaway.toolCallsPerBatch;
    if (f) {
      // 存记忆那一轮只放行记忆工具（m3-spec 7.4，平台强制）；flushMaxToolCalls 代替每批的上限。
      if (!isMemoryTool(ctx.toolCall.name)) return { block: true, reason: FLUSH_TOOL_BLOCK_TEXT };
      if (f.cut) return { block: true, reason: "存记忆那一轮已经截停，这个调用没有执行", terminate: true };
      if (f.toolCalls >= f.maxToolCalls) {
        f.cut = true;
        return { block: true, reason: `存记忆那一轮的工具调用达到上限（${f.maxToolCalls} 次），这个调用没有执行`, terminate: true };
      }
      f.toolCalls++;
    } else if (this.batch.toolCalls >= limit) {
      // 这一批的工具调用到了上限：不执行，等这批工具结束、下一次请求前 abort 并暂停。
      this.pendingRunaway ??= "runaway_tool_calls";
      return { block: true, reason: `失控保护：这一批投递的工具调用已达上限（${limit} 次），这个调用没有执行，Dot 将暂停` };
    }
    const ordinal = this.ordinals.get(ctx.assistantMessage);
    const index = toolCallsOf(ctx.assistantMessage).indexOf(ctx.toolCall);
    if (ordinal === undefined || index < 0) return { block: true, reason: "内部错误：找不到这个工具调用所在的消息，没有执行" };
    if (!f) this.batch.toolCalls++;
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
    // 共用的工具执行（m5-spec 2.6）。按调用方的身份查工具表（m2-spec 3.1）。M1 留下的 Dot 没有 role，一律是专业 Dot。
    // 门控（存记忆、失控计数）在 beforeToolCall 里判过了。命令编号由平台生成：会话编号 + 消息序号 + 调用序号（3.6、D-163）。
    const out = await dispatchDotTool(
      {
        deps: this.toolDeps,
        dot,
        session,
        role: dot.role ?? "specialist",
        commandId: () => (pos ? ids.dotToolCommand(session.id, pos.ordinal, pos.index) : null),
        memo: { map: this.memo, seq: () => this.changeSeq },
        onMemoryUsed: (memoryId) => this.noteMemoryUsed(memoryId),
      },
      name,
      params,
    );
    // 出错的文字已经转义过（toolErrorText），execTool 再转义一次不变。
    if (out.isError) throw new Error(out.text);
    return out.text;
  }

  /** 工具执行的依赖（tool-dispatch.ts）：改动类工具以 actor=dot 提交。 */
  private get toolDeps(): DotToolDeps {
    const d = this.deps;
    return {
      store: d.store,
      clock: d.clock,
      workspaceRead: d.workspaceRead,
      docDiff: d.docDiff,
      readTextFile: d.readTextFile,
      ...(d.dataDir !== undefined ? { dataDir: d.dataDir } : {}),
      ...(d.redactText ? { redactText: d.redactText } : {}),
      submit: (commandId, body) => this.submit(commandId, "dot", body),
    };
  }

  // ================= 压缩（m3-spec 第 7 节） =================

  /** 关停了（DotRuntime 停止、执行器中止这次动作）：压缩不记失败，抛错，重启后接着做（7.10）。 */
  private cancelled(): boolean {
    return this.stopped || this.compactSignal?.aborted === true;
  }

  /** 按 DotCompaction 的 status 做一步（在串行队列里）。 */
  private async compactStep(compactionId: string): Promise<StepOutcome> {
    // 清除泄露内容期间不提交（7.14 第 7 条）：等 resume 之后按改写后的数据库再来。
    if (this.suspended) return "suspended";
    if (this.cancelled()) throw new Error("DotRuntime 已经停止");
    const c = this.deps.store.get("dotCompactions", compactionId);
    if (!c || COMPACTION_TERMINAL.includes(c.status)) return "done";
    const dot = this.dot();
    if (!dot) return "done";
    if (dot.currentSessionId !== c.sessionId) return this.failCompaction(c, "会话已经换过了", false);
    try {
      switch (c.status) {
        case "saving_memory":
          return await this.stepFlush(c, dot);
        case "summarizing":
          return await this.stepSummarize(c, dot);
        case "swapping":
          return await this.stepSwap(c, dot);
        default:
          return "done";
      }
    } catch (err) {
      if (this.cancelled()) throw err;
      this.log.error(`Dot ${this.dotId} 压缩 ${compactionId} 出错`, err);
      const cur = this.deps.store.get("dotCompactions", compactionId);
      if (!cur || COMPACTION_TERMINAL.includes(cur.status)) return "done";
      return this.failCompaction(cur, `压缩出错：${errText(err)}`, cur.trigger === "emergency");
    }
  }

  /**
   * 这次压缩失败（m3-spec 7.8、7.9）：提交 dot.compaction.fail。紧急压缩的进 context_full。
   * 接着做（通知、continue()）由 afterFailedCompaction 在同一步里做（runCompaction），重启、别处记的失败也走它。
   */
  private async failCompaction(c: DotCompaction, error: string, toContextFull: boolean): Promise<StepOutcome> {
    if (this.cancelled()) throw new Error("DotRuntime 已经停止");
    this.log.warn(`Dot ${this.dotId} 压缩 ${c.id} 失败：${error}`);
    const out = await this.submit(ids.dotCompactionFail(c.id), "runtime", {
      type: "dot.compaction.fail",
      payload: { compactionId: c.id, error, toContextFull },
    });
    if (out.status === "rejected") {
      const cur = this.deps.store.get("dotCompactions", c.id);
      if (cur && COMPACTION_TERMINAL.includes(cur.status)) return "done";
      throw new Error(`记录压缩失败被拒绝：${out.message}`);
    }
    return "done";
  }

  /**
   * 压缩失败之后（m3-spec 7.8；整体审查 races-2、restart-resume-notice-lost）：要接着做的——resume 的，或者压缩打断了一段
   * 没有回复的输入（interruptedInputFrom）——在旧会话上接着做。存记忆那一轮跑过的，旧会话以存记忆那一轮结尾：先追加平台通知
   * （COMPACTION_FAILED_RESUME_TEXT，已经有了的不再追加），让 Dot 回到被打断的事上；正式 Agent 在这个会话上、以输入结尾时 continue()。
   * 只看库里的行，所以不管失败是谁记的（runtime 自己、重启对账、dot.compact 动作失败后的结果处理），也不管记了失败之后、
   * 追加通知之前有没有崩溃，压缩结束时（runCompaction）或下一次 build() 都会补上。紧急压缩不存记忆，失败进 context_full，不在这里。
   * Dot 挡住（paused / error / context_full）时不做：恢复后重建时再来。
   */
  private async afterFailedCompaction(sessionId: string): Promise<void> {
    const dot = this.dot();
    if (!dot || dot.currentSessionId !== sessionId || dot.compacting || dot.rotating || BLOCKED_STATUSES.includes(dot.status)) return;
    const store = this.deps.store;
    const c = store.find("dotCompactions", { sessionId }, { orderBy: "startedAt", desc: true, limit: 1 })[0];
    if (!c || c.status !== "failed") return;
    const session = store.get("dotSessions", sessionId);
    if (!session) return;
    const rows = this.sessionRows(sessionId);
    if (!c.resume && interruptedInputFrom(rows, session.seedCount, c.flushFromOrdinal, this.earlierFlushStarts(sessionId, c.id)) === null) return;
    if (c.flushFromOrdinal !== null && !hasResumeNotice(rows, c.flushFromOrdinal)) await this.appendResumeNotice(sessionId);
    if (this.agent && this.session?.id === sessionId && !this.needsRebuild && this.endsWithInput()) this.forceContinue = true;
  }

  /**
   * 压缩失败后接着做的平台通知（COMPACTION_FAILED_RESUME_TEXT）：不是投递，deliveryIds 为空；角色照存记忆那条通知的规则。
   * 正式 Agent 在这个会话上时一起追加进它的上下文；没有正式 Agent 的（暂停了）只落库，恢复后重建时以它结尾、照常续跑。
   */
  private async appendResumeNotice(sessionId: string): Promise<void> {
    const session = this.deps.store.get("dotSessions", sessionId);
    if (!session || this.dot()?.currentSessionId !== sessionId) return;
    const onAgent = this.agent !== null && this.session?.id === sessionId && !this.needsRebuild;
    const rows = this.deps.store.dotMessages(sessionId, -1, 100_000);
    let ordinal = rows.length === 0 ? 0 : rows[rows.length - 1]!.ordinal + 1;
    if (onAgent) ordinal = Math.max(ordinal, this.nextOrdinal);
    const nowMs = this.deps.clock.nowMs();
    const text = renderBatch(session.nonce, localTimeWithOffset(nowMs), [], [{ kind: "compaction", text: COMPACTION_FAILED_RESUME_TEXT }]);
    const model = onAgent ? this.model : null;
    const compat = (model as { compat?: { supportsMidConvoSystemMessages?: boolean } } | null)?.compat;
    const message: AgentMessage =
      compat?.supportsMidConvoSystemMessages === true ? { role: "system", content: text, timestamp: nowMs } : { role: "user", content: [{ type: "text", text }], timestamp: nowMs };
    const out = await this.submit(ids.dotMessageAppend(sessionId, ordinal), "runtime", {
      type: "dot.message.append",
      payload: { dotId: this.dotId, sessionId, ordinal, role: message.role, message, deliveryIds: [], excluded: false },
    });
    if (out.status === "rejected") {
      this.log.warn(`Dot ${this.dotId} 追加压缩失败的通知被拒绝：${out.message}`);
      return;
    }
    if (onAgent && this.agent && this.session?.id === sessionId) {
      this.agent.state.messages = [...this.agent.state.messages, message];
      this.nextOrdinal = Math.max(this.nextOrdinal, ordinal + 1);
    }
  }

  /** 推进阶段（dot.compaction.update，编号 cmd:dotcmp:<编号>:<阶段>，8.1）。被拒绝时抛错。 */
  private async advance(c: DotCompaction, patch: Omit<CommandPayload<"dot.compaction.update">, "compactionId">): Promise<void> {
    const out = await this.submit(ids.dotCompactionPhase(c.id, patch.status), "runtime", {
      type: "dot.compaction.update",
      payload: { compactionId: c.id, ...patch },
    });
    if (out.status === "rejected") throw new Error(`推进压缩阶段被拒绝：${out.message}`);
  }

  /** 一个会话的全部消息（含 excluded 的），按序号。 */
  private sessionRows(sessionId: string): DotMessage[] {
    const rows: DotMessage[] = [];
    for (let after = -1; ; ) {
      const page = this.deps.store.dotMessages(sessionId, after, 500);
      if (page.length === 0) break;
      rows.push(...page);
      after = page[page.length - 1]!.ordinal;
    }
    return rows;
  }

  /** 旧会话里最后一条成功的助手回复的序号（种子之后，跳过 excluded 的）；没有时是 seedCount - 1。 */
  private lastGoodAssistant(rows: readonly DotMessage[], seedCount: number): number {
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      if (r.ordinal < seedCount) break;
      if (r.excluded || r.role !== "assistant") continue;
      if (!isFailedAssistant(r.message as AgentMessage)) return r.ordinal;
    }
    return seedCount - 1;
  }

  /**
   * 第一步：存记忆（m3-spec 7.4）。在正式 Agent 上追加一条平台通知（kind=compaction_flush），prompt() 跑一轮
   * （purpose=memory_flush），只放行记忆工具，到了上限、超过硬上限、暂停了就截停。
   */
  private async stepFlush(c: DotCompaction, dot: Dot): Promise<StepOutcome> {
    // 重启时它正在跑（flushFromOrdinal 已经记下）：不重做，记 cut_short（7.10）。
    if (c.flushFromOrdinal !== null) {
      await this.advance(c, { status: "summarizing", memoryFlush: "cut_short" });
      return "next";
    }
    const agent = this.agent;
    const session = this.session;
    const model = this.model;
    if (dot.status === "paused") {
      // 开始前就暂停了：截停在第一次请求前（7.7）。
      await this.advance(c, { status: "summarizing", memoryFlush: "cut_short" });
      return "next";
    }
    if (!agent || !session || !model || session.id !== c.sessionId || this.needsRebuild || BLOCKED_STATUSES.includes(dot.status)) {
      // 没有正式 Agent（重建失败、手动压缩时运行时已经拆掉）：跳过（7.4、7.14 第 2 条）。
      await this.advance(c, { status: "summarizing", memoryFlush: "skipped" });
      return "next";
    }
    await agent.waitForIdle();
    const gen = this.gen;
    // 兜底：被压缩打断、还开着的普通一轮先结束（抽水退出时 yieldToCompaction 已经做了），存记忆那一轮另开一轮记 memory_flush（7.14 第 4 条）。
    if (this.turn) {
      this.retryAttempt = 0;
      this.forceContinue = false;
      await this.endTurn("aborted", "开始压缩，这一轮停在这里，压缩后接着做");
    }
    // 已经塞进插话队列、还没落库的那一批不能被带进存记忆那一轮（7.4）：投递留在库里，换完会话后送进新会话。
    agent.clearSteeringQueue();
    this.queued = null;
    this.inFlight.clear();
    const from = this.nextOrdinal;
    await this.advance(c, { status: "saving_memory", flushFromOrdinal: from });
    if (gen !== this.gen) return "next";

    const nowMs = this.deps.clock.nowMs();
    const text = renderBatch(session.nonce, localTimeWithOffset(nowMs), [], [{ kind: "compaction_flush", text: COMPACTION_FLUSH_TEXT }]);
    // 角色照 batchRole 对"只含平台通知"的判断（7.4）。
    const compat = (model as { compat?: { supportsMidConvoSystemMessages?: boolean } }).compat;
    const message: AgentMessage =
      compat?.supportsMidConvoSystemMessages === true ? { role: "system", content: text, timestamp: nowMs } : { role: "user", content: [{ type: "text", text }], timestamp: nowMs };
    const settings = this.deps.store.settings().compaction;
    const flush: FlushRun = { requests: 0, toolCalls: 0, maxRequests: settings.flushMaxModelRequests, maxToolCalls: settings.flushMaxToolCalls, cut: false };
    this.flush = flush;
    this.turnPurpose = "memory_flush";
    // 这一轮开头每批的计数清零（7.4，它有自己的上限）；结束后还原：压缩后接着做的仍是同一批投递，
    // 不能借压缩把一批的计数清掉（整体审查 cost-1）。
    const batchBefore = { ...this.batch };
    this.resetBatch();
    let turnId: string | null = null;
    let failure: AssistantMessage | null = null;
    try {
      try {
        await agent.prompt(message);
      } catch (err) {
        this.log.warn(`Dot ${this.dotId} 存记忆那一轮出错`, errText(err));
        flush.cut = true;
      }
      if (gen === this.gen) {
        await this.settleSubmits();
        failure = await this.excludeTrailingFailures(gen);
        if (gen === this.gen) await this.fillMissingToolResults(gen, ABORTED_TOOL_TEXT);
      }
      turnId = this.turn?.id ?? null;
      const cut = flush.cut || failure !== null;
      if (gen === this.gen) await this.endTurn(cut ? "aborted" : null, cut ? (failure?.errorMessage ?? "存记忆那一轮截停") : null);
    } finally {
      this.flush = null;
      this.turnPurpose = "batch";
      this.batch = batchBefore;
    }
    if (this.cancelled()) throw new Error("DotRuntime 已经停止");
    // 中途被拆掉（内存和数据库对不上）：flushFromOrdinal 已经记下，下一步照"重启时正在跑"记 cut_short。
    if (gen !== this.gen) return "next";
    const cut = flush.cut || failure !== null;
    await this.advance(c, { status: "summarizing", memoryFlush: cut ? "cut_short" : "done", ...(turnId ? { turnIds: [turnId] } : {}) });
    return "next";
  }

  /**
   * 第二步：生成摘要（m3-spec 7.5）。默认沿用前缀（影子 Agent），失败一次再试一次；紧急压缩、放不下摘要、两次都失败时
   * 用序列化的办法。都失败：这次压缩失败。影子 Agent 和序列化请求的消息记成旧会话上 excluded 的 DotMessage，
   * 属于一个 purpose=compaction_summary 的轮次（压缩代码自己提交 dot.turn.record）。
   */
  private async stepSummarize(c: DotCompaction, dot: Dot): Promise<StepOutcome> {
    const store = this.deps.store;
    const session = store.get("dotSessions", c.sessionId);
    if (!session) return this.failCompaction(c, "旧会话不存在", c.trigger === "emergency");
    const emergency = c.trigger === "emergency";
    const settings = store.settings();
    const formal = this.agent && this.session?.id === c.sessionId && !this.needsRebuild && this.model ? this.agent : null;
    let model: Model<any>;
    let apiKey: string | undefined;
    if (formal) {
      model = formal.state.model;
      apiKey = this.apiKey;
    } else {
      try {
        const r = await this.deps.resolveModel(apiModelOf(dot));
        model = r.model;
        apiKey = r.apiKey;
      } catch (err) {
        return this.failCompaction(c, `模型不可用：${errText(err)}`, emergency);
      }
    }
    const base = this.deps.streamSimple ?? (await defaultStreamSimple());
    const window = windowOfModel(apiModelOf(dot), model);
    const rows = this.sessionRows(c.sessionId);
    // 影子 Agent 的消息：正式 Agent 当前消息的副本；正式 Agent 已经拆掉时从读模型重建，跳过 excluded 的（7.5 第 1 步）。
    const prefix: AgentMessage[] = formal ? formal.state.messages.slice(this.leading) : rows.filter((r) => !r.excluded).map((r) => r.message as AgentMessage);
    const systemMsg = { role: "system", content: `${session.systemPrompt}\n${JSON.stringify(session.tools)}`, timestamp: 0 } as unknown as Message;
    const estimate = estimateContextTokens([systemMsg, ...(prefix as Message[])]);
    const previous = previousSummaryOf(rows, session.seedCount, session.nonce);
    let method: "in_prefix" | "serialized" = emergency || (window > 0 && estimate + settings.compaction.reserveTokens > window) ? "serialized" : "in_prefix";

    const turnId = this.deps.ids.newId("dotTurn");
    const acc = newTurnAcc(turnId, "compaction_summary");
    const start = await this.submit(ids.dotTurnStart(turnId), "runtime", this.turnRecord(c.sessionId, "start", acc, null, null));
    if (start.status === "rejected") throw new Error(`记录摘要那一轮被拒绝：${start.message}`);
    const add = (cost: number, usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null, sent: boolean) => {
      acc.cost += cost;
      if (usage) {
        acc.input += usage.input;
        acc.output += usage.output;
        acc.cacheRead += usage.cacheRead;
        acc.cacheWrite += usage.cacheWrite;
      }
      if (sent) acc.modelRequests++;
      if (sent || cost > 0) this.compactionSpent = true;
    };
    let summary: string | null = null;
    let coveredFrom: string | null = null;
    let lastError = "没有生成摘要";
    try {
      if (method === "in_prefix") {
        for (let attempt = 0; attempt < 2 && summary === null; attempt++) {
          if (this.cancelled()) throw new Error("DotRuntime 已经停止");
          const nowMs = this.deps.clock.nowMs();
          const prompt = buildSummaryPrompt({ method: "in_prefix", update: previous !== null, retry: attempt > 0 });
          const text = renderBatch(session.nonce, localTimeWithOffset(nowMs), [], [{ kind: "compaction_request", text: prompt }]);
          const request: AgentMessage = { role: "user", content: [{ type: "text", text }], timestamp: nowMs };
          const r = await generateInPrefixSummary({
            createAgent: (hooks) => new PiAgent(this.agentOptions(this.gen, session, dot, model, base, () => apiKey, hooks)),
            base,
            messages: prefix,
            request,
            model,
            summaryMaxChars: settings.compaction.summaryMaxChars,
            onAgent: (a) => {
              this.shadow = a;
            },
          });
          add(r.costUsd, r.usage, r.response !== null);
          await this.appendExcluded(c.sessionId, r.newMessages);
          if (r.ok) summary = r.summary;
          else lastError = r.error ?? lastError;
        }
        if (summary === null) method = "serialized";
      }
      if (summary === null) {
        // 紧急压缩时触发它的那段输入不进摘要（7.9）。
        const beforeOrdinal = emergency ? emergencyStartOrdinal(rows, this.lastGoodAssistant(rows, session.seedCount) + 1, session.seedCount) : null;
        const messages = messagesForSummary(rows, { seedCount: session.seedCount, nonce: session.nonce, beforeOrdinal });
        const level = thinkingLevelOf(apiModelOf(dot).reasoning);
        // 紧急压缩只有这一种办法：失败了再试一次；其他的是 in_prefix 两次都失败之后的最后一次（7.5 第 4 步）。
        const attempts = method === "serialized" && emergency ? 2 : 1;
        for (let attempt = 0; attempt < attempts && summary === null; attempt++) {
          if (this.cancelled()) throw new Error("DotRuntime 已经停止");
          const abort = new AbortController();
          this.summaryAbort = abort;
          let r: Awaited<ReturnType<typeof generateSerializedSummary>>;
          try {
            r = await generateSerializedSummary({
              messages,
              nonce: session.nonce,
              previousSummary: previous,
              model,
              ...(apiKey !== undefined ? { apiKey } : {}),
              streamSimple: base,
              contextWindow: window,
              reserveTokens: settings.compaction.reserveTokens,
              summaryMaxChars: settings.compaction.summaryMaxChars,
              checkRequest: (tokens) =>
                window > 0 && tokens > settings.usage.hardFraction * window ? `摘要请求估算约 ${tokens} token，超过上限 ${Math.floor(settings.usage.hardFraction * window)}` : null,
              signal: abort.signal,
              now: this.deps.clock.nowMs(),
              ...(level !== "off" ? { reasoning: level as NonNullable<SimpleStreamOptions["reasoning"]> } : {}),
              sessionId: c.sessionId,
              retry: attempt > 0,
            });
          } finally {
            if (this.summaryAbort === abort) this.summaryAbort = null;
          }
          add(r.costUsd, r.usage, r.response !== null);
          if (r.response) {
            const note: AgentMessage = { role: "user", content: [{ type: "text", text: SERIALIZED_REQUEST_NOTE }], timestamp: this.deps.clock.nowMs() };
            await this.appendExcluded(c.sessionId, [note, r.response]);
          }
          if (r.ok) {
            summary = r.summary;
            coveredFrom = r.coveredFrom;
          } else {
            lastError = r.error;
            // 没发出请求（窗口放不下摘要请求）：再试也一样。
            if (r.response === null) break;
          }
        }
      }
    } finally {
      // 花费照常记到这一轮上（7.11）；读数不记：摘要请求的上下文不是正式会话的。
      await this.submit(ids.dotTurnEnd(turnId), "runtime", this.turnRecord(c.sessionId, "end", acc, summary === null ? "other" : null, summary === null ? lastError : null));
    }
    if (summary === null) return this.failCompaction(c, lastError, emergency);
    const clean = cleanText(this.deps.redactText ?? ((t: string) => t), summary);
    // 摘要覆盖的起点和摘要一起存下：换会话那一步重启后种子照样写对（整体审查 restart-emergency-coveredfrom-lost）。
    await this.advance(c, { status: "swapping", summary: clean, method, coveredFrom, turnIds: [turnId] });
    return "next";
  }

  /** 影子 Agent、序列化请求的消息追加到旧会话，标 excluded（7.5）。正式 Agent 在这个会话上时把 nextOrdinal 往后推。 */
  private async appendExcluded(sessionId: string, messages: readonly AgentMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const rows = this.deps.store.dotMessages(sessionId, -1, 100_000);
    let ordinal = rows.length === 0 ? 0 : rows[rows.length - 1]!.ordinal + 1;
    if (this.session?.id === sessionId) ordinal = Math.max(ordinal, this.nextOrdinal);
    for (const message of messages) {
      const out = await this.submit(ids.dotMessageAppend(sessionId, ordinal), "runtime", {
        type: "dot.message.append",
        payload: { dotId: this.dotId, sessionId, ordinal, role: message.role, message, deliveryIds: [], excluded: true },
      });
      if (out.status === "rejected") {
        this.log.warn(`Dot ${this.dotId} 记录摘要请求的消息 ${ordinal} 被拒绝：${out.message}`);
        break;
      }
      ordinal++;
    }
    if (this.session?.id === sessionId) this.nextOrdinal = Math.max(this.nextOrdinal, ordinal);
  }

  /**
   * 第三步：换会话（m3-spec 7.6）。按现在的档案、索引、状态板重建系统提示词（沿用旧会话的信封标记），
   * 拼种子、选原文（prepare.ts），一条 dot.session.compacted 做完。之后对齐建新的正式 Agent。
   */
  private async stepSwap(c: DotCompaction, dot: Dot): Promise<StepOutcome> {
    // 换成了外部大脑（m5-spec 2.1、2.12）：存记忆、摘要已经用旧的 API 大脑做完，新会话的内容按新大脑生成，
    // 这一步由外部大脑的运行时做（manager.compact 接着交给它）。压缩停在 swapping。
    if (dot.brain.kind !== "api") return "done";
    const store = this.deps.store;
    const old = store.get("dotSessions", c.sessionId);
    if (!old) return this.failCompaction(c, "旧会话不存在", c.trigger === "emergency");
    const settings = store.settings();
    const rows = this.sessionRows(c.sessionId);
    const nowMs = this.deps.clock.nowMs();
    const skillReadRefs = skillReadReferences(old.skillSnapshot, rows);
    const content = buildSessionContent(store, dot, { nonce: old.nonce, nowMs, skillSnapshot: old.skillSnapshot, skillReadRefs });
    const deliveries = store.find("deliveries", { dotId: this.dotId, source: "user" }).filter(delivery => !delivery.managed);
    const userMessages = collectUserMessages({ messages: rows, seedCount: old.seedCount, nonce: old.nonce, deliveries });
    const window = await this.windowOf(dot);
    const triggerTokens = compactionTriggerOf(settings.usage, window);
    const otherPayloadBytes = Buffer.byteLength(
      JSON.stringify({ compactionId: c.id, newSession: { ...content, contextTokens: 0 }, seedCount: 1, cutOrdinal: 0 }),
      "utf8",
    ) + Buffer.byteLength(JSON.stringify({ skillReadRefs }), "utf8");
    const prepare = (opts: { emergency: EmergencyInput | null; messages: readonly DotMessage[]; flushFromOrdinal: number | null; keepRecentTokens: number }) =>
      prepareNewSession({
        dotId: this.dotId,
        compactionId: c.id,
        trigger: c.trigger,
        nonce: old.nonce,
        messages: opts.messages,
        seedCount: old.seedCount,
        summary: c.summary ?? "",
        flushFromOrdinal: opts.flushFromOrdinal,
        userMessages,
        emergency: opts.emergency,
        systemPrompt: content.systemPrompt,
        tools: content.tools,
        keepRecentTokens: opts.keepRecentTokens,
        userMessagesMaxChars: settings.compaction.userMessagesMaxChars,
        triggerTokens,
        now: nowMs,
        otherPayloadBytes,
      });
    const keep = settings.compaction.keepRecentTokens;
    let prep: ReturnType<typeof prepareNewSession> | null = null;
    // 其他不接着做的压缩打断了一段没有回复的输入（整体审查 races-1）：放得下就把那段输入原样带过去，新会话以它结尾——
    // 先连同保留的原文，到触发点就只带它；带上它也到触发点（这段输入本身太大，比如上下文满了以后"重试压缩"）就照平常选原文，
    // 它只以用户原话、摘要的形式进新会话。不管哪种，换完会话都接着做（holdAfterCompaction）。存记忆那一批和之后的不带。
    const interrupted =
      c.trigger !== "emergency" && !c.resume ? interruptedInputFrom(rows, old.seedCount, c.flushFromOrdinal, this.earlierFlushStarts(old.id, c.id)) : null;
    if (interrupted !== null) {
      const flushFrom = c.flushFromOrdinal;
      const messages = flushFrom !== null ? rows.filter((r) => r.ordinal < flushFrom) : rows;
      const carry: EmergencyInput = { fromOrdinal: interrupted, summaryFrom: null };
      for (const keepRecentTokens of keep > 0 ? [keep, 0] : [0]) {
        const r = prepare({ emergency: carry, messages, flushFromOrdinal: null, keepRecentTokens });
        if (r.ok && r.tokensAfter < triggerTokens) {
          prep = r;
          break;
        }
      }
    }
    // 紧急压缩：触发它的那段输入原样带过去（7.6"紧急压缩例外"）；摘要覆盖的起点用存下的（重启后也一样）。
    const emergency = c.trigger === "emergency" ? { fromOrdinal: this.lastGoodAssistant(rows, old.seedCount) + 1, summaryFrom: c.coveredFrom ?? null } : null;
    prep ??= prepare({ emergency, messages: rows, flushFromOrdinal: c.flushFromOrdinal, keepRecentTokens: keep });
    if (!prep.ok) return this.failCompaction(c, prep.error, c.trigger === "emergency");
    const out = await this.submit(ids.dotCompactionSwap(c.id), "runtime", {
      type: "dot.session.compacted",
      payload: {
        compactionId: c.id,
        newSession: { ...content, contextTokens: prep.tokensAfter },
        messages: prep.messages.map((message, index) => index === 0 ? { ...message, message: withSkillReadReferences(message.message, skillReadRefs) } : message),
        seedCount: prep.seedCount,
        cutOrdinal: prep.cutOrdinal,
      },
    });
    if (out.status === "rejected") {
      const cur = store.get("dotCompactions", c.id);
      if (cur && COMPACTION_TERMINAL.includes(cur.status)) return "done";
      throw new Error(`换会话被拒绝：${out.message}`);
    }
    // 旧会话在 pi-ai 那边留着的请求状态没用了（3.8）。
    forgetSessionResources(c.sessionId, this.log);
    return "done";
  }

  /** 模型的上下文窗口：windowOfModel（和 build、HTTP 层一样）；解析不了为 0。 */
  private async windowOf(dot: Dot): Promise<number> {
    const own = windowOfModel(apiModelOf(dot), null);
    if (own > 0) return own;
    if (this.model && sameModel(this.modelRef, apiModelOf(dot))) return this.contextWindow;
    try {
      return windowOfModel(apiModelOf(dot), (await this.deps.resolveModel(apiModelOf(dot))).model);
    } catch {
      return 0;
    }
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
    while (this.pendingSubmits.size > 0) await Promise.allSettled(this.pendingSubmits);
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

/** 等 p，signal 中止时马上以"DotRuntime 已经停止"失败（p 照样跑完，结果不要了）。 */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    void p.catch(() => undefined);
    return Promise.reject(new Error("DotRuntime 已经停止"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("DotRuntime 已经停止"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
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
