// SPDX-License-Identifier: GPL-3.0-or-later
// Brave Search 的网页搜索接口（m2-spec 4.3 第 1 条）。核对过官方文档：
// GET https://api.search.brave.com/res/v1/web/search?q=&count=（count 最多 20），密钥放在请求头 X-Subscription-Token；
// 结果在 web.results[]：{ title, url, description, page_age?, age? }，description 里带 <strong> 之类的标签。
import type { SearchSourceConfig } from "@opendots/contracts";
import { SearchError, clampCount, cleanHits, endpoint, plainText, requestJson, type SearchSource, type SourceHttp } from "./types.ts";

export const BRAVE_API = "https://api.search.brave.com";

interface BraveResult {
  title?: unknown;
  url?: unknown;
  description?: unknown;
  page_age?: unknown;
  age?: unknown;
}

export function braveSource(cfg: SearchSourceConfig, apiKey: string | null, http: SourceHttp): SearchSource {
  return {
    id: cfg.id,
    kind: "brave",
    label: cfg.label,
    async search(q, signal) {
      if (!apiKey) throw new SearchError(`搜索来源 ${cfg.label} 没有配置密钥`);
      const url = endpoint(cfg.baseUrl, BRAVE_API, "/res/v1/web/search");
      const count = clampCount(q.count);
      url.searchParams.set("q", q.query);
      url.searchParams.set("count", String(count));
      const data = (await requestJson(
        http,
        { method: "GET", url, headers: { Accept: "application/json", "X-Subscription-Token": apiKey } },
        signal,
        `Brave（${cfg.label}）`,
      )) as { web?: { results?: BraveResult[] } };
      const results = Array.isArray(data?.web?.results) ? data.web.results : [];
      return {
        hits: cleanHits(
          results.map((r) => {
            const published = typeof r.page_age === "string" ? r.page_age : typeof r.age === "string" ? r.age : undefined;
            return { title: plainText(r.title), url: String(r.url ?? ""), snippet: plainText(r.description), ...(published ? { publishedAt: published } : {}) };
          }),
          count,
        ),
      };
    },
  };
}
