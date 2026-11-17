// SPDX-License-Identifier: GPL-3.0-or-later
// 界面预览里假模型的"导演"：和演示实例（demo-ui/director.ts）一样，给每个 Dot 登记"看到什么样的一批就怎么回"的规则
// （按先后、每条只用一次；一条规则是几步回复，第一步回这一批，后面几步回之后的工具结果），
// 区别是没有规则匹配时按这里的话回（看这一批里是什么，回一句和预览故事对得上的话），不用演示实例里的那几句。
// 回复的写法（say、call）、条件（has、itemOf）、取工具结果（resultOf）、假 Codex 的时间线（AgentActor）都直接用演示实例的。
// 不调用任何模型：Dot 的回复全是写好的 faux 消息。
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { envelopeItems, fauxAssistantMessage, textOf, type EnvelopeItem, type FauxDotModel } from "../../src/index.ts";
import type { Step } from "../demo-ui/director.ts";

export { AgentActor, call, has, itemOf, resultOf, say, type Step } from "../demo-ui/director.ts";

interface Rule {
  name: string;
  match: (items: EnvelopeItem[]) => boolean;
  steps: Step[];
  used: boolean;
  /** 灌数据时用不上、预览时你在网页上操作了才会用上的规则（不算"没用上"）。 */
  optional: boolean;
}

export class PreviewDirector {
  private readonly rules = new Map<string, Rule[]>();
  private readonly active = new Map<string, { steps: Step[]; batch: EnvelopeItem[] }>();
  /** 没有规则匹配的批次：Dot 编号、这一批的条目种类和开头几个字（排查用）。 */
  readonly unmatched: { dotId: string; kinds: string[]; text: string }[] = [];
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
    this.add(dotId, { name, match, steps, used: false, optional: false });
  }

  /** 登记一条预览时才可能用上的规则（比如你在网页上批准以后）。 */
  later(dotId: string, name: string, match: (items: EnvelopeItem[]) => boolean, ...steps: Step[]): void {
    this.add(dotId, { name, match, steps, used: false, optional: true });
  }

  private add(dotId: string, rule: Rule): void {
    const list = this.rules.get(dotId) ?? [];
    list.push(rule);
    this.rules.set(dotId, list);
  }

  /** 灌数据时应该用上、却没用上的规则（排查用）。 */
  pending(): string[] {
    return [...this.rules.values()].flat().filter((r) => !r.used && !r.optional).map((r) => r.name);
  }

  private async next(dotId: string, ctx: TranscriptContext): Promise<AssistantMessage> {
    const last = ctx.messages.at(-1) as { role?: string } | undefined;
    if (last?.role === "toolResult") {
      const cur = this.active.get(dotId);
      const step = cur?.steps.shift();
      if (cur && step) return typeof step === "function" ? step(ctx, cur.batch) : step;
      this.active.delete(dotId);
      return fauxAssistantMessage("好的。");
    }
    const items = envelopeItems(textOf(last));
    const rule = (this.rules.get(dotId) ?? []).find((r) => !r.used && r.match(items));
    if (rule) {
      rule.used = true;
      const [first, ...rest] = rule.steps;
      this.active.set(dotId, { steps: rest, batch: items });
      if (!first) return fauxAssistantMessage("好的。");
      return typeof first === "function" ? first(ctx, items) : first;
    }
    this.active.delete(dotId);
    this.unmatched.push({ dotId, kinds: items.map((i) => i.kind), text: items.map((i) => i.text.replace(/\s+/g, " ").slice(0, 60)).join(" | ") });
    return fauxAssistantMessage(idleReply(items));
  }
}

/** 没有规则时，按这一批里最要紧的那种条目回一句。 */
function idleReply(items: EnvelopeItem[]): string {
  const kinds = new Set(items.map((i) => i.kind));
  if (kinds.has("patrol")) return "看过了：手上的 Agent 都还在推进，先不打扰它们。";
  if (kinds.has("stall_detected") || kinds.has("watchdog")) return "看到提醒了。等你处理的审批还在收件箱里，我先不催。";
  if (kinds.has("work_order_canceled")) return "收到，这张单不做了，名下没有在跑的 Agent。";
  if (kinds.has("plan_dependency_ready")) return "前一步完成了，下一步等手上的 Agent 交回再派。";
  if (kinds.has("user_profile")) return "看到新版的用户档案了，之后照着办。";
  if (kinds.has("user_message")) return "收到，我记下了。";
  return "收到。";
}
