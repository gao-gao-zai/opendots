// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 当 Dot 的大脑（m5-spec 第 4 节）：DotBrainDriver 的 Claude 实现。每个 Dot 一个 runner（协议 v2 的 Dot 模式），
// 归属 {kind: "dot", id: dotId}；第二层兜底的一次性摘要另起一个短命 runner（oneshot.run），归属也是这个 Dot（m5-spec 2.13）。
// SDK 消息的映射、工具锁定的 init 核对、client_composed、钩子都在 runner 里（MIT）；这里只转发、校验、把 runner 的事件
// 换成 DotBrainEvent。条目、认证、代理令牌、设置由调用方（server 的 runtimes/claude-dot.ts）在每次 open 前给（launch）。
//
// open() 的顺序：起 runner → initialize（只认协议 2、要有 features 里的 "dot"）→ session.open（role: dot，整套参数重传）
// → session.contextUsage（窗口、自动压缩阈值）。
// - nativeThreadId 为 null：新开，会话编号由这里生成（deps.uuid），结果里返回。
// - nativeThreadId 不为 null：resume。runner 报 sessionNotFound 时，launch.nativeThreadPending 为 true（预先生成的编号还没开成过，
//   m5-spec 2.2）就在同一个 runner 里用同一个编号新开；否则抛 brainError = "resume_failed"（运行时走第二层兜底）。
// - 配置不对（SDK 没装、runner 版本不对、CLI 太旧、条目的认证配置不对、密钥没设）：抛 brainError = "config_rejected"，
//   message 是给你看的中文。别的错（进程起不来、超时、CLI 没起来）不带 brainError，运行时退避重试。
// - init 核对不过（dot_tools_not_locked、mcp_not_connected，m5-spec 4.4）：runner 已经关掉 query 并退出；这里结束进程、
//   作废令牌，照样返回，selfCheck.ok 为 false，message 是中文原因，visibleTools 是 init 里的工具。
//
// 事件（DotBrainEvent）：
// - turn.started / turn.ended：runner 的一轮一对（主动压缩的 /compact 也算一轮）。errorKind 是 runner 的 failure.kind
//   （usage_limit、context、other、budget）。costUsd 只在花费来源是 agent_reported 时给（runner 算好的差值，起点是开会话核对那条
//   消息的 result，恢复后不会把累计值再算一遍）。
// - delivered {handle}：handle 就是推进去那条消息的 uuid（command_lifecycle 到 started，或者出现在 user_message_uuids 里）。
//   我们推的消息不出 item user（runner 不报），被拒的 deliver 不会有 delivered。
// - item：assistant_text、reasoning、tool_call（tool 是短名字，data 是参数，nativeId 是 tool_use 的编号）、
//   tool_result（nativeId 同上，data 是 `{content: string, isError: boolean}`）、builtin_tool（在 content_block_start
//   就推，tool 是 CLI 里的全名，运行时立刻打断暂停）。
// - usage：每次采样结束一条（runner 按 message.id 合并），quality exact；压缩后 CLI 自己估的（compact_boundary 的 post_tokens）
//   quality estimate。一段 CLI 轮次的 result 不推 usage（只记下窗口）。window 取 result 里 modelUsage 的 contextWindow，
//   autoCompactLimit 取 session.contextUsage 的 autoCompactThreshold。
// - compaction {by}：手动（我们 compact() 起的）是 opendots，CLI 自己的自动压缩是 brain。每次成功的压缩在它之前先推一条
//   item compaction（nativeId 为空），运行时据此记"Claude 在这里压缩了上下文"的标记（m5-spec 2.9，估算从它之后算）。在这次压缩
//   最早的成功迹象上推一次：hook.requested（SessionStart 钩子只在压缩成功后触发，而且在 compact_boundary 之前，V22：PreCompact、
//   SessionStart、PostCompact）、压缩后的估计读数、compaction ok，哪个先到用哪个；补发那条消息因此落在标记之后。
// - reseed.requested：自动压缩后（或者 compact() 没带 reseed）SessionStart 钩子问补什么；respondReseed 回答，runner 最多等 10 秒。
// - limit.reached、retrying、exited（进程意外退出；close() 引起的不推）。
// - 会话中途 init 核对不过（m5-spec 4.4）：runner 按失败结束这一轮（turn.ended failed），发 check.failed，随后退出；
//   这里照推 turn.ended，再推 exited，reason 以协议码开头：`dot_tools_not_locked：…` 或 `mcp_not_connected：…`（后面是给你看的中文）。
//   运行时认这个前缀，Dot 直接进 error，不重起（CLAUDE_DOT_LOCK_EXIT_CODES）。
//
// 补回的内容超过 dotBrain.reseedMaxChars 时，runner 的钩子只回"状态板和记忆索引随后送到"（m5-spec 4.8），这里在那一轮的
// turn.ended 之前用 session.append 追加全文，追加完再推 turn.ended（运行时不用管这件事）。主动压缩只在成功（compaction ok）后
// 追加，每次成功的压缩一次；失败、被打断就不追加。respondReseed 来晚了（runner 已经用了兜底的一句）时同样追加全文。
// 压缩成功后 contextUsage 的精确读数清掉（只剩估算），等下一次真实读数（m5-spec 2.11、4.9）。
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type {
  CostSource,
  DotBrainCapabilities,
  DotBrainContextUsage,
  DotBrainAnswerInput,
  DotBrainDetachedSummaryInput,
  DotBrainDeliverHandle,
  DotBrainDeliverMode,
  DotBrainDriver,
  DotBrainEvent,
  DotBrainItem,
  DotBrainOpenInput,
  DotBrainOpenResult,
  DotBrainSelfCheck,
  DotBrainSession,
  DotBrainSummarizeInput,
  ManagedChild,
  ProcessManager,
  TurnFailureKind,
} from "@opendots/contracts";
import {
  CLAUDE_BUILTIN_TOOLS_2_1_326,
  DOT_MCP_SERVER,
  DOT_TOOL_PREFIX,
  RUNNER_ERRORS,
  type DotSessionOpenParams,
  type InitializeResult,
  type OneshotRunParams,
  type RunnerContextUsage,
  type RunnerLog,
  type RunnerAnswerUsage,
  type RunnerSteerResult,
} from "@opendots/claude-runner/protocol";
import { runnerArgs, runnerProcessEnv, type Timers } from "./launch.ts";
import { RunnerClosedError, RunnerRpc, RunnerRpcError } from "./rpc.ts";
import { DotEventSchema, type DotEvent } from "./schemas.ts";
import { CLAUDE_RUNNER_PROTOCOL_VERSION, claudeVersionLabel, claudeVersionProblem, errorMessage, silentAdapterLogger, type AdapterLogger } from "./versions.ts";

