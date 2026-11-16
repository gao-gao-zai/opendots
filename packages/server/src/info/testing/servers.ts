// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用：本机的 HTTP / HTTPS 服务器、记录 CONNECT 的假代理、假的主机名解析。测试不联网，一律连 127.0.0.1。
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import type { LookupFn } from "../ssrf.ts";
import { TEST_CERT, TEST_KEY } from "./tls-fixture.ts";

export interface TestServer {
  port: number;
  /** 收到的请求：方法、路径、请求头，HTTPS 还记下 SNI。 */
  requests: { method: string; url: string; headers: IncomingMessage["headers"]; servername: string | null; body: string }[];
  close(): Promise<void>;
}

function track(server: Server): Set<Socket> {
  const sockets = new Set<Socket>();
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return sockets;
}

async function listen(server: Server, handler: (req: IncomingMessage, res: ServerResponse) => void, tls: boolean): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const sn = tls ? (req.socket as TLSSocket).servername : null;
      const servername = typeof sn === "string" && sn ? sn : null;
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, servername, body: Buffer.concat(chunks).toString("utf8") });
      handler(req, res);
    });
  });
  const sockets = track(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

export function startHttp(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  return listen(createHttpServer(), handler, false);
}

export function startHttps(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  return listen(createHttpsServer({ cert: TEST_CERT, key: TEST_KEY }) as unknown as Server, handler, true);
}

export interface TestProxy {
  port: number;
  url: string;
  /** 收到的 CONNECT 目标（原样）。 */
  connects: string[];
  /** 收到的 Proxy-Authorization。 */
  auths: (string | null)[];
  close(): Promise<void>;
}

/** 只会 CONNECT 的假代理：只许连 127.0.0.1 和 [::1]（测试不联网），其余回 403。 */
export async function startConnectProxy(opts: { refuse?: boolean } = {}): Promise<TestProxy> {
  const server = createHttpServer(((_req, res) => {
    res.statusCode = 405;
    res.end();
  }) as RequestListener);
  const connects: string[] = [];
  const auths: (string | null)[] = [];
  const sockets = track(server);
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const target = req.url ?? "";
    connects.push(target);
    auths.push(typeof req.headers["proxy-authorization"] === "string" ? req.headers["proxy-authorization"] : null);
    const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(target);
    const host = m ? (m[1] ?? m[2]!) : "";
    if (opts.refuse || !m || (host !== "127.0.0.1" && host !== "::1")) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = netConnect({ host, port: Number(m[3]) }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    sockets.add(upstream);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    connects,
    auths,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

/** 假的主机名解析：按表返回，记下每次查询。表里没有的报 ENOTFOUND。 */
export function fakeLookup(table: Record<string, string[]>): LookupFn & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (host: string) => {
    calls.push(host);
    const list = table[host];
    if (!list) {
      const e = new Error(`getaddrinfo ENOTFOUND ${host}`) as NodeJS.ErrnoException;
      e.code = "ENOTFOUND";
      throw e;
    }
    return list.map((address) => ({ address, family: address.includes(":") ? (6 as const) : (4 as const) }));
  }) as LookupFn & { calls: string[] };
  fn.calls = calls;
  return fn;
}

/** 不读真实环境变量的空代理设置。 */
export const NO_PROXY_ENV: Readonly<Record<string, string | undefined>> = {};
