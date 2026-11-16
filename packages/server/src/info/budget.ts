// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集的上限计数（m2-spec 4.6）：
// - 工具调用在运行器的 beforeToolCall 里统一计（submit_result 不算）；工具里的 take("tool_call") 只检查、不再加。
// - 页数、字数由工具调 take("page") / take("chars", n) 计：还没到上限就放行并加上，到了返回 false。
//   字数按"读之前还没到上限"放行，最后一次可能超出一点（一页、一次读取）。
// - 模型请求在 streamFn 外面计，重试和 model_native 搜索的请求也算。
// - 到了上限进入"收尾"：submit_result 以外的工具一律拒绝，再给 2 次模型请求（不超过 maxModelRequests）。
//   工具调用次数到了上限时，同一批里已经放行的调用照常执行（pi 先对一批调用逐个过 beforeToolCall 再一起执行，
//   后面那个被挡住不能连累前面放行了、计了数的），页数、字数照样按各自的上限检查。
import type { InfoLimits, InfoUsage } from "@opendots/contracts";
import { emptyInfoUsage } from "@opendots/contracts";
import type { InfoBudgetKind } from "./provider.ts";

export const FINAL_GRACE_REQUESTS = 2;

export class InfoBudget {
  readonly usage: InfoUsage = emptyInfoUsage();
  /** 进入收尾的原因；null 表示还没进入。 */
  finalReason: string | null = null;
  /** 进入收尾时已经发出的模型请求数。 */
  private finalAt = 0;
  /** 收尾是因为工具调用次数到了上限（这时放行过的调用还能 take）。 */
  private finalByCallCap = false;

  readonly limits: InfoLimits;

  constructor(limits: InfoLimits) {
    this.limits = limits;
  }

  get final(): boolean {
    return this.finalReason !== null;
  }

  /** 进入收尾（只记第一次的原因）。 */
  enterFinal(reason: string): void {
    if (this.finalReason !== null) return;
    this.finalReason = reason;
    this.finalAt = this.usage.modelRequests;
  }

  /** 工具调用入口（运行器调）：放行就加一。 */
  admitToolCall(): boolean {
    if (this.final) return false;
    if (this.usage.toolCalls >= this.limits.maxToolCalls) {
      this.enterFinal(`工具调用已到上限 ${this.limits.maxToolCalls} 次`);
      this.finalByCallCap = true;
      return false;
    }
    this.usage.toolCalls++;
    return true;
  }

  /** InfoToolContext.budget.take。 */
  take(kind: InfoBudgetKind, n = 1): boolean {
    // 只有放行了的调用会走到这里：次数到上限之后不会再放行新的，所以不用再挡
    if (this.final && !this.finalByCallCap) return false;
    const L = this.limits;
    const u = this.usage;
    switch (kind) {
      case "tool_call":
        return u.toolCalls <= L.maxToolCalls;
      case "page":
        if (u.pagesFetched >= L.maxPages) {
          this.enterFinal(`抓取页数已到上限 ${L.maxPages} 页`);
          return false;
        }
        u.pagesFetched += Math.max(1, Math.floor(n));
        return true;
      case "chars":
        if (u.charsRead >= L.maxCharsRead) {
          this.enterFinal(`读进来的字数已到上限 ${L.maxCharsRead} 字`);
          return false;
        }
        u.charsRead += Math.max(0, Math.floor(n));
        if (u.charsRead >= L.maxCharsRead) this.enterFinal(`读进来的字数已到上限 ${L.maxCharsRead} 字`);
        return true;
    }
  }

  /** 这次模型请求能不能发：返回拒绝的原因，或者 null。不加计数。 */
  requestRefusal(): string | null {
    const max = this.limits.maxModelRequests;
    if (this.usage.modelRequests >= max) return `模型请求已到上限 ${max} 次`;
    if (this.final && this.usage.modelRequests >= this.finalAt + FINAL_GRACE_REQUESTS) {
      return `${this.finalReason}，之后又给了 ${FINAL_GRACE_REQUESTS} 次模型请求，仍没有交回结果`;
    }
    return null;
  }

  countRequest(): void {
    this.usage.modelRequests++;
  }

  /** 一次请求的用量：输入 token 含缓存读写。 */
  addUsage(input: number, output: number, cost: number): void {
    this.usage.inputTokens += Math.max(0, Math.round(input));
    this.usage.outputTokens += Math.max(0, Math.round(output));
    this.usage.costUsd += Math.max(0, cost);
  }

  /** 累计的输入 token、花费、剩下的请求数：该收尾时返回原因。 */
  spendReason(): string | null {
    const L = this.limits;
    const u = this.usage;
    if (u.inputTokens >= L.maxInputTokens) return `累计输入 token 已到上限 ${L.maxInputTokens}`;
    if (L.maxCostUsd !== null && u.costUsd >= L.maxCostUsd) return `花费已到上限 ${L.maxCostUsd} 美元`;
    if (u.modelRequests >= L.maxModelRequests - 1) return `模型请求只剩 ${Math.max(0, L.maxModelRequests - u.modelRequests)} 次`;
    return null;
  }

  snapshot(): InfoUsage {
    return { ...this.usage };
  }
}
