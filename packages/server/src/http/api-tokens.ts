// SPDX-License-Identifier: GPL-3.0-or-later
// 外部程序的令牌（m5-spec 第 5 节）：令牌列表、配对码（只在内存里）、领取、自己的信息、最近的命令、事件流的临时凭证，
// 以及按令牌登记的连接表（吊销、过期时断开）。D 块的文件；骨架只留工厂函数和空的路由模块，app.ts、http/app.ts 已经接好。
// 认证（Bearer、档位、Origin 的规则）写在 http/auth.ts 的两个中间件里；令牌的命令路由在 contracts 的 COMMAND_ROUTES。
import type { Hono } from "hono";
import { idleService, type BlockDeps, type BlockService } from "../wiring.ts";
import type { HttpAppDeps } from "./deps.ts";

/** 令牌在服务端的部分（配对码、临时凭证、连接表、限流计数，都只在内存里）。D 块按需要加方法。 */
export type ApiTokenService = BlockService;

export function createApiTokenService(_deps: BlockDeps): ApiTokenService {
  // D 块实现。
  return idleService();
}

/**
 * 路由（m5-spec 11.1）：GET /api/api-tokens、POST /api/api-tokens/:id/pairing-code、GET /api/api-tokens/:id/activity、
 * POST /api/api-tokens/claim、GET /api/api-tokens/self、POST /api/stream-tickets；POST /api/api-tokens 的响应多带配对码。
 * 在命令路由之前注册，同一路径以这里的为准。
 */
export function registerApiTokenRoutes(_app: Hono, _deps: HttpAppDeps): void {
  // D 块实现。
}
