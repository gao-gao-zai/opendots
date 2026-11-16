// SPDX-License-Identifier: GPL-3.0-or-later
// 假的信息搜集模型（m2-spec 9.1）：自己的一个 pi-ai faux provider，按脚本回复，不调用任何真实模型。
// 场景测试把 `resolveModel`、`streamSimple` 注入 createOpenDots 的 `options.info`，和 FauxDotModel 完全分开：
// 信息搜集的请求绝不会落进 FauxDotModel 的共用队列、拿走给 Dot 准备的步骤（反过来也一样）。
//
// 认任务：运行器每次请求都带 `sessionId` = 信息搜集任务的编号（server/src/info/runner.ts 的 streamRequest）。
// 每次请求取步骤的顺序：
//   1. `for(任务编号)` 的队列；
//   2. 这个任务已经绑定的 `when(...)` 队列；
//   3. 问题（第一条用户消息）匹配、还没绑定任务的第一个 `when(...)` 队列（从此绑定这个任务）；
//   4. 共用队列（`script` / `say` / `call` …，按请求的先后，谁先请求谁拿）；
//   5. fallback（默认回一句话：运行器按 D-137 把它当作没调 submit_result 的结论）。
// 不带任务编号的请求跳过 1–3。model_native 搜索自己发的那次请求不带任务编号，但场景里设置的搜索来源
// 一律换成 FakeSearchSource（kind=model_native 的也一样，见 fake-search.ts），真的 model_native 走不到这里；
// 而且它只认 Anthropic Messages、OpenAI Responses 的接口，faux 模型本来也用不了。
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import type { ModelRef } from "@opendots/contracts";
import { textOf } from "./faux-dot.ts";

/** 这次请求的情况：属于哪个任务、是这个任务的第几次请求（从 1 数）。 */
export interface InfoRequestInfo {
  /** 信息搜集任务的编号；不带 sessionId 的请求为 null。 */
  infoTaskId: string | null;
  n: number;
}

/** 一步脚本：固定的回复，或者看了请求再决定的回复（可以返回一个以后才完成的 Promise，让任务一直停在 running）。 */
export type InfoStep = AssistantMessage | ((ctx: TranscriptContext, req: InfoRequestInfo) => AssistantMessage | Promise<AssistantMessage>);

export type InfoFallback = (ctx: TranscriptContext, req: InfoRequestInfo) => AssistantMessage | Promise<AssistantMessage>;

/** submit_result 的参数（server/src/info/runner.ts 的 submitTool）。 */
export interface InfoSubmission {
  summary: string;
  findings?: { claim: string; sourceRefs: number[] }[];
  sources?: { n: number; kind: "url" | "file" | "mcp"; ref: string; title: string }[];
  gaps?: string[];
}

/** 一次请求的记录。 */
export interface InfoRequestRecord extends InfoRequestInfo {
  context: TranscriptContext;
}

/** 设置里 `info.model` 写的模型（resolveModel 被换掉了，写什么都会落到 FauxInfoModel）。 */
export const FAUX_INFO_MODEL_REF: ModelRef = { provider: "faux", modelId: "faux-info", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };

/** 这次请求选好的那一步，跟着请求的选项传到 faux provider（不靠两边排队的先后配对，和 FauxDotModel 一样）。 */
const STEP = Symbol("opendots.faux.info.step");

/** 远程 MCP 工具在信息搜集 Agent 里的名字：`mcp__<服务编号>__<工具名>`（只适用于短的、只有字母数字和 _ - 的名字）。 */
export function mcpToolName(serverId: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const name = `mcp__${clean(serverId)}__${clean(tool)}`;
  if (name.length > 64) throw new Error(`mcpToolName：${name} 超过 64 字，平台会截短加哈希，测试里请用短一点的名字`);
  return name;
}

/** 请求里的问题：第一条用户消息的文字（带着信封标记）。 */
export function infoQuestionText(ctx: TranscriptContext): string {
  const first = ctx.messages.find((m) => (m as { role?: string }).role === "user");
  return textOf(first);
}

/** 一个脚本队列：先进先出。 */
abstract class InfoStepQueue {
  private readonly steps: InfoStep[] = [];

  /** 追加脚本。 */
  script(...steps: InfoStep[]): this {
    this.steps.push(...steps);
    return this;
  }

  /** 回一句话，不调工具（运行器把最后一句话当结论，submitted=false）。 */
  say(text: string): this {
    return this.script(fauxAssistantMessage(text));
  }

  /** 调一个或几个工具（同一条回复里）。 */
  call(...calls: { tool: string; args: Parameters<typeof fauxToolCall>[1] }[]): this {
    return this.script(fauxAssistantMessage(calls.map((c) => fauxToolCall(c.tool, c.args))));
  }

