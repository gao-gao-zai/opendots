// SPDX-License-Identifier: GPL-3.0-or-later
// 网页会话的列表和吊销（m5-spec 5.11）：GET /api/web-sessions、DELETE /api/web-sessions/:id，只认网页会话。
// D 块的文件；骨架只留空的路由模块，http/app.ts 已经接好。
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";

export function registerWebSessionRoutes(_app: Hono, _deps: HttpAppDeps): void {
  // D 块实现。
}
