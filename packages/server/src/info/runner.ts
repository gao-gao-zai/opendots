// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集的运行器（m2-spec 4.1–4.6）：在平台进程里用 pi-agent-core 的 Agent 跑一个只读的小循环。
// runInfoTask 永不抛错：异常、abort、超时、到上限都在内部收住，返回 completed / failed / stopped 和累计用量。
// 执行器对非致命异常会重试，每次从头搜索、重新花钱，还会覆盖日志，所以这里绝不把异常抛出去。
import { pathToFileURL } from "node:url";
import { Agent as PiAgent, type AgentMessage, type AgentTool, type AfterToolCallContext, type AfterToolCallResult, type BeforeToolCallContext, type BeforeToolCallResult, type StreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  cleanupSessionResources,
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { emptyInfoUsage, ids, type Command, type EffectResultOf, type InfoFailureKind, type InfoMcpChange, type InfoResult, type InfoTask, type Settings } from "@opendots/contracts";
import { escapeEnvelope, nonceFromBytes, workspaceOrderProblem, wrapToolContent } from "@opendots/core";
import { realTimers } from "../dot/deps.ts";
import { abortedStream, costOf, estimateContextTokens } from "../dot/stream.ts";
import { InfoBudget } from "./budget.ts";
import type { InfoEffectDeps } from "./deps.ts";
import { InfoTaskFiles } from "./files.ts";
import { InfoScopeError } from "./local/scope.ts";
import { guardedFetch } from "./net/fetcher.ts";
import { buildInfoQuestion, buildInfoSystemPrompt, finalNotice } from "./prompt.ts";
import type { InfoToolContext, InfoToolSet } from "./provider.ts";
import { fitInfoResult, infoResultStoreMax, renderInfoResultText } from "./result.ts";
import { enabledSources, type SearchSource } from "./search/index.ts";
import { clipExternal, externalOf, isNotSent, isPlatformResult, LIMIT_TEXT, platformResult } from "./tool-results.ts";
import { webToolProvider } from "./web/provider.ts";
import type { HtmlConversion } from "./html.ts";
import { HTML_WORKER_SLOTS, runWorkerJob } from "./worker-run.ts";
import { layout } from "../runtime/layout.ts";

export type InfoRunResult = EffectResultOf<"info.run">;

export const DEFAULT_INFO_RETRY_DELAYS_MS = [2000, 8000, 30000];
export const HTML_TIMEOUT_MS = 10_000;
/** 上下文估算超过模型窗口的这个比例，就要求立即交回（m2-spec 4.6"约八成"）。 */
export const CONTEXT_FINAL_FRACTION = 0.8;
/** 用时到了时限的这个比例，就要求立即交回。 */
export const TIME_FINAL_FRACTION = 0.8;
const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** 中止之后等 Agent 停下的最长时间（工具不理 signal 时不至于卡住结算）。 */
const IDLE_GRACE_MS = 5000;
/** 结束时关工具（MCP 连接等）、等最后几次提交的最长时间：对方不响应时不至于让这次动作永远结算不了。 */
const CLOSE_GRACE_MS = 5000;
/** 失败原因的字数上限（里面可能夹着供应商、MCP 服务的错误文字）。 */
const FAILURE_MAX_CHARS = 2000;
// 交回的结果的存储上限放在 result.ts（info_read 读不到 result.md 时的说明也要用），这里转出去给测试用。
export { INFO_RESULT_STORE_MAX_CHARS } from "./result.ts";

/** 等 p，最多 ms 毫秒（不管 p 成败）。返回 p 是否按时结束。 */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

let compatStreamSimple: StreamFn | null = null;
async function defaultStreamSimple(): Promise<StreamFn> {
  if (!compatStreamSimple) {
    const mod = await import("@earendil-works/pi-ai/compat");
    compatStreamSimple = (model, context, options) => mod.streamSimple(model, context, options);
  }
  return compatStreamSimple;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const OUTBOUND = (tool: string) => tool === "web_search" || tool === "fetch_url" || tool.startsWith("mcp__");

/** 深度替换所有字符串（脱敏 + 转义信封标记）。 */
function mapStrings<T>(v: T, f: (s: string) => string): T {
  if (typeof v === "string") return f(v) as T;
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f)) as T;
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapStrings(x, f);
    return out as T;
  }
  return v;
}

