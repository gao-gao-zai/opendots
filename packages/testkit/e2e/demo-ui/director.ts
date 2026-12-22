// SPDX-License-Identifier: GPL-3.0-or-later
// 演示实例里假模型和假 Codex 的"导演"：
// - DotDirector：给每个 Dot 登记"看到什么样的一批就怎么回"的规则（按先后、每条只用一次），没有规则匹配时
//   按这一批的内容回一句像样的话（巡检、提醒、平台通知……）。一条规则是几步回复：第一步回这一批，
//   后面几步回之后的工具结果；步骤可以看上下文（取工具结果里的编号）和这一批的信封项。
// - AgentActor：往假 Codex 的会话里发时间线条目（推理、命令、文件改动、工具调用、消息），条目之间让手动时钟往前走一点，
//   时间线上的时间看起来自然。
// 不调用任何模型：Dot 的回复全是这里写好的 faux 消息。
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { DriverItem } from "@opendots/contracts";
import { envelopeItems, fauxAssistantMessage, fauxText, fauxToolCall, textOf, type EnvelopeItem, type FakeAgentSession, type FauxDotModel, type ManualClock } from "../../src/index.ts";

/** 一步回复：固定的消息，或者看了上下文、这一批再决定。 */
export type Step = AssistantMessage | ((ctx: TranscriptContext, batch: EnvelopeItem[]) => AssistantMessage | Promise<AssistantMessage>);

interface Rule {
  name: string;
  match: (items: EnvelopeItem[]) => boolean;
  steps: Step[];
  used: boolean;
}

type ToolArgs = Parameters<typeof fauxToolCall>[1];

/** 一条回复：先一段话（可以没有），再调几个工具。 */
export function say(text: string, ...calls: { tool: string; args: Record<string, unknown> }[]): AssistantMessage {
  const blocks = [...(text ? [fauxText(text)] : []), ...calls.map((c) => fauxToolCall(c.tool, c.args as ToolArgs))];
  return fauxAssistantMessage(blocks);
}

/** 一次工具调用（给 say 用）。 */
export function call(tool: string, args: Record<string, unknown>): { tool: string; args: Record<string, unknown> } {
  return { tool, args };
}

/** 一批里有没有这种条目（可再按属性、正文筛）。 */
export function has(kind: string, opts: { attrs?: Record<string, string>; text?: string | RegExp } = {}): (items: EnvelopeItem[]) => boolean {
  return (items) => items.some((i) => itemMatches(i, kind, opts));
}

function itemMatches(i: EnvelopeItem, kind: string, opts: { attrs?: Record<string, string>; text?: string | RegExp }): boolean {
  if (i.kind !== kind) return false;
  if (opts.attrs && !Object.entries(opts.attrs).every(([k, v]) => i.attrs[k] === v)) return false;
  if (opts.text !== undefined && !(typeof opts.text === "string" ? i.text.includes(opts.text) : opts.text.test(i.text))) return false;
  return true;
}

/** 这一批里第一条这种条目。 */
export function itemOf(items: EnvelopeItem[], kind: string, opts: { attrs?: Record<string, string>; text?: string | RegExp } = {}): EnvelopeItem | undefined {
  return items.find((i) => itemMatches(i, kind, opts));
}

/** 上下文里最近一次某个工具的结果（JSON 解析过的）。 */
export function resultOf<T = Record<string, unknown>>(ctx: TranscriptContext, tool: string): T {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i] as { role?: string; toolName?: string };
    if (m.role !== "toolResult" || m.toolName !== tool) continue;
    const text = textOf(m);
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }
  throw new Error(`上下文里没有 ${tool} 的工具结果`);
}

export class DotDirector {
  private readonly rules = new Map<string, Rule[]>();
  private readonly active = new Map<string, { steps: Step[]; batch: EnvelopeItem[]; toolIds: string[] }>();
  /** 每个 Dot 收到、没有规则匹配的批次（排查用）。 */
  readonly unmatched: { dotId: string; kinds: string[] }[] = [];
  /** 用过的规则（排查用）。 */
  readonly fired: string[] = [];

  private readonly model: FauxDotModel;

  constructor(model: FauxDotModel) {
    this.model = model;
  }

  /** 接管这个 Dot 的回复。 */
  direct(dotId: string): void {
    this.model.for(dotId).fallback = (ctx) => this.next(dotId, ctx);
  }

  /** 登记一条规则：这个 Dot 收到满足 match 的一批时，按 steps 回复。 */
  on(dotId: string, name: string, match: (items: EnvelopeItem[]) => boolean, ...steps: Step[]): void {
    const list = this.rules.get(dotId) ?? [];
    list.push({ name, match, steps, used: false });
    this.rules.set(dotId, list);
  }

  /** 还没用上的规则（排查用）。 */
  pending(): string[] {
    return [...this.rules.values()].flat().filter((r) => !r.used).map((r) => r.name);
  }

