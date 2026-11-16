// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Dot 模型：用 pi-ai 自带的 faux provider，按脚本回复，不调用任何真实模型。
// 场景测试把 `resolveModel` 和 `streamSimple` 注入 DotRuntime。
//
// 脚本按 Dot 分（m2-spec 9.1）：`faux.for(dotId).call(...)` 只给这个 Dot 的请求用。
// 认 Dot 只看请求的系统提示词（开头那条 system 消息）里"你的角色"那一行，用 ROLE_LINE_RE 取编号；
// 不按"提示词里出现了哪个编号"认：名册里有好几个 Dot 的编号。
// 场景里知道有哪些 Dot（`useDots`）时，先按每个 Dot 的 roleLine(dot) 原样比对，取最先出现的那个：
// 名字里带换行、名字里伪造了"」（dot_…）。"时 ROLE_LINE_RE（逐行匹配）会认错，原样比对不会；比对不上再用 ROLE_LINE_RE。
// 每次请求先取这个 Dot 自己的脚本，没有就取共用队列（`faux.script(...)`，M1 的写法），再没有就用 fallback。
// 认不出 Dot 的请求直接取共用队列。
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getInitialSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import type { Dot } from "@opendots/contracts";
import { ROLE_LINE_RE, roleLine } from "@opendots/server";

export { fauxAssistantMessage, fauxText, fauxToolCall };

