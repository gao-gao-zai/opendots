// SPDX-License-Identifier: GPL-3.0-or-later
// 两个探测接口（m2-spec 8.1 PROBE_ROUTES）：用一个搜索来源试搜一次、连上远程 MCP 服务列出工具。
// 不是命令、不产生事件，但会联网、可能花钱，所以和写接口一样校验 Origin（m1-spec 7.4）。
// 实现由 D 块给（HttpAppDeps.infoProbes，server/src/info/），这里只管校验参数、核对结果的形状、统一错误。
// HTTP 请求的中止信号交给实现：网页断开（关页面、刷新）时探测跟着停下，不占着连接等到默认时限。
import { PROBE_ROUTES, type InfoSearchTestRequest } from "@opendots/contracts";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import { createRedactor } from "../secrets/redact.ts";
import { allowedOrigins, clientOf } from "./auth.ts";
import { API_PREFIX, readJsonObject } from "./commands.ts";
import type { HttpAppDeps, InfoProbes, InfoProbeUsage } from "./deps.ts";
import { HttpError, badRequest, normalizeCode, notFound, zodDetails } from "./errors.ts";
import { InfoSearchTestRequestSchema, InfoSearchTestResponseSchema, McpToolsResponseSchema } from "./schemas.ts";

type ProbePath = (typeof PROBE_ROUTES)[number]["path"];

/** 对方出错时给网页看的文字最多这么长（已脱敏）。 */
export const PROBE_ERROR_MAX = 500;

export function registerProbeRoutes(app: Hono, deps: HttpAppDeps): void {
  const origins = allowedOrigins(deps.port);

  /**
   * app.ts 的中间件已经对 POST 校验过 Origin；这里再核一遍，免得以后改了方法或中间件就漏掉。
   * 只核网页的请求（Cookie）：带令牌的请求不带 Origin，中间件（hostOriginGuard）已经按令牌的规则核过了，档位在 auth 里核过。
   */
  function requireOrigin(c: Context): void {
    if (clientOf(c)) return;
    const origin = c.req.header("origin")?.toLowerCase();
    if (!origin || !origins.has(origin)) throw new HttpError("forbidden", "Origin 不被允许");
  }

  function probes(what: string): InfoProbes {
    if (!deps.infoProbes) throw new HttpError("bad_request", `未实现：${what}还没有接上`);
    return deps.infoProbes;
  }

  /**
   * 调探测实现：HttpError（或 ApiError 形状的对象）保留错误码；别的错误当成对方出错，按 rejected 返回。
   * 文字一律脱敏、截断：实现里包进 HttpError 的往往是对方返回的原文，可能带着我们发出去的密钥。
   */
  async function call<T>(path: ProbePath, schema: z.ZodType<T>, fn: () => Promise<unknown>): Promise<T> {
    let out: unknown;
    try {
      out = await fn();
    } catch (err) {
      const redactor = createRedactor(deps.vault.values());
      const clean = (s: string) => redactor.text(s).slice(0, PROBE_ERROR_MAX);
      if (err instanceof HttpError) throw new HttpError(err.code, clean(err.message), redactor.value(err.details));
      const api = (err as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      if (api && typeof api.code === "string" && typeof api.message === "string") throw new HttpError(normalizeCode(api.code), clean(api.message));
      const text = clean(err instanceof Error ? err.message : String(err));
      deps.logger?.warn("信息搜集探测失败", { path, error: text });
      throw new HttpError("rejected", `探测失败：${text}`);
    }
    const parsed = schema.safeParse(out);
    if (!parsed.success) {
      deps.logger?.error("信息搜集探测的结果形状不对", { path, issues: zodDetails(parsed.error.issues).issues });
      throw new HttpError("internal", "探测结果的格式不对");
    }
    return parsed.data;
  }

  const handlers: Record<ProbePath, (c: Context) => Promise<Response>> = {
    "/info/search-test": async (c) => {
      requireOrigin(c);
      const body = await readJsonObject(c);
      const parsed = InfoSearchTestRequestSchema.safeParse(body);
      if (!parsed.success) throw badRequest("请求参数不对", zodDetails(parsed.error.issues));
      const req: InfoSearchTestRequest = { sourceId: parsed.data.sourceId, query: parsed.data.query };
      // 来源没启用也能试搜（启用之前先试一下）；不存在的直接 404，不交给实现
      if (!deps.store.settings().info.searchSources.some((s) => s.id === req.sourceId)) {
        throw notFound(`搜索来源 ${req.sourceId} 不存在`);
      }
      const p = probes("搜索来源试搜");
      // model_native 试搜会调信息搜集模型：这次的用量和花费写进平台日志（试搜不登记任务、不产生事件，不计入哪个 Dot 的日花费）
      const onUsage = (u: InfoProbeUsage) => {
        const log = deps.logger?.info ?? deps.logger?.warn;
        log?.call(deps.logger, "[info] 试搜用了信息搜集模型", { sourceId: req.sourceId, ...u });
      };
      return c.json(await call("/info/search-test", InfoSearchTestResponseSchema, () => p.searchTest(req, { signal: c.req.raw.signal, onUsage })));
    },
    "/info/mcp-servers/:id/tools": async (c) => {
      requireOrigin(c);
      // 没有请求体；网页的写接口客户端会带 commandId，可以带、不用
      const body = await readJsonObject(c);
      const extra = Object.keys(body).filter((k) => k !== "commandId");
      if (extra.length > 0) throw badRequest(`这个接口不带参数：${extra.join("、")}`);
      const serverId = c.req.param("id") ?? "";
      if (!deps.store.settings().info.mcpServers.some((s) => s.id === serverId)) {
        throw notFound(`MCP 服务 ${serverId} 不存在`);
      }
      const p = probes("列出 MCP 工具");
      return c.json(await call("/info/mcp-servers/:id/tools", McpToolsResponseSchema, () => p.mcpTools(serverId, { signal: c.req.raw.signal })));
    },
  };

  for (const route of PROBE_ROUTES) app.on(route.method, API_PREFIX + route.path, handlers[route.path]);
}
