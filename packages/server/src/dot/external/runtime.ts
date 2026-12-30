// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的 Dot 的运行时 ExternalDotRuntime（m5-spec 第 2 节）：只认 DotBrainDriver（contracts/dot-brain.ts），不认识 Codex 和 Claude，
// 两家的差别都在驱动和它声明的能力里。和 pi 的 DotRuntime 一样，数据库是唯一的事实来源；内存里只有开着的大脑会话、
// 在途的批（发出去还没确认送达的）、这一轮和这次采样的累计。
//
// 一个 Dot 一个运行时。对 manager 暴露 reconcile / deliver / rotate / compact / teardown / stop（m5-spec 2.3）；
// 对 Dot 的 MCP 服务暴露 mcpCall（m5-spec 2.5、2.6）。
//
// 做的事：
// - 有事才起大脑进程（m5-spec 2.13）：要发批、要压缩时 open()；空闲 dotBrain.idleStopMin 分钟后 close()，下次用时恢复。
//   开会话、恢复会话之前把会话的 brainGeneration 加一并落库（dot.session.bind），提交成功后才签 MCP 凭据（2.2、2.5）。
//   新开的线程：先 bind {pending: true}，open() 返回后 bind {nativeThreadId, pending: false}（Codex 的做法；Claude 的驱动在
//   nativeThreadId 为 null 时自己生成编号，也照这样绑定）。
// - 批和插话（2.8 的表）、送达确认（delivered 才提交 dot.message.append）、恢复后对账（userMessages，没有就原样重发）。
// - 对话记录（2.9）：一次采样（usage 事件为界）的推理、文字、工具调用合成一条 assistant 消息，工具结果各一条 toolResult。
// - 用量（2.11）、压缩和两层兜底（2.12）、重启和额度（2.14）、失控保护和花费（2.15）。
import {
  type CommandBody,
  type CommandOutcome,
  type CommandPayload,
  type Command,
  type Actor,
  type CostSource,
  type Delivery,
  type Dot,
  type DotBrainDeliverMode,
  type DotBrainDriver,
  type DotBrainEvent,
  type DotBrainItem,
  type DotBrainOpenResult,
  type DotBrainSession,
  type DotBrainSummarizeInput,
  type DotCompaction,
  type DotMessage,
  type DotPauseReason,
  type DotSession,
  type DotTurnPurpose,
  type ExternalBrain,
  type ExternalBrainKind,
  type BoardSnapshot,
  COMPACTION_TERMINAL,
  MEMORY_USAGE_MAX_PER_TURN,
  REPLY_STYLE_VERSION,
  ids,
} from "@opendots/contracts";
import { buildBoard, capStatus, diffBoard, dotMetered, nonceFromBytes, renderItem, windowOverrideOf, type BoardExtra, type CapHit } from "@opendots/core";
import { cleanText } from "../../info/scan.ts";
import { localTimeWithOffset, selectBatch } from "../batch.ts";
import { ReportBatcher } from "../report-batcher.ts";
import { estimateMessageTokens } from "../compaction/cut-point.ts";
import { messageText } from "../compaction/envelope-items.ts";
import { serializedSystemPrompt } from "../compaction/pi-prompts.ts";
import { collectUserMessages, messagesForSummary, previousSummaryOf, selectUserMessages } from "../compaction/prepare.ts";
import { serializeConversation } from "../compaction/serialize.ts";
import { buildSerializedPromptText } from "../compaction/summarize-serialized.ts";
import type { DotLogger, DotRuntimeDeps, Timers } from "../deps.ts";
import { buildExternalSeed, buildExternalSessionContent, DEFAULT_DOT_BEHAVIOR } from "../prompt.ts";
import { replyStyleUpdateItem, replyStyleVersionIn, skillReadReferences, withSkillReadReferences } from "../skill-context.ts";
import { BLOCKED_STATUSES, FLUSH_TOOL_BLOCK_TEXT } from "../runtime.ts";
import { estimateTextTokens } from "../stream.ts";
import type { DotOutputSink } from "../output.ts";
import { dispatchDotTool, type DotToolOutcome } from "../tool-dispatch.ts";
import { isMutatingTool } from "../tools.ts";
import type { CommandSink, Clock, DotCommandRecord, IdGen, ReadStore } from "../../types.ts";
import {
  COMPACT_INSTRUCTIONS,
  HANDOVER_SEED_INTRO,
  brainCompactedText,
  deliveryIdsIn,
  itemsOf,
  missedResultsItem,
  restartInterruptedItem,
  renderExternalBatch,
  renderFlushBatch,
  renderPlatformBatch,
  reseedItems,
} from "./content.ts";
import { missedCalls, missedWindowStart, type MissedCall } from "./missed.ts";
import { defaultBaseOverhead, estimateSessionTokens, usageLimits } from "./usage.ts";

/** 这几种状态下不发批、不续跑，进程停掉（m5-spec 2.13、2.14）。 */
const BLOCKED: readonly string[] = BLOCKED_STATUSES;

/** 压缩那一轮结束后再等 compaction 事件多久。 */
const COMPACTION_EVENT_GRACE_MS = 5000;

/**
 * work_order_create 最多等多久，等对方在它之前报来的事件处理完（mcpCall）。正常几毫秒就处理完。不能一直等：处理事件的某一步
 * 可能在等这个调用返回。等不到（事件处理卡住了）不执行，回 EVENTS_PENDING_TEXT 让模型稍后再调：这时库里最近的那一批可能还是
 * 上一批，照它判 trigger 可能错记成 user。
 */
export const EVENTS_WAIT_MS = 2000;
/** work_order_create 等之前的事件超时（EVENTS_WAIT_MS）时的结果。 */
export const EVENTS_PENDING_TEXT = "平台还在处理之前的消息，这张任务单没有创建，请稍后再调用一次 work_order_create";
/** 判 trigger 要看下单时库里最近那几批的工具（core 的 triggerOf）：执行前先等之前报来的事件落库。 */
const TRIGGER_TOOLS: readonly string[] = ["work_order_create"];

/** 本批工具调用到了上限（m5-spec 2.5）。 */
export const RUNAWAY_TOOL_TEXT = "本批工具调用已达上限，Dot 已暂停";
/** Dot 处于 paused、error、context_full 时 MCP 调用的结果（m5-spec 2.5）。 */
export const DOT_PAUSED_TEXT = "Dot 已暂停";
/** 凭据绑定的会话或代数不是现在的了（m5-spec 2.5）。 */
export const SESSION_ENDED_TEXT = "会话已结束";
/** 驱动在会话中途发现工具没锁住（B 块约定）：exited 的 reason 以这两个协议代码开头时，Dot 直接进 error，不重起。 */
export const TOOL_LOCK_EXIT_CODES: readonly string[] = ["dot_tools_not_locked", "mcp_not_connected"];

/**
 * 工具锁定的失败（B 块约定）：文字以协议代码开头、后面跟全角或半角冒号，是的话返回代码和"给你看的那段"。
 * exited 的 reason 是 `<代码>：<给你看的中文>：<细节>`；runner 结束那一轮时 turn.ended 的 message 是 `<代码>：<细节>`。
 */
export function toolLockFailure(text: string | null | undefined): { code: string; message: string } | null {
  if (!text) return null;
  for (const code of TOOL_LOCK_EXIT_CODES) {
    if (!text.startsWith(code)) continue;
    const sep = text.charAt(code.length);
    if (sep !== "：" && sep !== ":") continue;
    const rest = text.slice(code.length + 1);
    const m = /[：:]/.exec(rest);
    const head = (m ? rest.slice(0, m.index) : rest).trim();
    return { code, message: head || rest.trim() || code };
  }
  return null;
}

/** 启动时还没结束的轮次记 aborted 的说法（核心的启动对齐记"平台重启"，两者都以"平台重启"开头）。 */
const RESTART_TURN_TEXT = "平台重启，这一轮没有做完";
/** 被打断、恢复后要送"上一轮被重启打断"的那一轮的 errorMessage 开头（4.10）：平台重启（核心的启动对齐、启动时记的），大脑进程意外退出。 */
const INTERRUPTED_TURN_PREFIXES = ["平台重启", "大脑进程退出"] as const;

/** 接替时摘要生成不了，种子里改用的平台说明（m5-spec 2.12 第二层兜底第 2 步）。 */
export const NO_SUMMARY_TEXT = "上一个会话没能生成摘要。下面的状态板、记忆索引就是现在的情况；需要的细节可以用查询工具再查。";

export interface DotMcpBinding {
  dotId: string;
  sessionId: string;
  generation: number;
  tools: DotSession["tools"];
}

/** 外部大脑的运行时要的依赖。都由 createExternalDots 注入，测试里换成假的。 */
export interface ExternalRuntimeDeps {
  output?: DotOutputSink;
  sink: CommandSink;
  store: ReadStore;
  clock: Clock;
  ids: IdGen;
  randomBytes(n: number): Uint8Array;
  /** 这个种类的驱动；没有（没装、条目没接上）返回 null。 */
  driver(kind: ExternalBrainKind): DotBrainDriver | null;
  /** 查询工具和改动类工具要的读取函数（tool-dispatch.ts）。 */
  tools: Pick<DotRuntimeDeps, "workspaceRead" | "docDiff" | "readTextFile" | "dataDir" | "redactText">;
  /** Dot 的 MCP 服务（mcp/dot-server.ts）：签凭据（同时吊销这个 Dot 的旧代）、吊销。 */
  mcp: { url(): string; issue(binding: DotMcpBinding): string; revoke(dotId: string): void };
  /** 确保 `<数据目录>/dots/<dotId>/<kind>/{work,tmp}` 存在（0700），返回 open() 的目录。 */
  dirs(dotId: string, kind: ExternalBrainKind): Promise<{ cwd: string; stateDir: string; tmpDir: string }>;
  /** 平台的拒绝读取清单（m5-spec 2.16 的兜底）。 */
  denyRead(): readonly string[];
  /** 旧会话是 API 大脑（换成外部大脑）时的接替摘要：manager 用 pi 的序列化办法做；做不了返回 null。 */
  apiSummary?(dot: Dot, session: DotSession, signal: AbortSignal): Promise<string | null>;
  /**
   * 中断后补说明（m5-spec 2.10）：这个会话 since 及以后被接受的、actor=dot 的命令（编号前缀 `cmd:dot:<会话>:`），按接受的先后。
   * 生产里查回执表（SqliteStore.dotCommands）。
   */
  dotCommands(sessionId: string, since: string): DotCommandRecord[];
  /** 花费来源是 token_estimate 时这一轮的花费（目录单价）；不给或返回 null 不记。 */
  estimateCostUsd?(brain: ExternalBrain, tokens: TurnTokens): number | null;
  /** 经代理的花费（costSource proxy_estimate）；没接上（C 块还没合并）时不给。 */
  proxy?: DotProxyLedger;
  timers: Timers;
  logger: DotLogger;
  /** 大脑进程意外退出、open() 失败后的退避间隔。 */
  retryDelaysMs: number[];
}

/**
 * 经模型接口代理的外部大脑（C 块的 proxy：ProxyTokens、ModelProxy）里运行时用到的几个函数。窄接口，合并时接上：
 * sessionCostUsd → modelProxy.dotSessionUsage(dotId, sessionId)?.costUsd ?? null；unrecordedCost → modelProxy.unrecordedDotCost；
 * markRecorded → modelProxy.markDotSessionRecorded；forgetSession → modelProxy.forgetDotSession；
 * revokeSession → proxyTokens.revokeOwner({owner: "dot", dotId, dotSessionId})。
 */
export interface DotProxyLedger {
  /** 这个 Dot 会话经代理的累计花费；没有记录或者有没定价的请求返回 null。 */
  sessionCostUsd(dotId: string, sessionId: string): number | null;
  /** 经代理花了、还没记进 Dot 轮次的钱（查花费上限时加上，m5-spec 6.3 的 extraUsd）。 */
  unrecordedCost(dotId: string, sessionId: string): number;
  /** 这个会话现在的累计花费已经记进 Dot 轮次了。 */
  markRecorded(dotId: string, sessionId: string): void;
  /** 作废这个 Dot 会话的代理令牌（暂停、关进程、会话结束）。 */
  revokeSession(dotId: string, sessionId: string): void;
  /** 会话结束：忘掉它的累计。 */
  forgetSession(dotId: string, sessionId: string): void;
}

export interface TurnTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 网页大脑卡片用的运行时状态（m5-spec 2.16）。 */
export interface ExternalBrainStatus {
  process: "stopped" | "starting" | "running";
  sessionId: string | null;
  nativeThreadId: string | null;
  brainGeneration: number | null;
  version: string | null;
  costSource: CostSource | null;
  selfCheck: { ok: boolean; message: string | null; visibleTools: readonly string[] } | null;
  contextWindow: number | null;
  autoCompactLimit: number | null;
  usage: { tokens: number; quality: "exact" | "estimate"; at: string } | null;
  baseOverheadTokens: number | null;
  /** 正在跑的会话在 D-308 的退路模式上（自带工具只记录、不暂停）。 */
  readOnlyFallback: boolean;
  turnActive: boolean;
  lastError: string | null;
  /**
   * 大脑正在自己重试接口错误（Claude 的 system/api_retry，m5-spec 4.11、11.2）：第几次、第一次是什么时候。
   * 之后来了正常的读数、这一轮结束或者进程没了就清掉。只在内存里。
   */
  retrying: { attempt: number; since: string } | null;
}

type TurnErrorKind = "retry_exhausted" | "context_overflow" | "aborted" | "other" | null;

interface TurnAcc extends TurnTokens {
  id: string;
  purpose: DotTurnPurpose;
  toolCalls: number;
  modelRequests: number;
  contextTokens: number | null;
  memoryIds: string[];
  started: Promise<CommandOutcome>;
  sessionId: string;
  costSource: CostSource | null;
  /** 这一轮开始时这个会话经代理的累计花费（proxy_estimate 按"结束时减开始时"算这一轮的）。 */
  proxyCostAtStart: number | null;
  /** 这一轮开始的时间（中断后补说明的时间段从这里算，2.10）。 */
  startedAt: string;
}

/** 接替的一次性摘要记的那一轮（purpose compaction_summary，m5-spec 2.12 第二层兜底第 2 步）。 */
interface SummaryTurn {
  id: string;
  sessionId: string;
  costSource: CostSource | null;
  proxyCostAtStart: number | null;
}

/** 压缩的这一步停在原阶段（暂停了、到了花费上限），不算失败，恢复后接着做（m5-spec 2.12）。 */
const STEP_STOPPED: unique symbol = Symbol("压缩停在这一阶段");

/** 发出去、还没确认送达的一次 deliver。 */
interface InFlightBatch {
  text: string;
  deliveryIds: string[];
  board: BoardSnapshot | null;
  reseedFor: string | null;
  /** 存记忆那一轮的输入：落库时记下序号（flushFromOrdinal）。 */
  flushOf: string | null;
  /** 带的中断后补说明（2.10）里的命令编号：送达后从 missed 里去掉，并记在这条 user 消息上（重启后不再说第二遍）。 */
  missedIds: string[];
  /** 带了会话的开头内容（新会话的第一批）。 */
  seed: boolean;
  /**
   * 进的是第几轮（turnsStarted 的值）：插话进正在跑的这一轮；新开一轮的是下一轮。这一轮结束时只作废进了这一轮、没确认送达的批，
   * 给下一轮的（插话被拒以后改开的新一轮）不动（场景 109c、111b 的重复发送）。deliver 收下时填。
   */
  forTurn: number;
  /** 带了"上一轮被重启打断"（4.10）：确认送达后才算送过（送达前进程又没了的，重起后再送）。 */
  notice?: boolean;
  replyStyleVersion?: number;
  /**
   * 按新开一轮送进去的（最后用的方式是 turn，被拒后改用的也算）：送达时在 user 消息上记 opendots.startsTurn（core 的 triggerOf
   * 只把这种批当成这一轮每次采样都看得到的；插话送进去的什么时候进模型的上下文说不准）。deliver 收下时填。
   */
  startsTurn?: boolean;
}

/** 开着的大脑会话。 */
/** 你给这个 Dot 勾了 D-308 的"我知道它可能执行只读命令"（只有 Codex 看它）。看 Dot 现在的大脑：种类得和会话的一样。 */
function readOnlyAck(dot: Dot | null, kind: ExternalBrainKind): boolean {
  return kind === "codex" && dot?.brain.kind === kind && dot.brain.readOnlyCommandsAck;
}

