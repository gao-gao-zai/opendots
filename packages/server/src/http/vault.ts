// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库（m5-spec 第 9 节、11.1）：GET /api/vault，POST /api/vault/unlock、/reset、/passphrase、/passphrase/disable、/rotate，
// PUT /api/vault/passphrase。E 块的文件；骨架只留空的路由模块，http/app.ts 已经接好。
import type { Hono } from "hono";
import type { HttpAppDeps } from "./deps.ts";

export function registerVaultRoutes(_app: Hono, _deps: HttpAppDeps): void {
  // E 块实现。
}
