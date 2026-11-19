// SPDX-License-Identifier: GPL-3.0-or-later
// 花费的读接口（m5-spec 6.8、11.1）：GET /api/dots/:id/costs（今天、本月的花费和上限，按来源和"自己 / 信息搜集 / Agent"拆分）、
// GET /api/costs（?from&to&groupBy=dot|day|source，读模型求和）。C 块的文件；骨架只留空的路由模块，http/app.ts 已经接好。
// 任务单预算（POST /api/work-orders/:id/budget）是命令，在 contracts 的 COMMAND_ROUTES。
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";

export function registerCostRoutes(_app: Hono, _deps: HttpAppDeps): void {
  // C 块实现。
}