/** Claude 的能力（m5-spec 2.4 的表）。 */
export const CLAUDE_DOT_CAPABILITIES: DotBrainCapabilities = Object.freeze({
  steerWhileToolRunning: true,
  steerSources: "user",
  append: true,
  reseedVia: "hook",
  compactInstructions: true,
  summary: "oneshot_runner",
  appliesContextWindow: false,
});

/**
 * 开会话核对那条不发请求的消息（RunnerDotParams.checkText）：CLI 只有推了消息才发 system/init。它留在记录里，
 * 并进下一条真正发请求的消息，所以写成平台的一句说明，越短越好（每次起进程都多一条）。
 */
export const CLAUDE_DOT_CHECK_TEXT = "（OpenDots 平台：大脑进程已连上，这一条不用回复。）";

/**
 * 会话中途 init 核对不过时 exited.reason 开头的协议码（m5-spec 4.4）。reason 写作 `<协议码>：<给你看的原因>`，
 * 运行时认到这个前缀就让 Dot 直接进 error、不重起。
 */
export const CLAUDE_DOT_LOCK_EXIT_CODES = ["dot_tools_not_locked", "mcp_not_connected"] as const;
export type ClaudeDotLockExitCode = (typeof CLAUDE_DOT_LOCK_EXIT_CODES)[number];

/** 会话中途核对不过时 exited 的 reason。 */
export function claudeDotLockExitReason(code: ClaudeDotLockExitCode, detail: string): string {
  const what =
    code === "mcp_not_connected"
      ? `Claude 和 OpenDots 的 MCP 服务 ${DOT_MCP_SERVER} 断开了，这一轮已经停下`
      : "Claude 的自带工具没有关干净，这一轮已经停下";
  return `${code}：${what}：${detail}`;
}

/** 自动压缩时 PreCompact 钩子并进压缩请求的要求（第一层兜底，m5-spec 4.8）。 */
export const CLAUDE_DOT_PRESERVE_INSTRUCTIONS =
  "压缩时务必保留：在办的任务和各自的进展、还没回复的问题和请求、关键决定和约束、下一步要做的事。状态板和记忆索引会在压缩后补回，不用逐字保留。";

/** open 失败里带 brainError 的两种（运行时按它决定接替会话还是进 error）。 */
export type ClaudeDotBrainErrorKind = "resume_failed" | "config_rejected";

/** open 失败。只有 resume_failed、config_rejected 两种带 brainError，别的运行时退避重试。 */
export class ClaudeDotOpenError extends Error {
  declare readonly brainError?: ClaudeDotBrainErrorKind;
  readonly stderr: string;
  constructor(message: string, opts: { brainError?: ClaudeDotBrainErrorKind; stderr?: string } = {}) {
    super(message);
    this.name = "ClaudeDotOpenError";
    this.stderr = opts.stderr ?? "";
    if (opts.brainError) Object.defineProperty(this, "brainError", { value: opts.brainError, enumerable: true });
  }
}

/** 一次性摘要失败。errorKind 是 budget 时是代理因花费上限拒绝（m5-spec 2.12：不算压缩失败）。 */
export class ClaudeDotSummaryError extends Error {
  readonly errorKind: TurnFailureKind;
  constructor(message: string, errorKind: TurnFailureKind) {
    super(message);
    this.name = "ClaudeDotSummaryError";
    this.errorKind = errorKind;
  }
}

/** 每次 open 前由调用方给的启动参数（条目、认证、代理令牌、设置）。 */
export interface ClaudeDotLaunch {
  runtimeId: string;
  /** DotSession.brainGeneration：进程登记、日志用。 */
  generation: number;
  auth: "api_key" | "subscription";
  /** CLAUDE_CONFIG_DIR：API 密钥时是 `<stateDir>/config`（这里建好，0700），订阅登录时是条目的配置目录。 */
  configDir: string;
  /** 条目指定的 claude 程序；null 用 SDK 自带的。 */
  executable: string | null;
  /** Claude 进程的环境变量白名单（关了代理时含真密钥和上游地址）。runner 自己的环境去掉密钥（runnerProcessEnv，再去掉 secretEnvNames）。 */
  env: Record<string, string>;
  /**
   * env 里只给 Claude 进程、不给 runner 进程的变量名（关了代理时条目的 secretEnv，比如 CLAUDE_CODE_OAUTH_TOKEN）。
   * runnerProcessEnv 只认 `ANTHROPIC_*`、`*_API_KEY`、`CLAUDE_CONFIG_DIR`，别的密钥名靠这里去掉。不给就是没有。
   */
  secretEnvNames?: readonly string[];
  /** 走代理时的地址和令牌；订阅登录、关了代理时为 null。 */
  modelApi: { baseUrl: string; token: string } | null;
  costSource: CostSource;
  /** DotSession.nativeThreadPending：预先生成的会话编号还没确认开成过（m5-spec 2.2）。 */
  nativeThreadPending: boolean;
  /** input.model 为 null 时用的模型（条目的默认模型），也为 null 时交给 CLI。 */
  defaultModel: string | null;
  /** dotBrain.claudeCacheTtl。 */
  cacheTtl: "1h" | "5m";
  /** dotBrain.reseedMaxChars。 */
  reseedMaxChars: number;
  /** dotBrain.toolTimeoutSec × 1000；null 用 CLI 的默认。 */
  mcpTimeoutMs: number | null;
  /** 会话不用了（close、进程退出、打不开）：作废这次发的代理令牌。可以调多次。 */
  release(): void;
}

/** 取启动参数用到的：哪个 Dot、哪个会话（代理令牌绑它）、目录。 */
export type ClaudeDotLaunchInput = Pick<DotBrainOpenInput, "dotId" | "sessionId" | "dirs">;

