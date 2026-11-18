// SPDX-License-Identifier: GPL-3.0-or-later
// 流式输出的脱敏（第 15 节第 17 条、D-145）：外部智能体的输出片段只走内存和 SSE，推给网页之前和入库一样
// 换掉密钥值和代理令牌（含刚作废的）。一个值可能被切在两个片段之间：每个（Agent、条目、输出种类）留一小段尾巴，
// 只在它像某个值的开头时才留，最多留"那个值的长度减一"个字，和下一个片段拼起来再脱敏；条目结束、进程退出时放出来。
import type { OutputChunk, OutputFeed } from "../types.ts";
import { SECRET_MIN_LENGTH } from "./redact.ts";

export interface RedactingOutputFeedDeps {
  /** 真正推给订阅方（SSE）的输出。 */
  inner: OutputFeed;
  /** 和入库、日志用的同一个脱敏函数（密钥库加代理令牌）。 */
  redactText: (text: string) => string;
  /** 要认的值（密钥库里的、代理令牌）：用来判断尾巴是不是某个值的开头。 */
  secretValues: () => readonly string[];
}

const SEP = "\u0000";

function keyOf(agentId: string, itemId: string, stream: OutputChunk["stream"]): string {
  return `${agentId}${SEP}${itemId}${SEP}${stream}`;
}

/**
 * text 末尾最长的一段"某个值的开头"（不是整个值）从哪开始；没有时为 text.length。
 * 每个值只看末尾不到它长度的那几个位置，先比首字，再比整段。
 */
export function heldTailStart(text: string, values: readonly string[]): number {
  let best = text.length;
  for (const v of values) {
    if (v.length < SECRET_MIN_LENGTH) continue;
    const c0 = v.charCodeAt(0);
    for (let j = Math.max(0, text.length - (v.length - 1)); j < best; j++) {
      if (text.charCodeAt(j) === c0 && v.startsWith(text.slice(j))) {
        best = j;
        break;
      }
    }
  }
  return best;
}

export class RedactingOutputFeed implements OutputFeed {
  readonly #deps: RedactingOutputFeedDeps;
  /** 留着的尾巴（已经脱敏过，本身不含完整的值），按（Agent、条目、输出种类）。 */
  readonly #held = new Map<string, { chunk: OutputChunk; text: string }>();

  constructor(deps: RedactingOutputFeedDeps) {
    this.#deps = deps;
  }

  publishOutput(c: OutputChunk): void {
    const key = keyOf(c.agentId, c.itemId, c.stream);
    const prev = this.#held.get(key);
    const text = this.#deps.redactText(prev ? prev.text + c.chunk : c.chunk);
    const cut = heldTailStart(text, this.#deps.secretValues());
    if (cut < text.length) this.#held.set(key, { chunk: c, text: text.slice(cut) });
    else this.#held.delete(key);
    if (cut > 0) this.#deps.inner.publishOutput({ ...c, chunk: text.slice(0, cut) });
  }

  subscribeOutput(listener: (chunk: OutputChunk) => void): () => void {
    return this.#deps.inner.subscribeOutput(listener);
  }

  /** 条目结束了（不会再有它的片段）：留着的尾巴放出来。尾巴里没有完整的值，和入库的输出一致。 */
  endItem(agentId: string, itemId: string): void {
    this.#flush((c) => c.agentId === agentId && c.itemId === itemId);
  }

  /** 这代进程结束了：这个 Agent 留着的尾巴都放出来。 */
  endAgent(agentId: string): void {
    this.#flush((c) => c.agentId === agentId);
  }

  #flush(match: (c: OutputChunk) => boolean): void {
    for (const [key, h] of Array.from(this.#held)) {
      if (!match(h.chunk)) continue;
      this.#held.delete(key);
      this.#deps.inner.publishOutput({ ...h.chunk, chunk: h.text });
    }
  }
}
