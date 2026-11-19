// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的状态（m5-spec 2.16、11.1）：GET /api/dots/:id/brain（进程、会话编号、读数和它的质量、自检结果、如实标注）。
// A 块的文件（spec 第 14 节没列 HTTP 文件，骨架按别的块的写法单独放一个）；骨架只留空的路由模块，http/app.ts 已经接好。
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";

export function registerDotBrainRoutes(_app: Hono, _deps: HttpAppDeps): void {
  // A 块实现（读 HttpAppDeps.externalDots）。
}