export interface ClaudeDotDriverDeps {
  processes: ProcessManager;
  /** 跑 runner 的 node。 */
  nodePath: string;
  /** runner 的入口文件。 */
  runnerEntry: string;
  /** 数据目录里装的 SDK 的入口文件；还没装为 null。每次 open 时取（装好以后不用重建驱动）。 */
  sdkEntry: () => string | null;
  /** 取这次 open（或者不开会话的一次性摘要）的启动参数。配置不对抛 ClaudeDotOpenError（brainError: config_rejected）。 */
  launch(input: ClaudeDotLaunchInput): Promise<ClaudeDotLaunch>;
  logger?: AdapterLogger;
  timers?: Timers;
  /** 推入消息的 uuid、新会话的编号；测试用。 */
  uuid?: () => string;
  /** CLAUDE_AGENT_SDK_CLIENT_APP 的版本部分，默认 0.1.0。 */
  clientVersion?: string;
  /** initialize + session.open（含重开）+ contextUsage 的总超时，默认 120 秒。 */
  openTimeoutMs?: number;
  /** 一次性摘要的总超时（dotBrain.summaryTimeoutSec），默认 300 秒。 */
  summaryTimeoutMs?: () => number;
  /** close() 等 session.close 回复的上限，默认 10 秒。 */
  closeTimeoutMs?: number;
  /** 测试用：换掉核对消息、自动压缩的要求的原文。 */
  checkText?: string;
  preserveInstructions?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 冻结的工具集 → CLI 里的全名 `mcp__opendots_dot__<名字>`。 */
export function dotAllowedTools(tools: readonly { name: string }[]): string[] {
  return tools.map((t) => `${DOT_TOOL_PREFIX}${t.name}`);
}

/** 开会话核对（m5-spec 4.4）在适配器这边再核一次：init 列出的工具必须都在 allowedTools 里。 */
export function dotSelfCheck(visible: readonly string[], allowed: readonly string[]): DotBrainSelfCheck {
  const ok = new Set(allowed);
  const extra = visible.filter((t) => !ok.has(t));
  if (extra.length) return { ok: false, message: `Claude 的自带工具没有关干净：init 里多了 ${extra.join("、")}`, visibleTools: [...visible] };
  return { ok: true, message: null, visibleTools: [...visible] };
}

/** runner 的 init 核对错误（session.open 的 dotToolsNotLocked、mcpNotConnected）→ 中文原因。 */
function lockFailureMessage(e: RunnerRpcError): string {
  if (e.code === RUNNER_ERRORS.mcpNotConnected) return `Claude 没有连上 OpenDots 的 MCP 服务 ${DOT_MCP_SERVER}：${e.message}`;
  return `Claude 的自带工具没有关干净，不开会话：${e.message}`;
}

/** runner 进程（会话的和一次性摘要的）的环境：runnerProcessEnv 的规则，再去掉只给 Claude 进程的密钥变量。 */
export function dotRunnerEnv(launch: Pick<ClaudeDotLaunch, "env" | "secretEnvNames">): Record<string, string> {
  const env = runnerProcessEnv(launch.env);
  for (const name of launch.secretEnvNames ?? []) delete env[name];
  return env;
}

function lockFailureTools(e: RunnerRpcError): string[] {
  const d = e.data;
  if (isRecord(d) && Array.isArray(d.tools)) return d.tools.filter((t): t is string => typeof t === "string");
  return [];
}

/** 运行时取消了一次性摘要（DotBrainSummarizeInput.signal）。 */
const SUMMARY_ABORTED_TEXT = "一次性摘要取消了";

function withTimeout<T>(p: Promise<T>, ms: number, timers: Timers, message: string): Promise<T> {
  let timer: unknown;
  const timeout = new Promise<never>((_, reject) => {
    timer = timers.setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer !== undefined) timers.clearTimeout(timer);
  });
}

/** runner 版本上用不了的原因（m5-spec 4.2）：协议不是 2、没有 dot 特性、CLI 找不到或太旧。 */
export function claudeDotVersionProblem(init: InitializeResult, executable: string | null): string | null {
  const p = claudeVersionProblem(init, executable);
  if (p) return p.message;
  if (!init.features?.includes("dot")) {
    return `runner 版本不对，请在条目里重新安装（claude-runner 没有 Dot 模式，核心要协议 ${CLAUDE_RUNNER_PROTOCOL_VERSION} 的 dot 特性）`;
  }
  return null;
}

/** stderr 留最后几行。 */
class StderrTail {
  private readonly lines: string[] = [];
  private partial = "";
  private readonly max: number;
  constructor(max = 40) {
    this.max = max;
  }
  push(chunk: string): string[] {
    const parts = (this.partial + chunk).split("\n");
    this.partial = parts.pop() ?? "";
    const out: string[] = [];
    for (const line of parts) {
      if (line.trim() === "") continue;
      this.lines.push(line);
      out.push(line);
      if (this.lines.length > this.max) this.lines.shift();
    }
    return out;
  }
  text(): string {
    return [...this.lines, this.partial].filter((l) => l !== "").join("\n");
  }
}

function logRunner(logger: AdapterLogger, l: RunnerLog, meta: Record<string, unknown>): void {
  const m: Record<string, unknown> = { ...meta };
  if (l.data !== undefined) m.data = l.data;
  const msg = `claude-runner（Dot）：${l.message}`;
  if (l.level === "error") (logger.error ?? logger.warn).call(logger, msg, m);
  else if (l.level === "warn") logger.warn(msg, m);
  else logger.debug?.(msg, m);
}

interface SessionContext {
  dotId: string;
  generation: number;
  child: ManagedChild;
  processes: ProcessManager;
  logger: AdapterLogger;
  timers: Timers;
  uuid: () => string;
  costSource: CostSource;
  reseedMaxChars: number;
  closeTimeoutMs: number;
  summarize(input: DotBrainSummarizeInput): Promise<string>;
  /** 会话不用了：作废令牌（可以调多次）。 */
  release(): void;
}

type Listener = (e: DotBrainEvent) => void;

/** 一个开着的 Claude 大脑会话（一个 Dot 模式的 runner）。 */
export class ClaudeDotSession implements DotBrainSession {
  readonly capabilities = CLAUDE_DOT_CAPABILITIES;
  readonly rpc: RunnerRpc;
  private readonly ctx: SessionContext;
  private readonly listeners: Listener[] = [];
  private backlog: DotBrainEvent[] = [];
  /** runner 的事件一条接一条处理（turn.ended 之前可能要先追加补回的全文）。 */
  private chain: Promise<void> = Promise.resolve();
  private activeTurnId: string | null = null;
  /** 已经结束的轮次（turn.start 的回复比 turn.ended 晚到时用）。 */
  private readonly endedTurns = new Set<string>();
  /** 这一轮结束后要用 session.append 追加的补回全文。 */
  private readonly pendingAppend: string[] = [];
  /**
   * 主动压缩带来的超长补回内容（钩子只回兜底的一句）：压缩成功了（compaction ok）才排进追加，失败、被打断就丢掉，
   * 这样一次成功的压缩只追加一次，失败的压缩不往没变小的上下文里塞全文。
   */
  private manualReseed: { text: string } | null = null;
  /** 这次压缩的标记条目已经推过了（compaction 事件到了清掉）。 */
  private compactionMarked = false;
  private lastExact: number | null = null;
  private lastWindow: number | null = null;
  private lastLimit: number | null = null;
  private opened = false;
  private closing = false;
  private gone = false;
  private checkFailure: string | null = null;
  private readonly stderr = new StderrTail();

