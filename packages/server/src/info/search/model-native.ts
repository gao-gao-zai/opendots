// SPDX-License-Identifier: GPL-3.0-or-later
// 模型自带的搜索（m2-spec 4.3 第 1 条、第 11 节第 1 项、第 12 节第 19 题）：用信息搜集模型单独发一次请求，
// 在 pi-ai 的 onPayload 里给请求加上供应商自带的搜索工具：
// - Anthropic Messages：tools 加 `{ type: "web_search_20250305", name: "web_search", max_uses }`；
// - OpenAI Responses：tools 加 `{ type: "web_search" }`，include 加 `web_search_call.action.sources`。
// pi-ai 1.5.2 的这两个适配器会丢掉服务端搜索的结果块和引用（不进 AssistantMessage），但每个原始流事件都会先交给
// onProviderStreamEvent，这里从原始事件里收网址：Anthropic 的 web_search_tool_result（web_search_result）、
// citations_delta（web_search_result_location），OpenAI 的 url_citation 标注和 web_search_call 的 sources。
// 这次请求计入 maxModelRequests 和花费（由调用方的 beforeRequest / afterRequest 计数）。设置里标"实验"，默认不启用。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { normalizeContext, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { SearchHit, SearchSourceConfig } from "@opendots/contracts";
import { SearchError, clampCount, cleanHits, plainText, type SearchSource } from "./types.ts";

export const NATIVE_SEARCH_APIS = {
  anthropic: ["anthropic-messages"],
  openai: ["openai-responses", "azure-openai-responses", "openai-codex-responses"],
} as const;

export interface ModelNativeDeps {
  resolveModel: () => Promise<{ model: Model<any>; apiKey?: string }>;
  streamSimple: StreamFn;
  /** 发请求之前调：返回拒绝的原因（到了上限），或者 null 放行。 */
  beforeRequest?: () => string | null;
  /** 请求结束之后调（不管成败），带上这次的 assistant 消息：用量、花费照算。 */
  afterRequest?: (msg: AssistantMessage, model: Model<any>) => void;
  /** Anthropic 的 max_uses，默认 3。 */
  maxUses?: number;
  now?: () => number;
}

interface Found {
  title: string;
  snippet: string;
  publishedAt?: string;
  cited: boolean;
  order: number;
}

/** 从原始流事件里收搜索结果和引用的网址。 */
export class CitationCollector {
  private readonly found = new Map<string, Found>();
  private order = 0;

  onEvent(data: unknown): void {
    this.walk(data, 0);
  }

  private add(url: unknown, title: unknown, snippet: unknown, publishedAt: unknown, cited: boolean): void {
    if (typeof url !== "string" || !url) return;
    const cur = this.found.get(url);
    const t = plainText(title);
    const s = plainText(snippet);
    if (cur) {
      if (!cur.title && t) cur.title = t;
      // 摘要最后只留 1000 字（cleanHits），够了就不再拼：同一个网址的引用可能有很多条。
      if (s && cur.snippet.length < 1000 && !cur.snippet.includes(s)) cur.snippet = cur.snippet ? `${cur.snippet} … ${s}` : s;
      cur.cited ||= cited;
      return;
    }
    this.found.set(url, {
      title: t,
      snippet: s,
      ...(typeof publishedAt === "string" && publishedAt ? { publishedAt } : {}),
      cited,
      order: this.order++,
    });
  }