  /** 调 web_search。 */
  search(query: string, opts: { sourceId?: string; count?: number } = {}): this {
    return this.call({ tool: "web_search", args: { query, ...opts } });
  }

  /** 调 fetch_url。 */
  fetch(url: string, page?: number): this {
    return this.call({ tool: "fetch_url", args: { url, ...(page === undefined ? {} : { page }) } });
  }

  /** 调 submit_result 交回结果（调了任务就结束）。 */
  submit(result: InfoSubmission): this {
    return this.call({ tool: "submit_result", args: result as unknown as Parameters<typeof fauxToolCall>[1] });
  }

  /** 内部用：取出下一步。 */
  takeStep(): InfoStep | undefined {
    return this.steps.shift();
  }

  /** 这个队列里还没用掉的步数。 */
  pending(): number {
    return this.steps.length;
  }
}

/** 某一个任务的脚本（`for(infoTaskId)`），或者按问题绑定的脚本（`when(...)`）。 */
export class FauxInfoScript extends InfoStepQueue {
  private readonly owner: FauxInfoModel;
  /** 按问题绑定的脚本：匹配的条件。`for(...)` 的为 null。 */
  readonly match: string | RegExp | null;
  /** 绑定的任务编号：`for(...)` 一开始就有；`when(...)` 在第一次匹配的请求时绑定。 */
  infoTaskId: string | null;

  constructor(owner: FauxInfoModel, infoTaskId: string | null, match: string | RegExp | null) {
    super();
    this.owner = owner;
    this.infoTaskId = infoTaskId;
    this.match = match;
  }

  /** 绑定的任务的模型请求（按顺序）；还没绑定时为空。 */
  get requests(): TranscriptContext[] {
    return this.infoTaskId ? this.owner.requestsOf(this.infoTaskId) : [];
  }

  /** 内部用：这个问题匹配不匹配。 */
  matches(question: string): boolean {
    if (this.match === null) return false;
    return typeof this.match === "string" ? question.includes(this.match) : new RegExp(this.match.source, this.match.flags.replace("g", "")).test(question);
  }
}

interface Waiter {
  n: number;
  infoTaskId: string | undefined;
  resolve: (ctx: TranscriptContext) => void;
}

export interface FauxInfoModelOptions {
  /**
   * 每百万 token 的价格（美元），算花费用（m2-spec 3.7、场景 63）；默认全是 0。
   * cacheRead、cacheWrite 不写时按 input 的价算：运行器的请求都带 sessionId，faux provider 这时把输入 token
   * 全记成缓存读、缓存写（usage.input 为 0），只给 input 定价的话花费会一直是 0。
   */
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** 模型窗口（token），默认 128000。 */
  contextWindow?: number;
}

export class FauxInfoModel extends InfoStepQueue {
  private readonly faux;
  private readonly models = createModels();
  /** 每次模型请求（按顺序）。 */
  readonly requests: InfoRequestRecord[] = [];
  private readonly perTask = new Map<string, FauxInfoScript>();
  private readonly byQuestion: FauxInfoScript[] = [];
  private readonly counts = new Map<string, number>();
  private readonly waiters: Waiter[] = [];
  /** 脚本都用完时的回复。默认一句话：任务以它为结论结束（completed，submitted=false）。 */
  fallback: InfoFallback = () => fauxAssistantMessage("（FauxInfoModel 没有脚本）");

  constructor(opts: FauxInfoModelOptions = {}) {
    super();
    const c = opts.cost;
    this.faux = fauxProvider({
      models: [
        {
          id: "faux-info",
          cost: { input: c?.input ?? 0, output: c?.output ?? 0, cacheRead: c?.cacheRead ?? c?.input ?? 0, cacheWrite: c?.cacheWrite ?? c?.input ?? 0 },
          contextWindow: opts.contextWindow ?? 128_000,
        },
      ],
    });
    this.models.setProvider(this.faux.provider);
  }

  get model(): Model<string> {
    return this.faux.getModel();
  }

  /** 某个任务的脚本；同一个编号每次拿到的是同一个。 */
  for(infoTaskId: string): FauxInfoScript {
    let q = this.perTask.get(infoTaskId);
    if (!q) {
      q = new FauxInfoScript(this, infoTaskId, null);
      this.perTask.set(infoTaskId, q);
    }
    return q;
  }

  /**
   * 问题里出现这段文字（或匹配这个正则）的任务的脚本：任务编号要等 Dot 调了 info_search 才知道，提前写脚本用它。
   * 每调一次就是一个新队列，绑定第一个匹配的任务；同一个问题会被问两次时，调两次 when。
   */
  when(match: string | RegExp): FauxInfoScript {
    const q = new FauxInfoScript(this, null, match);
    this.byQuestion.push(q);
    return q;
  }

  /** 注入 options.info.resolveModel。 */
  readonly resolveModel = async (): Promise<{ model: Model<any>; apiKey?: string }> => ({ model: this.faux.getModel(), apiKey: "faux" });

