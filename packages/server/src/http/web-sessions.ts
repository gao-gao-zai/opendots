// SPDX-License-Identifier: GPL-3.0-or-later
// 网页会话的列表和吊销（m5-spec 5.11）：GET /api/web-sessions、DELETE /api/web-sessions/:id，只认网页会话
// （auth.ts 的路由表把 /web-sessions 整段标成 web）。不改网页的配对方式。
import type { Hono } from "hono";
import { webSessionId, webSessionViews } from "./api-tokens.ts";
import type { WebSessionStreams } from "./auth.ts";
import { API_PREFIX } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { notFound } from "./errors.ts";

export function registerWebSessionRoutes(app: Hono, deps: HttpAppDeps, streams?: WebSessionStreams): void {
  const P = `${API_PREFIX}/web-sessions`;
  const admin = () => {
    const a = deps.apiTokens?.webSessions;
    if (!a) throw notFound("网页会话的管理没有启用");
    return a;
  };

  app.get(P, (c) => c.json({ items: webSessionViews(c, admin(), deps.clock.now()) }));

  // 吊销一个网页会话：删掉这一行，下一个请求就要重新配对；它开着的事件流马上断开（auth.ts 的 WebSessionStreams）。
  // 吊销当前这个也可以（相当于退出）。
  app.delete(`${P}/:id`, (c) => {
    const a = admin();
    const id = c.req.param("id");
    const hit = a.list(deps.clock.now()).find((s) => webSessionId(s.sessionHash) === id);
    if (!hit) throw notFound("没有这个网页会话");
    a.delete(hit.sessionHash);
    streams?.revoke(hit.sessionHash);
    return c.json({ id, revoked: true });
  });
}
