// SPDX-License-Identifier: GPL-3.0-or-later
// 在服务器上 clone 的进度（m7-spec 第 10 节，L1 块）：GET /machines/:id/clones。
// clone 是异步的动作（POST /commands 发 project.clone 只回命令结果）；进度只在内存里，平台重启后清空，网页轮询这里画进度条。
// 成功的那几次按读模型补上登记得怎么样（cloneView）。
// 没在 gate 里登记的路由默认只认网页会话（令牌 403 web_only）。
import type { Hono } from "hono";
import { API_PREFIX } from "./commands.ts";
import { cloneView } from "../remote/clone.ts";
import type { HttpAppDeps } from "./deps.ts";
import { notFound } from "./errors.ts";

export function registerProjectCloneRoutes(app: Hono, deps: HttpAppDeps): void {
  app.get(`${API_PREFIX}/machines/:id/clones`, (c) => {
    const id = c.req.param("id");
    if (!deps.store.get("machines", id)) throw notFound("没有这台服务器");
    // 成功的带上登记情况（core 可能不登记，EDGE-3），网页按它写"已登记"、"没登记上"
    return c.json({ machineId: id, items: (deps.projectClones?.(id) ?? []).map((s) => cloneView(deps.store, s)) });
  });
}
