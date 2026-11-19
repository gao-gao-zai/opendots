// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务的读接口（m5-spec 7.3、11.1）：GET /api/schedules（?dotId=&status=）、POST /api/schedules/preview（接下来 3 次和粗估花费，
// 不是命令）。新建、修改、暂停、恢复、删除是命令，在 contracts 的 COMMAND_ROUTES。
// C 块的文件；骨架只留空的路由模块，http/app.ts 已经接好（在命令路由之前注册）。
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";

export function registerScheduleRoutes(_app: Hono, _deps: HttpAppDeps): void {
  // C 块实现。
}
