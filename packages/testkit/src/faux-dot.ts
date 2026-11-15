// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Dot 模型：用 pi-ai 自带的 faux provider，按脚本回复，不调用任何真实模型。
// 场景测试把 `resolveModel` 和 `streamSimple` 注入 DotRuntime。
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";

export { fauxAssistantMessage, fauxText, fauxToolCall };

/** 一步脚本：固定的回复，或者看了请求内容再决定的回复。 */
export type DotStep = AssistantMessage | ((ctx: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>);

interface Waiter {
  n: number;
  resolve: (ctx: TranscriptContext) => void;
}

export class FauxDotModel {
  private readonly faux = fauxProvider();
  private readonly models = createModels();
  /** 每次模型请求收到的上下文（按顺序）。 */
  readonly requests: TranscriptContext[] = [];
  private readonly waiters: Waiter[] = [];
  /** 脚本用完时的回复；默认一句普通的文字，不调工具，这一轮就结束了。 */
  fallback: (ctx: TranscriptContext) => AssistantMessage = () => fauxAssistantMessage("好的。");

  constructor() {
    this.models.setProvider(this.faux.provider);
  }

  get model(): Model<string> {
    return this.faux.getModel();
  }

  /** 注入 DotRuntimeDeps.resolveModel。 */
  readonly resolveModel = async (): Promise<{ model: Model<any>; apiKey?: string }> => ({ model: this.faux.getModel(), apiKey: "faux" });

  /** 注入 DotRuntimeDeps.streamSimple。 */
  readonly streamSimple: StreamFn = (model, context, options) => {
    this.requests.push(structuredClone(context));
    const n = this.requests.length;
    for (const w of this.waiters.splice(0)) {
      if (w.n <= n) w.resolve(context);
      else this.waiters.push(w);
    }
    if (this.faux.getPendingResponseCount() === 0) this.faux.appendResponses([(ctx) => this.fallback(ctx)]);
    return this.models.streamSimple(model, context, options);
  };

  /** 追加脚本。 */
  script(...steps: DotStep[]): this {
    this.faux.appendResponses(steps.map((s): FauxResponseStep => (typeof s === "function" ? (ctx) => s(ctx) : s)));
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

  pending(): number {
    return this.faux.getPendingResponseCount();
  }

  /** 等到第 n 次模型请求（从 1 数），不轮询。 */
  waitRequest(n: number): Promise<TranscriptContext> {
    const ctx = this.requests[n - 1];
    if (ctx) return Promise.resolve(ctx);
    return new Promise((resolve) => this.waiters.push({ n, resolve }));
  }

  /** 最近一次请求里最后一条用户/工具结果消息的文字。 */
  lastInputText(): string {
    const ctx = this.requests.at(-1);
    if (!ctx) return "";
    const m = ctx.messages.at(-1) as { content?: unknown } | undefined;
    return textOf(m);
  }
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
