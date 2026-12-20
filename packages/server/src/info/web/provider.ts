// SPDX-License-Identifier: GPL-3.0-or-later
// web 模式的内置工具提供者（m2-spec 4.3 第 1、2 条）：搜索看启用的来源，抓取看任务创建时的页数上限。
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
    // 零页只关闭内置抓取，避免误调时耗尽页数预算，让搜索和 MCP 也提前收尾。
    if (ctx.task.limits.maxPages > 0) tools.push(fetchUrlTool({ ...deps, ctx }));
    return { tools, close: async () => {} };
  };
}
