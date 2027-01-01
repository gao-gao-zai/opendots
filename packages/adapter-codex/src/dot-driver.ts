// SPDX-License-Identifier: GPL-3.0-or-later
import { CodexQuotaSample } from "@opendots/contracts";
// Codex 当 Dot 的大脑（m5-spec 第 3 节）：DotBrainDriver 的 Codex 实现。每次 open() 起一个 `codex app-server`
// （进程管理器登记 owner_kind=dot、owner_id=dotId，agentId 为 null），close() 退订线程、结束进程。复用 Agent 路径的
// JSON-RPC、插话错误映射、额度翻译、沙箱核对，但 Agent 的代码一字不改。
//
// open() 的顺序：起进程 → initialize/initialized → config/read（保留名、你的 MCP 服务、特性、指纹）→ 确保
// (版本, 模型, 指纹) 的 dotToolCheck 通过（调用方注入，带缓存；指纹对不上强制重跑一次）→ thread/start 或 thread/resume
// （excludeTurns、整套参数、新凭据）→ 第 3.4 节的三项自检 → 花费来源（cost-source.ts）。
// open 抛的错：线程或 rollout 找不到带 brainError = "resume_failed"；配置被拒（清单外的特性、保留名、dotToolCheck 不过、
// 指纹重跑后仍对不上、Windows 没选沙箱）带 brainError = "config_rejected"，message 是给你看的中文；别的错不带 brainError。
// D-308 的退路（input.readOnlyFallback，你勾了"我知道它可能执行只读命令"）：只有 dotToolCheck 不过这一条照样开，
// 结果带 readOnlyFallback = true；线程参数和权限配置不变，别的几条照样拒绝。
// 自检不过：关掉会话后照样返回，selfCheck.ok 为 false，message 是中文原因。
//
// 事件（DotBrainEvent）：
// - turn.started / turn.ended {status, errorKind, message}：每个原生轮次一对（第一次看到 turn/start 的结果或 turn/started 时推
//   started）。thread/compact/start 起的压缩轮次也照样推一对。errorKind 是 usage_limit、context、other；不给 costUsd。
//   额度用完（codexErrorInfo 是 usageLimitExceeded，或者 other 但消息里有 "The usage limit has been reached"）：先推
//   limit.reached {resetsAt}，再推 turn.ended，errorKind 记 usage_limit。resetsAt 取最近一次额度推送里的恢复时间，没有为 null。
// - delivered {handle}：item/completed 的 userMessage 文字等于（先找完全相等的、最早的一个）或包含（并进一条的多次插话）
//   某次还没确认的 deliver 的文字。我们自己 deliver 的只推 delivered，不推 item user；认不出的 userMessage 推 item {kind: user}。
//   不发 clientUserMessageId（0.169.0 上没核对）。
// - item：reasoning（只取摘要文字，item/completed 时）、assistant_text（agentMessage，item/completed 时）、
//   tool_call（opendots_dot 的 mcpToolCall 在 item/started 时，tool 是裸工具名，data 是参数，nativeId 是 item.id）、
//   tool_result（同一个 item 的 item/completed，nativeId 相同，tool 相同，data 是 `{ content: 拼好的文字, isError: boolean }`，
//   和 Claude 的驱动一样：文字块按换行连起来，别的内容块写成 JSON；Codex 报 status=failed 或者带 error 时 isError 为 true，
//   没有结果时 content 是 error.message）、
//   compaction（contextCompaction 的 item/completed）、builtin_tool（见下）。
// - builtin_tool：commandExecution、fileChange、webSearch、collabAgentToolCall、imageView、imageGeneration、dynamicToolCall、
//   plan 等，以及调别的 MCP 服务的 mcpToolCall：在 **item/started** 时推（同一个 item 只推一次），tool 是条目类型
//   （别的 MCP 服务写 `mcp:<服务>/<工具>`），data 是原始条目。审批类服务端请求（命令、文件、权限、旧版的两种、MCP 的
//   elicitation）一律先回拒绝，request_user_input 和 item/tool/call 回 -32601，然后推 builtin_tool（tool 是请求的方法名，
//   data 是请求参数；对应的条目已经推过 builtin_tool 的不再推）。不推 builtin_tool 的条目：userMessage、agentMessage、
//   reasoning、contextCompaction、opendots_dot 的 mcpToolCall、hookPrompt、functionCallOutput。
// - 推断出来的 builtin_tool（tool 是 UNSEEN_TOOL，nativeId 为 null）：有的自带工具在 0.169.0 上不出任何条目，比如代码模式的
//   `exec`（模型目录被盖过时才会有，第 3.3 节"核对不到的"）。按采样边界间接看（UnseenToolDetector）：同一轮里一次采样结束
//   （exact 的读数）时既没有 agentMessage、也没有 opendots_dot 的 mcpToolCall，后面却又采样了一次，说明中间跑了一个看不见的
//   工具。在看出"又采样了一次"时推（下一次采样的第一个推理或文字条目、或者下一条 exact 读数），每轮最多一次。这是事后的：
//   工具已经跑完了，运行时只能打断后面的采样。多报的：模型调了不存在的工具（Codex 回 "unsupported call"、再采样一次，
//   通知和真的 exec 一模一样，离线核对过）也会报出来。漏的：同一次采样里先有文字（"我来查一下"）再调看不见的工具；
//   中间插进了输入（插话、钩子）；中间有重试（error 带 willRetry）；上游不给用量；调完工具后的那次请求直接失败、这一轮结束。
// - usage：每条 thread/tokenUsage/updated 一条，读 last 不读 total。window 是 modelContextWindow，autoCompactLimit 是下发的阈值
//   （没下发为 null）。quality：
//   · replay：这条读数的 turnId 不是本进程里开过的轮次（恢复后立刻推的那条就是这样）；
//   · estimate：落在 contextCompaction 的 item/started 和 item/completed 之间的，或者 last.inputTokens 为 0 的（只有 totalTokens）；
//   · exact：其余（last.inputTokens > 0），contextTokens = last.totalTokens。
//   只有 exact 给 inputTokens、outputTokens、cacheReadTokens（cachedInputTokens）、cacheWriteTokens（cacheWriteInputTokens）；
//   estimate、replay 这四项为 null，contextTokens 是 totalTokens（为 0 时 null）。
// - compaction {by, ok, preTokens, postTokensEstimate}：contextCompaction 的 item/completed 时推 ok=true；by 是 opendots
//   （这个条目属于我们 compact() 起的压缩轮次）或 brain。preTokens 是压缩开始前最后一条 exact 的 contextTokens；
//   postTokensEstimate 是压缩期间最后一条"只有 totalTokens"的读数，没有为 null。压缩开始了没完成、或者 compact() 起的轮次里
//   根本没有压缩条目，这一轮结束时推 ok=false。
// - retrying {attempt}：error 通知 willRetry=true（同一轮里从 1 数）。exited {code, reason}：进程意外退出（close() 引起的不推）。
//
// 用量和工具结果的先后（0 核对 V4）：Codex 在同一次采样里先推 mcpToolCall 的 item/completed（工具很快时），后推这次采样的
// thread/tokenUsage/updated。运行时要按采样边界分 assistant 消息（第 2.9 节：工具结果在 assistant 消息之后），所以驱动保证
// 推出去的顺序是：这次采样的 reasoning、assistant_text、tool_call → usage → 这些调用的 tool_result。办法：tool_call 推出后、
// 下一条 usage 之前完成的 tool_result 先攒着，usage 推完立刻补推；一直没等到 usage 的，在这一轮的 turn.ended 之前补推。
// 慢的工具（usage 先到）照原样，不攒。
import {
  DOT_MCP_SERVER_NAME,
  toolCheckAckable,
  toolCheckProblemText,
  type DotBrainCapabilities,
  type DotBrainContextUsage,
  type DotBrainDeliverHandle,
  type DotBrainDeliverMode,
  type DotBrainDriver,
  type DotBrainEvent,
  type DotBrainItem,
  type DotBrainOpenInput,
  type DotBrainOpenResult,
  type DotBrainSelfCheck,
  type DotBrainDetachedSummaryInput,
  type DotBrainAnswerInput,
  type DotBrainSession,
  type DotBrainSummarizeInput,
  type DotBrainAbortSignal,
  type DotBrainTool,
  type DotToolCheck,
  type ManagedChild,
  type ProcessManager,
  type TurnFailureKind,
} from "@opendots/contracts";
import { checkSandbox } from "./config.ts";
import { answerCodexDot } from "./dot-answer.ts";
import { detectCodexCostSource, type CodexCostSource } from "./cost-source.ts";
import {
  DOT_SANDBOX_EXPECTATION,
  buildDotThreadResumeParams,
  buildDotThreadStartParams,
  buildSummaryThreadParams,
  dotAppServerArgs,
  dotConfigProblem,
  readDotConfigFacts,
  type DotConfigFacts,
  type DotThreadInput,
} from "./dot-config.ts";
import { CLIENT_INFO, appServerEnv, type DriverDep } from "./driver.ts";
import { JsonRpcConnection, RpcClosedError, RpcError, type InboundNotification, type InboundRequest } from "./jsonrpc.ts";
import { errorMessage, silentAdapterLogger, type AdapterLogger } from "./logger.ts";
import { RPC_METHOD_NOT_FOUND, textInput, type ClientMethod, type McpServerStatus, type NotificationParams, type ParamsOf, type ResultOf, type ThreadItem, type ThreadOpenResponse } from "./protocol.ts";
import { steerErrorKind, translateRateLimits, turnOutcome } from "./translate.ts";

