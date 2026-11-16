// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集抓取用的本机网页服务器（m2-spec 9.1）：只听 127.0.0.1，按路径返回脚本里的网页，记下收到的请求。
// 网址用假的主机名（默认 docs.example.test），由场景的假解析（fakeLookup）解析到 127.0.0.1：
// 抓取照常走主机名解析、SSRF 检查（场景开了 allowLoopbackForTests 才放行回环），不查真的 DNS。
// `tls: true` 起 HTTPS：用 server 单元测试的那张自签证书（只认 fetch.test、other.test 两个主机名），
// 场景经 options.info.tlsCa 信任它（scenario-info.ts）。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { OpenDotsOptions } from "@opendots/server";
// 只给本机测试服务器用的自签证书：@opendots/server 不导出 info/testing，直接从源码取。
import { TEST_CERT, TEST_KEY } from "../../server/src/info/testing/tls-fixture.ts";

/** HTTPS 的 FakeWebServer 用的证书（CA:TRUE 的自签证书）：场景把它作为 options.info.tlsCa 传给平台。 */
export const FAKE_WEB_TLS_CA: string = TEST_CERT;
/** 这张证书认的主机名：HTTPS 的 FakeWebServer 只能用这两个。 */
export const FAKE_WEB_TLS_HOSTS: readonly string[] = ["fetch.test", "other.test"];

/** 一个网页：状态码、内容类型、正文、额外的响应头。 */
export interface FakePage {
  status?: number;
  /** 默认 text/html; charset=utf-8。 */
  contentType?: string;
  body?: string | Buffer;
  headers?: Record<string, string>;
}

/** 一个路径的回复：HTML 正文、完整的网页，或者看了请求再决定。 */
export type FakeRoute = string | FakePage | ((req: IncomingMessage) => FakePage | Promise<FakePage>);

/** 收到的一个请求。 */
export interface FakeWebRequest {
  method: string;
  /** 路径和查询串。 */
  path: string;
  /** Host 头（带端口）。 */
  host: string;
  headers: IncomingMessage["headers"];
}

/** 拼一个最简单的 HTML 网页（Readability 能认出正文）。 */
export function htmlPage(title: string, body: string): string {
  const paras = body
    .split(/\n{2,}/)
    .map((p) => `<p>${p}</p>`)
    .join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><article><h1>${title}</h1>\n${paras}\n</article></body></html>`;
}

export interface FakeWebServerOptions {
  /** 网址里的主机名；默认 docs.example.test，HTTPS 默认 fetch.test（只能是 FAKE_WEB_TLS_HOSTS 里的）。 */
  host?: string;
  routes?: Record<string, FakeRoute>;
  /** 起 HTTPS（自签证书 FAKE_WEB_TLS_CA）。 */
  tls?: boolean;
}

export class FakeWebServer {
  /** 网址里用的主机名（解析到 127.0.0.1）。 */
  readonly host: string;
  /** http 或 https。 */
  readonly protocol: "http" | "https";
  readonly requests: FakeWebRequest[] = [];
  private readonly routes = new Map<string, FakeRoute>();
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private portValue = 0;

  private constructor(host: string, tls: boolean) {
    this.host = host;
    this.protocol = tls ? "https" : "http";
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    };
    this.server = tls ? (createHttpsServer({ cert: TEST_CERT, key: TEST_KEY }, handler) as unknown as Server) : createServer(handler);
    // HTTPS 时 connection 是底下的 TCP 连接，销毁它也就断了 TLS。
    this.server.on("connection", (s: Socket) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
  }

  /** 起一个服务器（端口随便找一个）。用完要 close()；场景的 `sc.info.serve()` 起的由场景关。 */
  static async start(opts: FakeWebServerOptions = {}): Promise<FakeWebServer> {
    const tls = opts.tls === true;
    const host = opts.host ?? (tls ? "fetch.test" : "docs.example.test");
    if (tls && !FAKE_WEB_TLS_HOSTS.includes(host.toLowerCase())) {
      throw new Error(`FakeWebServer：HTTPS 的主机名只能是 ${FAKE_WEB_TLS_HOSTS.join("、")}（测试证书只认这两个），不能是 ${host}`);
    }
    const w = new FakeWebServer(host, tls);
    for (const [path, route] of Object.entries(opts.routes ?? {})) w.page(path, route);
    await new Promise<void>((resolve) => w.server.listen(0, "127.0.0.1", () => resolve()));
    w.portValue = (w.server.address() as AddressInfo).port;
    return w;
  }

  get port(): number {
    return this.portValue;
  }

  /** 登记（或替换）一个路径的回复。路径不带查询串时，带查询串的请求也匹配它。 */
  page(path: string, route: FakeRoute): this {
    this.routes.set(path, route);
    return this;
  }

  /** 一个重定向。 */
  redirect(path: string, location: string, status = 302): this {
    return this.page(path, { status, headers: { location }, body: "" });
  }

  /** 这个路径的网址；host 默认用这个服务器的主机名。 */
  url(path: string, host = this.host): string {
    return `${this.protocol}://${host}:${this.port}${path.startsWith("/") ? path : `/${path}`}`;
  }

  /** 某个路径收到的请求。 */
  requestsTo(path: string): FakeWebRequest[] {
    return this.requests.filter((r) => r.path === path || r.path.startsWith(`${path}?`));
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? "/";
    this.requests.push({ method: req.method ?? "", path, host: req.headers.host ?? "", headers: req.headers });
    const route = this.routes.get(path) ?? this.routes.get(path.split("?")[0]!);
    if (route === undefined) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("没有这个网页");
      return;
    }
    const page: FakePage = typeof route === "string" ? { body: route } : typeof route === "function" ? await route(req) : route;
    res.writeHead(page.status ?? 200, { "content-type": page.contentType ?? "text/html; charset=utf-8", ...page.headers });
    res.end(req.method === "HEAD" ? undefined : (page.body ?? ""));
  }
}

/** 抓取用的主机名解析（`options.info.lookup`）。 */
export type LookupFn = NonNullable<NonNullable<OpenDotsOptions["info"]>["lookup"]>;

/**
 * 假的主机名解析：按表返回，记下每次查询。表里没有的报 ENOTFOUND，不查真的 DNS。
 * 表是活的：之后往里加的主机名下一次查询就生效。
 */
export function fakeLookup(table: Map<string, string[]>): LookupFn & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (host: string) => {
    calls.push(host);
    const list = table.get(host.toLowerCase());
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
