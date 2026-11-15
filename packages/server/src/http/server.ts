// SPDX-License-Identifier: GPL-3.0-or-later
// 启动 HTTP 服务：只监听 127.0.0.1（D-77）。
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";

export interface RunningHttpServer {
  /** 实际监听的端口（传 0 时由系统分配）。 */
  port: number;
  /** 停止监听，并断开现有连接（SSE 是长连接，不断开就关不掉）。 */
  close(): Promise<void>;
}

export function startHttpServer(app: Hono, port: number): Promise<RunningHttpServer> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    // listen 的回调是异步触发的，那时 server 已经赋值
    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info: AddressInfo) => {
      server.off("error", onError);
      resolve({
        port: info.port,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((err) => (err ? rej(err) : res()));
            server.closeAllConnections();
          }),
      });
    }) as Server;
    server.once("error", onError);
  });
}
