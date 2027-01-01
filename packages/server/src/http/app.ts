// SPDX-License-Identifier: GPL-3.0-or-later
import { registerConfigChanges } from "../config-changes/http.ts";
import { registerManagedContext } from "./managed-context.ts";
// HTTP 层入口（m1-spec 7）：Host/Origin 校验、配对、会话 Cookie、REST、SSE、OpenAPI、静态文件。
// 里程碑 2（m2-spec 8.1）：CSP、两个探测接口（info-probes.ts）。
// 里程碑 6（m6-spec 5.6、5.8、10.1）：控制模式下的核对式配对（配对页、/pair/requests）、事件流按认证方式数在线连接、/autostart 的转发。
import { StreamKind } from "@opendots/contracts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { currentTrayLink, type TrayLink } from "../control/link.ts";
import { PAIR_PAGE_HTML } from "../control/pair-page.ts";
import { registerApiTokenRoutes } from "./api-tokens.ts";
import { apiAuth, clientOf, createWebSession, hostOriginGuard, registerTrayPairRoutes, WebSessionStreams } from "./auth.ts";
import { registerAutostartRoutes, type AutostartJudge } from "./autostart.ts";
import { API_PREFIX, registerCommandRoutes } from "./commands.ts";
import { registerCostRoutes } from "./costs.ts";
import { registerDataDirRoutes } from "./data-dir.ts";
import { registerProjectCloneRoutes } from "./project-clones.ts";
import type { HttpAppDeps } from "./deps.ts";
import { registerDotBrainRoutes } from "./dot-brain.ts";
import { HttpError, apiErrorResponse, badRequest } from "./errors.ts";
import { gateErrorResponse, gateGuard, gateGuardForTokens } from "./gate.ts";
import { registerProbeRoutes } from "./info-probes.ts";
import { registerMcpEndpoint } from "./mcp-endpoint.ts";
import { buildOpenApiDocument } from "./openapi.ts";
import { registerReadRoutes } from "./reads.ts";
import { registerMachineReadRoutes } from "./machines.ts";
import { registerRuntimeReadRoutes } from "./runtimes.ts";
import { registerScheduleRoutes } from "./schedules.ts";
import { openEventStream, parseAfter, parseStreams } from "./sse.ts";
import { registerStatic } from "./static.ts";
import { registerVaultRoutes } from "./vault.ts";
import { VaultStateError } from "../secrets/errors.ts";
import { registerConsoleSettings } from "../console/gateway.ts";
import { registerMessaging } from "../messaging/http.ts";
import { registerGoalPreview } from "./goal-preview.ts";
import { registerConversationPlans } from "./conversation-plans.ts";
import { registerActivity } from "./activity.ts";
import { registerWatches } from "./watches.ts";
import { registerExperiences } from "./experiences.ts";
import { registerDialogue } from "./dialogue.ts";
import { registerWebSessionRoutes } from "./web-sessions.ts";

/** 请求体上限：命令都很小，密钥和清除泄露内容也够用。 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * 网页的 CSP（m2-spec 8.1、8.2 末尾）：外部内容（抓到的网页、搜索结果、Dot 消息）万一被当成 HTML 渲染，
 * 也执行不了内联脚本、加载不了别处的资源。在 spec 那四条之外：
 * - `img-src 'self' data:`：网页的图标是 index.html 里的 data: SVG，不放行就加载不出来；
 * - `frame-ancestors 'none'` 和 X-Frame-Options: DENY 一致，`form-action 'self'` 不让表单提交到别处。
 * 构建出的网页只有同源的 /assets/*.js、*.css（vite build），没有内联脚本和样式。
 */
export const PAGE_CSP =
  "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'";
/**
 * API 的响应（JSON、纯文本、SSE）不需要加载任何东西。被浏览器直接打开时（新标签页看命令输出）按沙箱处理：
 * 没有同源身份，就算被当成 HTML，发出的请求也过不了 Origin 校验。
 */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox";