interface Live {
  gen: number;
  session: DotBrainSession;
  unsubscribe: () => void;
  sessionId: string;
  generation: number;
  kind: ExternalBrainKind;
  result: DotBrainOpenResult;
  /** 恢复后还没对账（2.8）。 */
  reconcilePending: boolean;
  /** 开会话时给驱动的窗口覆盖（open 的 contextWindow，2.11）；你后来改了，下一轮开始前重新打开（windowStale）。 */
  window: number | null;
}

interface FlushRun {
  compactionId: string;
  toolCalls: number;
  modelRequests: number;
  cut: boolean;
  fromOrdinal: number | null;
  /** 这一轮是怎么结束的（turn.ended）；进程退出、会话关掉时还是 null。 */
  ended: { status: "completed" | "interrupted" | "failed"; errorKind: string | null } | null;
}

/** 一次采样里攒着的 assistant 内容（2.9）：usage 事件到了合成一条。 */
type SamplePart =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type TurnRecord = CommandPayload<"dot.turn.record">;

/** dot.turn.record 的命令体：没给的字段用默认值（和 zod 的默认一样）。 */
function turnRecord(p: Pick<TurnRecord, "dotId" | "sessionId" | "dotTurnId" | "phase"> & Partial<TurnRecord>): CommandBody {
  return {
    type: "dot.turn.record",
    payload: {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
      toolCalls: 0,
      modelRequests: 0,
      contextTokens: null,
      contextWindow: null,
      errorKind: null,
      errorMessage: null,
      purpose: "batch",
      ...p,
    },
  };
}

function brainErrorOf(err: unknown): string | null {
  const b = (err as { brainError?: unknown } | null)?.brainError;
  return typeof b === "string" ? b : null;
}

function brainLabel(kind: ExternalBrainKind): string {
  return kind === "codex" ? "Codex" : "Claude";
}