/** 日志里的参数：脱敏，太长的截断。 */
function logParams(v: unknown, redact: (s: string) => string): unknown {
  const r = mapStrings(v, redact);
  const s = JSON.stringify(r) ?? "null";
  return s.length > 4000 ? { truncated: true, json: s.slice(0, 4000) } : r;
}

/**
 * 日志分两层（外发计数的规则，网页按它数）：
 * - 工具层：运行器在工具调用结束时写的那一条，tool 是工具名（web_search、fetch_url、mcp__<服务>__<工具>、本地读取的工具、submit_result），
 *   params 是模型给的参数。一次外发的工具调用算一次，只数这一层里 outbound 为 true 的。
 * - 明细：工具执行中写的（抓取的每一跳 fetch_hop、MCP 的 mcp_call / mcp_result、连接和准备的记录……），
 *   params 里带 level: "detail"，属于某次工具调用的另带 parent: <那次的工具名>。明细的 outbound 只说明"这一跳确实连出去了"，
 *   不再单独计一次外发。分层看 tool 名就够（明细的 tool 不会是工具名）；level 是给读日志的人看的标记。
 */
export const LOG_DETAIL = "detail";

function detailParams(d: Record<string, unknown>, redact: (s: string) => string): Record<string, unknown> {
  const p = logParams(d, redact);
  // 太长的明细整个截成 { truncated, json }：parent 照样放在外面，网页按它把明细挂到那次工具调用下面
  const parent = typeof d.parent === "string" ? { parent: redact(d.parent) } : {};
  return { ...(p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : { value: p }), ...parent, level: LOG_DETAIL };
}

function contentText(content: readonly { type: string; text?: string }[] | undefined): string {
  return (content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

function lastAssistant(messages: readonly AgentMessage[]): AssistantMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") return m as AssistantMessage;
  }
  return null;
}

/** 核对 local 模式的范围（m2-spec 4.3 第 3 条"开始时重新核对"）。返回不满足的原因，或者 null。 */
export function checkLocalScope(task: InfoTask, store: InfoEffectDeps["store"]): string | null {
  const dot = store.get("dots", task.dotId);
  if (!dot) return "发起它的 Dot 不存在了";
  const roots = task.scope.roots;
  if (roots.length === 0) return "没有可读的根目录";
  if (dot.role === "chief") {
    const allowed = store.settings().info.allowedDirs;
    for (const r of roots) if (!allowed.includes(r)) return `目录 ${r} 已经不在允许读取的目录（settings.info.allowedDirs）里了`;
    return null;
  }
  if (task.scope.workspaceIds.length === 0) return "没有可读的工作区";
  const paths = new Set<string>();
  for (const wsId of task.scope.workspaceIds) {
    const ws = store.get("workspaces", wsId);
    if (!ws) return `工作区 ${wsId} 不存在了`;
    const mismatch = workspaceOrderProblem(store, wsId, task.workOrderId, task.dotId);
    if (mismatch) return mismatch;
    if (ws.status !== "ready") return `工作区 ${wsId} 现在不是 ready（${ws.status}）`;
    if (!dot.projectIds.includes(ws.projectId)) return `工作区 ${wsId} 已经不属于这个 Dot 绑定的项目`;
    if (!roots.includes(ws.path)) return `工作区 ${wsId} 的路径变了`;
    paths.add(ws.path);
  }
  for (const r of roots) if (!paths.has(r)) return `根目录 ${r} 不对应任何选定的工作区`;
  return null;
}

interface StopInfo {
  kind: InfoFailureKind;
  message: string;
}

function failed(kind: InfoFailureKind, message: string, usage = emptyInfoUsage()): InfoRunResult {
  return { status: kind === "stopped" ? "stopped" : "failed", failure: { kind, message }, partial: null, usage } as InfoRunResult;
}