function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

/** 里程碑 6 托盘那一半的依赖（都可以不给）。 */
export interface TrayHttpDeps {
  /** 托盘这条线（测试注入）；不给（undefined）时每个请求现取这个进程装上的（control/link.ts），终端里跑为 null。 */
  tray?: TrayLink | null | undefined;
  /** 自启的事实 → 状态（E 块，测试注入）；不给时用 http/autostart.ts 的默认。 */
  autostartJudge?: AutostartJudge | undefined;
}

export function createHttpApp(deps: HttpAppDeps & TrayHttpDeps): Hono {
  const app = new Hono();
  const trayOf = (): TrayLink | null => (deps.tray !== undefined ? deps.tray : currentTrayLink());

  app.onError((err, c) => {
    if (err instanceof HttpError) return apiErrorResponse(err.code, err.message, err.details);
    // 密钥库锁定、正在切换（m5-spec 9.7、9.9）：路由里调到密钥库时抛的，按它带的错误码回
    if (err instanceof VaultStateError) return apiErrorResponse(err.code, err.message, err.details);
    // 只记方法和路径：查询串里可能有配对码（7.4）
    deps.logger?.error("HTTP 请求处理失败", { method: c.req.method, path: c.req.path, error: String(err) });
    return apiErrorResponse("internal", "内部错误");
  });
  app.notFound((c) => (isApiPath(c.req.path) ? apiErrorResponse("not_found", "没有这个接口") : c.text("Not Found", 404)));

  // 通用的安全响应头
  app.use("*", async (c, next) => {
    await next();
    try {
      c.res.headers.set("X-Content-Type-Options", "nosniff");
      c.res.headers.set("X-Frame-Options", "DENY");
      c.res.headers.set("Referrer-Policy", "no-referrer");
      c.res.headers.set("Content-Security-Policy", isApiPath(c.req.path) ? API_CSP : PAGE_CSP);
      if (isApiPath(c.req.path) && !c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
    } catch {
      // 不可变的响应头（极少见）就不加了
    }
  });

  // Host 每个请求都校验（防 DNS 重绑定）；会改变状态的请求再校验 Origin（7.4，D-77）。带令牌的请求的规则由 D 块加在 auth.ts 里。
  app.use("*", hostOriginGuard(deps.port));

  // 配对：一次性配对码换会话 Cookie。控制模式下（有托盘这条线）不带 code 的给核对式配对的页面（m6-spec 5.6），带 code 的照旧（不变量 12）
  app.get("/pair", (c) => {
    const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
    if (c.req.query("code") === undefined && trayOf()) return c.html(PAIR_PAGE_HTML, 200, headers);
    const code = c.req.query("code") ?? "";
    // 建会话要写库：关口是 maintenance（启动第 6 步、静默、搬家）时库里不写，按关口回 503；配对码不消耗，之后还能用（m5-spec 10.3 第 2 步、10.8）。
    // locked、confirm_move 时照常配对：要先配对才能在网页上解锁、确认搬家。
    if ((deps.gate?.() ?? "open") === "maintenance") {
      const res = gateErrorResponse("maintenance");
      for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
      return res;
    }
    if (!deps.pairing.consume(code)) {
      return c.text("配对链接无效或已过期，请在终端或托盘里重新生成。", 403, headers);
    }
    const { cookie } = createWebSession(deps.sessions, deps.clock);
    return c.body(null, 302, { ...headers, Location: "/", "Set-Cookie": cookie });
  });
  registerTrayPairRoutes(app, deps, trayOf);

  // 关口（m5-spec 10.8，http/gate.ts）：外部程序的请求在认证之前挡（关口没开时不认证、不记最后使用时间），网页会话的在认证之后挡。
  // /mcp 由 mcp-endpoint.ts 自己挡。
  app.use("/api/*", gateGuardForTokens(deps));
  // /api/* 都要会话 Cookie（里程碑 5 的令牌认证由 D 块加在 auth.ts 的 apiAuth 里）。
  // 网页会话开着的事件流按会话登记：吊销、过期以后 1 秒内断开（整体审查 sec-pairing-1）
  const webStreams = new WebSessionStreams({ sessions: deps.sessions, clock: deps.clock, scheduler: deps.scheduler });
  app.use("/api/*", apiAuth({ ...deps, webStreams }));
  app.use("/api/*", gateGuard(deps));
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        const r = apiErrorResponse("bad_request", "请求体太大");
        return new Response(r.body, { status: 413, headers: r.headers });
      },
    }),
  );

  let openapi: Record<string, unknown> | null = null;
  app.get(`${API_PREFIX}/openapi.json`, (c) => c.json((openapi ??= buildOpenApiDocument())));

  const SSE_HEADERS = {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
  app.get(`${API_PREFIX}/events`, (c) => {
    const after = parseAfter(c.req.header("last-event-id"), c.req.query("after"));
    if (after === null) throw badRequest("after 或 Last-Event-ID 必须是非负整数");
    const streams = parseStreams(c.req.query("streams"), StreamKind.options);
    if (streams !== null && !Array.isArray(streams)) throw badRequest(streams.error);
    // HEAD 的响应体会被丢掉、不会取消，开了流就收不回来
    if (c.req.raw.method === "HEAD") return new Response(null, { status: 200, headers: SSE_HEADERS });
    // 控制模式下数在线的流（网页会话的、外部程序的分开数）：没有网页连着时通知才转给托盘（m6-spec 5.8）
    const tray = trayOf();
    const auth = clientOf(c) ? "token" : "web";
    const body = openEventStream({
      feed: deps.feed,
      output: deps.output,
      dotOutput: deps.dotOutput,
      ...(auth === "web" && { experiences: deps.experiences }),
      store: deps.store,
      after,
      streams,
      heartbeatMs: deps.heartbeatMs,
      scheduler: deps.scheduler,
      signal: c.req.raw.signal,
      onError: (err) => deps.logger?.error("SSE 补发失败", { error: String(err) }),
      ...(tray ? { track: () => tray.streams.open(auth) } : {}),
    });
    return new Response(body, { status: 200, headers: SSE_HEADERS });
  });

  registerConsoleSettings(app, deps);
  registerMessaging(app, deps);
  registerConfigChanges(app, deps);
  registerGoalPreview(app, deps);
  registerWatches(app, deps);
  registerExperiences(app, deps);
  registerDialogue(app, deps);
  registerActivity(app, deps);
  registerConversationPlans(app, deps);
  registerReadRoutes(app, deps);
  registerManagedContext(app, deps);
  registerMachineReadRoutes(app, deps, API_PREFIX);
  registerRuntimeReadRoutes(app, deps, API_PREFIX);
  // 里程碑 5 各块的路由（m5-spec 11.1、第 14 节）：在命令路由之前注册，同一路径以各块的为准（比如新建令牌的响应多带配对码）。
  registerDotBrainRoutes(app, deps);
  registerCostRoutes(app, deps);
  registerScheduleRoutes(app, deps);
  registerApiTokenRoutes(app, deps);
  registerWebSessionRoutes(app, deps, webStreams);
  registerVaultRoutes(app, deps);
  registerDataDirRoutes(app, deps);
  registerProjectCloneRoutes(app, deps);
  registerMcpEndpoint(app, deps);
  registerCommandRoutes(app, deps);
  registerProbeRoutes(app, deps);
  registerAutostartRoutes(app, deps, trayOf, deps.autostartJudge);
  app.all("/api/*", () => apiErrorResponse("not_found", "没有这个接口"));

  if (deps.staticDir) registerStatic(app, deps.staticDir);
  return app;
}