/** 推断出来的自带工具（没有条目，A-LOCK-1）怎么写：照实说分不清（m5-spec 2.16、3.3）。 */
export function unseenToolText(kind: ExternalBrainKind): string {
  return `${brainLabel(kind)} 在这一轮里调用了一个看不见的工具（可能是自带工具真的执行了，也可能是模型试了一个不存在的工具）`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 换大脑要不要接替（和 core 的 brainNeedsHandover 一样）：种类、条目、外部大脑的模型或强度变了要。 */
function brainDiffers(a: DotSession["brain"], b: Dot["brain"]): boolean {
  if (a.kind !== b.kind) return true;
  if (a.kind === "api" || b.kind === "api") return false;
  return a.runtimeId !== b.runtimeId || a.model !== b.model || a.effort !== b.effort;
}

/** tool_result 的 data（B 块约定）：`{content: 文字, isError}`；别的样子写成 JSON 文字，isError 为 false。 */
export function toolResultOf(data: unknown): { text: string; isError: boolean } {
  const d = data as { content?: unknown; isError?: unknown } | null;
  if (d && typeof d === "object" && typeof d.content === "string" && typeof d.isError === "boolean") return { text: d.content, isError: d.isError };
  return { text: typeof data === "string" ? data : (JSON.stringify(data) ?? "null"), isError: false };
}

function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error("已中止"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("已中止"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

export class ExternalDotRuntime {
  readonly dotId: string;
  private readonly deps: ExternalRuntimeDeps;
  private readonly reportBatcher: ReportBatcher;
  private stopped = false;
  private gen = 0;
  private chain: Promise<void> = Promise.resolve();
  private events: Promise<void> = Promise.resolve();
  /** 排进事件队列的事件有几条、处理完了几条（队列按先后处理）：work_order_create 等它之前的事件处理完（mcpCall）。 */
  private eventsQueued = 0;
  private eventsHandled = 0;
  private eventWaiters: { upTo: number; done: (handled: boolean) => void }[] = [];
  private live: Live | null = null;
  private opening = false;
  private startedUp = false;

  private nextOrdinal = 0;
  private ordinalSession: string | null = null;
  private turnActive = false;
  private awaitingTurn = false;
  private turn: TurnAcc | null = null;
  /** 下一轮的用途（存记忆、压缩摘要、普通的一批）。 */
  private nextPurpose: DotTurnPurpose = "batch";
  private sample: SamplePart[] = [];
  private preview: { id: string; parts: Map<string, { text: string; complete: boolean }> } | null = null;
  private readonly inFlightBatches = new Map<string, InFlightBatch>();
  private readonly inFlight = new Set<string>();
  private baseBoard: BoardSnapshot | null = null;
  private takenBoard: BoardSnapshot | null = null;
  private toolsRunning = 0;
  private batch = { toolCalls: 0, modelRequests: 0 };
  private flush: FlushRun | null = null;
  private runaway: Exclude<DotPauseReason, "user"> | null = null;
  /** 插话被拒（not_steerable）、来源不能插话、工具在跑不能插话：这一轮结束（或工具返回）再发。 */
  private holdUntilTurnEnd = false;
  private turnWaiters: (() => void)[] = [];
  /** 结束了的轮次数（等"发出去的这一轮结束"用，不怕这一轮在登记等待之前就跑完了）。 */
  private turnsEnded = 0;
  /** 开始了的轮次数（InFlightBatch.forTurn 用）。 */
  private turnsStarted = 0;
  /**
   * 压缩后的补发进过哪一轮（turnsStarted 的值，插话进这一轮或者作为新一轮的输入）。同一轮里对方又压缩了，不再插话补发，
   * 留到下一轮输入的第一项（m5-spec 3.9 实现注）：Codex 压缩时保留用户消息，上一次补发还在它的上下文里；压缩后仍在它自己的
   * 阈值之上时，每次插话都让它采样完马上又压缩，平台再补发，一直循环到失控保护（干跑第 5 项撞上过）。
   */
  private reseededTurn = -1;
  /** 正在处理 turn.ended（这一轮已经结束，turnActive 还没清）：不再往里插话。 */
  private turnEnding = false;
  /**
   * 这一轮已经要打断、要暂停（看到了自带工具的条目、失控保护）：暂停的命令还在事件队列里，同一次采样里并行来的 MCP 调用
   * 一律不执行（A-BUILTIN-PARALLEL-MCP）。这一轮结束、会话关掉时清掉（那时 Dot 已经暂停，由 BLOCKED 挡）。
   */
  private halted = false;
  /**
   * 正在 deliver（RPC 还没返回）：送达确认（delivered）可能先到（Codex 的 userMessage 和响应在同一段输出里，A-DELIVERED-BEFORE-RESOLVE），
   * onDelivered 找不到这一批时等它返回再找。mode 是这次 deliver 的方式。
   */
  private delivering: { done: Promise<void>; mode: DotBrainDeliverMode } | null = null;
  private compactWaiter: ((r: { ok: boolean; error: string | null; preTokens: number | null }) => void) | null = null;
  private mergeTimer: unknown = null;
  private idleTimer: unknown = null;
  private retryTimer: unknown = null;
  private retryAttempt = 0;
  /** 最近一条读数是不是真实的（2.11）：恢复后、压缩后为 false，下一条真实读数到了为 true。 */
  private exactReading: number | null = null;
  /** 恢复失败（thread/rollout 丢了）、上下文超长没救回来：这次压缩走第二层兜底（接替）。 */
  private handoverReason: string | null = null;
  /**
   * 中断后补说明（2.10）：这个进程里执行过、还没对上工具结果的改动类调用（命令编号、工具名、给出的结果文字、开始执行的时间）。
   * 工具结果来了按工具名和文字对上，记进那条 toolResult 消息（opendots.commandId）；一轮结束、进程关掉时清空。
   */
  private executed: { commandId: string; name: string; text: string; at: string }[] = [];
  /** 下一批要带的补说明（属于哪个会话）。 */
  private missed: { sessionId: string; calls: MissedCall[] } | null = null;
  /**
   * 进程意外退出、没跑完的那一轮留下了补说明（2.10、2.14）：退避重起后，没有投递也单独开一轮把补说明送过去（会话编号），
   * 让大脑知道哪些操作已经执行了、接着做。发出去就清掉；重启（2.14 启动）不设，补说明照样随下一批。
   */
  private resumeMissed: string | null = null;
  /**
   * 平台重启打断了这个会话上的一轮、那一轮的输入已经确认送达（Claude，m5-spec 4.10）：恢复后送一条"上一轮被重启打断"的平台通知，
   * 没有投递也单独开一轮；有 pending 的投递（没确认的批）就并进那一批的第一项。送出去后清掉。
   */
  private interruptedNotice: string | null = null;
  private readonly memo = new Map<string, number>();
  private changeSeq = 0;
  private lastError: string | null = null;
  /** 见 ExternalBrainStatus.retrying。 */
  private retrying: { attempt: number; since: string } | null = null;
  private memoryIds: string[] = [];
  /** runner 因为工具锁定核对不过结束了这一轮（turn.ended 的 message 带协议代码）：等 exited，不再发批。 */
  private lockFailed = false;
  /** 钩子在对方压缩的 compaction 事件之前就问了补发、已经回答（V22：两者先后没核实）。 */
  private reseedAnswered = false;
  /** 为哪个会话发起过"大脑不一致"的接替（每个会话每次启动一次）。 */
  private handoverAsked: string | null = null;
  /** 正在做压缩的一步（compactStep）：这一步在串行队列里等对方，暂停时不能排在它后面（m5-spec 2.14）。 */
  private stepping = false;
  /** 压缩的一步在等对方时，Dot 暂停了：叫醒它，这一步停在原阶段。 */
  private pauseWaiters: (() => void)[] = [];
  /** 正在生成的接替摘要（handoverSummary）：不再要它时（暂停、超时、关会话、换大脑、删除、服务停止）取消，驱动结束摘要的进程（2.13）。 */
  private summaryAbort: AbortController | null = null;

  constructor(dotId: string, deps: ExternalRuntimeDeps) {
    this.dotId = dotId;
    this.deps = deps;
    this.reportBatcher = new ReportBatcher(deps.sink, () => { void this.serial(() => this.pump(false)); });
  }

  // ================= 对 manager =================

  /** 对齐状态（dot.wake、dot.updated、启动）：被挡住的停进程；有活的起进程、恢复、对账、发批。 */
  reconcile(): Promise<void> {
    // 压缩的一步（存记忆那一轮、对方压缩、一次性摘要）在串行队列里等对方：暂停了（你暂停的、自动暂停的）不排在它后面，
    // 马上打断（m5-spec 2.14），这一步停在原阶段；随后的对齐结束进程（2.13），恢复后从这一阶段接着做（2.12）。
    if (this.stepping && this.dot()?.status === "paused") this.stopStepForPause();
    return this.serial(() => this.doReconcile());
  }

  /** 新投递到了：先等 executor.steerMergeWindowMs 攒一下，再按状态发（2.8）。 */
  deliver(): void {
    if (this.stopped || this.mergeTimer !== null) return;
    const ms = this.deps.store.settings().executor.steerMergeWindowMs;
    this.mergeTimer = this.deps.timers.setTimeout(() => {
      this.mergeTimer = null;
      void this.serial(() => this.pump());
    }, ms);
  }

  /** 查询缓存失效（D-140）。 */
  noteChange(): void {
    this.changeSeq++;
  }

  /** dot.session.rotate 动作（m3-spec 6.2、m5-spec 2.12）：停下大脑，生成外部大脑的会话内容，提交 dot.session.rotated。 */
  async rotate(oldSessionId: string | null): Promise<void> {
    await this.serial(async () => {
      const dot = this.dot();
      if (!dot || dot.currentSessionId !== oldSessionId || dot.brain.kind === "api") return;
      await this.closeLive(true);
      if (oldSessionId) this.endProxySession(oldSessionId);
      const nonce = nonceFromBytes(this.deps.randomBytes(8));
      const content = buildExternalSessionContent(this.deps.store, dot, { nonce, nowMs: this.deps.clock.nowMs(), kind: dot.brain.kind });
      const out = await this.submit(ids.dotRotate(oldSessionId ?? `init:${this.dotId}`), "runtime", {
        type: "dot.session.rotated",
        payload: { dotId: this.dotId, oldSessionId, newSession: { nonce, ...content } },
      });
      if (out.status === "rejected" && this.dot()?.currentSessionId === oldSessionId) throw new Error(`换会话被拒绝：${out.message}`);
      this.resetBatch();
      this.memo.clear();
    });
    await this.reconcile();
  }

  /**
   * dot.compact 动作（m5-spec 2.12）：先等这一轮跑完，再按 DotCompaction 的 status 一步步做。重启后照 status 接着做。
   * 失败时提交 dot.compaction.fail 后正常返回；停止了（关机）抛错，执行器重启后重跑。
   */
  async compact(compactionId: string, signal?: AbortSignal): Promise<void> {
    await untilAborted(this.whenTurnIdle(), signal);
    for (;;) {
      if (this.stopped || signal?.aborted) throw new Error("ExternalDotRuntime 已经停止");
      const next = await this.serial(() => this.compactStep(compactionId, signal));
      if (!next) break;
    }
    await this.reconcile();
  }

  /** 换大脑、删除：结束进程，吊销凭据。 */
  async teardown(): Promise<void> {
    this.reportBatcher.cancel();
    // 摘要还在跑（串行队列里）：先取消，不排在它后面等（2.13）。
    this.summaryAbort?.abort();
    await this.serial(async () => {
      const sessionId = this.live?.sessionId ?? null;
      await this.closeLive(true);
      if (sessionId) this.endProxySession(sessionId);
    });
  }

  /** 会话结束（换会话、接替、换大脑、删除）：作废代理令牌，忘掉代理里它的累计（C 块的 spend.ts 收到 dot_session.ended 也会做）。 */
  private endProxySession(sessionId: string): void {
    const proxy = this.deps.proxy;
    if (!proxy) return;
    proxy.revokeSession(this.dotId, sessionId);
    proxy.forgetSession(this.dotId, sessionId);
  }

  /** 平台关闭。crash 为 true 时不提交任何东西（测试模拟崩溃）。 */
  async stop(opts: { crash?: boolean } = {}): Promise<void> {
    this.stopped = true;
    this.reportBatcher.cancel();
    this.summaryAbort?.abort();
    this.clearTimers();
    for (const w of this.turnWaiters.splice(0)) w();
    this.compactWaiter?.({ ok: false, error: "平台关闭", preTokens: null });
    const live = this.live;
    this.live = null;
    this.gen++;
    this.deps.mcp.revoke(this.dotId);
    if (live) {
      live.unsubscribe();
      if (!opts.crash) await live.session.close().catch(() => undefined);
    }
    if (!opts.crash) {
      await this.chain.catch(() => undefined);
      await this.events.catch(() => undefined);
      if (live && (this.sample.length > 0 || this.preview)) await this.flushSample(live, null, true);
    }
    this.clearPreview();
  }

  /** 等串行队列和事件处理都停下来（测试用）。 */
  async whenSettled(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await this.chain.catch(() => undefined);
      await this.events.catch(() => undefined);
      if (this.reportBatcher.pending) await this.reportBatcher.pending;
    }
  }

  status(): ExternalBrainStatus {
    const dot = this.dot();
    const session = dot?.currentSessionId ? this.deps.store.get("dotSessions", dot.currentSessionId) : null;
    const live = this.live;
    return {
      process: live ? "running" : this.opening ? "starting" : "stopped",
      sessionId: session?.id ?? null,
      nativeThreadId: session?.nativeThreadId ?? null,
      brainGeneration: session?.brainGeneration ?? null,
      version: live?.result.version ?? null,
      costSource: live?.result.costSource ?? null,
      selfCheck: live ? live.result.selfCheck : null,
      contextWindow: live?.result.contextWindow ?? session?.contextWindow ?? null,
      autoCompactLimit: live?.result.autoCompactLimit ?? session?.autoCompactLimit ?? null,
      usage: session?.usage ?? null,
      baseOverheadTokens: session?.baseOverheadTokens ?? null,
      readOnlyFallback: live?.result.readOnlyFallback === true,
      turnActive: this.turnActive,
      lastError: this.lastError,
      retrying: live ? this.retrying : null,
    };
  }

  // ================= 对 Dot 的 MCP 服务（m5-spec 2.5、2.6、2.15） =================

  /** 一次 tools/call：核对凭据绑定、平台的限制，交给 dispatchDotTool。不抛错。 */
  async mcpCall(binding: DotMcpBinding, name: string, args: unknown, commandId: string): Promise<DotToolOutcome> {
    // work_order_create 先等对方在这次调用之前报来的事件处理完（送达确认落库、对方的压缩标记……）：决策函数按下单时库里最近的
    // 那几批判断是不是你要求的（core 的 triggerOf），这一轮开头那一批要先落库。插话送进去的批 triggerOf 本来就不确定算不算，
    // 不靠这里的先后。等不到不执行（EVENTS_WAIT_MS）。
    const pending = TRIGGER_TOOLS.includes(name) && this.eventsHandled < this.eventsQueued && !(await this.whenEventsHandled(this.eventsQueued));
    const dot = this.dot();
    const session = dot?.currentSessionId ? this.deps.store.get("dotSessions", dot.currentSessionId) : null;
    if (!dot || !session || session.id !== binding.sessionId || session.brainGeneration !== binding.generation || this.stopped) {
      return { text: SESSION_ENDED_TEXT, isError: true };
    }
    if (BLOCKED.includes(dot.status) || this.halted) return { text: DOT_PAUSED_TEXT, isError: true };
    if (pending) return { text: EVENTS_PENDING_TEXT, isError: true };
    const settings = this.deps.store.settings();
    const f = this.flush;
    if (f) {
      // 存记忆期间只放行记忆工具（m5-spec 2.12 第 1 步，平台强制）；flushMaxToolCalls 代替每批的上限。
      if (!name.startsWith("memory_")) return { text: FLUSH_TOOL_BLOCK_TEXT, isError: true };
      if (f.cut) return { text: "存记忆那一轮已经截停，这个调用没有执行", isError: true };
      if (f.toolCalls >= settings.compaction.flushMaxToolCalls) {
        f.cut = true;
        void this.interruptTurn();
        return { text: `存记忆那一轮的工具调用达到上限（${settings.compaction.flushMaxToolCalls} 次），这个调用没有执行`, isError: true };
      }
      f.toolCalls++;
    } else if (this.batch.toolCalls >= settings.runaway.toolCallsPerBatch) {
      this.triggerRunaway("runaway_tool_calls");
      return { text: RUNAWAY_TOOL_TEXT, isError: true };
    } else this.batch.toolCalls++;
    if (this.turn) this.turn.toolCalls++;
    this.onToolStart();
    const startedAt = this.deps.clock.now();
    try {
      const out = await dispatchDotTool(
        {
          deps: {
            ...this.deps.tools,
            store: this.deps.store,
            clock: this.deps.clock,
            submit: (id, body) => this.submit(id, "dot", body),
          },
          dot,
          session,
          role: dot.role ?? "specialist",
          commandId: () => commandId,
          memo: { map: this.memo, seq: () => this.changeSeq },
          onMemoryUsed: (memoryId) => this.noteMemoryUsed(memoryId),
        },
        name,
        args,
      );
      if (isMutatingTool(name) && !out.isError) this.executed.push({ commandId, name, text: out.text, at: startedAt });
      return out;
    } finally {
      this.onToolEnd();
    }
  }

  private onToolStart(): void {
    this.toolsRunning++;
    this.disarmIdle();
  }

  /** 排在第 upTo 条及以前的事件都处理完了返回 true；最多等 EVENTS_WAIT_MS，等不到返回 false、记一条警告。 */
  private whenEventsHandled(upTo: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = this.deps.timers.setTimeout(() => {
        this.eventWaiters = this.eventWaiters.filter((w) => w.done !== done);
        this.log("warn", `对方报来的事件还没处理完（等了 ${EVENTS_WAIT_MS / 1000} 秒），这次 work_order_create 没有执行`);
        done(false);
      }, EVENTS_WAIT_MS);
      const done = (handled: boolean) => {
        this.deps.timers.clearTimeout(timer);
        resolve(handled);
      };
      this.eventWaiters.push({ upTo, done });
    });
  }

  /** 事件队列处理完第 n 条：叫醒等到这一条的调用。 */
  private noteEventHandled(n: number): void {
    this.eventsHandled = n;
    if (this.eventWaiters.length === 0) return;
    const ready = this.eventWaiters.filter((w) => w.upTo <= n);
    this.eventWaiters = this.eventWaiters.filter((w) => w.upTo > n);
    for (const w of ready) w.done(true);
  }

  private onToolEnd(): void {
    this.toolsRunning = Math.max(0, this.toolsRunning - 1);
    // 工具在跑时不能插话的驱动：工具都返回了，等着的批现在发。
    if (this.toolsRunning === 0 && this.holdUntilTurnEnd && this.live && !this.live.session.capabilities.steerWhileToolRunning) {
      this.holdUntilTurnEnd = false;
      this.deliver();
    }
  }

  // ================= 对齐 =================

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

  private currentSession(dot: Dot | null = this.dot()): DotSession | null {
    if (!dot?.currentSessionId) return null;
    return this.deps.store.get("dotSessions", dot.currentSessionId);
  }

  private undelivered(): Delivery[] {
    return this.deps.store.find("deliveries", { dotId: this.dotId, status: ["pending", "held"] });
  }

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

  private async doReconcile(): Promise<void> {
    if (this.stopped) return;
    const dot = this.dot();
    // 归属看当前会话的大脑（manager.ownerOf）：换成 API 大脑、接替还没做完时，旧会话还归这里（存记忆、摘要用旧大脑）。
    const owned = dot ? this.currentSession(dot) : null;
    if (!dot || (owned ? owned.brain.kind : dot.brain.kind) === "api") {
      await this.closeLive(true);
      return;
    }
    if (!this.startedUp) {
      this.startedUp = true;
      await this.startupBookkeeping(dot);
    }
    const session = this.currentSession(dot);
    if (dot.rotating || !session || BLOCKED.includes(dot.status)) {
      // 暂停、出错、上下文满了、正在换会话（m5-spec 2.13、2.14）：打断，结束进程，pending 的投递保留。
      await this.closeLive(true);
      return;
    }
    if (this.live && this.live.sessionId !== session.id) await this.closeLive(true);
    // 你收回了 D-308 的勾选（dot.updated）：跑在退路模式上的会话立刻关掉；下次开线程核对仍不过，驱动拒绝，Dot 进 error。
    if (this.live?.result.readOnlyFallback === true && !readOnlyAck(dot, this.live.kind)) {
      this.log("warn", "你收回了\"我知道它可能执行只读命令\"，关掉退路模式上的会话");
      await this.closeLive(true);
    }
    // 压缩期间不取新批（m3-spec 7.14）：dot.compact 动作做完会唤醒。
    if (dot.compacting) return;
    await this.pump();
  }

  /**
   * OpenDots 启动后第一次对齐（m5-spec 2.14 第 2 步）：上一轮没结束的记 aborted；读数标为未知（运行时的估算）；
   * 有活的（pending 投递、没做完的补发）随后的 pump 起进程、恢复、对账、补说明。
   */
  private async startupBookkeeping(dot: Dot): Promise<void> {
    const session = this.currentSession(dot);
    if (!session || session.brain.kind === "api") return;
    for (const t of this.deps.store.find("dotTurns", { sessionId: session.id, endedAt: null })) {
      await this.submit(ids.dotTurnEnd(t.id), "runtime", turnRecord({ dotId: this.dotId, sessionId: session.id, dotTurnId: t.id, phase: "end", errorKind: "aborted", errorMessage: RESTART_TURN_TEXT, purpose: t.purpose }));
    }
    if (this.interruptedTurnLeft(session)) this.interruptedNotice = session.id;
    // 中断后补说明（2.10）：上一轮（连着的没正常结束的轮次）时间段里执行过、对话记录里没有结果的命令，下一批的第一项带上。
    const turns = this.deps.store.find("dotTurns", { sessionId: session.id }, { orderBy: "startedAt", desc: true, limit: 50 });
    const since = missedWindowStart(turns);
    if (since !== null) this.noteMissed(session.id, since);
    if (session.usage?.quality === "exact") await this.submitEstimate(session, null);
  }

  /**
   * Claude 恢复后不接着做被打断的那一轮（4.10）：这个会话最近的一轮是被打断的一批（平台重启：核心的启动对齐或启动时记的 aborted；
   * 大脑进程意外退出，2.14），而且那一轮的输入已经确认送达（这一轮开始以后记下了 user 消息）：不重发，恢复后送一条
   * "上一轮被重启打断"的平台通知。没确认的批（投递还在 pending）照样原样重发。通知那一轮又被打断的，恢复后再送一次。
   */
  private interruptedTurnLeft(session: DotSession): boolean {
    if (session.brain.kind !== "claude") return false;
    const last = this.deps.store.find("dotTurns", { sessionId: session.id }, { orderBy: "startedAt", desc: true, limit: 1 })[0];
    if (!last || last.purpose !== "batch" || last.errorKind !== "aborted") return false;
    if (!INTERRUPTED_TURN_PREFIXES.some((p) => last.errorMessage?.startsWith(p) === true)) return false;
    const since = Date.parse(last.startedAt);
    return this.sessionRows(session.id).some((r) => r.role === "user" && !r.excluded && Date.parse(r.createdAt) >= since);
  }

  // ================= 发批（m5-spec 2.8） =================

  private async pump(coalesceReports = true): Promise<void> {
    if (this.stopped || this.opening) return;
    const dot = this.dot();
    const session = this.currentSession(dot);
    if (!dot || !session || dot.rotating || dot.compacting || BLOCKED.includes(dot.status) || session.brain.kind === "api") return;
    // 会话的大脑快照和 Dot 不一致（换了大脑）：不在旧会话上发。core 换大脑时已经排了接替；那次接替失败了的，
    // 这里再发起一次（m5-spec 2.3："新运行时发现会话的 brain 快照和 Dot 不一致，就发起接替"），每个会话每次启动只发一次。
    if (brainDiffers(session.brain, dot.brain)) {
      if (this.handoverAsked !== session.id) {
        this.handoverAsked = session.id;
        await this.requestCompaction(session, "manual", false);
      }
      return;
    }
    if (this.flush || this.lockFailed) return;
    if (this.holdUntilTurnEnd && this.turnActive) return;
    // 平台让对方压缩的那一轮还没结束（压缩记录已经收尾，turn.ended 还在路上），或者 turn.ended 正在处理：不往里插话，补发和投递
    // 等这一轮结束一起开新的一轮（3.9：主动压缩的补发随下一次输入；没有投递不开轮次；场景 111b、111c）。
    if (this.turnActive && (this.turnEnding || this.turn?.purpose === "compaction_summary")) {
      this.holdUntilTurnEnd = true;
      return;
    }
    const rowsAll = this.undelivered();
    let rows = selectBatch(rowsAll, this.inFlight);
    if (rows && coalesceReports && this.reportBatcher.hold(rows)) return;
    const reseedNow = session.reseedPending !== null && this.turnActive && !this.reseedInFlight(session.reseedPending) && this.reseededTurn !== this.turnsStarted;
    const missedNow = this.resumeMissed === session.id && !this.turnActive && !this.awaitingTurn && this.missedToSend(session.id).length > 0;
    const noticeNow = this.interruptedNotice === session.id && !this.turnActive && !this.awaitingTurn;
    if (!rows && !reseedNow && !missedNow && !noticeNow) {
      // 没活：nativeThreadPending、有没确认的批（重启后的对账）也要起进程（2.14 第 3 步）。
      if (!(this.live?.reconcilePending ?? false)) return;
    }
    // 新的一轮之前先查花费上限（m5-spec 2.15、6.5）：到了就暂停，投递留在 pending。
    if (!this.turnActive) {
      const cap = this.capHit();
      if (cap) {
        await this.pauseFor(cap.reason, cap);
        return;
      }
    }
    // 开着的会话是按旧的窗口覆盖开的（只改窗口不接替，2.1、2.11）：要开新的一轮、而且这一轮之前没有在途的东西时，先关掉进程，
    // 下面的 ensureOpen 照 Dot 现在的覆盖恢复线程（和空闲停进程以后恢复一样，开发者指令、工具集、线程都不变）。
    if (this.live && this.live.sessionId === session.id && this.windowStale(this.live, dot) && this.quiet()) {
      // 覆盖调小到现在的读数以下（审查 W3）：先在开着的进程上照常压缩（它的阈值还是旧的，存记忆那一轮不会让它先压缩），压完再照
      // 新覆盖重开。不然重开时下发的阈值比现在的上下文还小，Codex 在下一轮开头自己压缩，不存记忆。被拒绝了（次数上限等）照常重开。
      const due = this.exactReading === null ? null : this.compactionDue(session, dot, this.exactReading);
      if (due && (await this.requestCompaction(session, due, false))) return;
      this.log("warn", `窗口覆盖改了（${this.live.window ?? "没覆盖"} → ${windowOverrideOf(session.brain, dot.brain) ?? "没覆盖"}），重新打开大脑会话让新值生效`);
      await this.closeLive(false);
    }
    const live = await this.ensureOpen(dot, session);
    if (!live || this.stopped) return;
    if (live.reconcilePending) {
      await this.reconcileDelivered(live, session);
      rows = selectBatch(this.undelivered(), this.inFlight);
      if (!rows && !reseedNow && !missedNow && !noticeNow) {
        this.armIdle();
        return;
      }
    }
    const fresh = this.currentSession() ?? session;
    let mode: DotBrainDeliverMode = this.turnActive || this.awaitingTurn ? "steer" : "turn";
    let deliveries = rows ?? [];
    if (mode === "steer") {
      const caps = live.session.capabilities;
      if (!caps.steerWhileToolRunning && this.toolsRunning > 0) {
        this.holdUntilTurnEnd = true;
        return;
      }
      if (caps.steerSources === "user") {
        // 不收的来源（Agent 汇报等）留在 pending，这一轮结束时 onTurnEnded 的 pump 作为新的一轮发；不设 holdUntilTurnEnd，
        // 你随后的消息照样插进这一轮（2.8 的表只让 steerSources 不含的来源等这一轮结束；场景 123b）。
        deliveries = deliveries.filter((d) => d.source === "user");
      }
      if (deliveries.length === 0 && !reseedNow) return;
    }
    await this.send(live, fresh, deliveries, mode);
  }

  /** 拼一批、deliver，按回执处理被拒（2.8 的表）。 */
  private async send(live: Live, session: DotSession, deliveries: readonly Delivery[], mode: DotBrainDeliverMode): Promise<void> {
    const nowMs = this.deps.clock.nowMs();
    const lead: string[] = [];
    let board: BoardSnapshot | null = null;
    let reseedFor: string | null = null;
    const rows = this.sessionRows(session.id);
    const inFlight = [...this.inFlightBatches.values()];
    // 开头内容、补发已经在路上（发出去还没确认送达）的，不再带一遍。
    const needsSeed = !rows.some((r) => r.ordinal >= session.seedCount) && !inFlight.some((b) => b.seed);
    if (needsSeed) {
      // 会话的第一次送达（2.7）：接替出来的会话，种子已经在第 0 条，拼进同一个信封；新开的会话现生成开头内容。
      if (session.seedCount > 0) {
        for (const r of rows.filter((x) => x.ordinal < session.seedCount)) lead.push(...itemsOf(messageText(r.message) ?? "", session.nonce));
      } else {
        const seed = buildExternalSeed(this.deps.store, this.dot()!, { nonce: session.nonce, nowMs, skillSnapshot: session.skillSnapshot, skillReadRefs: skillReadReferences(session.skillSnapshot, rows) });
        lead.push(...seed.items);
        board = seed.board;
      }
    } else if (
      session.reseedPending !== null &&
      !this.reseedInFlight(session.reseedPending) &&
      (live.session.capabilities.reseedVia === "next_input" || mode === "turn") &&
      (mode === "turn" || this.reseededTurn !== this.turnsStarted)
    ) {
      // 钩子的驱动正常由钩子补发；到了新的一轮还没补上（钩子没来），并进这次输入。
      // 压缩后的补发（2.12 第 3 步、第一层兜底）：并进下一次输入。这一轮已经补发过的，不再插话（reseededTurn）。
      const seed = buildExternalSeed(this.deps.store, this.dot()!, { nonce: session.nonce, nowMs, skillSnapshot: session.skillSnapshot, skillReadRefs: skillReadReferences(session.skillSnapshot, rows) });
      lead.push(...reseedItems(session.nonce, seed.items));
      lead.push(replyStyleUpdateItem(session.nonce, DEFAULT_DOT_BEHAVIOR));
      board = seed.board;
      reseedFor = session.reseedPending;
    }
    const missed = this.missedToSend(session.id);
    if (missed.length > 0) {
      lead.unshift(missedResultsItem(session.nonce, missed));
      this.resumeMissed = null;
    }
    // "上一轮被重启打断"（4.10）：只放进新的一轮，排在最前面。
    const notice = mode === "turn" && this.interruptedNotice === session.id;
    if (notice) lead.unshift(restartInterruptedItem(session.nonce));
    let extras: BoardExtra[] = [];
    if (board === null && deliveries.length > 0) {
      const x = this.boardExtra(nowMs, session);
      extras = x.extras;
      board = x.board;
    }
    if (deliveries.length === 0 && lead.length === 0) return;
    const replyStyleVersion = (session.replyStyleVersion ?? 0) < REPLY_STYLE_VERSION && !inFlight.some((batch) => batch.replyStyleVersion === REPLY_STYLE_VERSION) ? REPLY_STYLE_VERSION : undefined;
    if (replyStyleVersion && !lead.some((item) => item.includes(`reply_style_version=${REPLY_STYLE_VERSION}`))) lead.push(replyStyleUpdateItem(session.nonce, DEFAULT_DOT_BEHAVIOR));
    const text = renderExternalBatch(session.nonce, nowMs, deliveries, lead, extras);
    const deliveryIds = deliveries.map((d) => d.id);
    for (const id of deliveryIds) this.inFlight.add(id);
    if (board) this.takenBoard = board;
    if (mode === "turn") this.nextPurpose = "batch";
    const entry: InFlightBatch = { text, deliveryIds, board, reseedFor, flushOf: null, missedIds: missed.map((c) => c.commandId), seed: needsSeed, forTurn: 0, notice, ...(replyStyleVersion ? { replyStyleVersion } : {}) };
    const ok = await this.deliverText(live, entry, mode);
    if (!ok) {
      for (const id of deliveryIds) this.inFlight.delete(id);
      if (this.takenBoard === board) this.takenBoard = null;
    } else if (reseedFor !== null) {
      this.reseededTurn = entry.forTurn;
    }
  }

  /** deliver 一段文字；被拒时按 2.8 的表改用另一种或者等这一轮结束。返回有没有发出去。 */
  private async deliverText(live: Live, entry: InFlightBatch, mode: DotBrainDeliverMode, retried = false): Promise<boolean> {
    let release!: () => void;
    const gate = { done: new Promise<void>((r) => (release = r)), mode };
    this.delivering = gate;
    let h;
    // 新开的一轮是发出去时的下一轮：Codex 在 turn/start 的结果里就推 turn.started，事件队列可能比这里的 await 先处理完，
    // 回来再按 turnsStarted 加一就多算了一轮（reseededTurn 因此把下一轮当成补发过，干跑第 5 项压缩后没插话补发）。
    const startedBefore = this.turnsStarted;
    try {
      if (mode === "turn") this.awaitingTurn = true;
      try {
        h = await live.session.deliver(entry.text, mode);
      } catch (err) {
        if (mode === "turn") this.awaitingTurn = false;
        this.log("warn", `deliver 出错：${errText(err)}`);
        return false;
      }
      // 等的时候大脑会话关了（暂停、进程退出）：这一批作废，投递还在 pending。
      if (this.live !== live) return false;
      if (h.rejected) {
        if (mode === "turn") this.awaitingTurn = false;
        if (h.rejected === "no_active_turn" && !retried) {
          // 只有平台的内容（补发、补说明）的插话：不为它开一轮（3.9：插话被拒就放进下一轮输入的第一项，没有投递不开轮次；场景 112c）。
          if (entry.deliveryIds.length === 0 && entry.flushOf === null) return false;
          return this.deliverText(live, entry, "turn", true);
        }
        if (h.rejected === "turn_active" && !retried) return this.deliverText(live, entry, "steer", true);
        // not_steerable（正在压缩）：等这一轮结束再发。
        this.holdUntilTurnEnd = true;
        return false;
      }
      entry.forTurn = mode === "turn" ? startedBefore + 1 : this.turnActive ? this.turnsStarted : this.turnsStarted + 1;
      entry.startsTurn = mode === "turn";
      this.inFlightBatches.set(h.handle, entry);
      this.disarmIdle();
      return true;
    } finally {
      if (this.delivering === gate) this.delivering = null;
      release();
    }
  }

  /** 还要带的补说明：已经在路上（发出去还没确认送达）的批里带了的，不再带一遍。 */
  private missedToSend(sessionId: string): MissedCall[] {
    if (this.missed?.sessionId !== sessionId) return [];
    const sending = new Set([...this.inFlightBatches.values()].flatMap((b) => b.missedIds));
    return this.missed.calls.filter((c) => !sending.has(c.commandId));
  }

  private reseedInFlight(compactionId: string): boolean {
    for (const b of this.inFlightBatches.values()) if (b.reseedFor === compactionId) return true;
    return false;
  }

  /** 这一批末尾要附的状态更新（m2-spec 3.3）：和基线比，有变化才附。 */
  private boardExtra(nowMs: number, session: DotSession): { extras: BoardExtra[]; board: BoardSnapshot | null } {
    const dot = this.dot();
    if (!dot) return { extras: [], board: null };
    const prev = this.takenBoard ?? this.baseBoard ?? this.savedBoard(session);
    try {
      const next = buildBoard(this.deps.store, dot, localTimeWithOffset(nowMs), { prev });
      const extra = diffBoard(prev, next.snapshot, next.full);
      return extra ? { extras: [extra], board: next.snapshot } : { extras: [], board: null };
    } catch (err) {
      this.log("error", `生成状态更新出错，这一批不附：${errText(err)}`);
      return { extras: [], board: null };
    }
  }

  private savedBoard(session: DotSession): BoardSnapshot | null {
    let saved: BoardSnapshot | null = session.board ?? null;
    for (const r of this.sessionRows(session.id)) if (!r.excluded && r.board) saved = r.board;
    this.baseBoard = saved;
    return saved;
  }

  /**
   * 恢复后对账（m5-spec 2.8）：驱动有 userMessages 的（Codex），按信封里的投递编号认出哪些批其实已经送达，补记 dot.message.append；
   * 没有的（Claude）什么都不做，没确认的批随后原样重发（投递还在 pending）。
   */
  private async reconcileDelivered(live: Live, session: DotSession): Promise<void> {
    live.reconcilePending = false;
    const read = live.session.userMessages;
    if (!read) return;
    let texts: readonly string[];
    try {
      texts = await read.call(live.session);
    } catch (err) {
      this.log("warn", `对账读不到对方的记录，没确认的批照样重发：${errText(err)}`);
      return;
    }
    const pending = new Map(this.undelivered().map((d) => [d.id, d] as const));
    for (const text of texts) {
      const found = deliveryIdsIn(text, session.nonce).filter((id) => pending.has(id));
      if (found.length === 0) continue;
      for (const id of found) pending.delete(id);
      const needsStyleUpdate = (this.deps.store.get("dotSessions", session.id)?.replyStyleVersion ?? 0) < REPLY_STYLE_VERSION;
      await this.appendMessage(session.id, "user", { role: "user", content: [{ type: "text", text }], timestamp: this.deps.clock.nowMs() }, { deliveryIds: found, replyStyleVersion: needsStyleUpdate ? replyStyleVersionIn(text, session.nonce) : undefined });
    }
  }

  // ================= 开会话（m5-spec 2.2、2.5、2.13、2.14） =================

  private async ensureOpen(dot: Dot, session: DotSession): Promise<Live | null> {
    if (this.live && this.live.sessionId === session.id) return this.live;
    if (this.live) await this.closeLive(true);
    // 会话的大脑快照决定开哪一家（换了大脑、接替还没做完时，存记忆、摘要还用旧的）。
    if (session.brain.kind === "api") return null;
    const kind = session.brain.kind;
    const driver = this.deps.driver(kind);
    if (!driver) {
      await this.failDot(session, `${brainLabel(kind)} 大脑不可用：条目没有接上或者已经停用`, "other");
      return null;
    }
    this.opening = true;
    try {
      // 大脑代数加一并落库，提交成功后才签凭据（2.2、2.5）；新开的线程先记 pending（2.2）。
      const generation = session.brainGeneration + 1;
      const fresh = session.nativeThreadId === null;
      const bound = await this.submit(this.bindId(session.id, generation, "gen"), "runtime", {
        type: "dot.session.bind",
        payload: { dotId: this.dotId, sessionId: session.id, brainGeneration: generation, ...(fresh ? { pending: true } : {}) },
      });
      if (bound.status === "rejected") {
        this.log("warn", `大脑代数落库被拒绝：${bound.message}`);
        return null;
      }
      const token = this.deps.mcp.issue({ dotId: this.dotId, sessionId: session.id, generation, tools: session.tools });
      const brain = session.brain;
      const current = this.dot();
      // 窗口覆盖看 Dot 现在的大脑（2.11）：只改窗口不接替马上生效（core 也把它记进会话的快照）；要接替的旧会话照快照里它一直在用的。
      const window = windowOverrideOf(brain, current?.brain ?? null);
      let opened: { session: DotBrainSession; result: DotBrainOpenResult };
      try {
        const dirs = await this.deps.dirs(this.dotId, kind);
        opened = await driver.open({
          dotId: this.dotId,
          sessionId: session.id,
          nativeThreadId: session.nativeThreadId,
          systemPrompt: session.systemPrompt,
          tools: session.tools,
          mcp: { url: this.deps.mcp.url(), token },
          model: brain.model,
          effort: brain.effort,
          contextWindow: window,
          dirs,
          auth: {},
          denyRead: this.deps.denyRead(),
          // D-308 的退路：勾选看 Dot 现在的大脑（只改勾选不接替，会话里的大脑快照不跟着变）。
          ...(readOnlyAck(current, kind) ? { readOnlyFallback: true } : {}),
        });
      } catch (err) {
        this.deps.mcp.revoke(this.dotId);
        await this.openFailed(session, err);
        return null;
      }
      if (this.stopped) {
        await opened.session.close().catch(() => undefined);
        return null;
      }
      if (!opened.result.selfCheck.ok) {
        // 自检不过（3.4、4.4）：驱动已经关掉会话，Dot 进 error。
        this.deps.mcp.revoke(this.dotId);
        await this.failDot(session, opened.result.selfCheck.message ?? `${brainLabel(kind)} 的自检没有通过`, "other");
        return null;
      }
      if (fresh) {
        const r = await this.submit(this.bindId(session.id, generation, "thread"), "runtime", {
          type: "dot.session.bind",
          payload: { dotId: this.dotId, sessionId: session.id, nativeThreadId: opened.result.nativeThreadId, pending: false },
        });
        if (r.status === "rejected") this.log("warn", `线程编号落库被拒绝：${r.message}`);
      }
      const gen = ++this.gen;
      const live: Live = {
        gen,
        session: opened.session,
        unsubscribe: () => undefined,
        sessionId: session.id,
        generation,
        kind,
        result: opened.result,
        reconcilePending: !fresh,
        window,
      };
      live.unsubscribe = opened.session.onEvent((e) => this.onBrainEvent(gen, e));
      this.live = live;
      this.lastError = null;
      this.turnActive = false;
      this.awaitingTurn = false;
      this.holdUntilTurnEnd = false;
      this.syncOrdinal(session.id);
      this.baseBoard = null;
      this.takenBoard = null;
      // 恢复后、第一次请求之前读数未知（2.11）：记 OpenDots 自己的估算，带上对方报的窗口和阈值。
      this.exactReading = null;
      await this.submitEstimate(this.currentSession() ?? session, null, opened.result);
      return live;
    } finally {
      this.opening = false;
    }
  }

  private bindId(sessionId: string, generation: number, what: "gen" | "thread"): string {
    return `cmd:dotbind:${sessionId}:${generation}:${what}`;
  }

  /**
   * 开着的会话用的窗口覆盖过时了（2.11）：驱动会把覆盖下发给对方（appliesContextWindow，Codex 换算成自动压缩阈值，只在开线程、
   * 恢复时下发），而 Dot 现在的覆盖和开会话时给的不一样。不下发的驱动（Claude）不用重开：覆盖只影响 OpenDots 的触发点和硬线，
   * 那边一直按 Dot 现在的算。
   */
  private windowStale(live: Live, dot: Dot): boolean {
    if (!live.session.capabilities.appliesContextWindow) return false;
    const session = this.deps.store.get("dotSessions", live.sessionId);
    if (!session) return false;
    return windowOverrideOf(session.brain, dot.brain) !== live.window;
  }

  /**
   * 对方报的自动压缩阈值记不记到会话上（2.11）：开着的进程是按旧的窗口覆盖开的（windowStale），它报的是旧覆盖换算的，下一轮开始前
   * 就照新覆盖重开了；core 改覆盖时已经把会话记的阈值换成新的（syncSessionWindow），不拿旧的盖回去（审查 F1、F2）。
   */
  private reportedLimit(live: Live, limit: number | null): number | null {
    const dot = this.dot();
    return dot && this.windowStale(live, dot) ? null : limit;
  }

  /** 这一轮之外没有在途的东西（和空闲停进程的条件一样，2.13）：关掉进程不丢、不重发任何东西。 */
  private quiet(): boolean {
    return !this.turnActive && !this.awaitingTurn && this.delivering === null && this.inFlightBatches.size === 0 && this.toolsRunning === 0;
  }

  /** open() 失败（B 块约定的 brainError）：resume_failed 走第二层兜底；config_rejected 进 error；别的退避重试。 */
  private async openFailed(session: DotSession, err: unknown): Promise<void> {
    const kind = brainErrorOf(err);
    const message = errText(err);
    this.lastError = message;
    if (kind === "resume_failed") {
      this.log("warn", `恢复会话失败，改为新开会话接替：${message}`);
      this.handoverReason = `恢复失败：${message}`;
      await this.requestCompaction(session, "manual", true);
      return;
    }
    if (kind === "config_rejected") {
      await this.failDot(session, message, "other");
      return;
    }
    this.scheduleRetry(session, `大脑进程起不来：${message}`);
  }

  /** 退避重试（2.14）：按 retryDelaysMs，最多 executor.maxAttempts 次；都失败，Dot 进入 error。 */
  private scheduleRetry(session: DotSession, reason: string): void {
    if (this.stopped) return;
    this.retryAttempt++;
    const max = this.deps.store.settings().executor.maxAttempts;
    if (this.retryAttempt > max) {
      this.retryAttempt = 0;
      void this.serial(() => this.failDot(session, `${reason}（已经重试 ${max} 次）`, "retry_exhausted"));
      return;
    }
    const delays = this.deps.retryDelaysMs;
    const ms = delays[Math.min(this.retryAttempt - 1, delays.length - 1)] ?? 2000;
    if (this.retryTimer !== null) this.deps.timers.clearTimeout(this.retryTimer);
    this.retryTimer = this.deps.timers.setTimeout(() => {
      this.retryTimer = null;
      void this.reconcile();
    }, ms);
  }

  /** 关掉大脑会话（interrupt=true 时先打断这一轮）。这一轮记 aborted，在途的批作废（投递还在 pending）。 */
  private async closeLive(interrupt: boolean): Promise<void> {
    this.disarmIdle();
    this.summaryAbort?.abort();
    const live = this.live;
    this.live = null;
    this.gen++;
    this.lockFailed = false;
    this.deps.mcp.revoke(this.dotId);
    if (live) this.deps.proxy?.revokeSession(this.dotId, live.sessionId);
    if (live) {
      live.unsubscribe();
      if (interrupt && this.turnActive) await live.session.interrupt().catch(() => undefined);
      await live.session.close().catch((err) => this.log("warn", `关闭大脑会话出错：${errText(err)}`));
    }
    await this.events.catch(() => undefined);
    // 攒着的采样（自带工具的条目、平台的说明，2.9"照样记下"）：没等到 usage 收尾，照打断的规则记一条 excluded 的 assistant 消息。
    if (live && (this.sample.length > 0 || this.preview)) await this.flushSample(live, null, true);
    const turn = this.turn;
    if (turn) await this.endTurn("aborted", "大脑会话已关闭", undefined);
    this.afterTurnGone(turn);
  }

  /** 大脑会话没了（关掉、进程退出）：没跑完的那一轮（已经记了 aborted）里执行过、没看到结果的调用记进补说明。 */
  private afterTurnGone(turn: TurnAcc | null): void {
    if (turn) this.noteMissed(turn.sessionId, this.missedSince(turn));
    this.executed = [];
    this.turnActive = false;
    this.turnEnding = false;
    this.halted = false;
    this.awaitingTurn = false;
    this.holdUntilTurnEnd = false;
    this.inFlightBatches.clear();
    this.inFlight.clear();
    this.takenBoard = null;
    this.sample = [];
    this.clearPreview();
    this.flush = null;
    this.toolsRunning = 0;
    this.turnsEnded++;
    for (const w of this.turnWaiters.splice(0)) w();
    this.compactWaiter?.({ ok: false, error: "大脑会话已关闭", preTokens: null });
    this.compactWaiter = null;
  }

  /** 一轮的补说明时间段从哪里开始：这一轮开始的时间，或者更早开始执行的调用（这一轮的开始事件还在排队时就来了的调用）。 */
  private missedSince(turn: TurnAcc): string {
    let since = turn.startedAt;
    for (const c of this.executed) if (c.at < since) since = c.at;
    return since;
  }

  /**
   * 中断后补说明（m5-spec 2.10）：查 since 以后、编号前缀是本会话的命令（actor=dot），减去对话记录里已经有结果的、已经补说明过的，
   * 和还没送出去的补说明合在一起，放进下一批的第一项。结果文字优先用这个进程里执行时给出的。
   */
  private noteMissed(sessionId: string, since: string): void {
    const known = new Map(this.executed.map((c) => [c.commandId, c.text] as const));
    let found: MissedCall[];
    try {
      found = missedCalls(this.deps.dotCommands(sessionId, since), this.sessionRows(sessionId), Date.parse(since), known);
    } catch (err) {
      this.log("warn", `查中断前执行过的命令出错，这次不补说明：${errText(err)}`);
      return;
    }
    const prev = this.missed?.sessionId === sessionId ? this.missed.calls : [];
    const calls = [...prev, ...found.filter((c) => !prev.some((p) => p.commandId === c.commandId))];
    this.missed = calls.length > 0 ? { sessionId, calls } : null;
  }

  /** 工具结果来了：对上这个进程里执行过的那次调用（同名、同样的文字；没出错的结果同名就算），返回它的命令编号。 */
  private takeExecuted(name: string, r: { text: string; isError: boolean }): string | null {
    let i = this.executed.findIndex((c) => c.name === name && c.text === r.text);
    if (i < 0 && !r.isError) i = this.executed.findIndex((c) => c.name === name);
    if (i < 0) return null;
    return this.executed.splice(i, 1)[0]!.commandId;
  }

  private syncOrdinal(sessionId: string): void {
    if (this.ordinalSession === sessionId) return;
    const rows = this.sessionRows(sessionId);
    this.nextOrdinal = rows.length === 0 ? 0 : rows[rows.length - 1]!.ordinal + 1;
    this.ordinalSession = sessionId;
  }

  // ================= 驱动的事件（m5-spec 2.4、2.9） =================

  private onBrainEvent(gen: number, e: DotBrainEvent): void {
    if (gen !== this.gen || this.stopped) return;
    // 自带工具在条目开始时就打断（2.9，B 块约定第 4 条），不等事件队列；之后并行来的 MCP 调用也不执行。退路模式（D-308）下只记录，不打断。
    if (e.type === "item" && e.item.kind === "builtin_tool" && this.live?.result.readOnlyFallback !== true) {
      this.halted = true;
      void this.live?.session.interrupt().catch(() => undefined);
    }
    const n = ++this.eventsQueued;
    this.events = this.events
      .then(() => this.handleEvent(gen, e))
      .catch((err) => this.log("error", `处理大脑事件出错：${errText(err)}`))
      .finally(() => this.noteEventHandled(n));
  }

  private async handleEvent(gen: number, e: DotBrainEvent): Promise<void> {
    if (gen !== this.gen || this.stopped) return;
    const live = this.live;
    if (!live) return;
    // "重试中"（4.11）：正常的读数、这一轮结束（或者新的一轮开始）、进程没了，就不在重试了。
    if (e.type === "turn.started" || e.type === "turn.ended" || e.type === "exited" || (e.type === "usage" && e.quality === "exact")) this.retrying = null;
    switch (e.type) {
      case "turn.started":
        await this.onTurnStarted(live);
        return;
      case "delivered":
        await this.onDelivered(live, e.handle);
        return;
      case "item":
        await this.onItem(live, e.item);
        return;
      case "text.delta":
        this.updatePreview(live, e.nativeId, e.text, false);
        return;
      case "usage":
        await this.onUsage(live, e);
        return;
      case "compaction":
        await this.onCompaction(live, e);
        return;
      case "reseed.requested":
        await this.onReseedRequested(live, e.requestId);
        return;
      case "account.updated": {
        const id = `cmd:dotquota:${live.sessionId}:${this.deps.ids.newId("dotTurn")}`;
        const out = await this.submit(id, "runtime", {
          type: "dot.session.quota",
          payload: { dotId: this.dotId, sessionId: live.sessionId, brainGeneration: live.generation, usedPercent: e.usedPercent, resetsAt: e.resetsAt, ...(e.raw !== undefined ? { raw: e.raw } : {}) },
        });
        if (out.status === "rejected") this.log("warn", `额度快照被拒绝：${out.message}`);
        return;
      }
      case "limit.reached":
        await this.pauseFor("account_limit", null, e.resetsAt);
        return;
      case "retrying":
        this.retrying = { attempt: e.attempt, since: this.retrying?.since ?? this.deps.clock.now() };
        this.log("warn", `${brainLabel(live.kind)} 在重试接口错误（第 ${e.attempt} 次）`);
        return;
      case "turn.ended":
        await this.onTurnEnded(live, e);
        return;
      case "exited":
        await this.onExited(live, e.reason);
        return;
    }
  }

  private async onTurnStarted(live: Live): Promise<void> {
    this.awaitingTurn = false;
    if (this.turnActive && this.turn) return;
    this.turnActive = true;
    this.turnsStarted++;
    this.disarmIdle();
    const id = this.deps.ids.newId("dotTurn");
    const purpose = this.nextPurpose;
    this.nextPurpose = "batch";
    const costSource = live.result.costSource ?? null;
    const startedAt = this.deps.clock.now();
    const started = this.submit(ids.dotTurnStart(id), "runtime", turnRecord({ dotId: this.dotId, sessionId: live.sessionId, dotTurnId: id, phase: "start", purpose, costSource }));
    this.turn = {
      id,
      purpose,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      toolCalls: 0,
      modelRequests: 0,
      contextTokens: null,
      memoryIds: [],
      started,
      sessionId: live.sessionId,
      costSource,
      proxyCostAtStart: costSource === "proxy_estimate" ? (this.deps.proxy?.sessionCostUsd(this.dotId, live.sessionId) ?? 0) : null,
      startedAt,
    };
    await started;
  }

  private async onDelivered(live: Live, handle: string): Promise<void> {
    let b = this.inFlightBatches.get(handle);
    if (!b && this.delivering) {
      // 送达确认比 deliver 的返回先到：等它返回、记下这一批再找（A-DELIVERED-BEFORE-RESOLVE，场景 112e）。
      await this.delivering.done;
      if (this.live !== live) return;
      b = this.inFlightBatches.get(handle);
    }
    if (!b) return;
    this.inFlightBatches.delete(handle);
    const tags = {
      // 带了补说明（2.10）：记下说明过的命令，重启后不再说第二遍。
      ...(b.missedIds.length > 0 ? { missedCommandIds: b.missedIds } : {}),
      // 新开一轮送进去的（不是插话）：core 的 triggerOf 只把这种批当成这一轮每次采样都看得到的（2.5）。
      ...(b.startsTurn ? { startsTurn: true } : {}),
    };
    const message = {
      role: "user",
      content: [{ type: "text", text: b.text }],
      timestamp: this.deps.clock.nowMs(),
      ...(Object.keys(tags).length > 0 ? { opendots: tags } : {}),
    };
    const ordinal = await this.appendMessage(live.sessionId, "user", message, { deliveryIds: b.deliveryIds, board: b.board, reseedFor: b.reseedFor, replyStyleVersion: b.replyStyleVersion });
    for (const id of b.deliveryIds) this.inFlight.delete(id);
    if (ordinal === null) return;
    if (b.board) {
      this.baseBoard = b.board;
      if (this.takenBoard === b.board) this.takenBoard = null;
    }
    if (b.missedIds.length > 0 && this.missed?.sessionId === live.sessionId) {
      const calls = this.missed.calls.filter((c) => !b.missedIds.includes(c.commandId));
      this.missed = calls.length > 0 ? { sessionId: live.sessionId, calls } : null;
    }
    if (b.flushOf && this.flush?.compactionId === b.flushOf) this.flush.fromOrdinal = ordinal;
    if (b.notice === true && this.interruptedNotice === live.sessionId) this.interruptedNotice = null;
    // 一批投递送进上下文：每批的计数清零（D-157）。接替会话时接着计（新会话的批照常清零）。
    if (b.deliveryIds.length > 0) this.resetBatch();
  }

  private async onItem(live: Live, item: DotBrainItem): Promise<void> {
    switch (item.kind) {
      case "reasoning":
        if (item.text) this.sample.push({ type: "thinking", thinking: item.text });
        return;
      case "assistant_text":
        if (item.text) this.sample.push({ type: "text", text: item.text });
        this.updatePreview(live, item.nativeId ?? this.deps.ids.newId("dotMessage"), item.text ?? "", true);
        return;
      case "tool_call": {
        const args = item.data && typeof item.data === "object" && !Array.isArray(item.data) ? (item.data as Record<string, unknown>) : {};
        this.sample.push({ type: "toolCall", id: item.nativeId ?? this.deps.ids.newId("dotMessage"), name: item.tool ?? "unknown", arguments: args });
        return;
      }
      case "tool_result": {
        // 采样还没以 usage 收尾（不该出现，驱动保证了先后）：先把它记下，工具结果排在它后面。
        if (this.sample.length > 0) await this.flushSample(live, null, false);
        const r = toolResultOf(item.data);
        const name = item.tool ?? "unknown";
        // 对上执行过的那次调用，记下命令编号（2.10：重启后按它减去"对话记录里已经有结果的"）。
        const commandId = isMutatingTool(name) ? this.takeExecuted(name, r) : null;
        await this.appendMessage(live.sessionId, "toolResult", {
          role: "toolResult",
          toolCallId: item.nativeId ?? "",
          toolName: name,
          content: [{ type: "text", text: r.text }],
          isError: r.isError,
          timestamp: this.deps.clock.nowMs(),
          ...(commandId !== null ? { opendots: { commandId } } : {}),
        });
        return;
      }
      case "user": {
        // 不是我们 deliver 的用户消息（B 块约定第 2 条：我们发的只推 delivered）：照样记下。
        if (this.sample.length > 0) await this.flushSample(live, null, false);
        await this.appendMessage(live.sessionId, "user", { role: "user", content: [{ type: "text", text: item.text ?? "" }], timestamp: this.deps.clock.nowMs() });
        return;
      }
      case "compaction": {
        if (this.sample.length > 0) await this.flushSample(live, null, false);
        // 对方的压缩（2.9）：一条标记消息，excluded，不参与序列化。估算从它之后算。
        await this.appendMessage(
          live.sessionId,
          "system",
          { role: "system", content: brainCompactedText(live.kind), timestamp: this.deps.clock.nowMs(), opendots: { brainCompaction: true } },
          { excluded: true },
        );
        return;
      }
      case "builtin_tool": {
        // 自带工具（2.9）：照样记下，条目开始时已经打断；dot.pause {reason: builtin_tool}，通知你。
        const tool = item.tool ?? "未知";
        // 推断出来的（没有条目，A-LOCK-1）：分不清自带工具真跑了还是模型调了不存在的工具，照实写（m5-spec 2.16、3.3）。
        const inferred = isRecord(item.data) && item.data.inferred === true;
        const what = inferred ? unseenToolText(live.kind) : `${brainLabel(live.kind)} 自带的 ${tool} 工具被调用了`;
        if (live.result.readOnlyFallback === true) {
          // 退路模式（D-308，第 16 节第 23 题）：只记录，不打断、不暂停。命令被权限配置挡住（一律失败）。
          this.sample.push({ type: "text", text: `[平台] ${what}（退路模式：只记录，不暂停；命令一律失败）。` });
          this.log("warn", `退路模式下 ${what}，只记录`);
          return;
        }
        this.sample.push({ type: "text", text: inferred ? `[平台] ${what}，平台已打断这一轮并暂停 Dot。` : `[平台] ${what}，平台已打断这一轮。` });
        const turnId = this.turn?.id ?? this.deps.ids.newId("dotTurn");
        const out = await this.submit(ids.dotPause(turnId), "runtime", {
          type: "dot.pause",
          payload: { dotId: this.dotId, reason: "builtin_tool", dotTurnId: this.turn?.id ?? null, builtinTool: tool, ...(inferred ? { builtinInferred: true } : {}) },
        });
        if (out.status === "rejected") this.log("error", `自带工具的暂停被拒绝：${out.message}`);
        return;
      }
    }
  }

  /** 一次采样结束（usage 事件，2.9）：攒着的推理、文字、工具调用合成一条 assistant 消息，用量挂在它上面。 */
  private async flushSample(live: Live, usage: TurnTokens | null, failed: boolean): Promise<void> {
    const content = this.sample;
    this.sample = [];
    const preview = this.preview;
    this.preview = null;
    // 中断/退出时可能没有 item/completed：把已经收到的可见文字照中断消息的规则保存。
    if (preview) for (const part of preview.parts.values()) {
      if (!part.complete && part.text) content.push({ type: "text", text: part.text });
    }
    if (content.length === 0) {
      if (preview) this.deps.output?.complete(preview.id, null);
      return;
    }
    const u = usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const brain = this.currentSession()?.brain;
    const message = {
      role: "assistant",
      content,
      api: `${live.kind}-dot`,
      provider: live.kind,
      model: (brain && brain.kind !== "api" ? brain.model : null) ?? "default",
      usage: {
        input: u.input,
        output: u.output,
        cacheRead: u.cacheRead,
        cacheWrite: u.cacheWrite,
        totalTokens: u.input + u.output + u.cacheRead + u.cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: failed ? "aborted" : content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
      timestamp: this.deps.clock.nowMs(),
      ...(preview ? { opendots: { streamId: preview.id } } : {}),
    };
    // 以出错或打断结尾的 assistant 消息照 m3 的规则标 excluded（2.9）。
    const ordinal = await this.appendMessage(live.sessionId, "assistant", message, { excluded: failed });
    if (preview) this.deps.output?.complete(preview.id, ordinal);
  }

  private updatePreview(live: Live, nativeId: string, text: string, complete: boolean): void {
    const output = this.deps.output;
    if (!output) return;
    const preview = this.preview ??= { id: this.deps.ids.newId("dotMessage"), parts: new Map() };
    const prev = preview.parts.get(nativeId);
    // 完整条目是权威正文；迟到的增量不能再次追加。
    if (!complete && prev?.complete) return;
    preview.parts.set(nativeId, { text: complete ? text : (prev?.text ?? "") + text, complete });
    output.update({ dotId: this.dotId, sessionId: live.sessionId, streamId: preview.id, text: [...preview.parts.values()].map((p) => p.text).filter(Boolean).join("\n\n") });
  }

  private clearPreview(): void {
    this.preview = null;
    this.deps.output?.discard(this.dotId);
  }

  private async onUsage(live: Live, e: Extract<DotBrainEvent, { type: "usage" }>): Promise<void> {
    const t = this.turn;
    const settings = this.deps.store.settings();
    // 每条 usage 算一次模型请求（2.15），三类读数都算（被插话废掉的采样照样计费）。
    if (t) t.modelRequests++;
    if (this.flush) this.flush.modelRequests++;
    else this.batch.modelRequests++;
    const exact = e.quality === "exact" && e.contextTokens !== null;
    const tokens: TurnTokens = { input: e.inputTokens ?? 0, output: e.outputTokens ?? 0, cacheRead: e.cacheReadTokens ?? 0, cacheWrite: e.cacheWriteTokens ?? 0 };
    if (t && exact) {
      t.input += tokens.input;
      t.output += tokens.output;
      t.cacheRead += tokens.cacheRead;
      t.cacheWrite += tokens.cacheWrite;
      t.contextTokens = e.contextTokens;
    }
    if (exact) {
      const session = this.currentSession();
      // baseOverheadTokens（2.11）：本会话第一条真实读数减去当时的估算（采样前的上下文，不含这次的回复）。落库（dot.session.bind），
      // 重启后的估算照样用它。
      if (session && session.brain.kind !== "api" && session.baseOverheadTokens === null && session.id === live.sessionId) {
        const est = estimateSessionTokens({ baseOverhead: 0, systemPrompt: session.systemPrompt, rows: this.sessionRows(session.id) });
        const out = await this.submit(`cmd:dotbind:${session.id}:overhead`, "runtime", {
          type: "dot.session.bind",
          payload: { dotId: this.dotId, sessionId: session.id, baseOverheadTokens: Math.max(0, Math.round(e.contextTokens! - est)) },
        });
        if (out.status === "rejected") this.log("warn", `固定开销落库被拒绝：${out.message}`);
      }
      this.exactReading = e.contextTokens;
    } else {
      // 估计、重放当未知（2.11）：用 OpenDots 的估算；估计的取 max(对方的, 自己的)。
      this.exactReading = null;
    }
    await this.flushSample(live, exact ? tokens : null, false);
    if (!exact) {
      const session = this.currentSession();
      if (session && !t) await this.submitEstimate(session, e.quality === "estimate" ? e.contextTokens : null, { contextWindow: e.window, autoCompactLimit: this.reportedLimit(live, e.autoCompactLimit) });
    } else {
      // 不在轮次里的真实读数：记到会话上（dot.session.usage）。压缩以后第一条真实读数在轮次里也马上记（"效果不好"按它判，
      // 补记 tokensAfter，m5-spec 2.12；A-COMPACT-1）：不等这一轮结束时的最后一条。
      const session = this.currentSession();
      if (session && (!t || this.awaitsFirstReading(session))) await this.submitUsage(session, e.contextTokens!, "exact", e.window, this.reportedLimit(live, e.autoCompactLimit));
    }
    // 失控保护（2.15）：模型请求数超过上限，打断，暂停。存记忆那一轮按 flushMaxModelRequests 截停。
    if (this.flush) {
      if (this.flush.modelRequests >= settings.compaction.flushMaxModelRequests && !this.flush.cut) {
        this.flush.cut = true;
        await this.interruptTurn();
      }
    } else if (this.batch.modelRequests > settings.runaway.modelRequestsPerBatch) {
      this.triggerRunaway("runaway_model_requests");
    }
  }

  private async onCompaction(live: Live, e: Extract<DotBrainEvent, { type: "compaction" }>): Promise<void> {
    if (e.by === "opendots") {
      const w = this.compactWaiter;
      this.compactWaiter = null;
      w?.({ ok: e.ok, error: e.ok ? null : `${brainLabel(live.kind)} 的压缩没有成功`, preTokens: e.preTokens });
      if (e.ok) await this.afterBrainCompaction(e.postTokensEstimate);
      return;
    }
    if (!e.ok) return;
    // 第一层兜底（2.12）：对方自己压缩了。记一条 by=brain 的压缩，尽快补回（Codex 插话，Claude 钩子）。
    const session = this.currentSession();
    if (!session || session.id !== live.sessionId) return;
    const out = await this.submit(`cmd:dotnative:${session.id}:${this.nextOrdinal}`, "runtime", {
      type: "dot.compaction.native_completed",
      payload: { dotId: this.dotId, sessionId: session.id, preTokens: e.preTokens, postTokensEstimate: e.postTokensEstimate },
    });
    if (out.status === "rejected") {
      this.log("warn", `记录对方的压缩被拒绝：${out.message}`);
      return;
    }
    await this.afterBrainCompaction(e.postTokensEstimate);
    const compactionId = (out.result as { compactionId?: string } | undefined)?.compactionId ?? null;
    if (this.reseedAnswered && compactionId) {
      // 钩子先问、已经补发过：记一条带 reseedFor 的标记（排除在外，不进估算和摘要），清掉 reseedPending。
      this.reseedAnswered = false;
      await this.appendMessage(
        live.sessionId,
        "system",
        { role: "system", content: "压缩后的补发已经由钩子送达", timestamp: this.deps.clock.nowMs(), opendots: { reseedMarker: true } },
        { excluded: true, reseedFor: compactionId },
      );
      return;
    }
    if (live.session.capabilities.reseedVia === "next_input" && this.turnActive) void this.serial(() => this.pump());
  }

  /** 这个会话上有一次压缩还在等压缩后的第一条真实读数（和 core 的 noteExactReading 找的一样）。 */
  private awaitsFirstReading(session: DotSession): boolean {
    if (!session.contextTokensEstimated) return false;
    const recent = this.deps.store.find("dotCompactions", { dotId: this.dotId, status: "completed" }, { orderBy: "startedAt", desc: true, limit: 5 });
    return recent.some((x) => x.tokensAfter === null && ((x.method === "native" && x.sessionId === session.id) || x.newSessionId === session.id));
  }

  /** 压缩后读数是估计（2.11）：记 max(对方的估计, 自己的估算)。 */
  private async afterBrainCompaction(postEstimate: number | null): Promise<void> {
    this.exactReading = null;
    // 这一轮里压缩之前的真实读数作废（A-USAGE-1）：这一轮结束时只带压缩之后的。
    if (this.turn) this.turn.contextTokens = null;
    const session = this.currentSession();
    if (session) await this.submitEstimate(session, postEstimate);
  }

  /** 对方问压缩后要补什么（Claude 的 SessionStart 钩子，2.12）：回现生成的补发内容，记一条补发消息。不依赖它和 compaction 的先后。 */
  private async onReseedRequested(live: Live, requestId: string): Promise<void> {
    const session = this.currentSession();
    const dot = this.dot();
    if (!session || !dot) return;
    const nowMs = this.deps.clock.nowMs();
    const refs = skillReadReferences(session.skillSnapshot, this.sessionRows(session.id));
    const seed = buildExternalSeed(this.deps.store, dot, { nonce: session.nonce, nowMs, skillSnapshot: session.skillSnapshot, skillReadRefs: refs });
    const text = renderPlatformBatch(session.nonce, nowMs, [...reseedItems(session.nonce, seed.items), replyStyleUpdateItem(session.nonce, DEFAULT_DOT_BEHAVIOR)]);
    // 超过钩子的上限时驱动自己 append 全文（B 块约定），这里不再 append。
    try {
      await live.session.respondReseed(requestId, text);
    } catch (err) {
      this.log("warn", `回答补发请求出错：${errText(err)}`);
      // 未送达不能把规则版本标成已确认，也不能消掉尚未补发的状态。
      return;
    }
    // 记下补发。不依赖它和 compaction 事件的先后（V22）：reseedPending 已经记上就带 reseedFor 清掉它；还没记上的，
    // compaction 事件到了以后 onCompaction 看到这次已经回答过（reseedAnswered），补记一条带 reseedFor 的空补发标记。
    const fresh = this.currentSession() ?? session;
    await this.appendMessage(live.sessionId, "user", withSkillReadReferences({ role: "user", content: [{ type: "text", text }], timestamp: nowMs }, refs), { board: seed.board, reseedFor: fresh.reseedPending, replyStyleVersion: fresh.replyStyleVersion < REPLY_STYLE_VERSION ? REPLY_STYLE_VERSION : undefined });
    if (fresh.reseedPending === null) this.reseedAnswered = true;
  }

  private async onTurnEnded(live: Live, e: Extract<DotBrainEvent, { type: "turn.ended" }>): Promise<void> {
    this.turnEnding = true;
    const failed = e.status !== "completed";
    await this.flushSample(live, null, failed);
    const t = this.turn;
    let kind: TurnErrorKind = null;
    if (e.status === "interrupted") kind = "aborted";
    else if (e.status === "failed") {
      // usage_limit、budget 由暂停处理（limit.reached、花费上限），这一轮记 aborted（不让 Dot 进 error）。
      kind = e.errorKind === "context" ? "context_overflow" : e.errorKind === "usage_limit" || e.errorKind === "budget" ? "aborted" : "other";
    }
    const message = failed ? (e.message ?? (e.status === "interrupted" ? "这一轮被打断" : "这一轮失败了")) : null;
    // 工具锁定核对不过（B 块约定）：随后会有 exited，带给你看的那段话；这一轮记 aborted，Dot 进 error 由 exited 那里做（只进一次、用那段话）。
    if (failed && toolLockFailure(e.message)) {
      this.lockFailed = true;
      kind = "aborted";
    }
    if (t) await this.endTurn(kind, message, e.costUsd);
    // 中断后补说明（2.10）：这一轮没正常结束，执行过、对话记录里没有结果的调用放进下一批的第一项。
    if (failed && t) this.noteMissed(t.sessionId, this.missedSince(t));
    else if (!failed) this.retryAttempt = 0;
    this.executed = [];
    this.turnActive = false;
    this.turnEnding = false;
    this.halted = false;
    const ended = this.turnsStarted;
    // 插话被拒后改开的新一轮已经发出去（或者正在发）、还没开始：还在等它。
    this.awaitingTurn = this.delivering?.mode === "turn" || [...this.inFlightBatches.values()].some((b) => b.forTurn > ended);
    this.toolsRunning = 0;
    // 存记忆那一轮怎么结束的（stepFlush 按它记 done、cut_short，或者停在这一阶段）。
    if (this.flush && t?.purpose === "memory_flush") this.flush.ended = { status: e.status, errorKind: e.errorKind ?? null };
    this.turnsEnded++;
    for (const w of this.turnWaiters.splice(0)) w();
    if (this.compactWaiter && failed) {
      const w = this.compactWaiter;
      this.compactWaiter = null;
      w({ ok: false, error: message ?? "压缩那一轮失败了", preTokens: null });
    } else if (this.compactWaiter && t?.purpose === "compaction_summary") {
      // 压缩那一轮正常结束了，还没看到 compaction 事件：再等一会儿（驱动可能后推），等不到算失败。
      const w = this.compactWaiter;
      this.deps.timers.setTimeout(() => {
        if (this.compactWaiter !== w) return;
        this.compactWaiter = null;
        w({ ok: false, error: "压缩那一轮结束了，没有看到压缩完成", preTokens: null });
      }, COMPACTION_EVENT_GRACE_MS);
    }
    if (e.errorKind === "budget") {
      const cap = this.capHit();
      await this.pauseFor(cap?.reason ?? "daily_cost", cap);
    }
    if (this.runaway) {
      await this.submitRunawayPause();
      return;
    }
    if (this.lockFailed) return;
    // 这一轮用不上的批（插话没被采用）：投递还在 pending，下面重新发。给下一轮的（插话被拒后改开的新一轮）、deliver 还没返回的
    // 不动（场景 109c、111b：以前一起清掉，排着的 pump 把同一批又发了一遍）。
    for (const [handle, b] of this.inFlightBatches) {
      if (b.forTurn > ended) continue;
      this.inFlightBatches.delete(handle);
      for (const id of b.deliveryIds) this.inFlight.delete(id);
    }
    if (this.inFlightBatches.size === 0 && !this.delivering) this.takenBoard = null;
    const purpose = t?.purpose ?? "batch";
    if (purpose === "batch") {
      if (kind === "context_overflow") {
        // 一轮因为上下文超长失败，对方自己的压缩也没救回来：走第二层兜底（2.12）。
        this.handoverReason = "上下文超长";
        const session = this.currentSession();
        if (session) await this.requestCompaction(session, "emergency", true);
        return;
      }
      if (!failed) await this.afterTurnChecks();
    }
    this.holdUntilTurnEnd = false;
    const dot = this.dot();
    if (dot && !dot.compacting && !BLOCKED.includes(dot.status)) void this.serial(() => this.pump());
    this.armIdle();
  }

  /** 一轮结束后（2.12、2.15）：花费上限到了就暂停；真实读数 ≥ 触发点就压缩（硬线以上紧急压缩）。 */
  private async afterTurnChecks(): Promise<void> {
    const cap = this.capHit();
    if (cap) {
      await this.pauseFor(cap.reason, cap);
      return;
    }
    const session = this.currentSession();
    const dot = this.dot();
    if (!session || !dot || dot.compacting || this.exactReading === null) return;
    const due = this.compactionDue(session, dot, this.exactReading);
    if (due) await this.requestCompaction(session, due, false);
  }

  /**
   * 真实读数到了要不要压缩、怎么压（2.12）：到触发点压缩，到硬线紧急压缩（跳过存记忆）。触发点按会话现在的上限算（usageLimits：
   * 窗口覆盖看 Dot 现在的，会话记的阈值 core 改覆盖时已经换成新覆盖换算的，下一轮就按它跑；审查 F2）。开着的进程还是按旧覆盖开的
   * （windowStale，下一轮开始前才重开）时，存记忆那一轮还在这个进程上跑，它的阈值还是旧的：硬线按它实际的阈值算，覆盖调小到读数
   * 以下时照常先存记忆（审查 W3）。
   */
  private compactionDue(session: DotSession, dot: Dot, reading: number): "threshold" | "emergency" | null {
    const settings = this.deps.store.settings();
    const lim = usageLimits(settings, session, dot.brain);
    if (reading < lim.trigger) return null;
    const live = this.live;
    const flushLim =
      live && live.sessionId === session.id && this.windowStale(live, dot) ? usageLimits(settings, { ...session, autoCompactLimit: live.result.autoCompactLimit }, dot.brain) : lim;
    return flushLim.hard !== null && reading >= flushLim.hard ? "emergency" : "threshold";
  }

  private async onExited(live: Live, reason: string | null): Promise<void> {
    this.log("warn", `${brainLabel(live.kind)} 大脑进程退出：${reason ?? "原因不明"}`);
    this.live = null;
    this.gen++;
    live.unsubscribe();
    this.deps.mcp.revoke(this.dotId);
    if (this.sample.length > 0 || this.preview) await this.flushSample(live, null, true);
    const turn = this.turn;
    if (turn) await this.endTurn("aborted", `大脑进程退出：${reason ?? "原因不明"}`, undefined);
    this.afterTurnGone(turn);
    const session = this.currentSession();
    if (!session) return;
    // 会话中途发现工具没锁住（B 块约定）：直接进 error，不重起，错误信息用 reason 里给你看的那段。
    const lock = toolLockFailure(reason);
    this.lockFailed = false;
    if (lock) {
      if (this.dot()?.status !== "error") await this.failDot(session, lock.message, "other");
      return;
    }
    // 意外退出（2.14）：退避重起、恢复，最多 maxAttempts 次。没活就等下次用时再起。
    // 留下了补说明的：重起后没有投递也单独开一轮送过去（resumeMissed）。
    const missedLeft = this.missed?.sessionId === session.id;
    if (missedLeft) this.resumeMissed = session.id;
    // Claude 被打断的那一轮输入已经确认送达（4.10）：重起恢复后送"上一轮被重启打断"，让它接着处理（没有别的活也要重起）。
    if (this.interruptedTurnLeft(session)) this.interruptedNotice = session.id;
    const noticeLeft = this.interruptedNotice === session.id;
    const hasWork = selectBatch(this.undelivered(), new Set()) !== null || missedLeft || noticeLeft || session.reseedPending !== null;
    if (hasWork) this.scheduleRetry(session, `大脑进程意外退出：${reason ?? "原因不明"}`);
  }

  // ================= 轮次、消息 =================

  private async endTurn(kind: TurnErrorKind, message: string | null, reportedCost: number | null | undefined): Promise<void> {
    const t = this.turn;
    this.turn = null;
    if (!t) return;
    await t.started;
    const session = this.deps.store.get("dotSessions", t.sessionId);
    const live = this.live;
    const brain = session && session.brain.kind !== "api" ? session.brain : undefined;
    const costSource = t.costSource;
    const proxy = this.deps.proxy;
    let costUsd: number | null = null;
    // 花费（2.15，B 块约定第 5 条）：agent_reported 用 turn.ended 的 costUsd；proxy_estimate 用代理读到的（结束时减开始时）；
    // token_estimate 按目录单价；别的不记。
    if (costSource === "agent_reported" && typeof reportedCost === "number") costUsd = reportedCost;
    else if (costSource === "proxy_estimate" && proxy) {
      const now = proxy.sessionCostUsd(this.dotId, t.sessionId);
      costUsd = now === null ? null : Math.max(0, now - (t.proxyCostAtStart ?? 0));
    } else if (costSource === "token_estimate" && brain) costUsd = this.deps.estimateCostUsd?.(brain, t) ?? null;
    await this.submit(ids.dotTurnEnd(t.id), "runtime", turnRecord({
        dotId: this.dotId,
        sessionId: t.sessionId,
        dotTurnId: t.id,
        phase: "end",
        inputTokens: t.input,
        outputTokens: t.output,
        cacheReadTokens: t.cacheRead,
        cacheWriteTokens: t.cacheWrite,
        costUsd,
        toolCalls: t.toolCalls,
        modelRequests: t.modelRequests,
        contextTokens: t.contextTokens,
        contextWindow: live?.result.contextWindow ?? session?.contextWindow ?? null,
        errorKind: kind,
        errorMessage: message,
        purpose: t.purpose,
        costSource,
      }));
    // 代理读到的花费已经记进这一轮（C 块的 spend.ts 在 dot.turn.updated 之后也会调，重复调没关系）。
    if (costSource === "proxy_estimate") this.deps.proxy?.markRecorded(this.dotId, t.sessionId);
    if (this.memoryIds.length > 0) {
      const memoryIds = this.memoryIds.splice(0);
      const out = await this.submit(ids.memoryUsage(t.id), "runtime", { type: "memory.usage", payload: { dotId: this.dotId, memoryIds, at: this.deps.clock.now() } });
      if (out.status === "rejected") this.log("warn", `记录记忆使用次数被拒绝：${out.message}`);
    }
  }

  private noteMemoryUsed(memoryId: string): void {
    if (this.memoryIds.includes(memoryId) || this.memoryIds.length >= MEMORY_USAGE_MAX_PER_TURN) return;
    this.memoryIds.push(memoryId);
  }

  /** 追加一条消息（dot.message.append），序号由运行时排；返回序号，被拒绝返回 null。 */
  private async appendMessage(
    sessionId: string,
    role: string,
    message: unknown,
    opts: { deliveryIds?: string[]; board?: BoardSnapshot | null; reseedFor?: string | null; excluded?: boolean; replyStyleVersion?: number } = {},
  ): Promise<number | null> {
    this.syncOrdinal(sessionId);
    const ordinal = this.nextOrdinal++;
    const out = await this.submit(ids.dotMessageAppend(sessionId, ordinal), "runtime", {
      type: "dot.message.append",
      payload: {
        dotId: this.dotId,
        sessionId,
        ordinal,
        role,
        message,
        deliveryIds: opts.deliveryIds ?? [],
        excluded: opts.excluded ?? false,
        ...(opts.board ? { board: opts.board } : {}),
        ...(opts.reseedFor ? { reseedFor: opts.reseedFor } : {}),
        ...(opts.replyStyleVersion ? { replyStyleVersion: opts.replyStyleVersion } : {}),
      },
    });
    if (out.status === "rejected") {
      this.log("error", `消息 ${ordinal} 落库被拒绝：${out.message}`);
      // 序号以库为准：下次重新读。
      this.ordinalSession = null;
      return null;
    }
    return ordinal;
  }

  // ================= 用量（m5-spec 2.11） =================

  /** 读数未知时记 OpenDots 自己的估算（估计的取 max(对方的, 自己的)），带上对方报的窗口和阈值。 */
  private async submitEstimate(
    session: DotSession,
    reported: number | null,
    limits: { contextWindow: number | null; autoCompactLimit: number | null } | null = null,
  ): Promise<void> {
    if (session.brain.kind === "api") return;
    // 固定开销（2.11）：落了库的（本会话第一条真实读数减去当时的估算）；还没有时用默认值。
    const overhead = session.baseOverheadTokens ?? defaultBaseOverhead(session.brain.kind, session.tools);
    const own = estimateSessionTokens({ baseOverhead: overhead, systemPrompt: session.systemPrompt, rows: this.sessionRows(session.id) });
    const tokens = Math.max(own, reported ?? 0);
    await this.submitUsage(session, tokens, "estimate", limits?.contextWindow ?? null, limits?.autoCompactLimit ?? null);
  }

  private async submitUsage(session: DotSession, tokens: number, quality: "exact" | "estimate", window: number | null, autoCompactLimit: number | null): Promise<void> {
    const id = `cmd:dotusage:${session.id}:${this.deps.ids.newId("dotTurn")}`;
    const out = await this.submit(id, "runtime", {
      type: "dot.session.usage",
      payload: {
        dotId: this.dotId,
        sessionId: session.id,
        contextTokens: Math.max(0, Math.round(tokens)),
        quality,
        window: window !== null && window > 0 ? window : null,
        autoCompactLimit: autoCompactLimit !== null && autoCompactLimit > 0 ? autoCompactLimit : null,
      },
    });
    if (out.status === "rejected") this.log("warn", `记录读数被拒绝：${out.message}`);
  }

  // ================= 失控保护、暂停、出错（m5-spec 2.14、2.15） =================

  private capHit(): CapHit | null {
    // 不计量的（订阅登录、来源 unmetered）不受日、月上限和平台总上限影响（m5-spec 2.15 的表、6.5），和 core、代理的检查一样先看 dotMetered。
    const dot = this.dot();
    if (!dot || !dotMetered(this.deps.store, dot)) return null;
    // 经代理的大脑：这一轮已经花了、还没记进 Dot 轮次的钱一起算（m5-spec 6.3 的 extraUsd）。
    const sessionId = dot.currentSessionId;
    const extraUsd = sessionId && this.deps.proxy ? this.deps.proxy.unrecordedCost(this.dotId, sessionId) : 0;
    return capStatus(this.deps.store, this.dotId, this.deps.clock.nowMs(), extraUsd > 0 ? { extraUsd } : {});
  }

  private triggerRunaway(reason: Exclude<DotPauseReason, "user">): void {
    if (this.runaway) return;
    this.runaway = reason;
    this.halted = true;
    void this.interruptTurn();
    // 这一轮已经结束了（不该出现）：直接暂停。
    if (!this.turnActive) void this.submitRunawayPause();
  }

  private async submitRunawayPause(): Promise<void> {
    const reason = this.runaway;
    this.runaway = null;
    if (!reason) return;
    await this.pauseFor(reason, null);
  }

  private async pauseFor(reason: Exclude<DotPauseReason, "user">, cap: CapHit | null, resumesAt: string | null = null): Promise<void> {
    // 暂停：先作废这个会话经代理的令牌，正在路上的模型请求到不了上游（C 块的 revokeOwner）。
    const sessionId = this.dot()?.currentSessionId ?? null;
    if (sessionId) this.deps.proxy?.revokeSession(this.dotId, sessionId);
    const turnId = this.turn?.id ?? this.deps.ids.newId("dotTurn");
    const out = await this.submit(ids.dotPause(turnId), "runtime", {
      type: "dot.pause",
      payload: {
        dotId: this.dotId,
        reason,
        dotTurnId: this.turn?.id ?? null,
        ...(cap && cap.period !== null ? { period: cap.period } : {}),
        ...(reason === "account_limit" ? { resumesAt } : {}),
      },
    });
    if (out.status === "rejected") this.log("error", `自动暂停被拒绝：${out.message}`);
  }

  private async interruptTurn(): Promise<void> {
    const live = this.live;
    if (live && (this.turnActive || this.awaitingTurn)) await live.session.interrupt().catch((err) => this.log("warn", `打断出错：${errText(err)}`));
  }

  /** 有活却干不了（大脑不可用、配置被拒、自检不过、退避用完）：记一轮错误，Dot 进 error，通知你（和 pi 的 failBuild 一样）。 */
  private async failDot(session: DotSession, message: string, kind: "other" | "retry_exhausted"): Promise<void> {
    this.lastError = message;
    this.log("error", message);
    const turnId = this.deps.ids.newId("dotTurn");
    const start = await this.submit(ids.dotTurnStart(turnId), "runtime", turnRecord({ dotId: this.dotId, sessionId: session.id, dotTurnId: turnId, phase: "start" }));
    if (start.status === "rejected") return;
    await this.submit(ids.dotTurnEnd(turnId), "runtime", turnRecord({ dotId: this.dotId, sessionId: session.id, dotTurnId: turnId, phase: "end", errorKind: kind, errorMessage: message }));
  }

  private resetBatch(): void {
    this.batch = { toolCalls: 0, modelRequests: 0 };
  }

  // ================= 压缩（m5-spec 2.12） =================

  /** 运行时自己发起压缩（阈值、紧急、恢复失败的接替）。命令编号按会话和下一条消息的序号。返回 false 表示被拒绝了。 */
  private async requestCompaction(session: DotSession, trigger: "threshold" | "emergency" | "manual", resume: boolean): Promise<boolean> {
    this.syncOrdinal(session.id);
    const lim = usageLimits(this.deps.store.settings(), session, this.dot()?.brain ?? null);
    const out = await this.submit(ids.dotCompactRequest(session.id, this.nextOrdinal), "runtime", {
      type: "dot.compact",
      payload: { dotId: this.dotId, trigger, resume, tokensEstimate: this.exactReading ?? session.usage?.tokens ?? null, contextWindow: lim.limit },
    });
    if (out.status === "rejected") this.log("warn", `发起压缩被拒绝：${out.message}`);
    return out.status !== "rejected";
  }

  private stopStepForPause(): void {
    void this.interruptTurn();
    for (const w of this.pauseWaiters.splice(0)) w();
    // 先叫醒等着的那一步（停在 summarizing），再取消摘要、结束它的进程（2.13）。
    this.summaryAbort?.abort();
  }

  /** 压缩的一步等对方时：Dot 暂停了就返回 "paused"（reconcile 叫醒）。 */
  private whenPaused(): Promise<"paused"> {
    if (this.dot()?.status === "paused") return Promise.resolve("paused");
    return new Promise((resolve) => this.pauseWaiters.push(() => resolve("paused")));
  }

  private whenTurnIdle(): Promise<void> {
    if (!this.turnActive && !this.awaitingTurn) return Promise.resolve();
    return new Promise((resolve) => this.turnWaiters.push(resolve));
  }

  /** 做压缩的一步。返回 true 表示还有下一步。 */
  private async compactStep(compactionId: string, signal: AbortSignal | undefined): Promise<boolean> {
    const store = this.deps.store;
    const c = store.get("dotCompactions", compactionId);
    if (!c || COMPACTION_TERMINAL.includes(c.status)) return false;
    const dot = this.dot();
    const session = store.get("dotSessions", c.sessionId);
    if (!dot || !session) return false;
    if (dot.currentSessionId !== c.sessionId) {
      await this.failCompaction(c, "会话已经换过了");
      return false;
    }
    // 每个阶段开始之前先查花费上限（2.12）：到了就暂停，压缩停在这一阶段，不算失败；恢复后从这里接着做。
    const cap = this.capHit();
    if (cap) {
      if (dot.status !== "paused") await this.pauseFor(cap.reason, cap);
      return false;
    }
    if (dot.status === "paused") {
      // 暂停了（你暂停的、额度用完、到了花费上限）：外部大脑的进程要结束（2.13、2.14），压缩停在这一阶段，不算失败；
      // 恢复时 core 再排一个 dot.compact 动作（resumeStalledCompaction），从这里接着做（2.12）。
      return false;
    }
    this.stepping = true;
    try {
      switch (c.status) {
        case "saving_memory":
          return await this.stepFlush(c, dot, session, signal);
        case "summarizing":
          return await this.stepSummarize(c, dot, session, signal);
        case "swapping":
          return await this.stepSwap(c, dot, session);
        default:
          return false;
      }
    } catch (err) {
      if (this.stopped || signal?.aborted) throw err;
      await this.failCompaction(c, `压缩出错：${errText(err)}`);
      return false;
    } finally {
      this.stepping = false;
      this.pauseWaiters = [];
    }
  }

  /** 第 1 步存记忆（2.12）：开一轮，输入 COMPACTION_FLUSH_TEXT；这期间 MCP 只放行记忆工具。旧会话用不了就跳过。 */
  private async stepFlush(c: DotCompaction, dot: Dot, session: DotSession, signal: AbortSignal | undefined): Promise<boolean> {
    const skip = async (): Promise<boolean> => {
      await this.updateCompaction(c, { status: "summarizing", memoryFlush: "skipped" });
      return true;
    };
    if (this.handoverReason !== null || session.brain.kind === "api") return skip();
    // 旧大脑起不来：跳过存记忆（m5-spec 2.12：旧大脑用不了时跳过）。
    const live = await this.ensureOpen(dot, session);
    if (!live) return skip();
    const run: FlushRun = { compactionId: c.id, toolCalls: 0, modelRequests: 0, cut: false, fromOrdinal: null, ended: null };
    this.flush = run;
    this.nextPurpose = "memory_flush";
    const endedBefore = this.turnsEnded;
    const entry: InFlightBatch = { text: renderFlushBatch(session.nonce, this.deps.clock.nowMs()), deliveryIds: [], board: null, reseedFor: null, flushOf: c.id, missedIds: [], seed: false, forTurn: 0 };
    const sent = await this.deliverText(live, entry, "turn");
    if (!sent) {
      if (this.flush === run) this.flush = null;
      this.nextPurpose = "batch";
      return skip();
    }
    await untilAborted(Promise.race([this.whenTurnEndedSince(endedBefore), this.whenPaused()]), signal);
    if (this.flush === run) this.flush = null;
    // 暂停了（你暂停的、额度用完），或者这一轮被代理按花费上限挡住（errorKind budget）：不算压缩失败，压缩停在存记忆，
    // 恢复后重开一轮（2.12；记忆有版本，重复写可以接受）。
    if (run.ended?.errorKind === "budget" || this.dot()?.status === "paused") {
      this.nextPurpose = "batch";
      return false;
    }
    // 正常结束记 done；截停、失败、进程退出了（run.ended 还是 null）记 cut_short，接着做下一步。
    const memoryFlush = run.ended?.status === "completed" && !run.cut ? "done" : "cut_short";
    await this.updateCompaction(c, { status: "summarizing", memoryFlush, flushFromOrdinal: run.fromOrdinal });
    return true;
  }

  /** 等到 n 之后又有一轮结束（或者大脑会话关了、平台停了）。 */
  private async whenTurnEndedSince(n: number): Promise<void> {
    while (this.turnsEnded <= n && !this.stopped) {
      const live = this.live;
      if (!live) return;
      await new Promise<void>((resolve) => this.turnWaiters.push(resolve));
    }
  }

  /** 第 2 步（2.12）：主动压缩（native）让对方压缩；接替（handover）生成摘要。 */
  private async stepSummarize(c: DotCompaction, dot: Dot, session: DotSession, signal: AbortSignal | undefined): Promise<boolean> {
    const settings = this.deps.store.settings();
    const handover =
      this.handoverReason !== null ||
      session.brain.kind === "api" ||
      brainDiffers(session.brain, dot.brain) ||
      c.method === "handover" ||
      session.compactFailures >= settings.compaction.autoFailuresMax;
    if (!handover) {
      const live = await this.ensureOpen(dot, session);
      if (!live) {
        // 旧大脑起不来（恢复失败、进程起不来）：这次改走第二层兜底。
        this.handoverReason ??= "大脑进程起不来";
        return true;
      }
      const seed = buildExternalSeed(this.deps.store, dot, { nonce: session.nonce, nowMs: this.deps.clock.nowMs(), skillSnapshot: session.skillSnapshot, skillReadRefs: skillReadReferences(session.skillSnapshot, this.sessionRows(session.id)) });
      const reseed = renderPlatformBatch(session.nonce, this.deps.clock.nowMs(), [...reseedItems(session.nonce, seed.items), replyStyleUpdateItem(session.nonce, DEFAULT_DOT_BEHAVIOR)]);
      const tokensBefore = this.exactReading ?? session.lastContextTokens ?? c.tokensBefore;
      this.nextPurpose = "compaction_summary";
      const done = new Promise<{ ok: boolean; error: string | null; preTokens: number | null }>((resolve) => {
        this.compactWaiter = resolve;
      });
      const timeoutMs = settings.dotBrain.compactTimeoutSec * 1000;
      let timer: unknown = null;
      const timeout = new Promise<{ ok: boolean; error: string | null; preTokens: number | null }>((resolve) => {
        timer = this.deps.timers.setTimeout(() => resolve({ ok: false, error: `压缩超时（${settings.dotBrain.compactTimeoutSec} 秒）`, preTokens: null }), timeoutMs);
      });
      try {
        await live.session.compact(COMPACT_INSTRUCTIONS, reseed);
      } catch (err) {
        this.compactWaiter = null;
        if (timer !== null) this.deps.timers.clearTimeout(timer);
        await this.failCompaction(c, `压缩请求出错：${errText(err)}`);
        return false;
      }
      const paused = this.whenPaused().then(() => ({ ok: false, error: "Dot 暂停了", preTokens: null, paused: true }));
      const r = await untilAborted(Promise.race([done, timeout, paused]), signal).finally(() => {
        if (timer !== null) this.deps.timers.clearTimeout(timer);
        this.compactWaiter = null;
        this.nextPurpose = "batch";
      });
      // 暂停了（reconcile 已经打断）：压缩停在 summarizing，不算失败；恢复后重发压缩（2.12、2.14）。
      if ("paused" in r) return false;
      if (!r.ok) {
        if (this.turnActive) await this.interruptTurn();
        // 这一轮被代理按花费上限挡住（errorKind budget）：已经暂停，不算失败（2.12）。
        if (this.dot()?.status === "paused") return false;
        await this.failCompaction(c, r.error ?? "压缩没有成功");
        return false;
      }
      // 对方压缩完：到 swapping，method native，决策函数收尾（reseedPending 记下这次压缩）。
      // 补发：Codex 随下一次输入；Claude 的驱动已经把 reseed 交给钩子，这里记下这条补发，清掉 reseedPending。
      await this.updateCompaction(c, { status: "swapping", method: "native", tokensBefore: r.preTokens ?? tokensBefore });
      if (live.session.capabilities.reseedVia === "hook") {
        await this.appendMessage(live.sessionId, "user", { role: "user", content: [{ type: "text", text: reseed }], timestamp: this.deps.clock.nowMs() }, { board: seed.board, reseedFor: c.id });
      }
      return false;
    }
    // 接替（第二层兜底）：用 OpenDots 记下的对话生成摘要。到了花费上限、暂停了：停在 summarizing，恢复后重新生成（2.12）。
    const summary = await this.handoverSummary(c, dot, session, signal);
    if (summary === STEP_STOPPED) return false;
    await this.updateCompaction(c, {
      status: "swapping",
      method: "handover",
      ...(summary.text !== null ? { summary: summary.text } : {}),
      ...(summary.turnId !== null ? { turnIds: [summary.turnId] } : {}),
    });
    return true;
  }

  /** 生成摘要失败以后：是不是因为到了花费上限（摘要请求经代理被挡住）或者 Dot 暂停了。到了上限还没暂停的，这里暂停。 */
  private async stoppedByCap(): Promise<boolean> {
    if (this.dot()?.status === "paused") return true;
    const cap = this.capHit();
    if (!cap) return false;
    await this.pauseFor(cap.reason, cap);
    return true;
  }

  private async summaryTurnStart(sessionId: string, costSource: CostSource | null): Promise<SummaryTurn | null> {
    const id = this.deps.ids.newId("dotTurn");
    const out = await this.submit(ids.dotTurnStart(id), "runtime", turnRecord({ dotId: this.dotId, sessionId, dotTurnId: id, phase: "start", purpose: "compaction_summary", costSource }));
    if (out.status === "rejected") {
      this.log("warn", `记录摘要那一轮被拒绝：${out.message}`);
      return null;
    }
    const proxyCostAtStart = costSource === "proxy_estimate" ? (this.deps.proxy?.sessionCostUsd(this.dotId, sessionId) ?? 0) : null;
    return { id, sessionId, costSource, proxyCostAtStart };
  }

  /** 摘要那一轮结束：一次模型请求；花费只有经代理的能记（结束时减开始时），别的来源驱动报不出这一次的用量。 */
  private async summaryTurnEnd(t: SummaryTurn | null, errorKind: TurnErrorKind, message: string | null): Promise<void> {
    if (!t) return;
    const proxy = this.deps.proxy;
    let costUsd: number | null = null;
    if (t.costSource === "proxy_estimate" && proxy) {
      const now = proxy.sessionCostUsd(this.dotId, t.sessionId);
      costUsd = now === null ? null : Math.max(0, now - (t.proxyCostAtStart ?? 0));
    }
    const session = this.deps.store.get("dotSessions", t.sessionId);
    await this.submit(
      ids.dotTurnEnd(t.id),
      "runtime",
      turnRecord({
        dotId: this.dotId,
        sessionId: t.sessionId,
        dotTurnId: t.id,
        phase: "end",
        costUsd,
        modelRequests: 1,
        contextWindow: session?.contextWindow ?? null,
        errorKind,
        errorMessage: message,
        purpose: "compaction_summary",
        costSource: t.costSource,
      }),
    );
    if (t.costSource === "proxy_estimate") proxy?.markRecorded(this.dotId, t.sessionId);
  }

  /**
   * 接替的摘要（2.12 第二层兜底第 2 步）：serializeConversation（上次压缩以来的消息，放不下只取尾部）+ SUMMARIZATION_SYSTEM_PROMPT +
   * buildSummaryPrompt。旧大脑还能用就用它（外部大脑用驱动的 summarize，API 大脑用 pi 的序列化办法）；失败时 text 为 null（改用平台说明）。
   * 到了花费上限、暂停了返回 STEP_STOPPED（停在 summarizing）。turnId 是记下的摘要那一轮。
   */
  private async handoverSummary(
    c: DotCompaction,
    dot: Dot,
    session: DotSession,
    signal: AbortSignal | undefined,
  ): Promise<{ text: string | null; turnId: string | null } | typeof STEP_STOPPED> {
    const settings = this.deps.store.settings();
    const timeoutMs = settings.dotBrain.summaryTimeoutSec * 1000;
    const none = { text: null, turnId: null };
    if (session.brain.kind === "api") {
      if (!this.deps.apiSummary) return none;
      const ac = new AbortController();
      const timer = this.deps.timers.setTimeout(() => ac.abort(), timeoutMs);
      try {
        return { text: await untilAborted(this.deps.apiSummary(dot, session, ac.signal), signal), turnId: null };
      } catch (err) {
        if (signal?.aborted) throw err;
        if (await this.stoppedByCap()) return STEP_STOPPED;
        this.log("warn", `接替的摘要没有生成：${errText(err)}`);
        return none;
      } finally {
        this.deps.timers.clearTimeout(timer);
      }
    }
    // 谁来生成摘要（2.12 第 2 步）：旧会话开得了就用它；恢复失败（会话记录、线程不在）时旧会话开不了，驱动能不开会话做一次性摘要的
    // 照样生成，同一个条目、同一份额度：Claude 起短命的 runner 跑 oneshot.run（oneshot_runner，4.10，场景 126），Codex 起短命的
    // app-server 开临时线程（temp_thread，3.9，场景 114d，A 块收尾）；驱动没有这个办法的不要摘要。
    let summarize: (input: DotBrainSummarizeInput) => Promise<string>;
    let costSource: CostSource | null;
    if (this.handoverReason?.startsWith("恢复失败")) {
      const old = session.brain;
      const driver = this.deps.driver(old.kind);
      if (!driver?.summarize) return none;
      const dirs = await this.deps.dirs(this.dotId, old.kind).catch(() => null);
      if (!dirs) return none;
      const input = {
        dotId: this.dotId,
        sessionId: session.id,
        model: old.model,
        effort: old.effort,
        dirs,
        ...(readOnlyAck(dot, old.kind) ? { readOnlyFallback: true } : {}),
      };
      summarize = (s) => driver.summarize!(input, s);
      // 花费来源照这个会话上最近一轮（同一个条目、同一种认证）。
      costSource = this.deps.store.find("dotTurns", { sessionId: session.id }, { orderBy: "startedAt", desc: true, limit: 1 })[0]?.costSource ?? null;
    } else {
      const live = await this.ensureOpen(dot, session).catch(() => null);
      if (!live) return none;
      summarize = (s) => live.session.summarize(s);
      costSource = live.result.costSource ?? null;
    }
    const rows = this.sessionRows(session.id);
    const lim = usageLimits(settings, session, dot.brain);
    const budget = Math.max(4000, Math.floor((lim.limit ?? 128_000) * 0.5) - settings.compaction.reserveTokens);
    const all = messagesForSummary(rows, { seedCount: session.seedCount, nonce: session.nonce, beforeOrdinal: c.flushFromOrdinal });
    const picked: typeof all = [];
    let used = 0;
    for (let i = all.length - 1; i >= 0; i--) {
      const n = estimateMessageTokens(all[i]);
      if (used + n > budget && picked.length > 0) break;
      used += n;
      picked.unshift(all[i]!);
    }
    const conversation = serializeConversation(picked, { startsMidTurn: picked.length > 0 && picked[0]!.role !== "user" });
    const prompt = buildSerializedPromptText(conversation, previousSummaryOf(rows, session.seedCount, session.nonce));
    const brain = session.brain;
    // 摘要那一次记一条轮次（purpose compaction_summary），记在旧会话上，算进这次压缩（2.12 第二层兜底第 2 步）。
    const turn = await this.summaryTurnStart(session.id, costSource);
    let timer: unknown = null;
    // 这次摘要的取消（2.13）：停在 summarizing、超时、出错、平台停了都取消，驱动结束摘要的进程（一次性摘要的短命 runner）。
    const ac = new AbortController();
    this.summaryAbort = ac;
    try {
      const r = await untilAborted(
        Promise.race([
          summarize({ systemPrompt: serializedSystemPrompt(session.nonce), prompt, model: brain.model, effort: brain.effort, signal: ac.signal }),
          new Promise<string>((_, reject) => {
            timer = this.deps.timers.setTimeout(() => reject(new Error(`摘要超时（${settings.dotBrain.summaryTimeoutSec} 秒）`)), timeoutMs);
          }),
          // 暂停了（reconcile 叫醒）：不等摘要，停在 summarizing；随后的对齐结束进程（2.13、2.14）。
          this.whenPaused().then((): typeof STEP_STOPPED => STEP_STOPPED),
        ]),
        signal,
      );
      if (r === STEP_STOPPED) {
        await this.summaryTurnEnd(turn, "aborted", "Dot 暂停了，摘要没有做完");
        return STEP_STOPPED;
      }
      await this.summaryTurnEnd(turn, null, null);
      const redacted = cleanText(this.deps.tools.redactText ?? ((t: string) => t), r).trim();
      if (!redacted) return { text: null, turnId: turn?.id ?? null };
      if (redacted.length > settings.compaction.summaryMaxChars) return { text: null, turnId: turn?.id ?? null };
      return { text: redacted, turnId: turn?.id ?? null };
    } catch (err) {
      if (signal?.aborted) {
        await this.summaryTurnEnd(turn, "aborted", errText(err));
        throw err;
      }
      // 平台停了（取消了摘要）：不再提交，执行器重启后重跑这一步（core 的启动对齐收尾这一轮）。
      if (this.stopped) throw err;
      // 到了花费上限（摘要请求经代理被挡住）、暂停了：这一次不算失败，也不用平台说明顶替摘要，停在 summarizing（2.12）。
      if (await this.stoppedByCap()) {
        await this.summaryTurnEnd(turn, "aborted", `到了花费上限，摘要没有做完：${errText(err)}`);
        return STEP_STOPPED;
      }
      await this.summaryTurnEnd(turn, "other", errText(err));
      this.log("warn", `接替的摘要没有生成，改用平台的说明：${errText(err)}`);
      return { text: null, turnId: turn?.id ?? null };
    } finally {
      if (timer !== null) this.deps.timers.clearTimeout(timer);
      if (this.summaryAbort === ac) this.summaryAbort = null;
      ac.abort();
    }
  }

  /**
   * 第 3 步换会话（接替，2.12）：新的会话用 Dot 现在的大脑，开头内容 = 摘要（或平台说明）+ 用户原话 + 用户档案 + 记忆索引 + 完整状态板，
   * 作为第 0 条（种子），之后跟 pending 的投递作为第一轮输入。旧会话的进程关掉、凭据吊销；旧线程不删。
   */
  private async stepSwap(c: DotCompaction, dot: Dot, session: DotSession): Promise<boolean> {
    // 换成了 API 大脑（m5-spec 2.1、2.12）：存记忆、摘要已经用旧大脑做完，新会话的内容按 pi 的办法生成，
    // 这一步由 pi 的 DotRuntime 做（manager.compact 接着交给它）。压缩停在 swapping。
    if (dot.brain.kind === "api") return false;
    const nowMs = this.deps.clock.nowMs();
    const store = this.deps.store;
    const settings = store.settings();
    const nonce = session.nonce;
    const rows = this.sessionRows(session.id);
    const users = selectUserMessages(
      collectUserMessages({ messages: rows, seedCount: session.seedCount, nonce, deliveries: store.find("deliveries", { dotId: this.dotId, source: "user" }).filter(delivery => !delivery.managed) }),
      new Set(),
      settings.compaction.userMessagesMaxChars,
    );
    const skillReadRefs = skillReadReferences(session.skillSnapshot, rows);
    const seed = buildExternalSeed(store, dot, { nonce, nowMs, skillSnapshot: session.skillSnapshot, skillReadRefs });
    const items = [renderItem(nonce, "platform", "compaction", {}, HANDOVER_SEED_INTRO)];
    if (c.summary) items.push(renderItem(nonce, "dot", "compaction_summary", { from_dot: this.dotId, compaction: c.id }, c.summary));
    else items.push(renderItem(nonce, "platform", "compaction", {}, NO_SUMMARY_TEXT));
    for (const u of users) items.push(renderItem(nonce, "user", "earlier_user_message", { delivery: u.deliveryId ?? "", at: u.at }, u.text));
    items.push(...seed.items.slice(1));
    const text = renderPlatformBatch(nonce, nowMs, items);
    const content = buildExternalSessionContent(store, dot, { nonce, nowMs, kind: dot.brain.kind, skillSnapshot: session.skillSnapshot, skillReadRefs });
    const overhead = defaultBaseOverhead(dot.brain.kind, content.tools);
    const contextTokens = overhead + estimateTextTokens(content.systemPrompt) + estimateTextTokens(text);
    await this.closeLive(true);
    const out = await this.submit(ids.dotCompactionSwap(c.id), "runtime", {
      type: "dot.session.compacted",
      payload: {
        compactionId: c.id,
        newSession: {
          systemPrompt: content.systemPrompt,
          tools: content.tools,
          board: seed.board,
          toolsetVersion: content.toolsetVersion,
          profileRev: seed.profileRev,
          skillSnapshot: content.skillSnapshot,
          replyStyleVersion: content.replyStyleVersion,
          contextTokens,
        },
        messages: [{ role: "user", message: withSkillReadReferences({ role: "user", content: [{ type: "text", text }], timestamp: nowMs }, skillReadRefs), board: null }],
        seedCount: 1,
        cutOrdinal: null,
      },
    });
    if (out.status === "rejected") {
      await this.failCompaction(c, `换会话被拒绝：${out.message}`);
      return false;
    }
    this.endProxySession(session.id);
    this.handoverReason = null;
    this.ordinalSession = null;
    this.memo.clear();
    return false;
  }

  private async updateCompaction(c: DotCompaction, patch: Omit<Extract<CommandBody, { type: "dot.compaction.update" }>["payload"], "compactionId">): Promise<void> {
    const out = await this.submit(ids.dotCompactionPhase(c.id, patch.status), "runtime", {
      type: "dot.compaction.update",
      payload: { compactionId: c.id, ...patch },
    });
    if (out.status === "rejected") throw new Error(`压缩阶段落库被拒绝：${out.message}`);
  }

  private async failCompaction(c: DotCompaction, error: string): Promise<void> {
    this.log("warn", `压缩 ${c.id} 失败：${error}`);
    this.flush = null;
    const out = await this.submit(ids.dotCompactionFail(c.id), "runtime", {
      type: "dot.compaction.fail",
      payload: { compactionId: c.id, error, toContextFull: false },
    });
    if (out.status === "rejected") this.log("warn", `记录压缩失败被拒绝：${out.message}`);
  }

  // ================= 空闲停进程（m5-spec 2.13） =================

  private armIdle(): void {
    this.disarmIdle();
    if (!this.live || this.turnActive || this.stopped) return;
    const min = this.deps.store.settings().dotBrain.idleStopMin;
    if (min <= 0) return;
    this.idleTimer = this.deps.timers.setTimeout(() => {
      this.idleTimer = null;
      void this.serial(async () => {
        if (this.turnActive || this.awaitingTurn || this.inFlightBatches.size > 0 || this.toolsRunning > 0) return;
        await this.closeLive(false);
      });
    }, min * 60_000);
  }

  private disarmIdle(): void {
    if (this.idleTimer !== null) this.deps.timers.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearTimers(): void {
    this.disarmIdle();
    for (const h of [this.mergeTimer, this.retryTimer]) if (h !== null) this.deps.timers.clearTimeout(h);
    this.mergeTimer = null;
    this.retryTimer = null;
  }

  // ================= 提交 =================

  private async submit(commandId: string, actor: Actor, body: CommandBody): Promise<CommandOutcome> {
    const cmd: Command = { commandId, actor, issuedAt: this.deps.clock.now(), body };
    try {
      return await this.deps.sink.submit(cmd);
    } catch (err) {
      return { status: "rejected", commandId, code: "internal", message: errText(err), duplicate: false };
    }
  }

  private log(level: "warn" | "error", message: string): void {
    this.deps.logger[level](`Dot ${this.dotId}：${message}`);
  }
}
