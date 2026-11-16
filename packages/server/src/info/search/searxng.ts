// SPDX-License-Identifier: GPL-3.0-or-later
// SearXNG（m2-spec 4.3 第 1 条）：GET <baseUrl>/search?q=&format=json。要在 SearXNG 的 settings.yml 里
// 把 json 加进 search.formats，不然返回 403。结果在 results[]：{ url, title, content, publishedDate? }。
import type { SearchSourceConfig } from "@opendots/contracts";
import { SearchError, clampCount, cleanHits, endpoint, plainText, requestJson, type SearchSource, type SourceHttp } from "./types.ts";

interface SearxResult {
  title?: unknown;
  url?: unknown;
  content?: unknown;
  publishedDate?: unknown;
}

export function searxngSource(cfg: SearchSourceConfig, http: SourceHttp): SearchSource {
  return {
    id: cfg.id,
    kind: "searxng",
    label: cfg.label,
    async search(q, signal) {
      if (!cfg.baseUrl?.trim()) throw new SearchError(`搜索来源 ${cfg.label} 没有配置地址`);
      const url = endpoint(cfg.baseUrl, "", "/search");
      const count = clampCount(q.count);
      url.searchParams.set("q", q.query);
      url.searchParams.set("format", "json");
      const data = (await requestJson(http, { method: "GET", url, headers: { Accept: "application/json" } }, signal, `SearXNG（${cfg.label}）`, {
        403: `SearXNG（${cfg.label}）拒绝了 json 输出（HTTP 403）：请在 settings.yml 的 search.formats 里加上 json`,
      })) as { results?: SearxResult[] };
      const results = Array.isArray(data?.results) ? data.results : [];
      return {
        hits: cleanHits(
          results.map((r) => ({
            title: plainText(r.title),
            url: String(r.url ?? ""),
            snippet: plainText(r.content),
            ...(typeof r.publishedDate === "string" && r.publishedDate ? { publishedAt: r.publishedDate } : {}),
          })),
          count,
        ),
      };
    },
  };
}
