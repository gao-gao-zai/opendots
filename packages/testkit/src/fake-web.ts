// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集抓取用的本机网页服务器（m2-spec 9.1）：只听 127.0.0.1，按路径返回脚本里的网页，记下收到的请求。
// 网址用假的主机名（默认 docs.example.test），由场景的假解析（fakeLookup）解析到 127.0.0.1：
// 抓取照常走主机名解析、SSRF 检查（场景开了 allowLoopbackForTests 才放行回环），不查真的 DNS。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { OpenDotsOptions } from "@opendots/server";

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

export class FakeWebServer {
  /** 网址里用的主机名（解析到 127.0.0.1）。 */
  readonly host: string;
  readonly requests: FakeWebRequest[] = [];
  private readonly routes = new Map<string, FakeRoute>();
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private portValue = 0;

  private constructor(host: string) {
    this.host = host;
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    this.server.on("connection", (s: Socket) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
  }

  /** 起一个服务器（端口随便找一个）。用完要 close()；场景的 `sc.info.serve()` 起的由场景关。 */
  static async start(opts: { host?: string; routes?: Record<string, FakeRoute> } = {}): Promise<FakeWebServer> {
    const w = new FakeWebServer(opts.host ?? "docs.example.test");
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
    return `http://${host}:${this.port}${path.startsWith("/") ? path : `/${path}`}`;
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