/** 一步脚本：固定的回复，或者看了请求内容再决定的回复。 */
export type DotStep = AssistantMessage | ((ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>);

/** 脚本用完时的回复。 */
export type DotFallback = (ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>;

interface Waiter {
  n: number;
  /** 只数这个 Dot 的请求；undefined 数全部。 */
  dotId: string | undefined;
  resolve: (ctx: TranscriptContext) => void;
}

/** 这次请求选好的那一步，跟着请求的选项一起传到 faux provider（不靠两边排队的先后配对）。 */
const STEP = Symbol("opendots.faux.step");

/** 认 Dot 时要知道的几项。 */
export type KnownDot = Pick<Dot, "id" | "name" | "role">;

/**
 * 认出请求属于哪个 Dot：只看系统提示词里"你的角色"那一行。
 * 给了 dots 时，先找哪个 Dot 的 roleLine(dot) 原样出现在某一行的开头，取最先出现的那个（同一个位置取长的）；
 * 都比对不上（或者没给 dots）时用 ROLE_LINE_RE 的第 1 组。没有系统提示词、或者没有这一行时返回 null。
 */
export function requestDotId(ctx: TranscriptContext, dots: readonly KnownDot[] = []): string | null {
  const sys = getInitialSystemMessage(ctx.messages);
  if (!sys) return null;
  const text = getSystemMessageText(sys);
  let best: { id: string; at: number; len: number } | null = null;
  for (const d of dots) {
    const line = roleLine(d);
    for (let at = text.indexOf(line); at >= 0; at = text.indexOf(line, at + 1)) {
      if (at > 0 && text[at - 1] !== "\n") continue;
      // 同一个位置上有两个 Dot 都对得上（一个的名字是另一个的名字加上伪造的编号）时取长的那个：短的只是它的开头。
      if (!best || at < best.at || (at === best.at && line.length > best.len)) best = { id: d.id, at, len: line.length };
      break;
    }
  }
  if (best) return best.id;
  return ROLE_LINE_RE.exec(text)?.[1] ?? null;
}

/** 一个脚本队列：先进先出。共用队列和每个 Dot 的队列都是它。 */
abstract class StepQueue {
  private readonly steps: DotStep[] = [];

  /** 追加脚本。 */
  script(...steps: DotStep[]): this {
    this.steps.push(...steps);
    return this;
  }

  /** 回一句话。 */
  say(text: string): this {
    return this.script(fauxAssistantMessage(text));
  }

  /** 调一个或几个工具（同一条回复里）。 */
  call(...calls: { tool: string; args: Parameters<typeof fauxToolCall>[1] }[]): this {
    return this.script(fauxAssistantMessage(calls.map((c) => fauxToolCall(c.tool, c.args))));
  }

  /** 内部用：取出下一步。 */
  takeStep(): DotStep | undefined {
    return this.steps.shift();
  }

  /** 这个队列里还没用掉的步数。 */
  protected ownPending(): number {
    return this.steps.length;
  }
}

/** 某一个 Dot 的脚本（`faux.for(dotId)`）。 */
export class FauxDotScript extends StepQueue {
  readonly dotId: string;
  private readonly owner: FauxDotModel;
  /** 这个 Dot 自己的脚本和共用队列都用完时的回复；null 用 FauxDotModel 的 fallback。 */
  fallback: DotFallback | null = null;

  constructor(owner: FauxDotModel, dotId: string) {
    super();
    this.owner = owner;
    this.dotId = dotId;
  }

  pending(): number {
    return this.ownPending();
  }

  /** 这个 Dot 的模型请求（按顺序）。 */
  get requests(): TranscriptContext[] {
    return this.owner.requestsOf(this.dotId);
  }

  /** 等到这个 Dot 的第 n 次模型请求（从 1 数），不轮询。 */
  waitRequest(n: number): Promise<TranscriptContext> {
    return this.owner.waitRequestOf(this.dotId, n);
  }

  /** 这个 Dot 最近一次请求里最后一条消息的文字。 */
  lastInputText(): string {
    return lastMessageText(this.requests.at(-1));
  }
}

export interface FauxDotModelOptions {
  /**
   * 每百万 token 的价格（美元），Dot 自己的日花费用（m2-spec 3.7、场景 67）；不给时用 faux provider 默认的模型，全是 0。
   * cacheRead、cacheWrite 不写时按 input 的价算（和 FauxInfoModel 一样：请求带 sessionId 时 faux provider 把输入 token
   * 全记成缓存读、缓存写）。
   */
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /**
   * 模型编号，不给时只有 faux-1。给了几个时，Dot 的 ModelRef.modelId 是其中哪个就用哪个（不认识的用第一个），
   * 对话里那条回复的模型就显示成这个编号；演示实例（e2e/demo-ui.ts）用它显示像样的模型名。价格（cost）每个都一样。
   */
  modelIds?: string[];
}

export class FauxDotModel extends StepQueue {
  private readonly faux;
  private readonly models = createModels();
  /** 每次模型请求收到的上下文（按顺序）。 */
  readonly requests: TranscriptContext[] = [];
  /** 每次请求认出的 Dot，和 requests 一一对应；认不出为 null。 */
  readonly requestDots: (string | null)[] = [];
  private readonly perDot = new Map<string, FauxDotScript>();
  private readonly waiters: Waiter[] = [];
  private knownDots: () => readonly KnownDot[] = () => [];
  /** 脚本用完时的回复；默认一句普通的文字，不调工具，这一轮就结束了。 */
  fallback: DotFallback = () => fauxAssistantMessage("好的。");

  constructor(opts: FauxDotModelOptions = {}) {
    super();
    const c = opts.cost;
    const ids = opts.modelIds?.length ? opts.modelIds : null;
    // 定价的模型沿用默认模型的编号（场景里 Dot 的 ModelRef 是 faux-1），只是价格不同。
    this.faux =
      c || ids
        ? fauxProvider({
            models: (ids ?? ["faux-1"]).map((id) => ({
              id,
              ...(c ? { cost: { input: c.input, output: c.output, cacheRead: c.cacheRead ?? c.input, cacheWrite: c.cacheWrite ?? c.input } } : {}),
              contextWindow: 128_000,
            })),
          })
        : fauxProvider();
    this.models.setProvider(this.faux.provider);
  }

  get model(): Model<string> {
    return this.faux.getModel();
  }

  /** 告诉它场景里有哪些 Dot（Scenario 建好服务后调用；重启后换成新服务的）：认 Dot 时先按 roleLine 原样比对。 */
  useDots(dots: () => readonly KnownDot[]): void {
    this.knownDots = dots;
  }

  /** 读不出场景里的 Dot（服务正在停、库已经关了）时不按名字比对，退回 ROLE_LINE_RE。 */
  private dotsForMatch(): readonly KnownDot[] {
    try {
      return this.knownDots();
    } catch {
      return [];
    }
  }

  /** 某个 Dot 的脚本队列；同一个编号每次拿到的是同一个。 */
  for(dotId: string): FauxDotScript {
    let q = this.perDot.get(dotId);
    if (!q) {
      q = new FauxDotScript(this, dotId);
      this.perDot.set(dotId, q);
    }
    return q;
  }

  /** 注入 DotRuntimeDeps.resolveModel。 */
  readonly resolveModel = async (ref?: { modelId: string }): Promise<{ model: Model<any>; apiKey?: string }> => ({
    model: (ref ? this.faux.getModel(ref.modelId) : undefined) ?? this.faux.getModel(),
    apiKey: "faux",
  });

  /** 注入 DotRuntimeDeps.streamSimple。 */
  readonly streamSimple: StreamFn = (model, context, options) => {
    const dotId = requestDotId(context, this.dotsForMatch());
    this.requests.push(structuredClone(context));
    this.requestDots.push(dotId);
    this.wakeWaiters();
    // 在请求发出的这一刻就选定这一步（和 M1 一样：之后再追加的脚本留给下一次请求）。
    const own = dotId === null ? undefined : this.perDot.get(dotId);
    const step: DotStep = own?.takeStep() ?? this.takeStep() ?? ((ctx) => (own?.fallback ?? this.fallback)(ctx));
    // faux provider 的队列里每次放一个同样的"转发"步骤，真正的那一步跟着这次请求的选项走：
    // 两个 Dot 的请求同时在途时，provider 取队列的先后和这里不一致也不会配错。
    this.faux.appendResponses([(ctx, opts) => runStep((opts as Record<symbol, unknown> | undefined)?.[STEP] as DotStep | undefined, ctx)]);
    const opts = { ...options, [STEP]: step };
    return this.models.streamSimple(model, context, opts);
  };

  /** 还没用掉的脚本步数：共用队列加上每个 Dot 的队列。只看某个 Dot 的用 `for(dotId).pending()`。 */
  pending(): number {
    let n = this.ownPending();
    for (const q of this.perDot.values()) n += q.pending();
    return n;
  }

  /** 等到第 n 次模型请求（从 1 数，所有 Dot 一起数），不轮询。 */
  waitRequest(n: number): Promise<TranscriptContext> {
    return this.waitFor(undefined, n);
  }

  /** 最近一次请求里最后一条用户/工具结果消息的文字。 */
  lastInputText(): string {
    return lastMessageText(this.requests.at(-1));
  }

  /** 某个 Dot 的模型请求（按顺序）。 */
  requestsOf(dotId: string): TranscriptContext[] {
    return this.requests.filter((_, i) => this.requestDots[i] === dotId);
  }

  /** 等到某个 Dot 的第 n 次模型请求。 */
  waitRequestOf(dotId: string, n: number): Promise<TranscriptContext> {
    return this.waitFor(dotId, n);
  }

  private waitFor(dotId: string | undefined, n: number): Promise<TranscriptContext> {
    const ctx = this.nth(dotId, n);
    if (ctx) return Promise.resolve(ctx);
    return new Promise((resolve) => this.waiters.push({ n, dotId, resolve }));
  }

  private nth(dotId: string | undefined, n: number): TranscriptContext | undefined {
    return dotId === undefined ? this.requests[n - 1] : this.requestsOf(dotId)[n - 1];
  }

  private wakeWaiters(): void {
    for (const w of this.waiters.splice(0)) {
      const ctx = this.nth(w.dotId, w.n);
      if (ctx) w.resolve(ctx);
      else this.waiters.push(w);
    }
  }
}

async function runStep(step: DotStep | undefined, ctx: TranscriptContext): Promise<AssistantMessage> {
  if (step === undefined) throw new Error("FauxDotModel：这次请求没有带上脚本步骤");
  return typeof step === "function" ? step(ctx) : step;
}

function lastMessageText(ctx: TranscriptContext | undefined): string {
  if (!ctx) return "";
  return textOf(ctx.messages.at(-1));
}

export function textOf(m: unknown): string {
  const c = (m as { content?: unknown } | undefined)?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: { text?: string }) => b.text ?? "").join("");
  return "";
}

/** 所有请求里出现过的文字（调试和断言用）。 */
export function allText(ctx: TranscriptContext): string {
  return ctx.messages.map(textOf).join("\n");
}

/** 上下文里最近一条工具结果（JSON 的解析成对象）。 */
export function lastToolResult<T = Record<string, unknown>>(ctx: TranscriptContext, toolName?: string): T {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i] as { role?: string; toolName?: string };
    if (m.role !== "toolResult" || (toolName && m.toolName !== toolName)) continue;
    const text = textOf(m);
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }
  throw new Error(`上下文里没有${toolName ? ` ${toolName} 的` : ""}工具结果`);
}
