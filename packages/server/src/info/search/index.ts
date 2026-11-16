// SPDX-License-Identifier: GPL-3.0-or-later
// 按设置建搜索来源（m2-spec 4.3 第 1 条）。密钥按名字从密钥库取；搜索来源走可信客户端（不做 SSRF 过滤、不跟随重定向）。
import type { SearchSourceConfig, Settings } from "@opendots/contracts";
import { trustedRequest } from "../net/fetcher.ts";
import type { HttpRequestOptions } from "../net/http.ts";
import type { ProxyEnv } from "../net/proxy.ts";
import { braveSource } from "./brave.ts";
import { deepseekSource } from "./deepseek.ts";
import { modelNativeSource, type ModelNativeDeps } from "./model-native.ts";
import { searxngSource } from "./searxng.ts";
import { tavilySource } from "./tavily.ts";
import { SearchError, type SearchSource, type SourceHttp } from "./types.ts";

export { SearchError, type SearchOutcome, type SearchRequest, type SearchSource } from "./types.ts";

/** 搜索来源的响应最多 2 MB，20 秒。 */
export const SOURCE_MAX_BYTES = 2 * 1024 * 1024;
export const SOURCE_TIMEOUT_MS = 20_000;

export interface SearchSourceDeps {
  /** 按名字取密钥（vault.reveal）。 */
  revealSecret: (name: string) => string | null;
  /** 读代理设置用的环境变量。 */
  env: ProxyEnv;
  /** model_native 用：信息搜集模型和计数。没给时 model_native 来源报"用不了"。 */
  native?: ModelNativeDeps | null;
  /** 测试替换：返回非 null 就用它，不建内置的。 */
  override?: ((cfg: SearchSourceConfig) => SearchSource | null) | undefined;
  /** 只给测试：信任自签证书。 */
  ca?: HttpRequestOptions["ca"];
  timeoutMs?: number;
}

export function sourceHttp(deps: Pick<SearchSourceDeps, "env" | "ca" | "timeoutMs">): SourceHttp {
  return (req, signal) =>
    trustedRequest({
      ...req,
      maxBytes: SOURCE_MAX_BYTES,
      signal,
      env: deps.env,
      timeoutMs: deps.timeoutMs ?? SOURCE_TIMEOUT_MS,
      ...(deps.ca ? { ca: deps.ca } : {}),
    });
}

/** 建一个来源。密钥不存在时照样建，搜索时报"没有配置密钥"。 */
export function createSearchSource(cfg: SearchSourceConfig, deps: SearchSourceDeps): SearchSource {
  const custom = deps.override?.(cfg) ?? null;
  if (custom) return custom;
  const key = cfg.apiKeySecret ? deps.revealSecret(cfg.apiKeySecret) : null;
  const http = sourceHttp(deps);
  switch (cfg.kind) {
    case "brave":
      return braveSource(cfg, key, http);
    case "tavily":
      return tavilySource(cfg, key, http);
    case "deepseek":
      return deepseekSource(cfg, key, http);
    case "searxng":
      return searxngSource(cfg, http);
    case "model_native": {
      const native = deps.native;
      if (native) return modelNativeSource(cfg, native);
      return {
        id: cfg.id,
        kind: "model_native",
        label: cfg.label,
        search: async () => {
          throw new SearchError("模型自带搜索用不了：还没配置信息搜集模型");
        },
      };
    }
  }
}

/** 启用的来源，按设置里的顺序（第一个是默认）。 */
export function enabledSources(settings: Settings, deps: SearchSourceDeps): SearchSource[] {
  return settings.info.searchSources.filter((s) => s.enabled).map((s) => createSearchSource(s, deps));
}