  constructor(ctx: SessionContext) {
    this.ctx = ctx;
    this.rpc = new RunnerRpc(ctx.child, {
      eventSchema: DotEventSchema,
      onNotification: (method, params) => {
        if (method === "event") this.enqueue(params as unknown as DotEvent);
        else if (method === "log") logRunner(ctx.logger, params as RunnerLog, { dotId: ctx.dotId });
      },
      onProtocolError: (message, detail) => ctx.logger.warn(`claude-runner（Dot）：${message}`, { dotId: ctx.dotId, detail }),
    });
    ctx.child.onStderr((chunk) => {
      for (const line of this.stderr.push(chunk)) ctx.logger.debug?.("claude stderr（Dot）", { dotId: ctx.dotId, line });
    });
    void this.rpc.closed.then((info) => this.serial(() => this.onExit(info), "exit"));
  }

  get processId(): string {
    return this.ctx.child.processId;
  }

  stderrText(): string {
    return this.stderr.text();
  }

  /** open() 走完了（之前的退出由 open 自己报错，不推 exited）。 */
  markOpened(window: number | null, limit: number | null): void {
    this.opened = true;
    if (window !== null) this.lastWindow = window;
    if (limit !== null) this.lastLimit = limit;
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
    await this.chain;
    this.requireLive();
    const uuid = this.ctx.uuid();
    if (mode === "turn") {
      if (this.activeTurnId !== null) return { handle: uuid, rejected: "turn_active" };
      try {
        await this.rpc.request("turn.start", { turnId: uuid, text, uuid });
      } catch (e) {
        if (e instanceof RunnerRpcError && e.code === RUNNER_ERRORS.turnActive) return { handle: uuid, rejected: "turn_active" };
        throw this.wrap(e);
      }
      if (!this.endedTurns.has(uuid)) this.activeTurnId = uuid;
      return { handle: uuid };
    }
    const turnId = this.activeTurnId;
    if (turnId === null) return { handle: uuid, rejected: "no_active_turn" };
    let r: RunnerSteerResult;
    try {
      r = await this.rpc.request("turn.steer", { turnId, text, uuid });
    } catch (e) {
      throw this.wrap(e);
    }
    return r === "steered" ? { handle: uuid } : { handle: uuid, rejected: r === "not_steerable" ? "not_steerable" : "no_active_turn" };
  }

  async append(text: string): Promise<void> {
    await this.chain;
    this.requireLive();
    try {
      await this.rpc.request("session.append", { uuid: this.ctx.uuid(), text });
    } catch (e) {
      throw this.wrap(e);
    }
  }

  async compact(instructions: string, reseed: string): Promise<void> {
    await this.chain;
    this.requireLive();
    // 超长的：runner 的钩子按同一个上限只回兜底的一句（m5-spec 4.8），全文等压缩成功后再追加。
    const mine = reseed.length > this.ctx.reseedMaxChars ? { text: reseed } : null;
    const prev = this.manualReseed;
    this.manualReseed = mine;
    try {
      await this.rpc.request("session.compact", { instructions, reseed });
    } catch (e) {
      // 没开成（比如已经有一轮在跑）：还原成之前那次压缩的。
      if (this.manualReseed === mine) this.manualReseed = prev;
      throw this.wrap(e);
    }
  }

  async respondReseed(requestId: string, text: string): Promise<void> {
    this.requireLive();
    try {
      await this.rpc.request("hook.respond", { hookRequestId: requestId, text });
    } catch (e) {
      if (e instanceof RunnerRpcError && e.code === RUNNER_ERRORS.requestNotLive) {
        // 来晚了：runner 已经回了兜底的一句"状态板和记忆索引随后送到"，全文改用追加。
        this.ctx.logger.warn("压缩后补回的内容来晚了，改用追加", { dotId: this.ctx.dotId, requestId });
        this.queueAppend(text);
        return;
      }
      throw this.wrap(e);
    }
    if (text.length > this.ctx.reseedMaxChars) this.queueAppend(text);
  }

  async contextUsage(): Promise<DotBrainContextUsage | null> {
    this.requireLive();
    let usage: RunnerContextUsage;
    try {
      usage = await this.rpc.request("session.contextUsage", {});
    } catch (e) {
      throw this.wrap(e);
    }
    if (usage.isAutoCompactEnabled && usage.autoCompactThreshold !== null && usage.autoCompactThreshold > 0) this.lastLimit = usage.autoCompactThreshold;
    else if (!usage.isAutoCompactEnabled) this.lastLimit = null;
    const window = this.lastWindow ?? (usage.maxTokens > 0 ? usage.maxTokens : null);
    return { contextTokens: this.lastExact, window, autoCompactLimit: this.lastLimit };
  }

  async summarize(input: DotBrainSummarizeInput): Promise<string> {
    if (this.closing || this.gone) throw new Error("Claude 大脑会话已经关闭，不能再生成摘要");
    return this.ctx.summarize(input);
  }

