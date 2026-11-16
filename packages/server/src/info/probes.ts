// SPDX-License-Identifier: GPL-3.0-or-later
// 两个探测接口的实现（m2-spec 8.1，HttpAppDeps.infoProbes）：试搜一次、列出 MCP 服务的工具。
// 试搜用和信息搜集同一套搜索来源（可信客户端）；列出 MCP 工具默认连上设置里的服务 listTools（mcp/ 的 listMcpServerTools），
// 令牌从密钥库取。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { InfoSearchTestRequest, InfoSearchTestResponse, McpToolsResponse, ModelRef, SearchSourceConfig, Settings } from "@opendots/contracts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { costOf } from "../dot/stream.ts";
import type { InfoProbeCall, InfoProbes, InfoProbeUsage } from "../http/deps.ts";
import { HttpError, badRequest, notFound } from "../http/errors.ts";
import type { HttpRequestOptions } from "./net/http.ts";
import type { ProxyEnv } from "./net/proxy.ts";
import { listMcpServerTools, type McpProbeOptions } from "./mcp/index.ts";
import { createSearchSource, SearchError, type SearchSource } from "./search/index.ts";
import { clipExternal } from "./tool-results.ts";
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
  /** 列出 MCP 工具。默认 mcpToolsProbe（连上设置里的服务 listTools）；测试可以换掉。 */
  mcpTools?: (serverId: string) => Promise<McpToolsResponse>;
  /** 默认的列出 MCP 工具连服务时的选项（测试注入 fetch、调小超时）。 */
  mcpConnect?: McpProbeOptions;
  tlsCa?: HttpRequestOptions["ca"];
  timeoutMs?: number;
}

export const SEARCH_TEST_COUNT = 5;
/** 试搜失败时附上的对方原文最多这么长（HTTP 层再整体截到 500 字）。 */
const PROBE_EXTERNAL_MAX = 300;

/** 探测的时限和 HTTP 请求的中止信号合在一起（网页断开就不再等）。 */
function probeSignal(ms: number, outer: AbortSignal | undefined): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([outer, t]) : t;
}

export function createInfoProbes(deps: InfoProbeDeps): InfoProbes {
  return {
    async searchTest(req: InfoSearchTestRequest, call: InfoProbeCall = {}): Promise<InfoSearchTestResponse> {
      const query = String(req?.query ?? "").trim();
      if (!query) throw badRequest("搜索词不能为空");
      if (query.length > QUERY_MAX_CHARS) throw badRequest(`搜索词太长（最多 ${QUERY_MAX_CHARS} 字）`);
      const settings = deps.settings();
      const cfg = settings.info.searchSources.find((s) => s.id === req.sourceId);
      if (!cfg) throw notFound(`没有这个搜索来源：${String(req?.sourceId ?? "")}`);
      const modelRef = settings.info.model;
      // model_native 试搜真的调一次信息搜集模型：用量和花费照算（和任务里一样按 costOf），请求结束后报给调用方写平台日志。
      // 试搜不登记任务、不产生事件（8.1），不计入任何 Dot 的日花费。
      const native =
        cfg.kind === "model_native" && modelRef && deps.resolveModel && deps.streamSimple
          ? {
              resolveModel: () => deps.resolveModel!(modelRef),
              streamSimple: await deps.streamSimple(),
              afterRequest: (msg: AssistantMessage, model: Model<any>) => call.onUsage?.(probeUsage(msg, model)),
            }
          : null;
      const source = createSearchSource(cfg, {
        revealSecret: deps.revealSecret,
        env: deps.env,
        native,
        override: deps.searchSource,
        ...(deps.tlsCa ? { ca: deps.tlsCa } : {}),
      });
      try {
        const out = await source.search({ query, count: SEARCH_TEST_COUNT }, probeSignal(deps.timeoutMs ?? 30_000, call.signal));
        return { hits: out.hits.map((h) => ({ ...h, title: deps.redact(h.title), snippet: deps.redact(h.snippet) })) };
      } catch (e) {
        // 给网页看（不给模型）：对方的原文脱敏、截短后接在平台的说明后面
        const ext = e instanceof SearchError ? e.external : null;
        const msg =
          e instanceof SearchError
            ? `${e.message}${ext ? `对方返回：${clipExternal(ext.text, deps.redact, PROBE_EXTERNAL_MAX)}` : ""}`
            : `试搜失败：${clipExternal(e instanceof Error ? e.message : String(e), deps.redact, PROBE_EXTERNAL_MAX)}`;
        throw new HttpError("rejected", deps.redact(msg));
      }
    },
    async mcpTools(serverId: string, call: InfoProbeCall = {}): Promise<McpToolsResponse> {
      return deps.mcpTools ? deps.mcpTools(serverId) : mcpToolsProbe(deps)(serverId, call.signal);
    },
  };
}

/** 一次模型请求的用量：输入 token 含缓存读写，花费按模型的单价（和运行器的 afterRequest 一样）。 */
function probeUsage(msg: AssistantMessage, model: Model<any>): InfoProbeUsage {
  const u = msg.usage;
  if (!u) return { modelRequests: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  return { modelRequests: 1, inputTokens: u.input + u.cacheRead + u.cacheWrite, outputTokens: u.output, costUsd: Math.max(0, costOf(model, u)) };
}

/**
 * 设置页"列出工具"的默认实现：按设置里的服务地址连上去 listTools，返回名字、说明、inputSchema、哈希，
 * 以及对方自称的 title、annotations（只给你参考）。服务没启用也能列（启用之前先看看有哪些工具）。
 * 服务不存在：not_found；配了令牌但密钥库里没有：invalid_state；连不上、对方出错：rejected（文字脱敏）。
 */
export function mcpToolsProbe(
  deps: Pick<InfoProbeDeps, "settings" | "revealSecret" | "redact" | "mcpConnect"> & Partial<Pick<InfoProbeDeps, "env" | "tlsCa">>,
): (serverId: string, signal?: AbortSignal) => Promise<McpToolsResponse> {
  return async (serverId, signal) => {
    const server = deps.settings().info.mcpServers.find((s) => s.id === serverId);
    if (!server) throw notFound(`MCP 服务 ${serverId} 不存在`);
    let token: string | null = null;
    if (server.tokenSecret) {
      try {
        token = deps.revealSecret(server.tokenSecret);
      } catch (e) {
        throw new HttpError("invalid_state", deps.redact(`令牌 ${server.tokenSecret} 读不出来：${e instanceof Error ? e.message : String(e)}`));
      }
      if (!token) throw new HttpError("invalid_state", `令牌 ${server.tokenSecret} 不在密钥库里`);
    }
    // 代理照平台的 hostEnv 走（和信息搜集任务里的 MCP、搜索来源同一套规则）；网页断开时跟着停（signal）
    const opts: McpProbeOptions = {
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.tlsCa ? { ca: deps.tlsCa } : {}),
      ...deps.mcpConnect,
    };
    if (signal) {
      const s = signal;
      const limit = (opts.requestTimeoutMs ?? 60_000) + (opts.connectTimeoutMs ?? 15_000);
      opts.signal = opts.signal ? AbortSignal.any([opts.signal, s]) : probeSignal(limit, s);
    }
    try {
      return { tools: await listMcpServerTools(server, token, opts) };
    } catch (e) {
      throw new HttpError("rejected", deps.redact(`列出 MCP 服务「${server.label}」的工具失败：${e instanceof Error ? e.message : String(e)}`));
    }
  };
}
