// SPDX-License-Identifier: GPL-3.0-or-later
// Tavily 的搜索接口（m2-spec 4.3 第 1 条）。核对过官方文档（docs.tavily.com 的 /search）：
// POST https://api.tavily.com/search，请求体 { query, max_results（最多 20）, search_depth }；
// 密钥现在的官方写法是请求头 `Authorization: Bearer <key>`（spec 写的"放在请求体里"是旧写法，这里照现行文档）。
// 结果在 results[]：{ title, url, content, published_date? }。
import type { SearchSourceConfig } from "@opendots/contracts";
import { SearchError, clampCount, cleanHits, endpoint, plainText, requestJson, type SearchSource, type SourceHttp } from "./types.ts";

export const TAVILY_API = "https://api.tavily.com";

interface TavilyResult {
  title?: unknown;
  url?: unknown;
  content?: unknown;
  published_date?: unknown;
}

export function tavilySource(cfg: SearchSourceConfig, apiKey: string | null, http: SourceHttp): SearchSource {
  return {
    id: cfg.id,
    kind: "tavily",
    label: cfg.label,
    async search(q, signal) {
      if (!apiKey) throw new SearchError(`搜索来源 ${cfg.label} 没有配置密钥`);
      const count = clampCount(q.count);
      const data = (await requestJson(
        http,
        {
          method: "POST",
          url: endpoint(cfg.baseUrl, TAVILY_API, "/search"),
          headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ query: q.query, max_results: count, search_depth: "basic", include_answer: false }),
        },
        signal,
        `Tavily（${cfg.label}）`,
      )) as { results?: TavilyResult[] };
      const results = Array.isArray(data?.results) ? data.results : [];
      return {
        hits: cleanHits(
          results.map((r) => ({
            title: plainText(r.title),
            url: String(r.url ?? ""),
            snippet: plainText(r.content),
            ...(typeof r.published_date === "string" && r.published_date ? { publishedAt: r.published_date } : {}),
          })),
          count,
        ),
      };
    },
  };
}
