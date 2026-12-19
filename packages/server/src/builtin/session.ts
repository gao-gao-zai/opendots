// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-C，D-356～D-363）：平台进程内的 AgentSession 实现（基于 pi-agent-core + pi-ai）。
// 负责模型循环、流式输出、按代持久化的会话记录与恢复、上下文 85% 提醒/满额自动汇报、请求数与时长上限、
// 工具单次批准交互、以及 measured 花费记账。
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  Agent as PiAgent,
  type AgentEvent as PiAgentEvent,
  type AgentMessage,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  isContextOverflow,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolName } from "@opendots/builtin-toolhost/protocol";
import {
  ids as cmdIds,
  type AgentEvent,
  type AgentPreset,
  type AgentSession,
  type AgentSpend,
  type DriverItem,
  type DriverRequest,
  type ManagedExit,
  type OutputDelta,
  type RequestResponse,
  type SteerResult,
} from "@opendots/contracts";
import { redactApprovalContext } from "../approval-review/redact-context.ts";
import { abortedStream, costOf, estimateContextTokens, usageTokens } from "../dot/stream.ts";
import type { Logger } from "../process/api.ts";
import type { Clock, CommandSink, Paths } from "../types.ts";
import { ApprovalError, approvalFingerprint } from "./approvals.ts";
import type { ManagedToolHost } from "./host-manager.ts";
import { buildBuiltinSystemPrompt, contextWarningPrompt } from "./prompt.ts";
import { createBuiltinTools, submitBuiltinReport, type ToolApprovalResult } from "./tools.ts";

export interface BuiltinTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_TIMERS: BuiltinTimers = {
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 上下文达到此比例时通过 steer 提醒模型尽快收尾汇报（Spec 6.4）。 */
export const CONTEXT_WARN_FRACTION = 0.85;

export interface BuiltinSessionDeps {
  agentId: string;
  generation: number;
  nativeThreadId: string;
  preset: AgentPreset;
  root: string;
  executionKind: "workspace" | "host";
  developerInstructions: string;
  stateDir: string | null;
  resume: boolean;
  host: ManagedToolHost;
  model: Model<any>;
  apiKey?: string;
  reasoning?: string | null;
  contextWindow?: number | null;
  priceRef?: string | null;
  maxModelRequests: number;
  maxDurationMin: number;
  sink: CommandSink;
  clock: Clock;
  paths: Pick<Paths, "reportsDir">;
  streamSimple?: StreamFn;
  timers?: BuiltinTimers;
  redactText?: (text: string) => string;
  getPlatformStatus?: () => Promise<string> | string;
  logger?: Logger;
}

interface PendingApproval {
  requestId: string;
  approvalId: string;
  tool: ToolName;
  driverRequest: DriverRequest;
  resolve: (result: ToolApprovalResult) => void;
  cleanup?: () => void;
}

interface ActiveTurn {
  turnId: string;
  abort: AbortController;
  durationTimer: unknown | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  spendSeq: number;
  spendChain: Promise<void>;
  contextWarned: boolean;
  reportSubmitted: boolean;
  interrupted: boolean;
  limitHit: { kind: "requests" | "duration" | "context_full"; message: string } | null;
  lastAssistantText: string;
  currentAssistantItemId: string | null;
  currentAssistantNativeId: string | null;
  done: Promise<void>;
}

interface PersistedTranscript {
  version: 1;
  nativeThreadId: string;
  messages: AgentMessage[];
}

let compatStreamSimple: StreamFn | null = null;
async function defaultStreamSimple(): Promise<StreamFn> {
  if (!compatStreamSimple) {
    const mod = await import("@earendil-works/pi-ai/compat");
    compatStreamSimple = (model, context, options) => mod.streamSimple(model, context, options);
  }
  return compatStreamSimple;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function extractAssistantText(msg: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text" && block.text) parts.push(block.text);
  }
  return parts.join("");
}

/** 清理恢复的消息历史：移除尾部的失败/中止 assistant 消息，并为悬空的 toolCall 补上错误结果。 */
function sanitizeRestoredMessages(messages: readonly AgentMessage[], nowMs: number): AgentMessage[] {
  const out: AgentMessage[] = [...messages];
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last && last.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
      out.pop();
    } else {
      break;
    }
  }
  // 检查末尾 assistant 消息是否有尚未收到 toolResult 的 toolCall
  let lastAssistantIdx = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
    if (out[i]?.role === "user") break;
  }
  if (lastAssistantIdx >= 0) {
    const assistant = out[lastAssistantIdx] as AssistantMessage;
    const answered = new Set<string>();
    for (let i = lastAssistantIdx + 1; i < out.length; i++) {
      const m = out[i];
      if (m?.role === "toolResult") answered.add((m as ToolResultMessage).toolCallId);
    }
    for (const block of assistant.content) {
      if (block.type === "toolCall" && !answered.has(block.id)) {
        const synthetic: ToolResultMessage = {
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: "上次会话在该工具完成前已中断或重启，结果未知；请先核实当前状态后再决定是否重试。" }],
          isError: true,
          timestamp: nowMs,
        };
        out.push(synthetic);
      }
    }
  }
  return out;
}