  /** 注入 options.info.streamSimple。 */
  readonly streamSimple: StreamFn = (model, context, options) => {
    const sid = (options as { sessionId?: unknown } | undefined)?.sessionId;
    const infoTaskId = typeof sid === "string" && sid ? sid : null;
    const key = infoTaskId ?? "";
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    const req: InfoRequestInfo = { infoTaskId, n };
    this.requests.push({ ...req, context: structuredClone(context) });
    this.wakeWaiters();
    // 在请求发出的这一刻就选定这一步：之后再追加的脚本留给下一次请求。
    const step: InfoStep = this.pick(infoTaskId, context) ?? ((ctx, r) => this.fallback(ctx, r));
    this.faux.appendResponses([(ctx, opts) => runStep((opts as Record<symbol, unknown> | undefined)?.[STEP] as Bound | undefined, ctx)]);
    const bound: Bound = { step, req };
    const opts = { ...options, [STEP]: bound };
    return this.models.streamSimple(model, context, opts);
  };

  private pick(infoTaskId: string | null, context: TranscriptContext): InfoStep | undefined {
    if (infoTaskId) {
      const own = this.perTask.get(infoTaskId)?.takeStep();
      if (own) return own;
      const bound = this.byQuestion.find((q) => q.infoTaskId === infoTaskId);
      if (bound) {
        const s = bound.takeStep();
        if (s) return s;
      } else {
        const question = infoQuestionText(context);
        const q = this.byQuestion.find((x) => x.infoTaskId === null && x.matches(question));
        if (q) {
          q.infoTaskId = infoTaskId;
          const s = q.takeStep();
          if (s) return s;
        }
      }
    }
    return this.takeStep();
  }

  /** 还没用掉的脚本步数：共用队列加上每个任务、每个问题的队列。 */
  override pending(): number {
    let n = super.pending();
    for (const q of this.perTask.values()) n += q.pending();
    for (const q of this.byQuestion) n += q.pending();
    return n;
  }

  /** 收到过请求的任务编号（按第一次请求的先后）。 */
  taskIds(): string[] {
    const out: string[] = [];
    for (const r of this.requests) if (r.infoTaskId && !out.includes(r.infoTaskId)) out.push(r.infoTaskId);
    return out;
  }

  /** 某个任务的模型请求（按顺序）。 */
  requestsOf(infoTaskId: string): TranscriptContext[] {
    return this.requests.filter((r) => r.infoTaskId === infoTaskId).map((r) => r.context);
  }

  /** 等到第 n 次模型请求（从 1 数，所有任务一起数），不轮询。 */
  waitRequest(n: number): Promise<TranscriptContext> {
    return this.waitFor(undefined, n);
  }

  /** 等到某个任务的第 n 次模型请求。 */
  waitRequestOf(infoTaskId: string, n: number): Promise<TranscriptContext> {
    return this.waitFor(infoTaskId, n);
  }

  private waitFor(infoTaskId: string | undefined, n: number): Promise<TranscriptContext> {
    const ctx = this.nth(infoTaskId, n);
    if (ctx) return Promise.resolve(ctx);
    return new Promise((resolve) => this.waiters.push({ n, infoTaskId, resolve }));
  }

  private nth(infoTaskId: string | undefined, n: number): TranscriptContext | undefined {
    return infoTaskId === undefined ? this.requests[n - 1]?.context : this.requestsOf(infoTaskId)[n - 1];
  }

  private wakeWaiters(): void {
    for (const w of this.waiters.splice(0)) {
      const ctx = this.nth(w.infoTaskId, w.n);
      if (ctx) w.resolve(ctx);
      else this.waiters.push(w);
    }
  }
}

interface Bound {
  step: InfoStep;
  req: InfoRequestInfo;
}

async function runStep(bound: Bound | undefined, ctx: TranscriptContext): Promise<AssistantMessage> {
  if (bound === undefined) throw new Error("FauxInfoModel：这次请求没有带上脚本步骤");
  const { step, req } = bound;
  return typeof step === "function" ? step(ctx, req) : step;
}

/** 上下文里最近一次某个工具的结果文字（信息搜集的工具结果包着信封，不是 JSON）。没有时返回 null。 */
export function infoToolResultText(ctx: TranscriptContext, toolName?: string): string | null {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i] as { role?: string; toolName?: string };
    if (m.role !== "toolResult" || (toolName && m.toolName !== toolName)) continue;
    return textOf(m);
  }
  return null;
}

/** 这次请求里模型能用的工具名（按 system 消息里的 toolsAdded / toolsRemoved 重放）：看提供了哪些 MCP 工具用。 */
export function infoToolNames(ctx: TranscriptContext): string[] {
  return getCurrentTools(ctx.messages).map((t) => t.name);
}
