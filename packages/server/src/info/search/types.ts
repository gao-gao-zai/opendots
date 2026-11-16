// SPDX-License-Identifier: GPL-3.0-or-later
// 搜索来源的接口（m2-spec 4.3 第 1 条）。和 spec 的写法相比，search 多返回一个可选的 answer：
// model_native 的模型回答放在这里，其余来源没有。
import type { SearchHit, SearchSourceConfig } from "@opendots/contracts";
import type { HttpResponse } from "../net/http.ts";
import { jsonNestingDepth } from "../json-text.ts";

/** 搜索接口返回的 JSON 最多嵌套这么多层（正常的结果十几层），更深的不解析。 */
export const SEARCH_JSON_MAX_DEPTH = 256;

export interface SearchRequest {
  query: string;
  count: number;
  /**
   * 原始问题（可选）：认得的来源（deepseek 的 ori_question）一起发出去，帮对方给结果排序。
   * 这也是外发内容：调用方给了它，就要像搜索词一样记进外发日志。web_search 现在不给（见 deepseek.ts 的说明）。
   */
  question?: string;
}

export interface SearchOutcome {
  hits: SearchHit[];
  /** 模型自带搜索的回答（model_native）。 */
  answer?: string;
}

export interface SearchSource {
  id: string;
  kind: SearchSourceConfig["kind"];
  label: string;
  search(q: SearchRequest, signal: AbortSignal): Promise<SearchOutcome>;
}

/**
 * 搜索失败：message 是平台自己的中文说明，不含密钥。对方（模型供应商、搜索服务）返回的原文不拼进 message，
 * 放在 external：交给信息搜集模型时脱敏、截到 1000 字，另包进外部内容的信封（web/search-tool.ts）。
 */
export class SearchError extends Error {
  readonly external: { from: string; text: string } | null;
  /** 确定什么都没发出去（搜索词不合对方的规定、没配密钥）：web_search 的结果标 NOT_SENT，日志里不算外发。 */
  readonly notSent: boolean;
  constructor(message: string, external?: { from: string; text: string } | null, opts: { notSent?: boolean } = {}) {
    super(message);
    this.name = "SearchError";
    this.external = external && external.text ? external : null;
    this.notSent = opts.notSent === true;
  }
}

/** 搜索来源用的 HTTP（可信客户端，net/fetcher.ts 的 trustedRequest 包一层）。 */
export type SourceHttp = (
  req: { method: "GET" | "POST"; url: URL; headers?: Record<string, string>; body?: string },
  signal: AbortSignal,
) => Promise<HttpResponse>;

/** 配置里的地址作为接口根地址，拼上路径。 */
export function endpoint(baseUrl: string | null | undefined, fallback: string, path: string): URL {
  const root = (baseUrl?.trim() || fallback).replace(/\/+$/, "");
  return new URL(`${root}${path}`);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'" };

/**
 * 进 plainText 的字数上限。标题、摘要最后只留 300、1000 字（cleanHits），先截短再跑正则：
 * `<[^>]*>` 遇到一长串没有 `>` 的 `<` 会退化成平方级，在平台的主线程上跑（响应最多 2 MB）。
 */
export const PLAIN_TEXT_INPUT_MAX = 4000;

/** 摘要里的 HTML 标签去掉、常见实体解码。 */
export function plainText(s: unknown): string {
  if (typeof s !== "string") return "";
  return s
    .slice(0, PLAIN_TEXT_INPUT_MAX)
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      const k = e.toLowerCase();
      if (ENTITIES[k] !== undefined) return ENTITIES[k]!;
      if (k.startsWith("#x")) return String.fromCodePoint(Number.parseInt(k.slice(2), 16) || 32);
      if (k.startsWith("#")) return String.fromCodePoint(Number(k.slice(1)) || 32);
      return m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** 发请求、读 JSON。HTTP 错误换成说人话的 SearchError。 */
export async function requestJson(
  http: SourceHttp,
  req: Parameters<SourceHttp>[0],
  signal: AbortSignal,
  what: string,
  hints: Partial<Record<number, string>> = {},
): Promise<unknown> {
  let res: HttpResponse;
  try {
    res = await http(req, signal);
  } catch (e) {
    throw new SearchError(`${what}请求失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (res.status >= 300 && res.status < 400) throw new SearchError(`${what}返回了重定向（HTTP ${res.status}），搜索来源不跟随重定向，请检查地址`);
  if (res.status === 401 || res.status === 403) throw new SearchError(hints[res.status] ?? `${what}拒绝了请求（HTTP ${res.status}），请检查密钥`);
  if (res.status === 429) throw new SearchError(`${what}限流了（HTTP 429），稍后再试`);
  if (res.status >= 400) throw new SearchError(hints[res.status] ?? `${what}返回 HTTP ${res.status}`);
  if (res.truncated) throw new SearchError(`${what}的响应太大`);
  return parseSearchJson(res.body.toString("utf8"), what);
}

/** 解析搜索接口返回的 JSON；嵌套太深、不是 JSON 都报 SearchError。 */
export function parseSearchJson(text: string, what: string): unknown {
  // JSON.parse 在主线程上：响应最多 2 MB，但一层套一层的数组光解析就要一秒左右。搜索接口的结果没有这么深的，先数一遍括号挡掉
  if (jsonNestingDepth(text, SEARCH_JSON_MAX_DEPTH) > SEARCH_JSON_MAX_DEPTH) throw new SearchError(`${what}返回的 JSON 嵌套太深`);
  try {
    return JSON.parse(text);
  } catch {
    throw new SearchError(`${what}返回的不是 JSON`);
  }
}

export function clampCount(n: number, max = 20): number {
  return Math.min(max, Math.max(1, Math.floor(n)));
}

/** 去掉网址不合法、重复的结果。 */
export function cleanHits(hits: SearchHit[], count: number): SearchHit[] {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const h of hits) {
    let url: string;
    try {
      const u = new URL(h.url);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      url = u.href;
    } catch {
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ title: h.title.slice(0, 300), url, snippet: h.snippet.slice(0, 1000), ...(h.publishedAt ? { publishedAt: h.publishedAt } : {}) });
    if (out.length >= count) break;
  }
  return out;
}
