// SPDX-License-Identifier: GPL-3.0-or-later
// 从模型接口的响应里顺手读出用量（m4-spec 9.2 第 6 条）：流式响应读 SSE 的 message_start、message_delta，
// 非流式的读 JSON 顶层的 usage。只是旁听，读不出不影响转发；一行太长、JSON 太大就放弃。
import { StringDecoder } from "node:string_decoder";

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

/** SSE 的一行最多读这么长；JSON 响应最多攒这么多字节来解析。超了就不读了。 */
const MAX_LINE = 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;

type UsageJson = Partial<Record<"input_tokens" | "output_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens", unknown>>;

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
}

export class UsageReader {
  readonly #sse: boolean;
  readonly #decoder = new StringDecoder("utf8");
  #line = "";
  #data: string[] = [];
  #json: Buffer[] = [];
  #jsonBytes = 0;
  #gaveUp = false;
  #usage: ModelUsage | null = null;

  /** contentType 是响应的 Content-Type；不是 SSE 也不是 JSON 的不读。 */
  constructor(contentType: string | undefined) {
    const ct = (contentType ?? "").toLowerCase();
    this.#sse = ct.includes("text/event-stream");
    if (!this.#sse && !ct.includes("json")) this.#gaveUp = true;
  }

  feed(chunk: Buffer): void {
    if (this.#gaveUp) return;
    try {
      if (this.#sse) this.#feedSse(this.#decoder.write(chunk));
      else {
        this.#jsonBytes += chunk.length;
        if (this.#jsonBytes > MAX_JSON) this.#giveUp();
        else this.#json.push(chunk);
      }
    } catch {
      this.#giveUp();
    }
  }

  /** 响应结束：返回读到的用量，读不出为 null。 */
  end(): ModelUsage | null {
    if (this.#gaveUp) return this.#usage;
    try {
      if (this.#sse) {
        this.#feedSse(`${this.#decoder.end()}\n\n`);
      } else {
        const body = JSON.parse(Buffer.concat(this.#json).toString("utf8")) as { usage?: UsageJson };
        if (body && typeof body === "object" && body.usage) this.#apply(body.usage, true);
      }
    } catch {
      // 读不出就算了
    }
    return this.#usage;
  }

  #giveUp(): void {
    this.#gaveUp = true;
    this.#line = "";
    this.#data = [];
    this.#json = [];
  }

  #feedSse(text: string): void {
    const s = this.#line + text;
    let start = 0;
    let nl: number;
    while ((nl = s.indexOf("\n", start)) >= 0) {
      const line = s.slice(start, nl).replace(/\r$/, "");
      start = nl + 1;
      if (line === "") this.#dispatch();
      else if (line.startsWith("data:")) this.#data.push(line.slice(5).replace(/^ /, ""));
    }
    const rest = s.slice(start);
    if (rest.length > MAX_LINE) return this.#giveUp();
    this.#line = rest;
  }

  #dispatch(): void {
    if (this.#data.length === 0) return;
    const raw = this.#data.join("\n");
    this.#data = [];
    let msg: { type?: unknown; message?: { usage?: UsageJson }; usage?: UsageJson };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (msg?.type === "message_start" && msg.message?.usage) this.#apply(msg.message.usage, true);
    else if (msg?.type === "message_delta" && msg.usage) this.#apply(msg.usage, false);
  }

  /** message_start 给出整份；message_delta 里的是累计值，有哪项就更新哪项（output_tokens 取最新的）。 */
  #apply(u: UsageJson, initial: boolean): void {
    const cur = this.#usage ?? { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
    const pick = (v: unknown, old: number) => num(v) ?? (initial ? 0 : old);
    this.#usage = {
      inputTokens: pick(u.input_tokens, cur.inputTokens),
      outputTokens: pick(u.output_tokens, cur.outputTokens),
      cacheCreationInputTokens: pick(u.cache_creation_input_tokens, cur.cacheCreationInputTokens),
      cacheReadInputTokens: pick(u.cache_read_input_tokens, cur.cacheReadInputTokens),
    };
  }
}
