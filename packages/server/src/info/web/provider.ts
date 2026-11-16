// SPDX-License-Identifier: GPL-3.0-or-later
// web 模式的内置工具提供者（m2-spec 4.3 第 1、2 条）：一个启用的搜索来源都没有时不提供 web_search，只有 fetch_url。
import type { InfoToolProvider } from "../provider.ts";
import type { SearchSource } from "../search/index.ts";
import { fetchUrlTool, type FetchToolDeps } from "./fetch-tool.ts";
import { webSearchTool } from "./search-tool.ts";

export interface WebProviderDeps extends Omit<FetchToolDeps, "ctx"> {
  sources: readonly SearchSource[];
}

export function webToolProvider(deps: WebProviderDeps): InfoToolProvider {
  return async (ctx) => {
    const tools = [];
    if (deps.sources.length > 0) tools.push(webSearchTool(ctx, deps.sources));
    tools.push(fetchUrlTool({ ...deps, ctx }));
    return { tools, close: async () => {} };
  };
}