export async function loadBuiltinTranscript(stateDir: string | null, nowMs: number): Promise<AgentMessage[]> {
  if (!stateDir) return [];
  const file = path.join(stateDir, "transcript.json");
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedTranscript>;
    if (parsed?.version !== 1 || !Array.isArray(parsed.messages)) return [];
    return sanitizeRestoredMessages(parsed.messages as AgentMessage[], nowMs);
  } catch {
    return [];
  }
}

async function saveBuiltinTranscript(
  stateDir: string | null,
  nativeThreadId: string,
  messages: readonly AgentMessage[],
  redact?: (s: string) => string,
): Promise<void> {
  if (!stateDir) return;
  await mkdir(stateDir, { recursive: true });
  const file = path.join(stateDir, "transcript.json");
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  const payload: PersistedTranscript = { version: 1, nativeThreadId, messages: [...messages] };
  const raw = JSON.stringify(payload);
  await writeFile(tmp, redact ? redact(raw) : raw, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
}

export class BuiltinSession implements AgentSession {
  readonly nativeThreadId: string;

  readonly #deps: BuiltinSessionDeps;
  readonly #timers: BuiltinTimers;
  readonly #redact: (s: string) => string;
  readonly #contextWindow: number;
  readonly #agent: PiAgent;
  readonly #eventListeners: ((event: AgentEvent, seq: number) => void)[] = [];
  readonly #outputListeners: ((delta: OutputDelta) => void)[] = [];
  readonly #exitListeners: ((info: { code: number | null; signal: string | null }) => void)[] = [];
  readonly #backlog: [AgentEvent, number][] = [];
  readonly #pendingApprovals = new Map<string, PendingApproval>();
  readonly #sessionAllowedTools = new Set<ToolName>();

  #seq = 0;
  #reqSeq = 0;
  #msgSeq = 0;
  #sessionCostUsd = 0;
  #activeTurn: ActiveTurn | null = null;
  #closed = false;
  #hostExited = false;
  #hostCleanupFailure: string | null = null;
  #exitInfo: { code: number | null; signal: string | null } | null = null;
  #persistChain: Promise<void> = Promise.resolve();
  #closePromise: Promise<void> | null = null;

  constructor(deps: BuiltinSessionDeps, baseStreamSimple: StreamFn, restoredMessages: AgentMessage[]) {
    this.#deps = deps;
    this.nativeThreadId = deps.nativeThreadId;
    this.#timers = deps.timers ?? DEFAULT_TIMERS;
    this.#redact = deps.redactText ?? ((s: string) => s);
    this.#contextWindow = deps.contextWindow ?? deps.model.contextWindow ?? 0;

    const tools = createBuiltinTools({
      agentId: deps.agentId,
      generation: deps.generation,
      preset: deps.preset,
      root: deps.root,
      host: deps.host,
      sink: deps.sink,
      clock: deps.clock,
      paths: deps.paths,
      redactText: this.#redact,
      currentTurnId: () => this.#activeTurn?.turnId ?? null,
      requestApproval: (req) => this.#requestToolApproval(req),
      emitItem: (item) => {
        this.#emit({ type: "item.updated", turnId: this.#activeTurn?.turnId ?? null, item });
      },
      emitOutput: (delta) => this.#emitOutput(delta),
      onReportSubmitted: () => {
        if (this.#activeTurn) this.#activeTurn.reportSubmitted = true;
      },
      getPlatformStatus: deps.getPlatformStatus,
      beforeToolExecution: () => this.#persistTranscript(true),
    });

    const systemPrompt = buildBuiltinSystemPrompt({
      preset: deps.preset,
      root: deps.root,
      sandboxed: deps.host.sandboxed,
      sandboxStatus: deps.host.sandboxStatus,
      network: deps.host.network,
      effectiveNetwork: deps.host.effectiveNetwork,
      executionKind: deps.executionKind,
      developerInstructions: deps.developerInstructions,
      toolNames: tools.map((t) => t.name),
      maxModelRequests: deps.maxModelRequests,
      maxDurationMin: deps.maxDurationMin,
    });

    const thinkingLevel: ThinkingLevel =
      deps.reasoning && (THINKING_LEVELS as readonly string[]).includes(deps.reasoning)
        ? (deps.reasoning as ThinkingLevel)
        : "off";

    this.#agent = new PiAgent({
      initialState: {
        systemPrompt,
        model: deps.model,
        tools,
        thinkingLevel,
        messages: restoredMessages,
      },
      streamFn: (model, context, options) => this.#streamRequest(baseStreamSimple, model, context, options),
      getApiKey: () => deps.apiKey,
      sessionId: this.nativeThreadId,
      // 顺序执行工具，与工具宿主单活跃调用约束保持一致
      toolExecution: "sequential",
    });

    this.#agent.subscribe((ev) => this.#onPiEvent(ev));

    // 发送初始 session.updated（若监听器尚未挂载则进入 backlog）
    this.#emit({
      type: "session.updated",
      status: "ready",
      nativeThreadId: this.nativeThreadId,
      model: deps.model.id,
      sandbox: deps.host.sandboxStatus,
      sandboxMatches: true,
      message: null,
    });

    // 监听受管工具宿主退出：无论意外退出还是停机，都确保清理在途审批与通知退出
    void deps.host.treeGone.then(
      (exit) => this.#onHostExit(exit),
      (error: unknown) => this.#onHostCleanupFailure(error),
    );
  }

  static async create(deps: BuiltinSessionDeps): Promise<BuiltinSession> {
    const base = deps.streamSimple ?? (await defaultStreamSimple());
    const restored = deps.resume ? await loadBuiltinTranscript(deps.stateDir, deps.clock.nowMs()) : [];
    return new BuiltinSession(deps, base, restored);
  }

  onEvent(listener: (event: AgentEvent, seq: number) => void): void {
    this.#eventListeners.push(listener);
    if (this.#backlog.length > 0) {
      const pending = this.#backlog.splice(0);
      for (const [ev, seq] of pending) this.#callEventListener(listener, ev, seq);
    }
  }

  onOutput(listener: (delta: OutputDelta) => void): void {
    this.#outputListeners.push(listener);
  }

  onExit(listener: (info: { code: number | null; signal: string | null }) => void): void {
    if (this.#exitInfo) {
      listener(this.#exitInfo);
      return;
    }
    this.#exitListeners.push(listener);
  }

  async startTurn(input: { turnId: string; text: string }): Promise<void> {
    if (this.#closed || this.#hostExited) {
      throw new Error("内置轻量助手会话已关闭");
    }
    if (this.#activeTurn) {
      throw new Error(`已有进行中的轮次 ${this.#activeTurn.turnId}`);
    }

    const abort = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    const turn: ActiveTurn = {
      turnId: input.turnId,
      abort,
      durationTimer: null,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      spendSeq: 0,
      spendChain: Promise.resolve(),
      contextWarned: false,
      reportSubmitted: false,
      interrupted: false,
      limitHit: null,
      lastAssistantText: "",
      currentAssistantItemId: null,
      currentAssistantNativeId: null,
      done,
    };

    const durationMs = Math.max(1, this.#deps.maxDurationMin) * 60_000;
    turn.durationTimer = this.#timers.setTimeout(() => {
      if (this.#activeTurn !== turn || turn.limitHit || turn.interrupted) return;
      turn.limitHit = {
        kind: "duration",
        message: `超过单次派活最长时长限制（${this.#deps.maxDurationMin} 分钟）`,
      };
      this.#expirePendingApprovals("已超过单次派活最长时长限制");
      turn.abort.abort();
      this.#agent.abort();
      void this.#deps.host.cancelActive().catch(() => {});
    }, durationMs);

    this.#activeTurn = turn;
    this.#emit({
      type: "turn.updated",
      turnId: input.turnId,
      status: "running",
      nativeTurnId: input.turnId,
    });

    // 在后台运行模型循环，startTurn 立即返回以符合 AgentSession 契约
    void this.#runTurn(turn, input.text)
      .catch((err: unknown) => {
        this.#emit({
          type: "turn.terminal",
          turnId: turn.turnId,
          nativeTurnId: turn.turnId,
          status: "failed",
          failure: { kind: "other", message: this.#redact(errMessage(err)).slice(0, 1000) },
        });
      })
      .finally(() => {
        if (turn.durationTimer !== null) this.#timers.clearTimeout(turn.durationTimer);
        if (this.#activeTurn === turn) this.#activeTurn = null;
        resolveDone();
      });
  }

  async steer(input: { turnId: string; text: string }): Promise<SteerResult> {
    if (this.#closed || this.#hostExited) return "no_active_turn";
    const turn = this.#activeTurn;
    if (!turn || turn.turnId !== input.turnId) return "no_active_turn";
    this.#agent.steer({ role: "user", content: input.text, timestamp: this.#deps.clock.nowMs() });
    return "steered";
  }

  async interrupt(input: { turnId: string }): Promise<void> {
    const turn = this.#activeTurn;
    if (!turn || turn.turnId !== input.turnId) return;
    turn.interrupted = true;
    this.#expirePendingApprovals("本轮已被中断");
    turn.abort.abort();
    this.#agent.abort();
    await this.#deps.host.cancelActive().catch(() => {});
  }

  async respond(input: { requestId: string; response: RequestResponse }): Promise<void> {
    const pending = this.#pendingApprovals.get(input.requestId);
    if (!pending) {
      throw new Error(`批准请求 ${input.requestId} 已不存在或不再等待回复`);
    }
    if (input.response.kind !== "decision") {
      throw new Error("内置轻量助手审批只接受 decision 回复");
    }
    const optionId = input.response.optionId;
    const allowSession = optionId === "allow_session";
    const allowOnce = optionId === "allow_once";

    if (allowSession && !this.#deps.host.sandboxed) {
      throw new ApprovalError("session_allow_forbidden", "没有系统沙箱时不能使用“本会话都允许”，请逐条批准或拒绝");
    }

    const granted = allowOnce || (allowSession && this.#deps.host.sandboxed);
    if (!granted && optionId !== "deny") {
      throw new ApprovalError("not_approved", `不支持的审批选项：${optionId}`);
    }

    // 经 ApprovalBinder 原子确认（无沙箱会话放行已被上方及 binder 双重拒绝）
    this.#deps.host.approvals.decide(pending.approvalId, granted ? "allow_once" : "deny");
    if (allowSession && this.#deps.host.sandboxed) {
      this.#sessionAllowedTools.add(pending.tool);
    }

    this.#pendingApprovals.delete(input.requestId);
    pending.cleanup?.();
    this.#emit({
      type: "request.updated",
      turnId: this.#activeTurn?.turnId ?? null,
      request: { ...pending.driverRequest, status: "resolved" },
    });

    pending.resolve(
      granted
        ? { approved: true, approvalId: pending.approvalId }
        : { approved: false, reason: this.#redact(input.response.reason?.trim() || `用户拒绝了 ${pending.tool} 工具调用`) },
    );
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = (async () => {
      this.#closed = true;
      const turn = this.#activeTurn;
      if (turn) {
        turn.interrupted = true;
        this.#expirePendingApprovals("会话已关闭");
        turn.abort.abort();
        this.#agent.abort();
      }
      let stopError: unknown;
      try { await this.#deps.host.stop("stop"); }
      catch (error) { stopError = error; this.#onHostCleanupFailure(error); }
      if (turn) await turn.done.catch(() => {});
      await this.#persistChain.catch(() => {});
      if (stopError !== undefined) throw stopError;
      if (this.#hostCleanupFailure !== null) throw new Error(this.#hostCleanupFailure);
    })();
    return this.#closePromise;
  }

  // ---------- 内部：模型循环 ----------

  async #runTurn(turn: ActiveTurn, text: string): Promise<void> {
    let promptError: unknown = null;
    try {
      await this.#agent.prompt({
        role: "user",
        content: text,
        timestamp: this.#deps.clock.nowMs(),
      });
    } catch (err) {
      promptError = err;
    } finally {
      if (turn.durationTimer !== null) {
        this.#timers.clearTimeout(turn.durationTimer);
        turn.durationTimer = null;
      }
    }

    // 等待在途的花费记账完成
    await turn.spendChain.catch(() => {});

    const msgs = this.#agent.state.messages;
    const last = this.#lastAssistant(msgs);
    if (!turn.limitHit && last && last.stopReason === "error" && isContextOverflow(last, this.#contextWindow)) {
      turn.limitHit = {
        kind: "context_full",
        message: "上下文已用满模型窗口，轻量助手不做压缩，已停止本轮并自动汇报",
      };
    }

    // 持久化当前会话历史（含清理后的消息，便于下次恢复）
    await this.#persistTranscript(true);

    // 结算最终 measured 花费（complete: true）
    if (turn.requests > 0) {
      await this.#recordTurnSpend(turn, true);
    }

    // 触发上下文满/超限时若模型未提交汇报，则自动生成一份 partial 汇报（Spec 6.4）
    if (turn.limitHit && !turn.reportSubmitted) {
      await this.#submitAutoLimitReport(turn).catch((e) => {
        this.#deps.logger?.warn("内置轻量助手自动汇报失败", {
          agentId: this.#deps.agentId,
          turnId: turn.turnId,
          error: errMessage(e),
        });
      });
    }

    // 发出 turn.terminal
    if (turn.interrupted) {
      this.#emit({
        type: "turn.terminal",
        turnId: turn.turnId,
        nativeTurnId: turn.turnId,
        status: "interrupted",
        failure: null,
      });
    } else if (this.#hostExited && !this.#closed) {
      this.#emit({
        type: "turn.terminal",
        turnId: turn.turnId,
        nativeTurnId: turn.turnId,
        status: "failed",
        failure: { kind: "other", message: this.#hostCleanupFailure ?? "内置工具宿主进程异常退出" },
      });
    } else if (turn.limitHit) {
      this.#emit({
        type: "turn.terminal",
        turnId: turn.turnId,
        nativeTurnId: turn.turnId,
        status: "failed",
        failure: {
          kind: turn.limitHit.kind === "context_full" ? "context" : "other",
          message: turn.limitHit.message,
        },
      });
    } else if (promptError) {
      this.#emit({
        type: "turn.terminal",
        turnId: turn.turnId,
        nativeTurnId: turn.turnId,
        status: "failed",
        failure: { kind: "other", message: this.#redact(errMessage(promptError)).slice(0, 1000) },
      });
    } else if (last && last.stopReason === "error") {
      this.#emit({
        type: "turn.terminal",
        turnId: turn.turnId,
        nativeTurnId: turn.turnId,
        status: "failed",
        failure: { kind: "other", message: this.#redact(last.errorMessage ?? "模型调用失败").slice(0, 1000) },
      });
    } else {
      this.#emit({
        type: "turn.terminal",
        turnId: turn.turnId,
        nativeTurnId: turn.turnId,
        status: "completed",
        failure: null,
      });
    }

    if (this.#activeTurn === turn) {
      this.#activeTurn = null;
    }
  }

  #streamRequest(
    base: StreamFn,
    model: Model<any>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
  ): ReturnType<StreamFn> {
    const now = this.#deps.clock.nowMs();
    const turn = this.#activeTurn;
    if (!turn || turn.interrupted || this.#closed || this.#hostExited) {
      return abortedStream(model, "会话已中断或关闭", now);
    }
    if (turn.limitHit) {
      return abortedStream(model, turn.limitHit.message, now);
    }
    if (turn.requests >= this.#deps.maxModelRequests) {
      turn.limitHit = {
        kind: "requests",
        message: `达到单次派活模型请求上限（${this.#deps.maxModelRequests} 次）`,
      };
      return abortedStream(model, turn.limitHit.message, now);
    }

    if (this.#contextWindow > 0) {
      const estimate = estimateContextTokens(context.messages);
      if (estimate >= this.#contextWindow) {
        turn.limitHit = {
          kind: "context_full",
          message: `上下文估算约 ${estimate} tokens，已用满模型窗口（${this.#contextWindow}），已停下并自动汇报`,
        };
        return abortedStream(model, turn.limitHit.message, now);
      }
      if (!turn.contextWarned && estimate >= Math.floor(this.#contextWindow * CONTEXT_WARN_FRACTION)) {
        turn.contextWarned = true;
        this.#agent.steer({
          role: "user",
          content: contextWarningPrompt(estimate, this.#contextWindow),
          timestamp: now,
        });
      }
    }

    turn.requests += 1;
    const signal = options?.signal ? AbortSignal.any([options.signal, turn.abort.signal]) : turn.abort.signal;
    const out = base(model, context, { ...options, signal, sessionId: this.nativeThreadId });

    const track = (stream: AssistantMessageEventStream): AssistantMessageEventStream => {
      const p = stream
        .result()
        .then(
          (msg) => this.#afterModelResponse(turn, model, msg),
          () => {},
        )
        .catch((err: unknown) => {
          this.#deps.logger?.warn("内置轻量助手记录用量失败", {
            agentId: this.#deps.agentId,
            error: errMessage(err),
          });
        });
      turn.spendChain = turn.spendChain.then(() => p);
      return stream;
    };

    return out instanceof Promise ? out.then(track) : track(out);
  }

  async #afterModelResponse(turn: ActiveTurn, model: Model<any>, msg: AssistantMessage): Promise<void> {
    const u = msg.usage;
    if (!u) return;
    const reqCost = costOf(model, u);
    turn.inputTokens += u.input;
    turn.outputTokens += u.output;
    turn.cacheReadTokens += u.cacheRead;
    turn.cacheWriteTokens += u.cacheWrite;
    turn.costUsd += reqCost;
    this.#sessionCostUsd += reqCost;

    const ctxTokens = usageTokens(u);
    this.#emit({
      type: "usage.updated",
      contextTokens: ctxTokens > 0 ? ctxTokens : null,
      isEstimate: false,
      totalTokens: turn.inputTokens + turn.outputTokens + turn.cacheReadTokens + turn.cacheWriteTokens,
      window: this.#contextWindow > 0 ? this.#contextWindow : null,
      costUsd: this.#sessionCostUsd,
    });

    // 若真实读数已达 85% 阈值且尚未提醒，立刻排一条收尾提醒
    if (this.#contextWindow > 0 && !turn.contextWarned && ctxTokens >= Math.floor(this.#contextWindow * CONTEXT_WARN_FRACTION)) {
      turn.contextWarned = true;
      this.#agent.steer({
        role: "user",
        content: contextWarningPrompt(ctxTokens, this.#contextWindow),
        timestamp: this.#deps.clock.nowMs(),
      });
    }

    await this.#recordTurnSpend(turn, false);
  }

  async #recordTurnSpend(turn: ActiveTurn, complete: boolean): Promise<void> {
    const seq = ++turn.spendSeq;
    const spend: AgentSpend = {
      seq,
      requests: turn.requests,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      cacheReadTokens: turn.cacheReadTokens,
      cacheWriteTokens: turn.cacheWriteTokens,
      cacheWrite1hTokens: 0,
      model: this.#deps.model.id,
      costUsd: turn.costUsd,
      source: "measured",
      priceRef: this.#deps.priceRef ?? null,
      complete,
    };
    const outcome = await this.#deps.sink.submit({
      commandId: cmdIds.spendRecord(turn.turnId, seq),
      actor: "runtime",
      issuedAt: this.#deps.clock.now(),
      body: {
        type: "agent.spend.record",
        payload: {
          agentId: this.#deps.agentId,
          turnId: turn.turnId,
          spend,
        },
      },
    });
    if (outcome.status === "rejected") {
      this.#deps.logger?.warn("内置轻量助手记录花费被拒绝", {
        agentId: this.#deps.agentId,
        turnId: turn.turnId,
        message: outcome.message,
      });
    }
  }

  async #submitAutoLimitReport(turn: ActiveTurn): Promise<void> {
    const reason = turn.limitHit?.message ?? "已达到运行上限";
    const summaryTail = turn.lastAssistantText.trim()
      ? `\n最近进展：${turn.lastAssistantText.trim().slice(-600)}`
      : "";
    await submitBuiltinReport({
      agentId: this.#deps.agentId,
      generation: this.#deps.generation,
      requestSeq: `builtin-auto-${turn.turnId}`,
      report: {
        status: "partial",
        summary: `因达到限制自动停止：${reason}${summaryTail}`,
        changes: "",
        openIssues: reason,
        decisionsNeeded: "",
      },
      sink: this.#deps.sink,
      clock: this.#deps.clock,
      paths: this.#deps.paths,
      redactText: this.#redact,
    });
    turn.reportSubmitted = true;
  }

  // ---------- 内部：PiAgent 流式事件映射 ----------

  #onPiEvent(ev: PiAgentEvent): void {
    const turn = this.#activeTurn;
    if (!turn) return;

    if (ev.type === "message_start" && ev.message.role === "assistant") {
      const nativeId = `msg_${++this.#msgSeq}`;
      const itemId = `itm:builtin:${this.#deps.agentId}:${this.#deps.generation}:${nativeId}`;
      turn.currentAssistantNativeId = nativeId;
      turn.currentAssistantItemId = itemId;
      return;
    }

    if (ev.type === "message_update" && ev.message.role === "assistant") {
      const itemId = turn.currentAssistantItemId;
      if (!itemId) return;
      const ae = ev.assistantMessageEvent;
      if (ae.type === "text_delta" && ae.delta) {
        this.#emitOutput({ itemId, kind: "assistant_text", chunk: this.#redact(ae.delta) });
      } else if (ae.type === "thinking_delta" && ae.delta) {
        this.#emitOutput({ itemId, kind: "reasoning", chunk: this.#redact(ae.delta) });
      }
      return;
    }

    if (ev.type === "message_end" && ev.message.role === "assistant") {
      const msg = ev.message as AssistantMessage;
      const text = this.#redact(extractAssistantText(msg));
      if (text.trim()) {
        turn.lastAssistantText = text;
        const nativeId = turn.currentAssistantNativeId ?? `msg_${++this.#msgSeq}`;
        const itemId = turn.currentAssistantItemId ?? `itm:builtin:${this.#deps.agentId}:${this.#deps.generation}:${nativeId}`;
        const item: DriverItem = {
          id: itemId,
          nativeId,
          type: "assistant_message",
          status: msg.stopReason === "error" ? "failed" : "completed",
          text,
          command: null,
          cwd: null,
          exitCode: null,
          output: null,
          files: null,
          requestId: null,
        };
        this.#emit({ type: "item.updated", turnId: turn.turnId, item });
      }
      turn.currentAssistantItemId = null;
      turn.currentAssistantNativeId = null;
      void this.#persistTranscript();
    }
  }

  // ---------- 内部：工具审批 ----------

  #requestToolApproval(input: {
    tool: ToolName;
    args: Record<string, unknown>;
    title: string;
    body: string;
    itemNativeId: string;
    signal?: AbortSignal;
  }): Promise<ToolApprovalResult> {
    if (this.#closed || this.#hostExited || input.signal?.aborted) {
      return Promise.resolve({ approved: false, reason: "工具调用已取消" });
    }

    // 审核必须看到与执行批准绑定的完整参数；不能用路径摘要代替写入内容，或静默丢弃无法序列化的值。
    let approvalArguments: Record<string, unknown>;
    let originalFingerprint: string;
    try {
      approvalArguments = JSON.parse(JSON.stringify(input.args)) as Record<string, unknown>;
      originalFingerprint = approvalFingerprint(input.tool, input.args);
      if (!approvalArguments || typeof approvalArguments !== "object" || Array.isArray(approvalArguments)
        || approvalFingerprint(input.tool, approvalArguments) !== originalFingerprint) {
        return Promise.resolve({ approved: false, reason: "无法完整提供本次工具参数，拒绝执行" });
      }
    } catch {
      return Promise.resolve({ approved: false, reason: "无法完整提供本次工具参数，拒绝执行" });
    }

    // 核对原始 Binder 参数之后再脱敏证据副本，确保排队哈希与入库后的审核上下文一致。
    // 实际执行参数及其原始指纹保持绑定；脱敏不能改变执行内容。
    let approvalTitle: string;
    let approvalBody: string;
    try {
      approvalArguments = redactApprovalContext(approvalArguments, this.#redact) as Record<string, unknown>;
      approvalTitle = redactApprovalContext(input.title, this.#redact) as string;
      approvalBody = redactApprovalContext(input.body, this.#redact) as string;
      if (redactApprovalContext(originalFingerprint, this.#redact) !== originalFingerprint) {
        return Promise.resolve({ approved: false, reason: "无法安全提供本次审核参数，拒绝执行" });
      }
    } catch {
      return Promise.resolve({ approved: false, reason: "无法安全提供本次审核参数，拒绝执行" });
    }

    // 仅在有系统沙箱且用户本会话已对同类工具点过“本会话都允许”时免卡片，但仍经 ApprovalBinder 单次签发消费
    if (this.#deps.host.sandboxed && this.#sessionAllowedTools.has(input.tool)) {
      const issued = this.#deps.host.issueApproval(input.tool, input.args);
      this.#deps.host.approvals.decide(issued.approvalId, "allow_once");
      return Promise.resolve({ approved: true, approvalId: issued.approvalId });
    }

    const issued = this.#deps.host.issueApproval(input.tool, input.args);
    const requestId = `req:builtin:${this.#deps.agentId}:${this.#deps.generation}:${++this.#reqSeq}`;
    const sandboxed = this.#deps.host.sandboxed;

    // D-358 / Spec 6.3：无系统沙箱时绝不提供“本会话都允许”选项
    const uiOptions = sandboxed
      ? [
          { id: "allow_once", label: "允许这一次" },
          { id: "allow_session", label: "本会话都允许" },
          { id: "deny", label: "拒绝" },
        ]
      : [
          { id: "allow_once", label: "允许这一次" },
          { id: "deny", label: "拒绝" },
        ];
    const nativeOptions = sandboxed
      ? [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "allow_session", kind: "allow_always" },
          { optionId: "deny", kind: "reject_once" },
        ]
      : [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ];

    const driverRequest: DriverRequest = {
      id: requestId,
      kind: "agent_approval",
      status: "pending",
      nativeMethod: "builtin/tool_approval",
      nativeParams: {
        sandboxed,
        tool: input.tool,
        arguments: approvalArguments,
        argumentFingerprint: issued.fingerprint,
        options: nativeOptions,
      },
      title: approvalTitle,
      body: approvalBody,
      hasFullText: true,
      isBlocking: true,
      options: uiOptions,
      itemNativeId: input.itemNativeId,
      grantsNetwork: input.tool === "run" && !sandboxed,
    };

    return new Promise<ToolApprovalResult>((resolve) => {
      const onAbort = () => {
        const p = this.#pendingApprovals.get(requestId);
        if (!p) return;
        this.#pendingApprovals.delete(requestId);
        p.cleanup?.();
        this.#emit({
          type: "request.updated",
          turnId: this.#activeTurn?.turnId ?? null,
          request: { ...driverRequest, status: "expired" },
        });
        resolve({ approved: false, reason: "工具调用已取消" });
      };

      const signal = input.signal;
      signal?.addEventListener("abort", onAbort, { once: true });

      this.#pendingApprovals.set(requestId, {
        requestId,
        approvalId: issued.approvalId,
        tool: input.tool,
        driverRequest,
        resolve,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      });

      this.#emit({
        type: "request.updated",
        turnId: this.#activeTurn?.turnId ?? null,
        request: driverRequest,
      });
    });
  }

  #expirePendingApprovals(reason: string): void {
    const entries = [...this.#pendingApprovals.values()];
    this.#pendingApprovals.clear();
    for (const p of entries) {
      p.cleanup?.();
      this.#emit({
        type: "request.updated",
        turnId: this.#activeTurn?.turnId ?? null,
        request: { ...p.driverRequest, status: "expired" },
      });
      p.resolve({ approved: false, reason });
    }
  }

  // ---------- 内部：退出与持久化 ----------

  #onHostCleanupFailure(error: unknown): void {
    this.#hostCleanupFailure ??= this.#redact(`沙箱清理未能确认完成，保留占用与工作副本：${errMessage(error)}`);
    this.#deps.logger?.warn("内置沙箱清理失败", { agentId: this.#deps.agentId, error: this.#hostCleanupFailure });
    // This closes the logical session only. ProcessManager keeps the running
    // process record and workspace lock when its pre-publish barrier rejects.
    this.#onHostExit({ code: null, signal: null });
  }

  #onHostExit(exit: ManagedExit): void {
    if (this.#hostExited) return;
    this.#hostExited = true;
    this.#expirePendingApprovals("工具宿主已退出");
    const turn = this.#activeTurn;
    if (turn) {
      turn.abort.abort();
      this.#agent.abort();
    }
    this.#emit({
      type: "session.updated",
      status: "exited",
      nativeThreadId: this.nativeThreadId,
      model: this.#deps.model.id,
      sandbox: this.#deps.host.sandboxStatus,
      sandboxMatches: true,
      message: this.#hostCleanupFailure ?? (this.#closed ? null : "内置工具宿主进程已退出"),
    });
    const info = { code: exit.code, signal: exit.signal };
    this.#exitInfo = info;
    for (const l of this.#exitListeners.splice(0)) {
      try {
        l(info);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  #persistTranscript(strict = false): Promise<void> {
    const snapshot = [...this.#agent.state.messages];
    const saving = this.#persistChain.then(() =>
      saveBuiltinTranscript(this.#deps.stateDir, this.nativeThreadId, snapshot, this.#redact),
    );
    this.#persistChain = saving.catch((err: unknown) => {
      this.#deps.logger?.warn("内置轻量助手保存会话记录失败", {
        agentId: this.#deps.agentId,
        error: errMessage(err),
      });
    });
    return strict ? saving : this.#persistChain;
  }

  #lastAssistant(messages: readonly AgentMessage[]): AssistantMessage | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") return messages[i] as AssistantMessage;
    }
    return null;
  }

  #emit(event: AgentEvent): void {
    const seq = ++this.#seq;
    if (this.#eventListeners.length === 0) {
      this.#backlog.push([event, seq]);
      return;
    }
    for (const l of this.#eventListeners) this.#callEventListener(l, event, seq);
  }

  #callEventListener(listener: (event: AgentEvent, seq: number) => void, event: AgentEvent, seq: number): void {
    try {
      listener(event, seq);
    } catch (err) {
      this.#deps.logger?.warn("内置轻量助手事件监听器异常", {
        agentId: this.#deps.agentId,
        type: event.type,
        error: errMessage(err),
      });
    }
  }

  #emitOutput(delta: OutputDelta): void {
    for (const l of this.#outputListeners) {
      try {
        l(delta);
      } catch {
        // 忽略输出监听器异常
      }
    }
  }
}

export function generateBuiltinThreadId(sessionId?: string): string {
  return sessionId || `bt_${randomUUID()}`;
}

export type { Message };
