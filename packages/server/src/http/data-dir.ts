// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录（m5-spec 第 10 节、11.1）：GET /api/data-dir，POST /api/data-dir/check、/relocate、/relocate/cancel、/confirm-move、
// /previous/:moveId/delete。E 块的文件；骨架只留空的路由模块，http/app.ts 已经接好。
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";

export function registerDataDirRoutes(_app: Hono, _deps: HttpAppDeps): void {
  // E 块实现。
}