  private walk(v: unknown, depth: number): void {
    if (depth > 10 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v) this.walk(x, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    switch (o.type) {
      case "web_search_result":
        this.add(o.url, o.title, "", o.page_age, false);
        break;
      case "web_search_result_location":
        this.add(o.url, o.title, o.cited_text, undefined, true);
        break;
      case "url_citation":
        this.add(o.url, o.title, "", undefined, true);
        break;
      case "url":
        this.add(o.url, o.title, "", undefined, false);
        break;
      default:
        break;
    }
    for (const [k, x] of Object.entries(o)) {
      if (k === "encrypted_content" || k === "encrypted_index") continue;
      if (x !== null && typeof x === "object") this.walk(x, depth + 1);
    }
  }

  /** 引用过的在前，其余按出现顺序。 */
  hits(): SearchHit[] {
    return [...this.found.entries()]
      .sort(([, a], [, b]) => Number(b.cited) - Number(a.cited) || a.order - b.order)
      .map(([url, f]) => ({ title: f.title || url, url, snippet: f.snippet, ...(f.publishedAt ? { publishedAt: f.publishedAt } : {}) }));
  }
}

/** 给请求加上供应商自带的搜索工具；不支持的接口返回 null。 */
export function addNativeSearchTool(api: string, payload: unknown, maxUses: number): unknown | null {
  if (payload === null || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const tools = Array.isArray(p.tools) ? p.tools : [];
  if ((NATIVE_SEARCH_APIS.anthropic as readonly string[]).includes(api)) {
    return { ...p, tools: [...tools, { type: "web_search_20250305", name: "web_search", max_uses: maxUses }] };
  }
  if ((NATIVE_SEARCH_APIS.openai as readonly string[]).includes(api)) {
    const include = Array.isArray(p.include) ? p.include : [];
    return {
      ...p,
      tools: [...tools, { type: "web_search" }],
      include: include.includes("web_search_call.action.sources") ? include : [...include, "web_search_call.action.sources"],
    };
  }
  return null;
}

export function supportsNativeSearch(api: string): boolean {
  return ([...NATIVE_SEARCH_APIS.anthropic, ...NATIVE_SEARCH_APIS.openai] as string[]).includes(api);
}

const SYSTEM = "你是搜索助手。用自带的网页搜索工具搜索用户给的查询，列出最相关的结果，每条写明标题和网址，最后用几句话概括。只回答和查询有关的内容。";

function textOf(msg: AssistantMessage): string {
  return msg.content
    .filter((c): c is Extract<AssistantMessage["content"][number], { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("")
    .trim();
}

export function modelNativeSource(cfg: SearchSourceConfig, deps: ModelNativeDeps): SearchSource {
  return {
    id: cfg.id,
    kind: "model_native",
    label: cfg.label,
    async search(q, signal) {
      let resolved: { model: Model<any>; apiKey?: string };
      try {
        resolved = await deps.resolveModel();
      } catch (e) {
        throw new SearchError(`模型自带搜索用不了：${e instanceof Error ? e.message : String(e)}`);
      }
      const { model, apiKey } = resolved;
      if (!supportsNativeSearch(model.api)) {
        throw new SearchError(`模型 ${model.provider}/${model.id} 的接口（${model.api}）不支持自带搜索，只支持 Anthropic Messages 和 OpenAI Responses`);
      }
      const refusal = deps.beforeRequest?.() ?? null;
      if (refusal) throw new SearchError(refusal);
      const collector = new CitationCollector();
      const maxUses = deps.maxUses ?? 3;
      const context = normalizeContext({
        systemPrompt: SYSTEM,
        messages: [{ role: "user", content: q.query, timestamp: (deps.now ?? Date.now)() }],
      });
      const stream = await deps.streamSimple(model, context, {
        ...(apiKey ? { apiKey } : {}),
        signal,
        cacheRetention: "none",
        onPayload: (payload, m) => addNativeSearchTool((m as Model<any>).api, payload, maxUses) ?? undefined,
        onProviderStreamEvent: (data) => collector.onEvent(data),
      });
      const msg = await stream.result();
      deps.afterRequest?.(msg, model);
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        // 供应商的错误文字是外部内容：不拼进平台的话，另放（交给模型时截短、包信封）
        const why = msg.stopReason === "aborted" ? "请求被中止" : "模型供应商返回了错误";
        throw new SearchError(`模型自带搜索失败（${why}）。`, msg.errorMessage ? { from: `${model.provider}/${model.id}`, text: msg.errorMessage } : null);
      }
      const answer = textOf(msg);
      return { hits: cleanHits(collector.hits(), clampCount(q.count)), ...(answer ? { answer } : {}) };
    },
  };
}