/** Codex 的能力（m5-spec 2.4 的表）。 */
export const CODEX_DOT_CAPABILITIES: DotBrainCapabilities = Object.freeze({
  steerWhileToolRunning: true,
  steerSources: "all",
  append: false,
  reseedVia: "next_input",
  compactInstructions: false,
  summary: "temp_thread",
  appliesContextWindow: true,
});

export interface DotTimers {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

/** open() 要的 dotToolCheck：调用方负责缓存和真的核对（server 的 codex-brain.ts）。 */
export interface DotToolCheckRequest {
  version: string;
  /** Dot 实际要用的模型；null 表示用 Codex 自己的默认。 */
  model: string | null;
  /** 这次 config/read 算出的指纹。 */
  fingerprint: string;
  /** true：缓存里的结果和这次的指纹对不上，不用缓存，重跑。 */
  force: boolean;
}

export interface CodexDotDriverDeps {
  processManager: ProcessManager;
  codexBinary: DriverDep<string>;
  /** Windows 上程序、版本与沙箱由同一轮探测选定。 */
  waitForProbe?: () => Promise<void>;
  /** 为空用 Codex 默认的 ~/.codex。 */
  codexHome: DriverDep<string | null>;
  platform: string;
  windowsSandbox: DriverDep<"mxc" | "elevated" | null>;
  /** 已经按白名单构造好的 app-server 进程环境变量。 */
  baseEnv: Record<string, string>;
  /** 条目 rt:codex 的版本（探测结果）。还不知道时 open 抛错（不带 brainError）。 */
  version: DriverDep<string | null>;
  /** settings.codex.defaultModel。 */
  defaultModel: DriverDep<string | null>;
  /** dotBrain.codexAutoCompactFraction。 */
  autoCompactFraction: DriverDep<number>;
  /** dotBrain.toolTimeoutSec。 */
  toolTimeoutSec: DriverDep<number>;
  /** 一次性摘要等这一轮结束的上限，默认 300 秒（dotBrain.summaryTimeoutSec）。 */
  summaryTimeoutMs?: DriverDep<number>;
  /** 这个版本的模型目录文件（dot-catalog.ts 的 createDotCatalogs）。 */
  modelCatalog(version: string): Promise<string>;
  ensureToolCheck(req: DotToolCheckRequest): Promise<DotToolCheck>;
  logger?: AdapterLogger;
  timers?: DotTimers;
  /** 开线程时每个请求的超时，默认 120 秒。 */
  rpcTimeoutMs?: number;
  /** 自检时等 opendots_dot 连上的上限，默认 25 秒（startup_timeout_sec 是 20）。 */
  selfCheckTimeoutMs?: number;
  /** 自检轮询 mcpServerStatus/list 的间隔，默认 250 毫秒。 */
  selfCheckPollMs?: number;
  /** account/read 的超时，默认 10 秒。 */
  accountReadTimeoutMs?: number;
}

export type CodexDotBrainErrorKind = "resume_failed" | "config_rejected";

/** open 失败。只有 resume_failed、config_rejected 两种带 brainError（运行时按它决定接替会话还是进 error）。 */
export class CodexDotOpenError extends Error {
  declare readonly brainError?: CodexDotBrainErrorKind;
  readonly stderr: string;
  constructor(message: string, opts: { brainError?: CodexDotBrainErrorKind; stderr?: string } = {}) {
    super(message);
    this.name = "CodexDotOpenError";
    this.stderr = opts.stderr ?? "";
    if (opts.brainError) Object.defineProperty(this, "brainError", { value: opts.brainError, enumerable: true });
  }
}

function resolveDep<T>(v: DriverDep<T>): T {
  return typeof v === "function" ? (v as () => T)() : v;
}

class DotTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DotTimeoutError";
  }
}

/** 运行时取消了一次性摘要（DotBrainSummarizeInput.signal，Dot 暂停、超时、关会话……，m5-spec 2.13）。 */
const SUMMARY_ABORTED_TEXT = "一次性摘要取消了";