class InfoRun {
  private readonly budget: InfoBudget;
  private readonly files: InfoTaskFiles;
  private readonly abort = new AbortController();
  private readonly timers;
  private readonly delays: number[];
  private readonly redact: (s: string) => string;
  private readonly nonce: string;
  private readonly startedMs: number;
  private stopInfo: StopInfo | null = null;
  private submitted: InfoResult | null = null;
  private agent: PiAgent | null = null;
  private model: Model<any> | null = null;
  private contextWindow = 0;
  private hardFraction = 0.95;
  private readonly sets: InfoToolSet[] = [];
  private readonly pending = new Set<Promise<unknown>>();
  private completedRequests = 0;
  private consecutiveFailures = 0;
  private steered = false;
  private softDeadline = false;
  private handles: unknown[] = [];
  private sleeping: { handle: unknown; resolve: (ok: boolean) => void } | null = null;
  private readonly starts = new Map<string, { name: string; args: unknown }>();
  /** 过了 beforeToolCall、真的交给工具执行的调用。没过的（参数不对、到上限、任务已结束）什么都没发出去，日志不标外发。 */
  private readonly admitted = new Set<string>();
  /** 远程 MCP 服务上勾选的工具变了的（按服务编号，以最后一次为准），进 info.run 结果的 mcpChanged。 */
  private readonly mcpChanges = new Map<string, InfoMcpChange>();
  private offOuter: (() => void) | null = null;

  private readonly task: InfoTask;
  private readonly deps: InfoEffectDeps;
  private readonly outer: AbortSignal;

  constructor(task: InfoTask, deps: InfoEffectDeps, outer: AbortSignal) {
    this.task = task;
    this.deps = deps;
    this.outer = outer;
    this.budget = new InfoBudget(task.limits);
    this.files = new InfoTaskFiles(deps.dataDir, task.id, () => deps.clock.now());
    this.timers = deps.timers ?? realTimers;
    this.delays = deps.retryDelaysMs ?? DEFAULT_INFO_RETRY_DELAYS_MS;
    // 已知密钥之外，再过一遍这个任务跑着时清除过的泄露值（purge.ts；没清除过时什么都不做）
    this.redact = (s) => this.files.scrubText(deps.redact(s));
    this.nonce = nonceFromBytes(deps.randomBytes(8));
    this.startedMs = deps.clock.nowMs();
  }

  async run(): Promise<InfoRunResult> {
    try {
      return await this.runInner();
    } catch (e) {
      // 兜底：按"其他错误"结算，绝不抛出去。
      this.stop("other", `信息搜集出错：${errText(e)}`);
      return await this.finish();
    } finally {
      // finish 里已经 close 过；这里兜底 finish 自己出错的情况：不然这个任务的写入者一直登记着（files.ts），
      // 之后每次清除泄露都把它当成还在跑的任务。不等它：写盘卡住时 finish 已经按时限放弃等待了。
      void this.files.close();
    }
  }