  private async next(dotId: string, ctx: TranscriptContext): Promise<AssistantMessage> {
    const last = ctx.messages.at(-1);
    const cur = this.active.get(dotId);
    if (last?.role === "toolResult") {
      if (cur?.toolIds.includes(last.toolCallId)) return this.play(dotId, ctx, cur.batch, cur.steps);
      this.active.delete(dotId);
      return fauxAssistantMessage("好的。");
    }
    const items = envelopeItems(textOf(last));
    const rule = (this.rules.get(dotId) ?? []).find((r) => !r.used && r.match(items));
    if (rule) {
      rule.used = true;
      this.fired.push(rule.name);
      return this.play(dotId, ctx, items, rule.steps);
    }
    this.unmatched.push({ dotId, kinds: items.map((i) => i.kind) });
    // 另一张工单可能在工具结果之后插进同一轮。只续演刚才那次调用，仍使用原单的信封。
    const prev = ctx.messages.at(-2);
    if (cur && last?.role === "user" && has("work_order")(items) &&
        prev?.role === "toolResult" && cur.toolIds.includes(prev.toolCallId)) {
      return this.play(dotId, ctx, cur.batch, cur.steps);
    }
    this.active.delete(dotId);
    return fauxAssistantMessage(idleReply(items));
  }

  private async play(dotId: string, ctx: TranscriptContext, batch: EnvelopeItem[], [step, ...steps]: Step[]): Promise<AssistantMessage> {
    this.active.delete(dotId);
    const reply = typeof step === "function" ? await step(ctx, batch) : step ?? fauxAssistantMessage("好的。");
    const toolIds = reply.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
    if (steps.length && toolIds.length) this.active.set(dotId, { steps, batch, toolIds });
    return reply;
  }
}

/** 没有规则时，按这一批里最要紧的那种条目回一句。 */
function idleReply(items: EnvelopeItem[]): string {
  const kinds = new Set(items.map((i) => i.kind));
  if (kinds.has("patrol")) return "巡检看过了：Agent 还在跑，最近几分钟有新的命令和改动，进展正常，先不打扰它。";
  if (kinds.has("stall_detected") || kinds.has("watchdog")) return "看到提醒了。Agent 还在干活，我再盯一轮，没有进展就去问它卡在哪。";
  if (kinds.has("work_order_canceled")) return "收到，这张单不做了，名下没有在跑的 Agent。";
  if (kinds.has("plan_dependency_ready")) return "依赖的步骤都完成了，下一步等手上这个 Agent 交回再派。";
  if (kinds.has("user_message")) return "收到，我记下了。";
  return "收到。";
}

// ---------- 假 Codex 的时间线 ----------

/**
 * 往会话里发时间线条目；每发一条，先等平台收进去（flush），再让时钟往前走一段（默认 20–70 秒），
 * 时间线上的时间不挤在同一秒。平台按收到事件那一刻的时钟记时间，所以一定要先 flush 再走时钟。
 */
export class AgentActor {
  private n = 0;
  readonly sess: FakeAgentSession;
  private readonly clock: ManualClock;
  private readonly flush: () => Promise<void>;

  constructor(sess: FakeAgentSession, clock: ManualClock, flush: () => Promise<void>) {
    this.sess = sess;
    this.clock = clock;
    this.flush = flush;
  }

  /** 时钟往前走 sec 秒（不给时走 20–70 秒里的一个固定节奏）。 */
  pass(sec?: number): void {
    this.n += 1;
    this.clock.advance((sec ?? 20 + ((this.n * 37) % 50)) * 1000);
  }

  private async item(type: DriverItem["type"], fields: Partial<DriverItem>, nativeId?: string, advance = true): Promise<string> {
    const nid = nativeId ?? `${type.slice(0, 3)}${++this.n}`;
    this.sess.emit({
      type: "item.updated",
      turnId: this.sess.activeTurnId,
      item: {
        id: `itm:codex:${this.sess.input.agentId}:${nid}`,
        nativeId: nid,
        type,
        status: "completed",
        text: null,
        command: null,
        cwd: null,
        exitCode: null,
        output: null,
        files: null,
        requestId: null,
        ...fields,
      },
    });
    await this.flush();
    if (advance) this.pass();
    return nid;
  }

  async reasoning(text: string): Promise<void> {
    await this.item("reasoning", { text });
  }

  async message(text: string): Promise<void> {
    await this.item("assistant_message", { text });
  }

  /** 跑完的命令。 */
  async command(cmd: string, output: string, exitCode = 0): Promise<void> {
    await this.item("command", { command: cmd, cwd: this.sess.input.cwd, output, exitCode, status: exitCode === 0 ? "completed" : "failed" });
  }

  /** 还在跑的命令（不往前走时钟），返回原生编号，之后可以用 finish 结束它。 */
  running(cmd: string, partial: string): Promise<string> {
    return this.item("command", { command: cmd, cwd: this.sess.input.cwd, output: partial, status: "in_progress" }, undefined, false);
  }

  async finish(nativeId: string, cmd: string, output: string, exitCode = 0): Promise<void> {
    await this.item("command", { command: cmd, cwd: this.sess.input.cwd, output, exitCode, status: exitCode === 0 ? "completed" : "failed" }, nativeId);
  }

  async files(files: { path: string; kind: "add" | "update" | "delete"; added: number; removed: number }[]): Promise<void> {
    await this.item("file_change", { files });
  }

  async tool(server: string | null, name: string, text: string, status: DriverItem["status"] = "completed"): Promise<void> {
    await this.item("tool_call", { tool: { server, name }, text, status });
  }
}
