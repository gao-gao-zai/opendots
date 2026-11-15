// SPDX-License-Identifier: GPL-3.0-or-later
// 网页的静态文件（web 包构建出的 dist）。找不到的页面路径退回 index.html（单页应用）。
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono } from "hono";

function isReserved(path: string): boolean {
  return path === "/api" || path.startsWith("/api/") || path === "/pair";
}

export function registerStatic(app: Hono, staticDir: string): void {
  const files = serveStatic({
    root: staticDir,
    onFound(path, c) {
      c.header("Cache-Control", path.endsWith("index.html") ? "no-cache" : "public, max-age=3600");
    },
  });
  const index = serveStatic({
    root: staticDir,
    path: "index.html",
    onFound(_path, c) {
      c.header("Cache-Control", "no-cache");
    },
  });
  app.use("*", async (c, next) => {
    if (isReserved(c.req.path)) return next();
    return files(c, next);
  });
  // 单页应用的路由：最后一段没有扩展名的路径都给 index.html；/assets/x.js 这类找不到就是 404
  app.get("*", async (c, next) => {
    const path = c.req.path;
    const last = path.slice(path.lastIndexOf("/") + 1);
    if (isReserved(path) || last.includes(".")) return next();
    return index(c, next);
  });
}