  private async runInner(): Promise<InfoRunResult> {
    const task = this.task;
    const onOuter = () => this.stop("stopped", "已停止");
    if (this.outer.aborted) onOuter();
    else {
      this.outer.addEventListener("abort", onOuter, { once: true });
      this.offOuter = () => this.outer.removeEventListener("abort", onOuter);
    }
    if (this.stopInfo) return this.finish();

    if (task.mode === "local") {
      if (!this.deps.localTools) {
        this.stop("other", "本地读取还没接上");
        return this.finish();
      }
      const bad = checkLocalScope(task, this.deps.store);
      if (bad) {
        this.stop("other", `读取范围不对：${bad}`);
        return this.finish();
      }
    }

    let resolved: { model: Model<any>; apiKey?: string };
    try {
      resolved = await this.deps.resolveModel(task.model);
    } catch (e) {
      this.stop("model", `信息搜集模型用不了：${errText(e)}`);
      return this.finish();
    }
    if (this.stopInfo) return this.finish();
    const settings = this.deps.store.settings();
    this.model = resolved.model;
    this.contextWindow = task.model.contextWindow ?? resolved.model.contextWindow ?? 0;
    this.hardFraction = settings.usage.hardFraction;
    const base = this.deps.streamSimple ?? (await defaultStreamSimple());

    // 时限：到八成要求交回，到了就中止（failure.timeout）。
    const totalMs = task.limits.timeoutMin * 60_000;
    this.handles.push(this.timers.setTimeout(() => (this.softDeadline = true), Math.floor(totalMs * TIME_FINAL_FRACTION)));
    this.handles.push(this.timers.setTimeout(() => this.stop("timeout", `超过时限 ${task.limits.timeoutMin} 分钟`), totalMs));

    const ctx = this.toolContext(settings);
    const sources: SearchSource[] = [];
    const tools: AgentTool<any>[] = [];
    if (task.mode === "web") {
      sources.push(
        ...enabledSources(settings, {
          revealSecret: (n) => this.deps.revealSecret(n),
          env: this.deps.env,
          override: this.deps.searchSource,
          native: {
            resolveModel: async () => resolved,
            streamSimple: base,
            beforeRequest: () => this.nativeRefusal(),
            afterRequest: (msg, model) => this.afterRequest(msg, model, true),
            now: () => this.deps.clock.nowMs(),
          },
          ...(this.deps.tlsCa ? { ca: this.deps.tlsCa } : {}),
        }),
      );
      const web = await webToolProvider({
        sources,
        fetch: (url, maxBytes, signal, onHop) =>
          guardedFetch(url, maxBytes, signal, {
            policy: this.deps.ssrf,
            env: this.deps.env,
            onHop,
            ...(this.deps.lookup ? { lookup: this.deps.lookup } : {}),
            ...(this.deps.tlsCa ? { ca: this.deps.tlsCa } : {}),
          }),
        convertHtml: (html, baseUrl, signal, maxChars) =>
          // worker 入口问 layout（m6-spec 4.3）：打成单文件后原来的 new URL("./worker.ts", import.meta.url) 指到 app/worker.ts，起不来
          runWorkerJob<HtmlConversion>(pathToFileURL(this.deps.infoWorker ?? layout().infoWorker), { kind: "html", html, baseUrl, maxChars }, {
            timeoutMs: this.deps.htmlTimeoutMs ?? HTML_TIMEOUT_MS,
            signal,
            slots: HTML_WORKER_SLOTS,
          }),
        savePage: (meta, md) => this.files.writePage(meta, md),
        now: () => this.deps.clock.now(),
      })(ctx);
      this.sets.push(web);
      tools.push(...web.tools);
      if (this.deps.mcpTools) {
        try {
          const mcp = await this.deps.mcpTools(ctx);
          this.sets.push(mcp);
          tools.push(...mcp.tools.filter((t) => t.name.startsWith("mcp__")));
        } catch (e) {
          // MCP 服务连不上：这次没有 MCP 工具，任务照常跑。
          this.files.log({ tool: "mcp_setup", params: { level: LOG_DETAIL }, resultChars: 0, durationMs: 0, outbound: false, error: this.redact(errText(e)).slice(0, 1000) });
          this.deps.logger?.warn("信息搜集：MCP 工具准备失败", { infoTaskId: task.id, error: this.redact(errText(e)) });
        }
      }
    } else {
      try {
        const local = await this.deps.localTools!(ctx);
        this.sets.push(local);
        tools.push(...local.tools);
      } catch (e) {
        // 读取范围不满足（根目录不在允许的目录里、指向禁读的位置……）：按失败结束，原因写进 failure
        this.stop("other", e instanceof InfoScopeError ? `读取范围不对：${this.redact(e.message)}` : `本地读取准备失败：${this.redact(errText(e))}`);
        return this.finish();
      }
    }
    if (this.stopInfo) return this.finish();
    const seen = new Set<string>(["submit_result"]);
    const finalTools = tools.filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true)));
    finalTools.push(this.submitTool());

    const agent = new PiAgent({
      initialState: {
        systemPrompt: buildInfoSystemPrompt(task, this.nonce, { sources: sources.map((s) => ({ id: s.id, label: s.label })), toolNames: finalTools.map((t) => t.name) }),
        model: resolved.model,
        tools: finalTools,
        thinkingLevel: task.model.reasoning && (THINKING_LEVELS as readonly string[]).includes(task.model.reasoning) ? (task.model.reasoning as ThinkingLevel) : "off",
      },
      streamFn: (model, context, options) => this.streamRequest(base, model, context, options),
      getApiKey: () => resolved.apiKey,
      beforeToolCall: async (c) => this.beforeToolCall(c),
      afterToolCall: async (c) => this.afterToolCall(c),
      finishTurn: (turn) => this.finishTurn(turn.context.messages),
      sessionId: task.id,
      toolExecution: "parallel",
    });
    this.agent = agent;
    agent.subscribe((e) => {
      if (e.type === "tool_execution_start") this.starts.set(e.toolCallId, { name: e.toolName, args: e.args });
      else if (e.type === "tool_execution_end") this.logTool(e.toolCallId, e.toolName, e.result, e.isError, e.durationMs ?? 0);
    });
    if (this.stopInfo) return this.finish();

    try {
      await agent.prompt({ role: "user", content: buildInfoQuestion(task, this.nonce), timestamp: this.deps.clock.nowMs() });
    } catch (e) {
      this.stop("other", `信息搜集出错：${errText(e)}`);
    }
    for (;;) {
      if (this.stopInfo || this.submitted) break;
      const last = lastAssistant(agent.state.messages);
      if (!last || last.stopReason !== "error") break;
      if (isContextOverflow(last, this.contextWindow)) {
        this.stop("limit", "上下文超出了模型窗口");
        break;
      }
      const delay = this.delays[this.consecutiveFailures - 1];
      if (!isRetryableAssistantError(last) || delay === undefined) {
        this.stop("model", `模型调用失败：${this.redact(last.errorMessage ?? "未知错误").slice(0, 1000)}`);
        break;
      }
      // 退避重试：移出失败的那条，过一会儿接着跑（m1-spec 3.7）。每次重试都计入请求数和花费。
      agent.state.messages = agent.state.messages.slice(0, agent.state.messages.lastIndexOf(last));
      if (!(await this.sleep(delay))) break;
      try {
        await agent.continue();
      } catch (e) {
        this.stop("other", `信息搜集出错：${errText(e)}`);
      }
    }
    return this.finish();
  }

  // ================= 工具 =================

  private toolContext(settings: Settings): InfoToolContext {
    return {
      task: this.task,
      settings,
      dataDir: this.deps.dataDir,
      signal: this.abort.signal,
      redact: this.redact,
      net: { env: this.deps.env, ...(this.deps.tlsCa ? { ca: this.deps.tlsCa } : {}) },
      log: (entry) => {
        const d = entry.detail ?? {};
        this.files.log({
          tool: entry.kind,
          // 工具写的都是明细（见 LOG_DETAIL）
          params: detailParams(d, this.redact),
          resultChars: 0,
          durationMs: 0,
          outbound: d.outbound === true,
          error: typeof d.error === "string" ? this.redact(d.error).slice(0, 1000) : null,
        });
      },
      budget: { take: (kind, n) => this.budget.take(kind, n) },
      reportMcpChange: (change) => {
        this.mcpChanges.set(change.serverId, {
          serverId: change.serverId,
          serverLabel: change.serverLabel,
          tools: change.tools.map((t) => ({ name: t.name, reason: t.reason })),
        });
      },
    };
  }

  private submitTool(): AgentTool<any> {
    return {
      name: "submit_result",
      label: "submit_result",
      description: "交回结果，调了这次任务就结束。findings 每条写明依据的来源编号（sources 的 n）；查不到的写进 gaps；不要编造来源。",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "结论，直接回答问题" },
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: { claim: { type: "string" }, sourceRefs: { type: "array", items: { type: "integer" } } },
              required: ["claim", "sourceRefs"],
            },
          },
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: {
                n: { type: "integer" },
                kind: { type: "string", enum: ["url", "file", "mcp"] },
                ref: { type: "string" },
                title: { type: "string" },
              },
              required: ["n", "kind", "ref", "title"],
            },
          },
          gaps: { type: "array", items: { type: "string" } },
        },
        required: ["summary"],
      },
      execute: async (_id: string, p: { summary: string; findings?: InfoResult["findings"]; sources?: InfoResult["sources"]; gaps?: string[] }) => {
        const clean = (s: string) => escapeEnvelope(this.redact(String(s)));
        this.submitted = {
          summary: clean(p.summary ?? ""),
          findings: (p.findings ?? []).map((f) => ({ claim: clean(f.claim), sourceRefs: (f.sourceRefs ?? []).filter((n) => Number.isInteger(n)) })),
          sources: (p.sources ?? []).map((s) => ({ n: Math.floor(s.n), kind: s.kind, ref: clean(s.ref), title: clean(s.title ?? "") })),
          gaps: (p.gaps ?? []).map(clean),
          submitted: true,
          truncated: false,
        };
        return { ...platformResult("已收到结果，任务结束。"), terminate: true };
      },
    };
  }

  private async beforeToolCall(c: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined> {
    if (c.toolCall.name === "submit_result") return undefined;
    if (this.stopInfo) return { block: true, reason: "任务已经结束。" };
    if (!this.budget.admitToolCall()) return { block: true, reason: LIMIT_TEXT };
    this.admitted.add(c.toolCall.id);
    return undefined;
  }

  private async afterToolCall(c: AfterToolCallContext): Promise<AfterToolCallResult | undefined> {
    const name = c.toolCall.name;
    if (name === "submit_result") return undefined;
    const content = c.result.content ?? [];
    const images = content.filter((x) => x.type !== "text").length;
    let text = contentText(content);
    if (images > 0) text += `${text ? "\n" : ""}（省略了 ${images} 个非文字内容）`;
    // 平台的提示不包信封，但照样转义 <<od:：提示里偶尔夹着对方给的片段（内容类型、错误说明），不能让它伪造信封（m2-spec 4.7）。
    // 附带的对方原文（details.external，比如供应商的错误文字）截到 1000 字，另起一项包进外部内容的信封（4.5）。
    if (isPlatformResult(c.result.details)) {
      const own = escapeEnvelope(this.redact(text));
      const ext = externalOf(c.result.details);
      if (!ext) return { content: [{ type: "text", text: own }] };
      const wrapped = wrapToolContent(this.nonce, "external", "tool_error", { tool: name, from: ext.from }, clipExternal(ext.text, this.redact));
      return { content: [{ type: "text", text: `${own}\n${wrapped}` }] };
    }
    return { content: [{ type: "text", text: wrapToolContent(this.nonce, "external", "tool_result", { tool: name }, this.redact(text)) }] };
  }

  private logTool(toolCallId: string, name: string, result: { content?: { type: string; text?: string }[]; details?: unknown } | undefined, isError: boolean, durationMs: number): void {
    const start = this.starts.get(toolCallId);
    this.starts.delete(toolCallId);
    const admitted = this.admitted.delete(toolCallId);
    // 外发：联网的工具、真的执行了、工具没说"什么都没发出去"（NOT_SENT）。拿不准时算外发。
    const outbound = OUTBOUND(name) && admitted && !isNotSent(result?.details);
    const args = start?.args ?? null;
    const text = contentText(result?.content);
    const params =
      name === "submit_result" && args && typeof args === "object"
        ? { summaryChars: String((args as { summary?: unknown }).summary ?? "").length, findings: ((args as { findings?: unknown[] }).findings ?? []).length, sources: ((args as { sources?: unknown[] }).sources ?? []).length }
        : logParams(args, this.redact);
    this.files.log({
      tool: name,
      params,
      resultChars: text.length,
      durationMs: Math.round(durationMs),
      outbound,
      error: isError ? this.redact(text).slice(0, 1000) : null,
    });
  }

  // ================= 模型请求 =================

  private streamRequest(base: StreamFn, model: Model<any>, context: TranscriptContext, options: SimpleStreamOptions | undefined): ReturnType<StreamFn> {
    const now = this.deps.clock.nowMs();
    const refusal = this.requestRefusal(context);
    if (refusal) return abortedStream(model, refusal, now);
    this.budget.countRequest();
    // 上下文里早先的工具结果可能含有之后清除的泄露值：每次请求前都过一遍（没清除过时原样）
    const out = base(model, this.files.scrubValue(context), { ...options, cacheRetention: "short", sessionId: this.task.id });
    const track = (s: AssistantMessageEventStream) => {
      // afterRequest 出错（算花费、提交用量）只记下来：这个 Promise 没人等，抛出去就成了未处理的拒绝，整个平台会崩。
      const p = s
        .result()
        .then(
          (msg) => this.afterRequest(msg, model),
          () => {},
        )
        .catch((e: unknown) => this.deps.logger?.warn("信息搜集：记用量失败", { infoTaskId: this.task.id, error: errText(e) }));
      this.pending.add(p);
      void p.finally(() => this.pending.delete(p));
      return s;
    };
    return out instanceof Promise ? out.then(track) : track(out);
  }

  /** 请求前的检查：返回拒绝的原因（同时把任务转为失败），或者 null。 */
  private requestRefusal(context: TranscriptContext): string | null {
    if (this.stopInfo) return this.stopInfo.message;
    const r = this.budget.requestRefusal();
    if (r) {
      this.stop("limit", r);
      return r;
    }
    if (this.contextWindow > 0) {
      const estimate = estimateContextTokens(context.messages);
      const hard = this.hardFraction * this.contextWindow;
      if (estimate > hard) {
        const msg = `上下文估算约 ${estimate} token，超过模型窗口 ${this.contextWindow} 的 ${Math.round(this.hardFraction * 100)}%`;
        this.stop("limit", msg);
        return msg;
      }
    }
    return null;
  }

  /** model_native 搜索的请求：收尾时不发，留一次请求给交回。 */
  private nativeRefusal(): string | null {
    if (this.stopInfo) return "任务已经结束";
    if (this.budget.final) return LIMIT_TEXT;
    const L = this.task.limits;
    if (this.budget.usage.modelRequests >= L.maxModelRequests - 1) return "模型请求快到上限了，不能再用模型自带搜索";
    this.budget.countRequest();
    return null;
  }

  /** 一次请求结束：记用量、提交 info.usage，到了花费上限就进入收尾。native 是 model_native 搜索的请求（不参与退避计数）。 */
  private afterRequest(msg: AssistantMessage, model: Model<any>, native = false): void {
    const u = msg.usage;
    if (u) this.budget.addUsage(u.input + u.cacheRead + u.cacheWrite, u.output, costOf(model, u));
    if (!native) {
      if (msg.stopReason === "error") this.consecutiveFailures++;
      else if (msg.stopReason !== "aborted") this.consecutiveFailures = 0;
    }
    this.completedRequests++;
    this.submitUsage(this.completedRequests);
    const why = this.budget.spendReason();
    if (why) this.budget.enterFinal(why);
  }

  private submitUsage(n: number): void {
    const cmd: Command = {
      commandId: ids.infoUsage(this.task.id, n),
      actor: "runtime",
      issuedAt: this.deps.clock.now(),
      body: { type: "info.usage", payload: { infoTaskId: this.task.id, usage: this.budget.snapshot() } },
    };
    const p = this.deps.sink.submit(cmd).catch((e: unknown) => this.deps.logger?.warn("信息搜集：提交用量失败", { infoTaskId: this.task.id, error: errText(e) }));
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  private finishTurn(messages: readonly AgentMessage[]): { action: "end" } | undefined {
    if (this.submitted || this.stopInfo) return { action: "end" };
    if (!this.budget.final) {
      const why =
        this.budget.spendReason() ??
        (this.contextWindow > 0 && estimateContextTokens(messages as never) > CONTEXT_FINAL_FRACTION * this.contextWindow
          ? `上下文已经超过模型窗口的 ${Math.round(CONTEXT_FINAL_FRACTION * 100)}%`
          : null) ??
        (this.softDeadline ? `用时快到时限 ${this.task.limits.timeoutMin} 分钟了` : null);
      if (why) this.budget.enterFinal(why);
    }
    if (this.budget.final && !this.steered && this.agent) {
      this.steered = true;
      this.agent.steer({ role: "user", content: finalNotice(this.nonce, this.budget.finalReason!), timestamp: this.deps.clock.nowMs() });
    }
    return undefined;
  }

  // ================= 结束 =================

  private stop(kind: InfoFailureKind, message: string): void {
    if (this.stopInfo) return;
    this.stopInfo = { kind, message };
    this.abort.abort();
    this.agent?.abort();
    const s = this.sleeping;
    if (s) {
      this.sleeping = null;
      this.timers.clearTimeout(s.handle);
      s.resolve(false);
    }
  }

  private sleep(ms: number): Promise<boolean> {
    if (this.stopInfo) return Promise.resolve(false);
    return new Promise((resolve) => {
      const handle = this.timers.setTimeout(() => {
        this.sleeping = null;
        resolve(true);
      }, ms);
      this.sleeping = { handle, resolve };
    });
  }

  /** 没调 submit_result 时：取最后一条回复的文字（D-137）。 */
  private fromLastText(): InfoResult | null {
    const messages = this.agent?.state.messages ?? [];
    let text = "";
    for (let i = messages.length - 1; i >= 0 && !text; i--) {
      const m = messages[i]!;
      if (m.role === "assistant") text = contentText(m.content as never).trim();
    }
    if (!text) return null;
    return { summary: escapeEnvelope(this.redact(text)), findings: [], sources: [], gaps: [], submitted: false, truncated: false };
  }

  private async finish(): Promise<InfoRunResult> {
    for (const h of this.handles) this.timers.clearTimeout(h);
    this.handles = [];
    this.offOuter?.();
    const agent = this.agent;
    if (agent) {
      if (this.stopInfo) agent.abort();
      await Promise.race([agent.waitForIdle(), new Promise<void>((r) => setTimeout(r, IDLE_GRACE_MS).unref())]).catch(() => {});
    }
    if (!this.abort.signal.aborted) this.abort.abort();
    // 交回之后才清除的泄露值：结果里照样换掉（投给 Dot、写进 result.json 的都是这一份）
    const full = this.files.scrubValue(this.submitted ?? this.fromLastText());
    const usage = this.budget.snapshot();
    const storeMax = infoResultStoreMax(this.task.limits.resultMaxChars);
    // 勾选的 MCP 工具变了：决策函数据此给你发 info_mcp_changed 通知（成败都带）
    const changed = [...this.mcpChanges.values()];
    const mcpChanged = changed.length > 0 ? { mcpChanged: changed } : {};
    let out: InfoRunResult;
    if (this.submitted || (!this.stopInfo && full)) {
      out = { status: "completed", result: fitInfoResult(full!, storeMax), usage, ...mcpChanged };
    } else {
      const raw = this.stopInfo ?? { kind: "other" as const, message: "模型没有交回任何结果" };
      // 原因里可能夹着异常、供应商的错误文字：脱敏、截短再交出去（会写进 result.json、投给 Dot）。
      const stop = { kind: raw.kind, message: this.redact(raw.message).slice(0, FAILURE_MAX_CHARS) };
      out = {
        status: stop.kind === "stopped" ? "stopped" : "failed",
        failure: stop,
        partial: full ? fitInfoResult(full, storeMax) : null,
        usage,
        ...mcpChanged,
      } as InfoRunResult;
    }
    this.files.writeResult(
      {
        status: out.status,
        result: full,
        failure: out.status === "completed" ? null : out.failure,
        usage,
        finishedAt: this.deps.clock.now(),
      },
      full ? renderInfoResultText(full) : "",
    );
    const grace = this.deps.closeGraceMs ?? CLOSE_GRACE_MS;
    for (const s of this.sets.splice(0)) {
      let closing: Promise<void>;
      try {
        closing = s.close();
      } catch (e) {
        closing = Promise.reject(e);
      }
      closing = closing.catch((e: unknown) => this.deps.logger?.warn("信息搜集：关闭工具失败", { infoTaskId: this.task.id, error: errText(e) }));
      if (!(await within(closing, grace))) this.deps.logger?.warn("信息搜集：关闭工具超时，不再等", { infoTaskId: this.task.id });
    }
    try {
      cleanupSessionResources(this.task.id);
    } catch {
      // 只是缓存，忽略。
    }
    const deadline = Date.now() + grace;
    while (this.pending.size > 0 && Date.now() < deadline) await within(Promise.allSettled(this.pending), Math.max(1, deadline - Date.now()));
    if (!(await within(this.files.close(), grace))) this.deps.logger?.warn("信息搜集：写任务文件超时，不再等", { infoTaskId: this.task.id });
    if (this.files.error) this.deps.logger?.warn("信息搜集：写任务文件失败", { infoTaskId: this.task.id, error: this.files.error });
    return out;
  }
}

/** 跑一次信息搜集（m2-spec 4.1 第 3、4 条）。永不抛错。 */
export async function runInfoTask(task: InfoTask, deps: InfoEffectDeps, signal: AbortSignal): Promise<InfoRunResult> {
  try {
    return await new InfoRun(task, deps, signal).run();
  } catch (e) {
    return failed("other", `信息搜集出错：${errText(e)}`);
  }
}

export { failed as infoFailedResult };
