// SPDX-License-Identifier: GPL-3.0-or-later
// MCP 适配层（m5-spec 5.8）：POST /mcp，只认 Bearer 令牌，工具 opendots_* 转成同一套 REST 和命令。
// D 块的文件；骨架只留空的路由模块，http/app.ts 已经接好（/mcp 不在 /api/* 下，Cookie 认证管不到它）。
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";

export function registerMcpEndpoint(_app: Hono, _deps: HttpAppDeps): void {
  // D 块实现。
}
