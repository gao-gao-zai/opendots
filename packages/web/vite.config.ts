// SPDX-License-Identifier: GPL-3.0-or-later
/// <reference types="node" />
// 开发时把 /api 和 /pair 代理到本机的 OpenDots 服务（端口取 OPENDOTS_PORT，默认 7787）。
import { defineConfig } from "vite";
import type { ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";

const target = `http://127.0.0.1:${process.env.OPENDOTS_PORT ?? 7787}`;

/** 只改写本机开发页面发来的 Origin，让服务端的 Origin 校验（7.4）在开发时也能通过。 */
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const proxyEntry: ProxyOptions = {
  target,
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on("proxyReq", (proxyReq, req) => {
      const origin = req.headers.origin;
      if (typeof origin === "string" && LOOPBACK_ORIGIN.test(origin)) proxyReq.setHeader("origin", target);
    });
  },
};

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": proxyEntry,
      "/pair": proxyEntry,
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // 仅提取稳定的共享依赖，让页面代码继续按实际使用的路由拆分。
          includeDependenciesRecursively: false,
          groups: [
            { name: "react", test: /[\\/]node_modules[\\/](react|react-dom|scheduler|@tanstack)[\\/]/ },
            { name: "zod", test: /[\\/]node_modules[\\/]zod[\\/]/ },
            { name: "contracts", test: /[\\/]packages[\\/]contracts[\\/]src[\\/]/ },
          ],
        },
      },
    },
  },
});
