// SPDX-License-Identifier: GPL-3.0-or-later
// 关口的 HTTP 中间件（m5-spec 9.9、10.8）。http/app.ts 挂两处：
// - gateGuardForTokens：在认证之前，挡外部程序（Bearer、事件流的 ?ticket=、领取接口）。关口没开时一律 423（locked、confirm_move）
//   或 503（maintenance），不去认证，也就不记令牌的最后使用时间（10.3 第 2 步"静默以后库里不再写"）。
// - gateGuard：在认证之后，挡网页会话的请求：
//   * 命令路由、清除泄露和别的会改东西的请求（POST、PUT、PATCH、DELETE）：locked、confirm_move 回 423，maintenance 回 503；
//   * 读接口、事件流照常；要用密钥（或联网）的读接口（ACP 注册表）没开时同样挡；
//   * /vault/**、/data-dir/**、GET /system 不挡，各自按状态检查；网页会话的列表和吊销在 maintenance 以外不挡（"配对、网页会话"能做）。
// 关口开着时只多一条：密钥库正在切换（busy）时写入、删除密钥回 409（m5-spec 9.7）。
// 配对（GET /pair，不在 /api 下，建会话要写库）在 http/app.ts 里按关口挡：只有 maintenance 回 503，locked、confirm_move 照常配对。
// 核对式配对（POST /pair/requests、GET /pair/requests/:id，m6-spec 5.6）同样，在 http/auth.ts 里。
// 登录时自启（/autostart，m6-spec 10.1）：locked、confirm_move 时网页会话的 POST 也放行，maintenance 回 503（http/autostart.ts）。
// /mcp 由 mcp-endpoint.ts 自己按关口挡（D 块）。
import type { Gate } from "@opendots/contracts";
import type { Context, MiddlewareHandler } from "hono";
import { apiErrorResponse } from "./errors.ts";

const PREFIX = "/api/v1";
const READ_METHODS = new Set(["GET", "HEAD"]);

/** 关口没开时的错误（m5-spec 10.8 的错误码）。 */
export function gateErrorResponse(gate: Exclude<Gate, "open">): Response {
  switch (gate) {
    case "locked":
      return apiErrorResponse("locked", "已锁定：先输入口令解锁");
    case "confirm_move":
      return apiErrorResponse("confirm_move", "等你确认：这个数据目录是不是从别处搬过来的，先在网页上确认");
    case "maintenance":
      return apiErrorResponse("maintenance", "OpenDots 正在启动或维护，请稍后再试");
  }
}

/** 去掉 /api/v1 前缀和结尾的斜杠；不在 /api/v1 下的原样返回。 */
function apiPath(path: string): string {
  const p = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return p === PREFIX ? "/" : p.startsWith(`${PREFIX}/`) ? p.slice(PREFIX.length) : p;
}

function under(p: string, prefix: string): boolean {
  return p === prefix || p.startsWith(`${prefix}/`);
}

/** 各自按状态检查、关口不挡的（m5-spec 10.8 第 2 条）。 */
function exempt(method: string, p: string): boolean {
  if (under(p, "/vault") || under(p, "/data-dir")) return true;
  return READ_METHODS.has(method) && p === "/system";
}

/** 要用密钥（或联网）的读接口：关口没开时挡（m5-spec 9.9 那张表）。试搜和列远程 MCP 工具是 POST，已经按"改东西的请求"挡了。 */
const SECRET_READS: readonly RegExp[] = [/^\/acp-registry$/];

/** 写入、删除密钥（PUT、DELETE /secrets/:name）。 */
function isSecretWrite(method: string, p: string): boolean {
  return (method === "PUT" || method === "DELETE") && /^\/secrets\/[^/]+$/.test(p);
}

function authorizationBearer(c: Context): boolean {
  return /^\s*bearer\s/i.test(c.req.header("authorization") ?? "");
}

/** 外部程序的请求（和 auth.ts 的 isTokenRequest 一致，/mcp 除外：它不在 /api 下）。 */
function isClientRequest(c: Context): boolean {
  if (authorizationBearer(c)) return true;
  const p = apiPath(c.req.path);
  if (p === "/api-tokens/claim" && c.req.method === "POST") return true;
  return p === "/events" && c.req.query("ticket") !== undefined;
}

export interface GateGuardDeps {
  gate?: (() => Gate) | undefined;
  /** 密钥库正在切换（m5-spec 9.7）。 */
  vaultBusy?: (() => boolean) | undefined;
}

/** 认证之前：关口没开时外部程序的请求一律挡掉。 */
export function gateGuardForTokens(deps: GateGuardDeps): MiddlewareHandler {
  return async (c, next) => {
    const gate = deps.gate?.() ?? "open";
    if (gate === "open" || !isClientRequest(c)) return next();
    return gateErrorResponse(gate);
  };
}

/** 认证之后：网页会话的请求按关口挡。 */
export function gateGuard(deps: GateGuardDeps): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    const p = apiPath(c.req.path);
    const gate = deps.gate?.() ?? "open";
    if (gate === "open") {
      if (deps.vaultBusy?.() && isSecretWrite(method, p)) return apiErrorResponse("conflict", "密钥库正在切换，稍后再试");
      return next();
    }
    if (exempt(method, p)) return next();
    if (isClientRequest(c)) return gateErrorResponse(gate);
    // 登录时自启（m6-spec 10.1）：不用密钥，locked、confirm_move 时也能用；maintenance 由路由自己回 503
    if (gate !== "maintenance" && p === "/autostart") return next();
    if (gate !== "maintenance" && under(p, "/web-sessions")) return next();
    if (READ_METHODS.has(method)) {
      if (SECRET_READS.some((re) => re.test(p))) return gateErrorResponse(gate);
      return next();
    }
    return gateErrorResponse(gate);
  };
}
