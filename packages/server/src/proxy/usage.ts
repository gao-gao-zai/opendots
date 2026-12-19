// SPDX-License-Identifier: GPL-3.0-or-later
// 从模型接口的响应里顺手读出用量（m4-spec 9.2 第 6 条）：流式响应读 SSE 的 message_start、message_delta，
// 非流式的读 JSON 顶层的 usage。Gemini 的 JSON、流式数组和 SSE 读 usageMetadata 的累计值。
// 里程碑 5（m5-spec 6.2）多读两样：模型名（message.model，非流式的是顶层的 model），以及
// usage.cache_creation.ephemeral_1h_input_tokens（1 小时缓存写入，有就读；它包含在 cache_creation_input_tokens 里）。
import { StringDecoder } from "node:string_decoder";

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  /** cacheCreationInputTokens 里 1 小时缓存写入的部分（m5-spec 6.2），没给为 0。 */
  cacheCreation1hInputTokens: number;
  /** 上游回应里的模型名，没给为 null。 */
  model: string | null;
}

/** SSE 的一行最多读这么长；JSON 响应最多攒这么多字节来解析。超了就不读了。 */
const MAX_LINE = 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;

type UsageJson = Partial<Record<"input_tokens" | "output_tokens" | "cache_creation_input_tokens" | "cache_read_input_tokens", unknown>> & {
  cache_creation?: { ephemeral_1h_input_tokens?: unknown } | null;
};

/** 模型名：非空字符串，最长 200 字（只是记下来查单价，太长的截掉）。 */
function modelName(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 200) : null;
}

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
        const body = JSON.parse(Buffer.concat(this.#json).toString("utf8")) as { usage?: UsageJson; model?: unknown };
        if (Array.isArray(body)) {
          for (const event of body) this.#gemini(event);
        } else if (body && typeof body === "object" && body.usage) this.#apply(body.usage, true, modelName(body.model));
        else this.#gemini(body);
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
    let msg: { type?: unknown; message?: { usage?: UsageJson; model?: unknown }; usage?: UsageJson };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (msg?.type === "message_start" && msg.message?.usage) this.#apply(msg.message.usage, true, modelName(msg.message.model));
    else if (msg?.type === "message_delta" && msg.usage) this.#apply(msg.usage, false, null);
    else this.#gemini(msg);
  }

  #gemini(event: unknown): void {
    if (!event || typeof event !== "object" || !("usageMetadata" in event)) return;
    const meta = event.usageMetadata;
    if (!meta || typeof meta !== "object") return;
    const u = meta as Record<string, unknown>;
    const prompt = num(u.promptTokenCount);
    const cached = num(u.cachedContentTokenCount);
    const candidates = num(u.candidatesTokenCount);
    const thoughts = num(u.thoughtsTokenCount);
    const tool = num(u.toolUsePromptTokenCount);
    if ([prompt, cached, candidates, thoughts, tool].every(value => value === null)) return;
    // 各项均为截至当前帧的值。缓存包含在 prompt 中，思考用量另计。
    const total = prompt ?? this.#geminiPrompt;
    this.#geminiPrompt = total;
    this.#geminiCached = cached ?? this.#geminiCached;
    this.#geminiCandidates = candidates ?? this.#geminiCandidates;
    this.#geminiThoughts = thoughts ?? this.#geminiThoughts;
    this.#geminiTool = tool ?? this.#geminiTool;
    const cacheReadInputTokens = Math.min(total, this.#geminiCached);
    this.#usage = {
      inputTokens: total - cacheReadInputTokens + this.#geminiTool,
      outputTokens: this.#geminiCandidates + this.#geminiThoughts,
      cacheReadInputTokens,
      cacheCreationInputTokens: 0,
      cacheCreation1hInputTokens: 0,
      model: modelName("modelVersion" in event ? event.modelVersion : null) ?? this.#usage?.model ?? null,
    };
  }

  #geminiPrompt = 0;
  #geminiCached = 0;
  #geminiCandidates = 0;
  #geminiThoughts = 0;
  #geminiTool = 0;

  /** message_start 给出整份；message_delta 里的是累计值，有哪项就更新哪项（output_tokens 取最新的）。模型名只在 message_start 里。 */
  #apply(u: UsageJson, initial: boolean, model: string | null): void {
    const cur = this.#usage ?? { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cacheCreation1hInputTokens: 0, model: null };
    const pick = (v: unknown, old: number) => num(v) ?? (initial ? 0 : old);
    const cc = u.cache_creation && typeof u.cache_creation === "object" ? u.cache_creation : null;
    const creation = pick(u.cache_creation_input_tokens, cur.cacheCreationInputTokens);
    // 1 小时的部分不会比总的多（上游给错时按总的封顶）。
    const oneHour = Math.min(creation, num(cc?.ephemeral_1h_input_tokens) ?? (initial ? 0 : cur.cacheCreation1hInputTokens));
    this.#usage = {
      inputTokens: pick(u.input_tokens, cur.inputTokens),
      outputTokens: pick(u.output_tokens, cur.outputTokens),
      cacheCreationInputTokens: creation,
      cacheReadInputTokens: pick(u.cache_read_input_tokens, cur.cacheReadInputTokens),
      cacheCreation1hInputTokens: oneHour,
      model: model ?? cur.model,
    };
  }
}

/** 旁听请求体最多攒这么多字节（超了就不看了，只是记警告用）。 */
const MAX_REQUEST_BODY = 8 * 1024 * 1024;

/** 攒下请求体（不改写，转发照旧流式），结束时交给 contextEditsOf。 */
export class RequestBodySniffer {
  #chunks: Buffer[] = [];
  #bytes = 0;
  #gaveUp = false;

  feed(chunk: Buffer): void {
    if (this.#gaveUp) return;
    this.#bytes += chunk.length;
    if (this.#bytes > MAX_REQUEST_BODY) {
      this.#gaveUp = true;
      this.#chunks = [];
      return;
    }
    this.#chunks.push(chunk);
  }

  end(): Buffer | null {
    if (this.#gaveUp || this.#chunks.length === 0) return null;
    const body = Buffer.concat(this.#chunks);
    this.#chunks = [];
    return body;
  }
}

/** 请求体里 context_management.edits 各项的 type（m5-spec V25）。解析不了的返回空。 */
export function contextEditsOf(body: Buffer): string[] {
  try {
    const json = JSON.parse(body.toString("utf8")) as { context_management?: { edits?: unknown } };
    const edits = json?.context_management?.edits;
    if (!Array.isArray(edits)) return [];
    return edits.map((e) => (e && typeof e === "object" && typeof (e as { type?: unknown }).type === "string" ? (e as { type: string }).type : "unknown"));
  } catch {
    return [];
  }
}