  async interrupt(): Promise<void> {
    const turnId = this.activeTurnId;
    if (turnId === null || this.closing || this.gone || this.rpc.isClosed) return;
    try {
      await this.rpc.request("turn.interrupt", { turnId });
    } catch (e) {
      if (e instanceof RunnerClosedError) return;
      if (e instanceof RunnerRpcError && e.code === RUNNER_ERRORS.notReady) return;
      throw this.wrap(e);
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (!this.rpc.isClosed) {
      await withTimeout(this.rpc.request("session.close", {}), this.ctx.closeTimeoutMs, this.ctx.timers, "session.close 超时").catch(() => {});
    }
    await this.kill();
  }

  /** 结束进程、作废令牌（不推 exited）。 */
  async kill(): Promise<void> {
    this.closing = true;
    try {
      this.ctx.child.closeStdin();
    } catch {
      // 已经关了
    }
    await this.ctx.processes.terminate(this.ctx.child.processId, "stop").catch((e: unknown) => {
      this.ctx.logger.warn(`结束 Claude 大脑进程失败：${errorMessage(e)}`, { dotId: this.ctx.dotId });
    });
    this.ctx.release();
  }

  // ---------- 内部 ----------

  private requireLive(): void {
    if (this.closing) throw new Error("Claude 大脑会话已经关闭");
    if (this.gone || this.rpc.isClosed) throw new RunnerClosedError();
  }

  private wrap(e: unknown): Error {
    if (e instanceof RunnerRpcError) return new Error(e.message);
    return e instanceof Error ? e : new Error(String(e));
  }

  private call(l: Listener, e: DotBrainEvent): void {
    try {
      l(e);
    } catch (err) {
      this.ctx.logger.warn(`Dot 大脑事件监听器出错：${errorMessage(err)}`, { dotId: this.ctx.dotId, type: e.type });
    }
  }

  private emit(e: DotBrainEvent): void {
    if (this.listeners.length === 0) {
      this.backlog.push(e);
      return;
    }
    for (const l of Array.from(this.listeners)) this.call(l, e);
  }

  /** 排进事件处理的队列。队列本身从不失败（deliver 等方法要 await 它）。 */
  private serial(fn: () => void | Promise<void>, what: string): void {
    this.chain = this.chain
      .then(fn)
      .catch((err: unknown) => this.ctx.logger.warn(`处理 claude-runner（Dot）事件出错：${errorMessage(err)}`, { dotId: this.ctx.dotId, type: what }));
  }

  private enqueue(e: DotEvent): void {
    this.serial(() => this.handle(e), e.type);
  }

  /** 补回的全文：没有一轮在跑就立刻追加，否则等这一轮结束（turn.ended 之前）。 */
  private queueAppend(text: string): void {
    this.pendingAppend.push(text);
    if (this.activeTurnId === null) this.serial(() => this.flushAppends(), "append");
  }

  private async flushAppends(): Promise<void> {
    while (this.pendingAppend.length) {
      const text = this.pendingAppend.shift()!;
      if (this.gone || this.rpc.isClosed) return;
      try {
        await this.rpc.request("session.append", { uuid: this.ctx.uuid(), text });
      } catch (e) {
        this.ctx.logger.warn(`追加压缩后补回的全文失败：${errorMessage(e)}`, { dotId: this.ctx.dotId });
      }
    }
  }

  private async handle(e: DotEvent): Promise<void> {
    switch (e.type) {
      case "turn.started":
        if (!this.endedTurns.has(e.turnId)) this.activeTurnId = e.turnId;
        this.emit({ type: "turn.started" });
        return;
      case "turn.ended": {
        this.endedTurns.add(e.turnId);
        if (this.endedTurns.size > 64) this.endedTurns.delete(this.endedTurns.values().next().value as string);
        if (this.activeTurnId === e.turnId) this.activeTurnId = null;
        // 主动压缩的这一轮结束了还没等到成功的 compaction（被打断、出错）：补回内容不追加。
        if (e.turnId.startsWith("compact-")) this.manualReseed = null;
        await this.flushAppends();
        const ev: DotBrainEvent = { type: "turn.ended", status: e.status, errorKind: e.failure?.kind ?? null, message: e.failure?.message ?? null };
        if (this.ctx.costSource === "agent_reported") ev.costUsd = e.costUsd;
        this.emit(ev);
        return;
      }
      case "delivered":
        this.emit({ type: "delivered", handle: e.uuid });
        return;
      case "item":
        this.emit({ type: "item", item: this.item(e.item) });
        return;
      case "usage.updated":
        if (e.window !== null && e.window > 0) this.lastWindow = e.window;
        if (e.autoCompactThreshold !== null && e.autoCompactThreshold > 0) this.lastLimit = e.autoCompactThreshold;
        if (e.source === "result") return;
        if (e.source === "assistant") this.lastExact = e.contextTokens;
        // 压缩后只有 CLI 估的数，在下一次真实读数之前算不知道（m5-spec 2.11、4.9）。
        else if (e.source === "compact_estimate") {
          this.lastExact = null;
          this.markCompaction();
        }
        this.emit({
          type: "usage",
          quality: e.source === "assistant" ? "exact" : "estimate",
          contextTokens: e.contextTokens,
          inputTokens: e.inputTokens,
          outputTokens: e.outputTokens,
          cacheReadTokens: e.cacheReadTokens,
          cacheWriteTokens: e.cacheWriteTokens,
          window: this.lastWindow,
          autoCompactLimit: this.lastLimit,
        });
        return;
      case "compaction":
        if (e.ok) this.lastExact = null;
        if (e.ok) this.markCompaction();
        this.compactionMarked = false;
        if (e.trigger === "manual") {
          const r = this.manualReseed;
          this.manualReseed = null;
          if (e.ok && r) this.queueAppend(r.text);
        }
        this.emit({ type: "compaction", by: e.trigger === "manual" ? "opendots" : "brain", ok: e.ok, preTokens: e.preTokens, postTokensEstimate: e.postTokensEstimate });
        return;
      case "hook.requested":
        this.markCompaction();
        this.emit({ type: "reseed.requested", requestId: e.hookRequestId, trigger: e.trigger });
        return;
      case "account.updated":
        this.emit({ type: "account.updated", usedPercent: e.usedPercent, resetsAt: e.resetsAt, raw: e.raw });
        return;
      case "limit.reached":
        this.emit({ type: "limit.reached", resetsAt: e.resetsAt });
        return;
      case "retrying":
        this.emit({ type: "retrying", attempt: e.attempt });
        return;
      case "check.failed":
        // 会话中途的 init 核对不过（m5-spec 4.4）：runner 已经按失败结束这一轮，随后退出；exited 的 reason 以协议码开头，
        // 运行时据此直接进 error、不重起。
        this.checkFailure = claudeDotLockExitReason(e.code, e.message);
        (this.ctx.logger.error ?? this.ctx.logger.warn).call(this.ctx.logger, this.checkFailure, { dotId: this.ctx.dotId, tools: e.tools });
        return;
    }
  }

  /** 这次压缩的标记条目（m5-spec 2.9），每次压缩只推一条。 */
  private markCompaction(): void {
    if (this.compactionMarked) return;
    this.compactionMarked = true;
    this.emit({ type: "item", item: { kind: "compaction", nativeId: null, text: null, tool: null, data: null } });
  }

  private item(i: Extract<DotEvent, { type: "item" }>["item"]): DotBrainItem {
    if (i.kind === "tool_result") {
      const isError = isRecord(i.data) && i.data.isError === true;
      return { kind: "tool_result", nativeId: i.nativeId, text: i.text, tool: i.tool, data: { content: i.text ?? "", isError } };
    }
    return { kind: i.kind, nativeId: i.nativeId, text: i.text, tool: i.tool, data: i.data };
  }

  private onExit(info: { code: number | null; signal: string | null }): void {
    if (this.gone) return;
    this.gone = true;
    this.activeTurnId = null;
    this.pendingAppend.length = 0;
    this.manualReseed = null;
    this.ctx.release();
    if (this.closing || !this.opened) return;
    const tail = this.stderr.text().split("\n").slice(-3).join("\n");
    const reason = this.checkFailure ?? `claude-runner 已退出（code=${String(info.code)}，signal=${String(info.signal)}）${tail ? `：${tail}` : ""}`;
    this.emit({ type: "exited", code: info.code, reason });
  }
}

export function createClaudeDotDriver(deps: ClaudeDotDriverDeps): DotBrainDriver {
  const logger = deps.logger ?? silentAdapterLogger;
  const timers: Timers = deps.timers ?? { setTimeout, clearTimeout };
  const uuid = deps.uuid ?? randomUUID;
  const openTimeoutMs = deps.openTimeoutMs ?? 120_000;
  const closeTimeoutMs = deps.closeTimeoutMs ?? 10_000;
  const summaryTimeoutMs = deps.summaryTimeoutMs ?? (() => 300_000);
  const clientApp = `opendots/${deps.clientVersion ?? "0.1.0"}`;
  const checkText = deps.checkText ?? CLAUDE_DOT_CHECK_TEXT;
  const preserveInstructions = deps.preserveInstructions ?? CLAUDE_DOT_PRESERVE_INSTRUCTIONS;
  const disallowedTools = [...CLAUDE_BUILTIN_TOOLS_2_1_326];

  /** 起一个 runner（`node <runner 入口> --sdk <SDK 入口文件>`，归属这个 Dot）。 */
  function startRunner(dotId: string, launch: ClaudeDotLaunch, cwd: string, sdk: string): Promise<ManagedChild> {
    return deps.processes.spawn({
      machine: { kind: "local" },
      owner: { kind: "dot", id: dotId },
      agentId: null,
      generation: launch.generation,
      command: deps.nodePath,
      args: runnerArgs(deps.runnerEntry, sdk),
      cwd,
      env: dotRunnerEnv(launch),
    });
  }

  async function stop(child: ManagedChild): Promise<void> {
    try {
      child.closeStdin();
    } catch {
      // 已经关了
    }
    await deps.processes.terminate(child.processId, "stop").catch((e: unknown) => logger.warn(`结束 Claude 大脑进程失败：${errorMessage(e)}`));
  }

  /** 一次性摘要（第二层兜底，m5-spec 4.2）：单独的短命 runner，同样锁工具、同样核对，不挂 MCP、不写会话记录。 */
  async function summarize(dotId: string, launch: ClaudeDotLaunch, input: Pick<DotBrainOpenInput, "dirs" | "effort">, model: string | null, s: DotBrainSummarizeInput): Promise<string> {
    const sdk = deps.sdkEntry();
    if (!sdk) throw new ClaudeDotSummaryError("一次性摘要失败：还没有安装 Claude Agent SDK", "other");
    const signal = s.signal;
    if (signal?.aborted) throw new ClaudeDotSummaryError(SUMMARY_ABORTED_TEXT, "other");
    const child = await startRunner(dotId, launch, input.dirs.cwd, sdk);
    // 运行时不要这次摘要了（暂停、超时、关会话……，m5-spec 2.13）：马上不等，finally 结束这个短命 runner。
    let onAbort: (() => void) | null = null;
    const aborted = new Promise<never>((_, reject) => {
      if (!signal) return;
      onAbort = () => reject(new ClaudeDotSummaryError(SUMMARY_ABORTED_TEXT, "other"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => {});
    const tail = new StderrTail();
    child.onStderr((c) => void tail.push(c));
    const rpc = new RunnerRpc(child, {
      eventSchema: DotEventSchema,
      onNotification: (method, params) => {
        if (method === "log") logRunner(logger, params as RunnerLog, { dotId, oneshot: true });
      },
      onProtocolError: (message, detail) => logger.warn(`claude-runner（一次性摘要）：${message}`, { dotId, detail }),
    });
    const run = async (): Promise<string> => {
      const init = await rpc.request("initialize", { protocolVersion: CLAUDE_RUNNER_PROTOCOL_VERSION, sdkPath: sdk, executable: launch.executable });
      const problem = claudeDotVersionProblem(init, launch.executable);
      if (problem) throw new ClaudeDotSummaryError(`一次性摘要失败：${problem}`, "other");
      const params: OneshotRunParams = {
        model: s.model ?? model,
        effort: s.effort ?? input.effort,
        systemPrompt: s.systemPrompt,
        prompt: s.prompt,
        auth: launch.auth,
        configDir: launch.configDir,
        modelApi: launch.modelApi,
        cwd: input.dirs.cwd,
        env: { ...launch.env },
        tmpDir: input.dirs.tmpDir,
        clientApp,
        checkText,
        disallowedTools: [...disallowedTools],
      };
      const r = await rpc.request("oneshot.run", params);
      if (!r.text.trim()) throw new ClaudeDotSummaryError("一次性摘要没有返回文字", "other");
      return r.text;
    };
    const ms = summaryTimeoutMs();
    try {
      return await withTimeout(Promise.race([run(), aborted]), ms, timers, `一次性摘要超时（${ms} 毫秒）`);
    } catch (e) {
      if (e instanceof ClaudeDotSummaryError) throw e;
      if (e instanceof RunnerRpcError) {
        if (e.code === RUNNER_ERRORS.dotToolsNotLocked) throw new ClaudeDotSummaryError(`一次性摘要的工具锁定核对不过，没有发提示词：${e.message}`, "other");
        if (e.code === RUNNER_ERRORS.oneshotFailed) {
          const kind = isRecord(e.data) && typeof e.data.kind === "string" ? (e.data.kind as TurnFailureKind) : "other";
          throw new ClaudeDotSummaryError(e.message, kind);
        }
        throw new ClaudeDotSummaryError(`一次性摘要失败：${e.message}`, "other");
      }
      const t = tail.text();
      throw new ClaudeDotSummaryError(`一次性摘要失败：${e instanceof RunnerClosedError ? "claude-runner 提前退出" : errorMessage(e)}${t ? `\n${t}` : ""}`, "other");
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      await stop(child);
    }
  }

  /**
   * 不开会话的一次性摘要（DotBrainDriver.summarize）：恢复失败（会话记录不在）时第二层兜底用（m5-spec 2.12、4.10）。现取一份启动参数
   * （经代理的，令牌绑旧会话），跑完作废。和会话上的 summarize 一样锁工具、一样核对，init 不对就不发提示词。
   */
  async function summarizeDetached(input: DotBrainDetachedSummaryInput, s: DotBrainSummarizeInput): Promise<string> {
    if (s.signal?.aborted) throw new ClaudeDotSummaryError(SUMMARY_ABORTED_TEXT, "other");
    let launch: ClaudeDotLaunch;
    try {
      launch = await deps.launch(input);
    } catch (e) {
      throw new ClaudeDotSummaryError(`一次性摘要失败：${errorMessage(e)}`, "other");
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      try {
        launch.release();
      } catch (e) {
        logger.warn(`作废一次性摘要的代理令牌失败：${errorMessage(e)}`, { dotId: input.dotId });
      }
    };
    // 取消了：令牌马上作废（进程还没结束时它的模型请求也过不了代理），进程由 summarize 的 finally 结束。
    s.signal?.addEventListener("abort", release, { once: true });
    try {
      return await summarize(input.dotId, launch, input, input.model ?? launch.defaultModel, s);
    } finally {
      s.signal?.removeEventListener("abort", release);
      release();
    }
  }

  /** 独立纯文本回答：私有空目录由运行时准备，不恢复 Dot 会话，也不连接它的 MCP。 */
  async function answer(input: DotBrainDetachedSummaryInput, s: DotBrainAnswerInput): Promise<string> {
    const signal = s.signal;
    const cancelled = (): Error => new Error("独立回答取消了");
    if (signal?.aborted) throw cancelled();
    const sdk = deps.sdkEntry();
    if (!sdk) throw new Error("独立回答失败：还没有安装 Claude Agent SDK");
    let done = false;
    let launch: ClaudeDotLaunch | null = null;
    let child: ManagedChild | null = null;
    let released = false;
    let stopping: Promise<void> | null = null;
    const release = (): void => {
      if (!launch || released) return;
      released = true;
      try { launch.release(); }
      catch (e) { logger.warn(`作废独立回答的代理令牌失败：${errorMessage(e)}`, { dotId: input.dotId }); }
    };
    const cleanup = async (): Promise<void> => {
      release();
      if (child) { stopping ??= stop(child); await stopping; }
    };
    const active = (): void => { if (done || signal?.aborted) throw cancelled(); };
    let rejectUsage!: (e: unknown) => void;
    const usageFailed = new Promise<never>((_, reject) => { rejectUsage = reject; });
    let onAbort: (() => void) | null = null;
    const aborted = new Promise<never>((_, reject) => {
      if (!signal) return;
      onAbort = () => { done = true; release(); reject(cancelled()); };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const run = async (): Promise<string> => {
      try {
        active();
        launch = await deps.launch(input);
        active();
        if (launch.auth === "api_key") fs.mkdirSync(launch.configDir, { recursive: true, mode: 0o700 });
        child = await startRunner(input.dotId, launch, input.dirs.cwd, sdk);
        active();
        const rpc = new RunnerRpc(child, {
          onNotification: (method, params) => {
            if (method === "log") logRunner(logger, params as RunnerLog, { dotId: input.dotId, answer: true });
            if (method === "answer.usage") {
              // 代理计价以代理账本为准；SDK 只在 agent_reported 模式提供花费。
              const { costUsd, ...tokens } = params as RunnerAnswerUsage;
              const usage: RunnerAnswerUsage = { ...tokens };
              if (launch?.costSource === "agent_reported" && costUsd !== undefined) usage.costUsd = costUsd;
              if (Object.keys(usage).length) {
                try { s.onUsage(usage); }
                catch (e) { done = true; release(); rejectUsage(e); }
              }
            }
          },
          onProtocolError: (message) => logger.warn(`claude-runner（独立回答）：${message}`, { dotId: input.dotId }),
        });
        const init = await rpc.request("initialize", { protocolVersion: CLAUDE_RUNNER_PROTOCOL_VERSION, sdkPath: sdk, executable: launch.executable });
        active();
        const problem = claudeDotVersionProblem(init, launch.executable);
        if (problem) throw new Error(`独立回答失败：${problem}`);
        if (!init.features?.includes("detached_answer")) throw new Error("Claude runner 不支持独立回答，请重新安装运行时");
        await rpc.request("answer.prepare", {
          model: s.model ?? input.model ?? launch.defaultModel,
          effort: s.effort ?? input.effort,
          systemPrompt: s.systemPrompt,
          auth: launch.auth,
          configDir: launch.configDir,
          modelApi: launch.modelApi,
          cwd: input.dirs.cwd,
          env: { ...launch.env },
          tmpDir: input.dirs.tmpDir,
          clientApp, checkText, disallowedTools: [...disallowedTools],
        });
        active();
        // 工具核对已成功；最后一次可抛错授权复核和发送之间没有异步操作。
        s.beforeSend();
        active();
        const result = await rpc.request("answer.run", { prompt: s.prompt });
        active();
        if (!result.text.trim()) throw new Error("独立回答没有返回文字");
        return result.text;
      } finally {
        // launch/spawn 在取消或超时之后才完成也必须收回资源。
        await cleanup();
      }
    };
    const ms = summaryTimeoutMs();
    try {
      return await withTimeout(Promise.race([run(), aborted, usageFailed]), ms, timers, `独立回答超时（${ms} 毫秒）`);
    } finally {
      done = true;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      await cleanup();
    }
  }

  async function open(input: DotBrainOpenInput): Promise<{ session: DotBrainSession; result: DotBrainOpenResult }> {
    const resume = input.nativeThreadId;
    const what = resume ? "恢复 Claude 大脑会话失败" : "打开 Claude 大脑会话失败";
    const sdk = deps.sdkEntry();
    if (!sdk) throw new ClaudeDotOpenError(`${what}：还没有安装 Claude Agent SDK`, { brainError: "config_rejected" });
    const launch = await deps.launch(input);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      try {
        launch.release();
      } catch (e) {
        logger.warn(`作废 Claude 大脑的代理令牌失败：${errorMessage(e)}`, { dotId: input.dotId });
      }
    };
    try {
      if (launch.auth === "api_key") fs.mkdirSync(launch.configDir, { recursive: true, mode: 0o700 });
    } catch (e) {
      release();
      throw new ClaudeDotOpenError(`${what}：建不了 Claude 的配置目录：${errorMessage(e)}`);
    }
    const model = input.model ?? launch.defaultModel;
    const allowed = dotAllowedTools(input.tools);
    let child: ManagedChild;
    try {
      child = await startRunner(input.dotId, launch, input.dirs.cwd, sdk);
    } catch (e) {
      release();
      throw new ClaudeDotOpenError(`${what}：起不来 claude-runner：${errorMessage(e)}`);
    }
    const session = new ClaudeDotSession({
      dotId: input.dotId,
      generation: launch.generation,
      child,
      processes: deps.processes,
      logger,
      timers,
      uuid,
      costSource: launch.costSource,
      reseedMaxChars: launch.reseedMaxChars,
      closeTimeoutMs,
      summarize: (s) => summarize(input.dotId, launch, input, model, s),
      release,
    });
    const rpc = session.rpc;
    const params = (sessionId: string | null, resumeId: string | null): DotSessionOpenParams => ({
      role: "dot",
      dotId: input.dotId,
      generation: launch.generation,
      cwd: input.dirs.cwd,
      model,
      reasoningEffort: input.effort,
      env: { ...launch.env },
      tmpDir: input.dirs.tmpDir,
      mcpServers: [{ name: DOT_MCP_SERVER, url: input.mcp.url, bearerToken: input.mcp.token }],
      sessionId,
      resume: resumeId ? { nativeThreadId: resumeId } : null,
      auth: launch.auth,
      configDir: launch.configDir,
      // 订阅登录不走代理（m4-spec 5.5）。
      modelApi: launch.auth === "api_key" ? launch.modelApi : null,
      clientApp,
      dot: {
        systemPrompt: input.systemPrompt,
        allowedTools: allowed,
        disallowedTools: [...disallowedTools],
        preserveInstructions,
        cacheTtl: launch.cacheTtl,
        reseedMaxChars: launch.reseedMaxChars,
        checkText,
        mcpTimeoutMs: launch.mcpTimeoutMs,
      },
    });
    type Opened = { nativeThreadId: string; tools: string[]; version: string | null; window: number | null; limit: number | null } | { lock: RunnerRpcError; nativeThreadId: string };
    const run = async (): Promise<Opened> => {
      const init = await rpc.request("initialize", { protocolVersion: CLAUDE_RUNNER_PROTOCOL_VERSION, sdkPath: sdk, executable: launch.executable });
      const problem = claudeDotVersionProblem(init, launch.executable);
      if (problem) throw new ClaudeDotOpenError(`${what}：${problem}`, { brainError: "config_rejected" });
      const version = claudeVersionLabel(init);
      const id = resume ?? uuid();
      let r: { nativeThreadId: string; tools?: string[] | undefined };
      try {
        r = await rpc.request("session.open", resume ? params(null, resume) : params(id, null));
      } catch (e) {
        if (!(e instanceof RunnerRpcError)) throw e;
        if (e.code === RUNNER_ERRORS.dotToolsNotLocked || e.code === RUNNER_ERRORS.mcpNotConnected) return { lock: e, nativeThreadId: id };
        if (e.code !== RUNNER_ERRORS.sessionNotFound) throw e;
        if (!launch.nativeThreadPending) {
          throw new ClaudeDotOpenError(`${what}：找不到 Claude 会话 ${id} 的记录（${e.message}）`, { brainError: "resume_failed", stderr: session.stderrText() });
        }
        // 预先生成的编号还没开成过（m5-spec 2.2）：用同一个编号新开。
        logger.warn("预先生成的 Claude 会话编号还没开成过，用同一个编号新开", { dotId: input.dotId, nativeThreadId: id });
        try {
          r = await rpc.request("session.open", params(id, null));
        } catch (e2) {
          if (e2 instanceof RunnerRpcError && (e2.code === RUNNER_ERRORS.dotToolsNotLocked || e2.code === RUNNER_ERRORS.mcpNotConnected)) return { lock: e2, nativeThreadId: id };
          throw e2;
        }
      }
      let window: number | null = null;
      let limit: number | null = null;
      try {
        const u = await rpc.request("session.contextUsage", {});
        if (u.maxTokens > 0) window = u.maxTokens;
        if (u.isAutoCompactEnabled && u.autoCompactThreshold !== null && u.autoCompactThreshold > 0) limit = u.autoCompactThreshold;
      } catch (e) {
        logger.warn(`开会话后查上下文用量失败：${errorMessage(e)}`, { dotId: input.dotId });
      }
      return { nativeThreadId: r.nativeThreadId, tools: r.tools ?? [], version, window, limit };
    };
    try {
      const opening = run();
      opening.catch(() => {}); // 超时之后它还可能失败，避免未处理的拒绝
      const o = await withTimeout(opening, openTimeoutMs, timers, `${what}：超时（${openTimeoutMs} 毫秒）`);
      if ("lock" in o) {
        // init 核对不过（m5-spec 4.4）：失败即关闭，照样返回，由运行时报出原因。
        await session.kill();
        const selfCheck: DotBrainSelfCheck = { ok: false, message: lockFailureMessage(o.lock), visibleTools: lockFailureTools(o.lock) };
        return { session, result: { nativeThreadId: o.nativeThreadId, contextWindow: null, autoCompactLimit: null, selfCheck, costSource: launch.costSource, version: null } };
      }
      const selfCheck = dotSelfCheck(o.tools, allowed);
      if (!selfCheck.ok) {
        await session.kill();
        return { session, result: { nativeThreadId: o.nativeThreadId, contextWindow: null, autoCompactLimit: null, selfCheck, costSource: launch.costSource, version: o.version } };
      }
      session.markOpened(o.window, o.limit);
      return {
        session,
        result: { nativeThreadId: o.nativeThreadId, contextWindow: o.window, autoCompactLimit: o.limit, selfCheck, costSource: launch.costSource, version: o.version },
      };
    } catch (e) {
      await session.kill();
      if (e instanceof ClaudeDotOpenError) throw e;
      const reason = e instanceof RunnerClosedError ? "claude-runner 提前退出" : errorMessage(e);
      logger.warn(what, { dotId: input.dotId, error: reason });
      const tail = session.stderrText();
      throw new ClaudeDotOpenError(`${what}：${reason}${tail ? `\n${tail}` : ""}`, { stderr: tail });
    }
  }

  return { kind: "claude", capabilities: CLAUDE_DOT_CAPABILITIES, open, summarize: summarizeDetached, answer };
}
