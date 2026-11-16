// SPDX-License-Identifier: GPL-3.0-or-later
// 两个探测接口的实现（m2-spec 8.1，HttpAppDeps.infoProbes）：试搜一次、列出 MCP 服务的工具。
// 试搜用和信息搜集同一套搜索来源（可信客户端）；列出 MCP 工具由 D-local 的 mcp/ 提供，没接上时报"还没接上"。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { InfoSearchTestRequest, InfoSearchTestResponse, McpToolsResponse, ModelRef, SearchSourceConfig, Settings } from "@opendots/contracts";
import type { InfoProbes } from "../http/deps.ts";
import { HttpError, badRequest, notFound } from "../http/errors.ts";
import type { HttpRequestOptions } from "./net/http.ts";
import type { ProxyEnv } from "./net/proxy.ts";
import { createSearchSource, SearchError, type SearchSource } from "./search/index.ts";
import { QUERY_MAX_CHARS } from "./web/search-tool.ts";

export interface InfoProbeDeps {
  settings: () => Settings;
  revealSecret: (name: string) => string | null;
  env: ProxyEnv;
  redact: (text: string) => string;
  /** model_native 试搜用：信息搜集模型。 */
  resolveModel?: (ref: ModelRef) => Promise<{ model: Model<any>; apiKey?: string }>;
  streamSimple?: () => Promise<StreamFn>;
  searchSource?: (cfg: SearchSourceConfig) => SearchSource | null;
  /** 列出 MCP 工具（D-local 提供）。 */
  mcpTools?: (serverId: string) => Promise<McpToolsResponse>;
  tlsCa?: HttpRequestOptions["ca"];
  timeoutMs?: number;
}

export const SEARCH_TEST_COUNT = 5;

export function createInfoProbes(deps: InfoProbeDeps): InfoProbes {
  return {
    async searchTest(req: InfoSearchTestRequest): Promise<InfoSearchTestResponse> {
      const query = String(req?.query ?? "").trim();
      if (!query) throw badRequest("搜索词不能为空");
      if (query.length > QUERY_MAX_CHARS) throw badRequest(`搜索词太长（最多 ${QUERY_MAX_CHARS} 字）`);
      const settings = deps.settings();
      const cfg = settings.info.searchSources.find((s) => s.id === req.sourceId);
      if (!cfg) throw notFound(`没有这个搜索来源：${String(req?.sourceId ?? "")}`);
      const modelRef = settings.info.model;
      const native =
        cfg.kind === "model_native" && modelRef && deps.resolveModel && deps.streamSimple
          ? { resolveModel: () => deps.resolveModel!(modelRef), streamSimple: await deps.streamSimple() }
          : null;
      const source = createSearchSource(cfg, {
        revealSecret: deps.revealSecret,
        env: deps.env,
        native,
        override: deps.searchSource,
        ...(deps.tlsCa ? { ca: deps.tlsCa } : {}),
      });
      try {
        const out = await source.search({ query, count: SEARCH_TEST_COUNT }, AbortSignal.timeout(deps.timeoutMs ?? 30_000));
        return { hits: out.hits.map((h) => ({ ...h, title: deps.redact(h.title), snippet: deps.redact(h.snippet) })) };
      } catch (e) {
        const msg = e instanceof SearchError ? e.message : `试搜失败：${e instanceof Error ? e.message : String(e)}`;
        throw new HttpError("rejected", deps.redact(msg));
      }
    },
    async mcpTools(serverId: string): Promise<McpToolsResponse> {
      if (!deps.mcpTools) throw new HttpError("invalid_state", "列出 MCP 工具还没接上");
      return deps.mcpTools(serverId);
    },
  };
}