/** signal 取消时 reject 的 promise；dispose 去掉监听。没给 signal 的永远不 settle。 */
function abortRejection(signal: DotBrainAbortSignal | undefined): { promise: Promise<never>; dispose: () => void } {
  let onAbort: (() => void) | null = null;
  const promise = new Promise<never>((_, reject) => {
    if (!signal) return;
    const fire = () => reject(new Error(SUMMARY_ABORTED_TEXT));
    onAbort = fire;
    if (signal.aborted) fire();
    else signal.addEventListener("abort", fire, { once: true });
  });
  promise.catch(() => {});
  return {
    promise,
    dispose: () => {
      const f = onAbort as (() => void) | null;
      if (signal && f) signal.removeEventListener("abort", f);
    },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, timers: DotTimers, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = timers.setTimeout(() => reject(new DotTimeoutError(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer !== undefined) timers.clearTimeout(timer);
  });
}

function sleep(ms: number, timers: DotTimers): Promise<void> {
  return new Promise((resolve) => timers.setTimeout(resolve, ms));
}

/** thread/resume 找不到线程或 rollout 的错误（V12："no rollout found for thread id …"）。 */
export function isMissingThreadError(e: unknown): boolean {
  if (!(e instanceof RpcError)) return false;
  return /no rollout found|thread not found|unknown thread|no such thread|thread .* not found|invalid thread id/i.test(e.message);
}

const USAGE_LIMIT_MESSAGE = /usage limit has been reached/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function threadIdOf(params: unknown): string | null {
  if (!isRecord(params)) return null;
  return typeof params.threadId === "string" ? params.threadId : null;
}

/** userMessage 的文字：文本输入用换行连起来。 */
export function userMessageText(item: Extract<ThreadItem, { type: "userMessage" }>): string {
  return item.content
    .filter((c): c is Extract<typeof c, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

/** 不推 builtin_tool 的条目类型（opendots_dot 的 mcpToolCall 另判）。 */
const NOT_BUILTIN = new Set(["userMessage", "agentMessage", "reasoning", "contextCompaction", "hookPrompt", "functionCallOutput"]);

function builtinName(item: ThreadItem): string | null {
  if (item.type === "mcpToolCall") return item.server === DOT_MCP_SERVER_NAME ? null : `mcp:${item.server}/${item.tool}`;
  if (NOT_BUILTIN.has(item.type)) return null;
  return item.type;
}

function builtinText(item: ThreadItem): string | null {
  if (item.type === "commandExecution") return item.command;
  return null;
}

type McpItem = Extract<ThreadItem, { type: "mcpToolCall" }>;

/**
 * tool_result 的 data（和 Claude 的驱动同一个样子，运行时只认这一种）：`{content: 拼好的文字, isError}`。
 * 文字块按换行连起来，别的内容块（图片等）写成它的 JSON；没有结果时是出错信息。
 */
export function toolResultData(item: McpItem): { content: string; isError: boolean } {
  const isError = item.status === "failed" || item.error !== null;
  const blocks: unknown[] = item.result ? [...item.result.content] : item.error ? [{ type: "text", text: item.error.message }] : [];
  const content = blocks
    .map((b) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? b.text : JSON.stringify(b)))
    .join("\n");
  return { content, isError };
}

/** 推断出来的、不出条目的自带工具的名字（builtin_tool 的 tool）。 */
export const UNSEEN_TOOL = "unseen_tool";

const UNSEEN_TOOL_TEXT =
  "推断：一次模型采样既没有文字也没有调 Dot 的工具，却接着又采样了一次。中间要么跑了一个不出条目的自带工具（比如代码模式的 exec），要么模型调了一个不存在的工具（Codex 回 unsupported call，什么也没跑），驱动分不清";

/**
 * 看不见的工具的间接检测（m5-spec 2.16、3.3、V44）。按一轮里收到的信号：
 * - answer：agentMessage；reasoning：推理条目（它解释不了"还要再采样"）；
 * - tool：opendots_dot 的 mcpToolCall、functionCallOutput（看得见的工具调用）；
 * - input：userMessage、hookPrompt（插话、钩子补进来的输入，会让 Codex 再采样一次）；
 * - compaction：contextCompaction；
 * - sample_end：exact 的读数（一次采样结束）；retry：error 带 willRetry（同一次采样重来，不算后续采样）；
 * - reported：这一轮已经推过 builtin_tool（看得见的自带工具或审批请求），不再推断。
 * 规则：一次采样结束时既没有 answer 也没有 tool，就记下"待定"；待定时又看到下一次采样（answer、reasoning、或者又一个
 * sample_end）就推断出来（返回 true，每轮最多一次）。tool 按条目编号只算第一次看到的那次（开始；慢工具的完成落在下一次采样里，
 * 不算下一次的）；待定时第一次看到 tool，当作上一次采样的工具晚开始了。看到 input、retry 就当作这次再采样有别的原因。
 * 这几种都取消待定。漏报优先于误报：误报会打断并暂停 Dot。
 */
export type UnseenToolSignal = "answer" | "reasoning" | "tool" | "input" | "compaction" | "sample_end" | "retry" | "reported";

export class UnseenToolDetector {
  /** 上一次 sample_end 之后有没有能解释"还要再采样"的条目。 */
  private explained = false;
  /** 上一次采样结束时没有解释，等着看后面还有没有采样。 */
  private pending = false;
  private done = false;
  /** 看到过的 tool 条目。 */
  private readonly toolsSeen = new Set<string>();

  /** 一轮开始、结束时调。 */
  reset(): void {
    this.explained = false;
    this.pending = false;
    this.done = false;
    this.toolsSeen.clear();
  }

  /** itemId：条目的编号（tool 用来认出同一个条目的开始和完成）。 */
  observe(signal: UnseenToolSignal, itemId: string | null = null): boolean {
    if (this.done) return false;
    switch (signal) {
      case "reported":
        this.done = true;
        return false;
      case "answer":
        if (this.pending) return this.fire();
        this.explained = true;
        return false;
      case "reasoning":
        return this.pending ? this.fire() : false;
      case "tool":
        if (itemId !== null) {
          if (this.toolsSeen.has(itemId)) return false;
          this.toolsSeen.add(itemId);
        }
        if (this.pending) this.pending = false;
        else this.explained = true;
        return false;
      case "input":
      case "retry":
        this.pending = false;
        return false;
      case "compaction":
        this.explained = true;
        return false;
      case "sample_end":
        if (this.pending) return this.fire();
        this.pending = !this.explained;
        this.explained = false;
        return false;
    }
  }

  private fire(): boolean {
    this.done = true;
    this.pending = false;
    return true;
  }
}

/** 条目对应的信号；看得见的自带工具返回 null（调用方按 builtin_tool 推，再报 reported）。 */
function unseenSignalOf(item: ThreadItem): UnseenToolSignal | null {
  switch (item.type) {
    case "agentMessage":
      return "answer";
    case "reasoning":
      return "reasoning";
    case "userMessage":
    case "hookPrompt":
      return "input";
    case "contextCompaction":
      return "compaction";
    case "functionCallOutput":
      return "tool";
    case "mcpToolCall":
      return item.server === DOT_MCP_SERVER_NAME ? "tool" : null;
    default:
      return null;
  }
}

/** exact 的读数（一次真实的采样结束）：last.inputTokens > 0。 */
function isSampleEnd(p: NotificationParams<"thread/tokenUsage/updated">): boolean {
  return p.tokenUsage.last.inputTokens > 0;
}

type Listener = (e: DotBrainEvent) => void;

interface PendingDeliver {
  handle: string;
  text: string;
}

interface SummaryRun {
  threadId: string | null;
  turnId: string | null;
  texts: string[];
  builtin: string | null;
  /** 临时线程里看不见的工具（同一套间接检测）。 */
  unseen: UnseenToolDetector;
  settle: ((outcome: { status: string; message: string | null }) => void) | null;
  fail: ((e: Error) => void) | null;
}

export interface CodexDotSessionOptions {
  dotId: string;
  child: ManagedChild;
  processManager: ProcessManager;
  logger: AdapterLogger;
  timers: DotTimers;
  summaryTimeoutMs: () => number;
  rpcTimeoutMs: number;
  selfCheckTimeoutMs: number;
  selfCheckPollMs: number;
  stderrTailLines?: number;
}

export class CodexDotSession implements DotBrainSession {
  readonly capabilities = CODEX_DOT_CAPABILITIES;
  readonly dotId: string;
  readonly child: ManagedChild;
  readonly connection: JsonRpcConnection;
  private readonly pm: ProcessManager;
  private readonly logger: AdapterLogger;
  private readonly timers: DotTimers;
  private readonly opts: CodexDotSessionOptions;

  private threadId: string | null = null;
  /** 开线程时用的参数（一次性摘要照它拼）。 */
  threadInput: DotThreadInput | null = null;
  autoCompactLimit: number | null = null;

  private readonly listeners: Listener[] = [];
  private backlog: DotBrainEvent[] = [];

  private readonly knownTurns = new Set<string>();
  private readonly startedTurns = new Set<string>();
  private readonly completedTurns = new Set<string>();
  private readonly completedTextItems = new Set<string>();
  private activeTurn: string | null = null;
  private awaitingTurnStart = false;
  private compactPending = false;
  private compactTurnId: string | null = null;
  private retryAttempt = 0;

  private readonly pending: PendingDeliver[] = [];
  private deliverSeq = 0;

  /** 这次采样里推出去的 tool_call（下一条 usage 之前）。 */
  private readonly openCalls = new Set<string>();
  private readonly toolCallsEmitted = new Set<string>();
  private held: DotBrainEvent[] = [];
  private readonly builtinEmitted = new Set<string>();
  private readonly unseen = new UnseenToolDetector();

  private compaction: { itemId: string; turnId: string; pre: number | null; post: number | null } | null = null;
  private readonly compactionTurns = new Set<string>();
  private lastExactContext: number | null = null;
  private lastUsage: DotBrainContextUsage | null = null;

  private lastLimitKey: string | null = null;
  private lastResetsAt: string | null = null;

  private summary: SummaryRun | null = null;
  private closing = false;
  private closed = false;
  private readonly stderrTail: string[] = [];
  private stderrPartial = "";

  constructor(opts: CodexDotSessionOptions) {
    this.opts = opts;
    this.dotId = opts.dotId;
    this.child = opts.child;
    this.pm = opts.processManager;
    this.logger = opts.logger;
    this.timers = opts.timers;
    this.connection = new JsonRpcConnection(opts.child, {
      onNotification: (n) => this.guard("通知", () => this.onNotification(n)),
      onRequest: (r) => this.guard("服务端请求", () => this.onServerRequest(r)),
      onProtocolError: (message, detail) => this.logger.warn(`codex app-server（Dot）：${message}`, { dotId: this.dotId, detail }),
    });
    opts.child.onStderr((chunk) => this.onStderr(chunk));
    void this.connection.closed.then((info) => this.onProcessExit(info));
  }

  get nativeThreadId(): string {
    if (this.threadId === null) throw new Error("线程还没有打开");
    return this.threadId;
  }

  /** 最近的 stderr。 */
  stderrText(): string {
    return [...this.stderrTail, this.stderrPartial].filter((l) => l !== "").join("\n");
  }

  // ---------- 打开（由驱动调用） ----------

  /** 带超时的请求（开线程、自检用）。 */
  rpc<M extends ClientMethod>(method: M, params: ParamsOf<M>, opts: { onResult?(r: ResultOf<M>): void } = {}, timeoutMs = this.opts.rpcTimeoutMs): Promise<ResultOf<M>> {
    return withTimeout(this.connection.request(method, params, opts), timeoutMs, this.timers, `${method} 超时（${timeoutMs} 毫秒）`);
  }

  /** thread/start、thread/resume 的响应到达时同步调用（早于同一批数据里后面的通知）。恢复后推来的上一轮读数 turnId 不认识，算 replay。 */
  attachThread(resp: ThreadOpenResponse): void {
    this.threadId = resp.thread.id;
  }

  /** 第 3.4 节第 1、2 项。第 3 项（dotToolCheck）在开线程之前已经由驱动查过。 */
  async selfCheck(resp: ThreadOpenResponse, tools: readonly DotBrainTool[]): Promise<DotBrainSelfCheck> {
    const problems: string[] = [];
    const sb = checkSandbox(resp, DOT_SANDBOX_EXPECTATION);
    if (!sb.matches) problems.push(sb.message);
    const statuses = await this.waitMcpStatuses(this.nativeThreadId, true);
    const dot = statuses.find((s) => s.name === DOT_MCP_SERVER_NAME) ?? null;
    const visible = dot ? Object.keys(dot.tools).sort() : [];
    if (!dot) problems.push("mcpServerStatus/list 里没有 OpenDots 的 MCP 服务 opendots_dot");
    else if (dot.runtimeStatus !== "connected") {
      problems.push(`OpenDots 的 MCP 服务没连上（状态 ${String(dot.runtimeStatus)}${dot.toolsError ? `：${dot.toolsError}` : ""}）`);
    } else {
      const want = new Set(tools.map((t) => t.name));
      const extra = visible.filter((n) => !want.has(n));
      const missing = [...want].filter((n) => !visible.includes(n)).sort();
      if (extra.length || missing.length || visible.length !== tools.length) {
        problems.push(
          `对方看到的 Dot 工具（${visible.length} 个）和会话冻结的工具集（${tools.length} 个）不一致${extra.length ? `，多了 ${extra.join("、")}` : ""}${missing.length ? `，少了 ${missing.join("、")}` : ""}`,
        );
      }
    }
    const open = statuses.filter((s) => s.name !== DOT_MCP_SERVER_NAME && s.runtimeStatus !== "disabled").map((s) => `${s.name}（${s.runtimeStatus ?? "unknown"}）`);
    if (open.length) problems.push(`其他 MCP 服务仍未关闭：${open.join("、")}`);
    return {
      ok: problems.length === 0,
      message: problems.length ? `Codex 大脑开线程后的自检没通过：${problems.join("；")}` : null,
      visibleTools: visible,
    };
  }

  /** 列出线程的 MCP 服务状态（翻页）。waitDot：opendots_dot 还在启动时按间隔再查，直到超时。 */
  private async waitMcpStatuses(threadId: string, waitDot: boolean): Promise<McpServerStatus[]> {
    const attempts = waitDot ? Math.max(1, Math.ceil(this.opts.selfCheckTimeoutMs / Math.max(1, this.opts.selfCheckPollMs))) : 1;
    let statuses: McpServerStatus[] = [];
    for (let i = 0; i < attempts; i++) {
      statuses = await this.listMcpStatuses(threadId);
      const dot = statuses.find((s) => s.name === DOT_MCP_SERVER_NAME);
      const starting = !dot || dot.runtimeStatus === null || dot.runtimeStatus === "notStarted" || dot.runtimeStatus === "starting";
      if (!waitDot || !starting) return statuses;
      if (i < attempts - 1) await sleep(this.opts.selfCheckPollMs, this.timers);
    }
    return statuses;
  }

  private async listMcpStatuses(threadId: string): Promise<McpServerStatus[]> {
    const out: McpServerStatus[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const r: ResultOf<"mcpServerStatus/list"> = await this.rpc("mcpServerStatus/list", cursor ? { threadId, cursor } : { threadId });
      out.push(...r.data);
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return out;
  }

  // ---------- DotBrainSession ----------

  onEvent(listener: Listener): () => void {
    this.listeners.push(listener);
    if (this.backlog.length) {
      const b = this.backlog;
      this.backlog = [];
      for (const e of b) this.call(listener, e);
    }
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  async deliver(text: string, mode: DotBrainDeliverMode): Promise<DotBrainDeliverHandle> {
    const threadId = this.nativeThreadId;
    if (this.connection.isClosed) throw new RpcClosedError();
    const handle = `dlv-${++this.deliverSeq}`;
    const entry: PendingDeliver = { handle, text };
    if (mode === "turn") {
      if (this.activeTurn !== null || this.awaitingTurnStart) return { handle, rejected: "turn_active" };
      this.pending.push(entry);
      this.awaitingTurnStart = true;
      try {
        await this.connection.request("turn/start", { threadId, input: textInput(text) }, { onResult: (r) => this.bindTurn(r.turn.id) });
      } catch (e) {
        this.dropPending(entry);
        throw e;
      } finally {
        this.awaitingTurnStart = false;
      }
      return { handle };
    }
    const expected = this.activeTurn;
    if (expected === null) return { handle, rejected: "no_active_turn" };
    this.pending.push(entry);
    try {
      await this.connection.request("turn/steer", { threadId, input: textInput(text), expectedTurnId: expected });
      return { handle };
    } catch (e) {
      this.dropPending(entry);
      if (e instanceof RpcError) {
        const kind = steerErrorKind(e.message, e.data);
        if (kind) return { handle, rejected: kind };
      }
      throw e;
    }
  }

  async compact(_instructions: string, _reseed: string): Promise<void> {
    // compactInstructions 为 false：thread/compact/start 不带要求；补发由运行时并进下一次输入（reseedVia: next_input）。
    const threadId = this.nativeThreadId;
    this.compactPending = true;
    try {
      await this.connection.request("thread/compact/start", { threadId });
    } catch (e) {
      this.compactPending = false;
      throw e;
    }
  }

  async respondReseed(_requestId: string, _text: string): Promise<void> {
    // Codex 没有"压缩后要补什么"的请求（reseedVia: next_input），不会被调用。
  }

  async contextUsage(): Promise<DotBrainContextUsage | null> {
    return this.lastUsage ? { ...this.lastUsage } : null;
  }

  async userMessages(): Promise<readonly string[]> {
    const threadId = this.nativeThreadId;
    const out: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 500; page++) {
      const r: ResultOf<"thread/turns/list"> = await this.connection.request("thread/turns/list", {
        threadId,
        cursor,
        limit: 100,
        sortDirection: "asc",
        itemsView: "full",
      });
      for (const turn of r.data) for (const item of turn.items) if (item.type === "userMessage") out.push(userMessageText(item));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return out;
  }

  async summarize(input: DotBrainSummarizeInput): Promise<string> {
    const base = this.threadInput;
    if (!base) throw new Error("线程还没有打开");
    return this.summarizeOn(base, input);
  }

  /**
   * 在这个 app-server 里开临时线程做一次性摘要（第 3.9 节）。base 是线程参数，指令换成摘要的、不挂 OpenDots 的 MCP。
   * 会话上的 summarize 和驱动不开会话的 summarize（恢复失败时，短命的 app-server）都用它。
   */
  async summarizeOn(base: Omit<DotThreadInput, "developerInstructions" | "mcp">, input: DotBrainSummarizeInput): Promise<string> {
    if (this.summary) throw new Error("已经有一次一次性摘要在跑");
    if (this.connection.isClosed) throw new RpcClosedError();
    const run: SummaryRun = { threadId: null, turnId: null, texts: [], builtin: null, unseen: new UnseenToolDetector(), settle: null, fail: null };
    this.summary = run;
    const done = new Promise<{ status: string; message: string | null }>((resolve, reject) => {
      run.settle = resolve;
      run.fail = reject;
    });
    done.catch(() => {});
    try {
      const resp = (await this.rpc(
        "thread/start",
        buildSummaryThreadParams({ ...base, developerInstructions: input.systemPrompt, model: input.model ?? base.model, effort: input.effort ?? base.effort }),
        { onResult: (r) => (run.threadId = r.thread.id) },
      )) as ThreadOpenResponse;
      const tempId = resp.thread.id;
      run.threadId = tempId;
      const problems: string[] = [];
      const sb = checkSandbox(resp, DOT_SANDBOX_EXPECTATION);
      if (!sb.matches) problems.push(sb.message);
      const statuses = await this.waitMcpStatuses(tempId, false);
      const open = statuses.filter((s) => s.runtimeStatus !== "disabled").map((s) => s.name);
      if (open.length) problems.push(`MCP 服务 ${open.join("、")} 没关掉`);
      if (problems.length) throw new Error(`一次性摘要的临时线程自检没通过：${problems.join("；")}`);
      // 运行时已经不要这次摘要了（暂停等，m5-spec 2.13）：不发提示词。
      if (input.signal?.aborted) throw new Error(SUMMARY_ABORTED_TEXT);
      await this.connection.request("turn/start", { threadId: tempId, input: textInput(input.prompt) }, { onResult: (r) => (run.turnId = r.turn.id) });
      const ms = this.opts.summaryTimeoutMs();
      let outcome: { status: string; message: string | null };
      const aborted = abortRejection(input.signal);
      try {
        outcome = await withTimeout(Promise.race([done, aborted.promise]), ms, this.timers, `一次性摘要超时（${ms} 毫秒）`);
      } catch (e) {
        // 超时、取消了：打断临时线程的这一轮，不再花钱。
        if (run.turnId && !this.connection.isClosed) void this.connection.request("turn/interrupt", { threadId: tempId, turnId: run.turnId }).catch(() => {});
        throw e;
      } finally {
        aborted.dispose();
      }
      if (run.builtin) throw new Error(`一次性摘要的临时线程里调用了自带工具 ${run.builtin}`);
      if (outcome.status !== "completed") throw new Error(`一次性摘要没有完成（${outcome.status}）${outcome.message ? `：${outcome.message}` : ""}`);
      const text = [...run.texts].reverse().find((t) => t.trim() !== "");
      if (!text) throw new Error("一次性摘要没有返回文字");
      return text;
    } finally {
      this.summary = null;
      if (run.threadId && !this.connection.isClosed) {
        await withTimeout(this.connection.request("thread/unsubscribe", { threadId: run.threadId }), 10_000, this.timers, "thread/unsubscribe 超时").catch(() => {});
      }
    }
  }

  async interrupt(): Promise<void> {
    const threadId = this.nativeThreadId;
    const turnId = this.activeTurn;
    if (turnId === null || this.connection.isClosed) return;
    try {
      await this.connection.request("turn/interrupt", { threadId, turnId });
    } catch (e) {
      if (this.completedTurns.has(turnId) || e instanceof RpcClosedError) return;
      throw e;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    if (this.threadId !== null && !this.connection.isClosed) {
      await withTimeout(this.connection.request("thread/unsubscribe", { threadId: this.threadId }), 10_000, this.timers, "thread/unsubscribe 超时").catch(() => {});
    }
    await this.kill();
  }

  /** 结束进程（不推 exited）。 */
  async kill(): Promise<void> {
    this.closing = true;
    try {
      this.child.closeStdin();
    } catch {
      // 已经关了
    }
    await this.pm.terminate(this.child.processId, "stop").catch(() => {});
  }

  // ---------- 内部 ----------

  private guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.logger.warn(`处理 Codex（Dot）${what}时出错：${errorMessage(e)}`, { dotId: this.dotId });
    }
  }

  private call(l: Listener, e: DotBrainEvent): void {
    try {
      l(e);
    } catch (err) {
      this.logger.warn(`Dot 大脑事件监听器出错：${errorMessage(err)}`, { dotId: this.dotId, type: e.type });
    }
  }

  private emit(e: DotBrainEvent): void {
    if (this.listeners.length === 0) {
      this.backlog.push(e);
      return;
    }
    for (const l of Array.from(this.listeners)) this.call(l, e);
  }

  private emitItem(item: DotBrainItem): void {
    this.emit({ type: "item", item });
  }

  private dropPending(entry: PendingDeliver): void {
    const i = this.pending.indexOf(entry);
    if (i >= 0) this.pending.splice(i, 1);
  }

  private bindTurn(turnId: string): void {
    this.knownTurns.add(turnId);
    if (!this.completedTurns.has(turnId)) this.activeTurn = turnId;
    if (!this.startedTurns.has(turnId)) {
      this.startedTurns.add(turnId);
      this.completedTextItems.clear();
      this.retryAttempt = 0;
      this.unseen.reset();
      this.emit({ type: "turn.started" });
    }
  }

  private flushHeld(): void {
    const h = this.held;
    this.held = [];
    for (const e of h) this.emit(e);
  }

  private onNotification(n: InboundNotification): void {
    const t = threadIdOf(n.params);
    if (t !== null && this.summary && t === this.summary.threadId) return this.onSummaryNotification(n);
    if (t !== null && this.threadId !== null && t !== this.threadId) return;
    switch (n.method) {
      case "turn/started":
        return this.onTurnStarted(n.params as NotificationParams<"turn/started">);
      case "turn/completed":
        return this.onTurnCompleted(n.params as NotificationParams<"turn/completed">);
      case "item/started":
        return this.onItemStarted(n.params as NotificationParams<"item/started">);
      case "item/completed":
        return this.onItemCompleted(n.params as NotificationParams<"item/completed">);
      case "item/agentMessage/delta": {
        const p = n.params as NotificationParams<"item/agentMessage/delta">;
        if (p.turnId === this.activeTurn && !this.completedTurns.has(p.turnId) && !this.completedTextItems.has(p.itemId) && p.delta !== "") {
          this.emit({ type: "text.delta", nativeId: p.itemId, text: p.delta });
        }
        return;
      }
      case "thread/tokenUsage/updated":
        return this.onUsage(n.params as NotificationParams<"thread/tokenUsage/updated">);
      case "account/rateLimits/updated":
        return this.onRateLimits(n.params as NotificationParams<"account/rateLimits/updated">);
      case "error": {
        const p = n.params as NotificationParams<"error">;
        if (p.willRetry) {
          this.unseen.observe("retry");
          this.emit({ type: "retrying", attempt: ++this.retryAttempt });
        }
        return;
      }
      case "configWarning":
      case "warning":
        this.logger.warn(`Codex（Dot）${n.method}`, { dotId: this.dotId, params: n.params });
        return;
      default:
        return;
    }
  }

  private onTurnStarted(p: NotificationParams<"turn/started">): void {
    const id = p.turn.id;
    if (!this.knownTurns.has(id) && !this.awaitingTurnStart && this.compactPending) {
      this.compactPending = false;
      this.compactTurnId = id;
    }
    this.bindTurn(id);
  }

  private onTurnCompleted(p: NotificationParams<"turn/completed">): void {
    const id = p.turn.id;
    if (this.completedTurns.has(id)) return;
    this.completedTurns.add(id);
    if (!this.startedTurns.has(id)) this.bindTurn(id);
    if (this.activeTurn === id) this.activeTurn = null;
    this.unseen.reset();
    this.flushHeld();
    this.openCalls.clear();
    if (this.compaction && this.compaction.turnId === id) {
      const c = this.compaction;
      this.compaction = null;
      this.emit({ type: "compaction", by: this.compactTurnId === id ? "opendots" : "brain", ok: false, preTokens: c.pre, postTokensEstimate: c.post });
    } else if (this.compactTurnId === id && !this.compactionTurns.has(id)) {
      this.emit({ type: "compaction", by: "opendots", ok: false, preTokens: this.lastExactContext, postTokensEstimate: null });
    }
    if (this.compactTurnId === id) this.compactTurnId = null;
    const { status, failure } = turnOutcome(p.turn);
    let errorKind: TurnFailureKind | null = failure?.kind ?? null;
    const message = failure?.message ?? null;
    if (status === "failed" && (errorKind === "usage_limit" || (errorKind === "other" && message !== null && USAGE_LIMIT_MESSAGE.test(message)))) {
      errorKind = "usage_limit";
      this.emit({ type: "limit.reached", resetsAt: this.lastResetsAt });
    }
    this.emit({ type: "turn.ended", status, errorKind, message });
  }

  private onItemStarted(p: NotificationParams<"item/started">): void {
    const item = p.item;
    this.noteUnseen(p.turnId, unseenSignalOf(item), item.id);
    if (item.type === "mcpToolCall" && item.server === DOT_MCP_SERVER_NAME) return this.emitToolCall(item);
    if (item.type === "contextCompaction") {
      if (!this.compaction) this.compaction = { itemId: item.id, turnId: p.turnId, pre: this.lastExactContext, post: null };
      this.compactionTurns.add(p.turnId);
      return;
    }
    this.emitBuiltin(item);
  }

  private emitToolCall(item: McpItem): void {
    if (this.toolCallsEmitted.has(item.id)) return;
    this.toolCallsEmitted.add(item.id);
    this.openCalls.add(item.id);
    this.emitItem({ kind: "tool_call", nativeId: item.id, text: null, tool: item.tool, data: item.arguments });
  }

  private emitBuiltin(item: ThreadItem): void {
    const name = builtinName(item);
    if (name === null || this.builtinEmitted.has(item.id)) return;
    this.builtinEmitted.add(item.id);
    this.unseen.observe("reported");
    this.emitItem({ kind: "builtin_tool", nativeId: item.id, text: builtinText(item), tool: name, data: item });
  }

  /** 看不见的工具的间接检测（UnseenToolDetector）：只看进行中的这一轮。看出来了推 builtin_tool（nativeId 为 null）。 */
  private noteUnseen(turnId: string, signal: UnseenToolSignal | null, itemId: string | null = null): void {
    if (signal === null || turnId !== this.activeTurn || !this.unseen.observe(signal, itemId)) return;
    this.emitItem({ kind: "builtin_tool", nativeId: null, text: UNSEEN_TOOL_TEXT, tool: UNSEEN_TOOL, data: { inferred: true, turnId } });
  }

  private onItemCompleted(p: NotificationParams<"item/completed">): void {
    const item = p.item;
    this.noteUnseen(p.turnId, unseenSignalOf(item), item.id);
    switch (item.type) {
      case "userMessage":
        return this.onUserMessage(item);
      case "agentMessage":
        this.completedTextItems.add(item.id);
        this.emitItem({ kind: "assistant_text", nativeId: item.id, text: item.text, tool: null, data: null });
        return;
      case "reasoning": {
        const text = item.summary.filter((s) => s !== "").join("\n\n");
        if (text !== "") this.emitItem({ kind: "reasoning", nativeId: item.id, text, tool: null, data: null });
        return;
      }
      case "contextCompaction": {
        const c = this.compaction ?? { itemId: item.id, turnId: p.turnId, pre: this.lastExactContext, post: null };
        this.compaction = null;
        this.compactionTurns.add(p.turnId);
        this.emitItem({ kind: "compaction", nativeId: item.id, text: null, tool: null, data: null });
        this.emit({ type: "compaction", by: this.compactTurnId === p.turnId ? "opendots" : "brain", ok: true, preTokens: c.pre, postTokensEstimate: c.post });
        return;
      }
      case "mcpToolCall":
        if (item.server === DOT_MCP_SERVER_NAME) {
          this.emitToolCall(item);
          const e: DotBrainEvent = { type: "item", item: { kind: "tool_result", nativeId: item.id, text: null, tool: item.tool, data: toolResultData(item) } };
          if (this.openCalls.has(item.id)) this.held.push(e);
          else this.emit(e);
          return;
        }
        return this.emitBuiltin(item);
      default:
        return this.emitBuiltin(item);
    }
  }

  private onUserMessage(item: Extract<ThreadItem, { type: "userMessage" }>): void {
    const text = userMessageText(item);
    const exact = this.pending.find((d) => d.text === text);
    const matched = exact ? [exact] : this.pending.filter((d) => d.text !== "" && text.includes(d.text));
    if (matched.length === 0) {
      this.emitItem({ kind: "user", nativeId: item.id, text, tool: null, data: null });
      return;
    }
    for (const d of matched) {
      this.dropPending(d);
      this.emit({ type: "delivered", handle: d.handle });
    }
  }

  private onUsage(p: NotificationParams<"thread/tokenUsage/updated">): void {
    const last = p.tokenUsage.last;
    const window = p.tokenUsage.modelContextWindow ?? null;
    let quality: "exact" | "estimate" | "replay";
    if (!this.knownTurns.has(p.turnId)) quality = "replay";
    else if (this.compaction !== null || !(last.inputTokens > 0)) quality = "estimate";
    else quality = "exact";
    const exact = quality === "exact";
    if (exact) this.noteUnseen(p.turnId, "sample_end");
    const contextTokens = exact ? last.totalTokens : last.totalTokens > 0 ? last.totalTokens : null;
    if (exact) this.lastExactContext = last.totalTokens;
    if (this.compaction !== null && last.inputTokens === 0 && last.totalTokens > 0) this.compaction.post = last.totalTokens;
    this.lastUsage = { contextTokens, window, autoCompactLimit: this.autoCompactLimit };
    this.emit({
      type: "usage",
      quality,
      contextTokens,
      inputTokens: exact ? last.inputTokens : null,
      outputTokens: exact ? last.outputTokens : null,
      cacheReadTokens: exact ? last.cachedInputTokens : null,
      cacheWriteTokens: exact ? (last.cacheWriteInputTokens ?? null) : null,
      window,
      autoCompactLimit: this.autoCompactLimit,
    });
    this.flushHeld();
    this.openCalls.clear();
  }

  private onRateLimits(p: NotificationParams<"account/rateLimits/updated">): void {
    const { account, limit } = translateRateLimits(p);
    // Preserve separate windows without persisting arbitrary provider account metadata.
    const raw = CodexQuotaSample.safeParse(account.raw);
    this.emit({ type: "account.updated", usedPercent: account.usedPercent, resetsAt: account.resetsAt, raw: raw.success ? raw.data : null });
    if (!limit) {
      this.lastLimitKey = null;
      return;
    }
    this.lastResetsAt = limit.resetsAt;
    const key = `${String(p.rateLimits.rateLimitReachedType)}|${String(limit.resetsAt)}`;
    if (key === this.lastLimitKey) return;
    this.lastLimitKey = key;
    this.emit({ type: "limit.reached", resetsAt: limit.resetsAt });
  }

  private onSummaryNotification(n: InboundNotification): void {
    const run = this.summary;
    if (!run) return;
    switch (n.method) {
      case "item/started":
      case "item/completed": {
        const p = n.params as NotificationParams<"item/started">;
        const item = p.item;
        if (n.method === "item/completed" && item.type === "agentMessage") run.texts.push(item.text);
        // 临时线程不挂 MCP：任何 mcpToolCall 都算自带工具。
        const signal = item.type === "mcpToolCall" ? null : unseenSignalOf(item);
        if (signal !== null) {
          if (run.unseen.observe(signal, item.id)) this.summaryBuiltin(run, UNSEEN_TOOL);
          return;
        }
        const b = item.type === "mcpToolCall" ? `mcp:${item.server}/${item.tool}` : builtinName(item);
        if (b !== null) this.summaryBuiltin(run, b);
        return;
      }
      case "thread/tokenUsage/updated": {
        const p = n.params as NotificationParams<"thread/tokenUsage/updated">;
        if (isSampleEnd(p) && run.unseen.observe("sample_end")) this.summaryBuiltin(run, UNSEEN_TOOL);
        return;
      }
      case "error": {
        if ((n.params as NotificationParams<"error">).willRetry) run.unseen.observe("retry");
        return;
      }
      case "turn/completed": {
        const p = n.params as NotificationParams<"turn/completed">;
        const { status, failure } = turnOutcome(p.turn);
        run.settle?.({ status, message: failure?.message ?? null });
        return;
      }
      default:
        return;
    }
  }

  /** 临时线程里出现了自带工具：记下第一个，打断那一轮。 */
  private summaryBuiltin(run: SummaryRun, name: string): void {
    if (run.builtin !== null) return;
    run.builtin = name;
    run.unseen.observe("reported");
    if (run.threadId && run.turnId) void this.connection.request("turn/interrupt", { threadId: run.threadId, turnId: run.turnId }).catch(() => {});
  }

  private onServerRequest(req: InboundRequest): void {
    const p = isRecord(req.params) ? req.params : {};
    const itemId = typeof p.itemId === "string" ? p.itemId : typeof p.callId === "string" ? p.callId : null;
    let builtin = true;
    switch (req.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.connection.respond(req.id, { decision: "decline" });
        break;
      case "item/permissions/requestApproval":
        this.connection.respond(req.id, { permissions: {}, scope: "turn" });
        break;
      case "execCommandApproval":
      case "applyPatchApproval":
        this.connection.respond(req.id, { decision: { denied: { rejection: "OpenDots 的 Dot 不能执行命令或改文件" } } });
        break;
      case "mcpServer/elicitation/request":
        this.connection.respond(req.id, { action: "decline", content: null, _meta: null });
        break;
      case "item/tool/requestUserInput":
      case "item/tool/call":
        this.connection.respondError(req.id, RPC_METHOD_NOT_FOUND, `OpenDots 的 Dot 不支持 ${req.method}`);
        break;
      default:
        builtin = false;
        this.connection.respondError(req.id, RPC_METHOD_NOT_FOUND, `OpenDots 不支持 ${req.method}`);
        this.logger.warn(`Codex（Dot）发来不认识的服务端请求 ${req.method}`, { dotId: this.dotId });
    }
    if (!builtin) return;
    const t = threadIdOf(req.params);
    if (this.summary && t !== null && t === this.summary.threadId) {
      if (this.summary.builtin === null) this.summary.builtin = req.method;
      return;
    }
    if (itemId !== null && this.builtinEmitted.has(itemId)) return;
    if (itemId !== null) this.builtinEmitted.add(itemId);
    this.unseen.observe("reported");
    this.emitItem({ kind: "builtin_tool", nativeId: itemId, text: typeof p.command === "string" ? p.command : null, tool: req.method, data: req.params });
  }

  private onStderr(chunk: string): void {
    const parts = (this.stderrPartial + chunk).split("\n");
    this.stderrPartial = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim() === "") continue;
      this.stderrTail.push(line);
      if (this.stderrTail.length > (this.opts.stderrTailLines ?? 40)) this.stderrTail.shift();
      this.logger.debug?.("codex stderr（Dot）", { dotId: this.dotId, line });
    }
  }

  private onProcessExit(info: { code: number | null; signal: string | null }): void {
    this.summary?.fail?.(new RpcClosedError());
    if (this.closing) return;
    const tail = this.stderrText().split("\n").filter(Boolean).pop() ?? null;
    const reason = info.signal ? `signal ${info.signal}${tail ? `：${tail}` : ""}` : tail;
    this.emit({ type: "exited", code: info.code, reason });
  }
}

export interface CodexDotDriver extends DotBrainDriver {
  readonly kind: "codex";
}

export function createCodexDotDriver(deps: CodexDotDriverDeps): CodexDotDriver {
  const logger = deps.logger ?? silentAdapterLogger;
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const rpcTimeoutMs = deps.rpcTimeoutMs ?? 120_000;

  /**
   * 开线程（或者一次性摘要的临时线程）之前的那一套（第 3.3、3.5 节）：握手、读生效配置、查特性和保留的 MCP 服务名、按模型核对自带工具
   * （指纹对不上先重跑）、退路、取模型目录。返回线程参数里除了指令和 OpenDots 的 MCP 以外的部分。任何一项不过都抛 CodexDotOpenError。
   */
  async function prepareThread(
    session: CodexDotSession,
    input: Pick<DotBrainOpenInput, "dotId" | "model" | "effort" | "contextWindow" | "dirs" | "readOnlyFallback">,
    version: string,
  ): Promise<{ facts: DotConfigFacts; fallback: boolean; base: Omit<DotThreadInput, "developerInstructions" | "mcp"> }> {
    const conn = session.connection;
    await session.rpc("initialize", { clientInfo: { ...CLIENT_INFO }, capabilities: { experimentalApi: false, requestAttestation: false } });
    conn.notify("initialized");
    const facts = readDotConfigFacts(await session.rpc("config/read", {}));
    const problem = dotConfigProblem(facts, version);
    if (problem) throw new CodexDotOpenError(problem, { brainError: "config_rejected" });
    const model = input.model ?? resolveDep(deps.defaultModel) ?? facts.model;
    let check = await deps.ensureToolCheck({ version, model, fingerprint: facts.fingerprint, force: false });
    if (check.configFingerprint !== facts.fingerprint || check.version !== version) {
      check = await deps.ensureToolCheck({ version, model, fingerprint: facts.fingerprint, force: true });
    }
    // D-308 的退路（第 16 节第 23 题、D-311）：你勾了"我知道它可能执行只读命令"时，核对出多了自带工具也照样开；线程参数、权限配置
    // 一字不改（只读、整个拒绝读取 /、断网、审批一律拒绝，所以命令一律失败），自带工具照样推 builtin_tool，由运行时只记录。
    // 核对没跑成、Dot 的工具不对的不放行：等于没核对过（A 块收尾，网页审查 F-04）。
    const fallback = input.readOnlyFallback === true && toolCheckAckable(check);
    if (!check.ok && !fallback) {
      throw new CodexDotOpenError(toolCheckProblemText(check, version), { brainError: "config_rejected" });
    }
    if (fallback) logger.warn(`Codex ${version} 的自带工具关不干净，这个 Dot 勾了退路，按退路模式开（自带工具只记录、不暂停）`, { dotId: input.dotId, message: check.message });
    if (check.configFingerprint !== facts.fingerprint) {
      throw new CodexDotOpenError(
        `核对自带工具用的临时 Codex 和你的生效配置对不上（${check.configFingerprint} ≠ ${facts.fingerprint}），可能有 config.toml 以外的配置（比如 CODEX_HOME 里的 managed_config.toml）。Dot 不能跑在这个配置上`,
        { brainError: "config_rejected" },
      );
    }
    const catalog = await deps.modelCatalog(version);
    const window = input.contextWindow ?? facts.modelContextWindow;
    const limit = window ? Math.floor(window * resolveDep(deps.autoCompactFraction)) : null;
    const base = {
      cwd: input.dirs.cwd,
      model,
      effort: input.effort,
      toolTimeoutSec: resolveDep(deps.toolTimeoutSec),
      userMcpServers: facts.mcpServers.filter((n) => n !== DOT_MCP_SERVER_NAME),
      modelCatalogJson: catalog,
      autoCompactTokenLimit: limit,
      tmpDir: input.dirs.tmpDir,
    };
    return { facts, fallback, base };
  }

  async function openInner(session: CodexDotSession, input: DotBrainOpenInput, version: string): Promise<DotBrainOpenResult> {
    const conn = session.connection;
    const prep = await prepareThread(session, input, version);
    const { facts, fallback } = prep;
    const threadInput: DotThreadInput = { ...prep.base, developerInstructions: input.systemPrompt, mcp: { url: input.mcp.url, token: input.mcp.token } };
    session.threadInput = threadInput;
    session.autoCompactLimit = threadInput.autoCompactTokenLimit ?? facts.autoCompactTokenLimit;
    const onResult = (r: ThreadOpenResponse) => session.attachThread(r);
    let resp: ThreadOpenResponse;
    if (input.nativeThreadId) {
      try {
        resp = await session.rpc("thread/resume", buildDotThreadResumeParams(threadInput, input.nativeThreadId), { onResult });
      } catch (e) {
        if (isMissingThreadError(e)) {
          throw new CodexDotOpenError(`恢复 Codex 线程 ${input.nativeThreadId} 失败：${errorMessage(e)}`, { brainError: "resume_failed" });
        }
        throw e;
      }
    } else {
      resp = await session.rpc("thread/start", buildDotThreadStartParams(threadInput), { onResult });
    }
    const selfCheck = await session.selfCheck(resp, input.tools);
    // 报的窗口是对方自己的（config.toml 的 model_context_window，没写为 null）：你的覆盖是 OpenDots 给的，core 另外按 Dot 的大脑算
    // （windowOverrideOf）。报覆盖的话，去掉覆盖以后会话里会一直留着它（审查 W1）。阈值照样报下发的（按覆盖换算的就是它）。
    const base = { nativeThreadId: resp.thread.id, contextWindow: facts.modelContextWindow, autoCompactLimit: session.autoCompactLimit, version, ...(fallback ? { readOnlyFallback: true } : {}) };
    if (!selfCheck.ok) {
      await session.close();
      return { ...base, selfCheck, costSource: null };
    }
    const costSource: CodexCostSource = await detectCodexCostSource(conn, facts.modelProvider, {
      timers,
      ...(deps.accountReadTimeoutMs !== undefined ? { timeoutMs: deps.accountReadTimeoutMs } : {}),
    });
    return { ...base, selfCheck, costSource };
  }

  /** 起这个 Dot 的 app-server（带 --disable plugins，第 3.1 节）。版本还不知道、Windows 上没有可用的沙箱实现时不起。 */
  async function startSession(dotId: string, dirs: DotBrainOpenInput["dirs"]): Promise<{ session: CodexDotSession; version: string }> {
    if (deps.waitForProbe) await deps.waitForProbe();
    const version = resolveDep(deps.version);
    if (!version) throw new CodexDotOpenError("还不知道 Codex 的版本（条目 rt:codex 还没探测出来），稍后再试");
    const windowsSandbox = resolveDep(deps.windowsSandbox);
    if (deps.platform === "win32" && windowsSandbox === null) {
      throw new CodexDotOpenError("Windows 上没有选定 Codex 沙箱实现（mxc 或 elevated），或者沙箱的就绪检查没通过，Dot 的只读权限配置用不了", {
        brainError: "config_rejected",
      });
    }
    const child = await deps.processManager.spawn({
      machine: { kind: "local" },
      owner: { kind: "dot", id: dotId },
      agentId: null,
      generation: 0,
      command: resolveDep(deps.codexBinary),
      args: dotAppServerArgs(deps.platform, windowsSandbox),
      cwd: dirs.cwd,
      env: { ...appServerEnv(deps), TMPDIR: dirs.tmpDir },
    });
    const session = new CodexDotSession({
      dotId,
      child,
      processManager: deps.processManager,
      logger,
      timers,
      summaryTimeoutMs: () => resolveDep(deps.summaryTimeoutMs ?? 300_000),
      rpcTimeoutMs,
      selfCheckTimeoutMs: deps.selfCheckTimeoutMs ?? 25_000,
      selfCheckPollMs: deps.selfCheckPollMs ?? 250,
    });
    return { session, version };
  }

  async function open(input: DotBrainOpenInput): Promise<{ session: DotBrainSession; result: DotBrainOpenResult }> {
    const { session, version } = await startSession(input.dotId, input.dirs);
    try {
      const result = await openInner(session, input, version);
      return { session, result };
    } catch (e) {
      await session.kill();
      if (e instanceof CodexDotOpenError) throw e;
      const what = input.nativeThreadId ? "恢复 Codex 大脑的线程失败" : "打开 Codex 大脑失败";
      const reason = e instanceof RpcClosedError ? "codex app-server 提前退出" : errorMessage(e);
      logger.warn(what, { dotId: input.dotId, error: reason });
      const stderr = session.stderrText();
      throw new CodexDotOpenError(stderr ? `${what}：${reason}\n${stderr}` : `${what}：${reason}`, { stderr });
    }
  }

  /**
   * 不开会话的一次性摘要（DotBrainDriver.summarize，m5-spec 2.12 第 2 步、3.9；A 块收尾）：恢复失败（线程或 rollout 丢了）时旧会话
   * 开不了，起一个短命的 app-server，照开线程前的规矩查配置、核对自带工具（prepareThread），再在里面开临时线程做一次性摘要：
   * 和会话上的 summarize 同一套（ephemeral、不挂 OpenDots 的 MCP、你配的 MCP 服务全关、工具全关含模型目录、只读权限配置、
   * untrusted，自检不过就不发提示词），做完关掉进程。整个过程（含起进程、核对）不超过 summaryTimeoutMs。
   */
  async function summarize(input: DotBrainDetachedSummaryInput, s: DotBrainSummarizeInput): Promise<string> {
    if (s.signal?.aborted) throw new Error(`Codex 的一次性摘要没有做：${SUMMARY_ABORTED_TEXT}`);
    let started: { session: CodexDotSession; version: string };
    try {
      started = await startSession(input.dotId, input.dirs);
    } catch (e) {
      throw new Error(`Codex 的一次性摘要没有做：${errorMessage(e)}`);
    }
    const { session, version } = started;
    const ms = resolveDep(deps.summaryTimeoutMs ?? 300_000);
    const run = (async () => {
      const { base } = await prepareThread(session, { ...input, contextWindow: null }, version);
      return session.summarizeOn(base, s);
    })();
    run.catch(() => {});
    // 运行时不要这次摘要了（暂停、超时、关会话……，m5-spec 2.13）：马上不等，finally 结束这个短命的 app-server。
    const aborted = abortRejection(s.signal);
    try {
      return await withTimeout(Promise.race([run, aborted.promise]), ms, timers, `一次性摘要超时（${ms} 毫秒）`);
    } catch (e) {
      const reason = e instanceof RpcClosedError ? "codex app-server 提前退出" : errorMessage(e);
      const stderr = e instanceof RpcClosedError ? session.stderrText() : "";
      logger.warn("Codex 的一次性摘要（不开会话）失败", { dotId: input.dotId, error: reason });
      throw new Error(`Codex 的一次性摘要失败：${reason}${stderr ? `\n${stderr}` : ""}`);
    } finally {
      aborted.dispose();
      await session.close();
    }
  }

  const answer = (input: DotBrainDetachedSummaryInput, s: DotBrainAnswerInput) => answerCodexDot(deps, input, s, new UnseenToolDetector());
  return { kind: "codex", capabilities: CODEX_DOT_CAPABILITIES, open, summarize, answer };
}
