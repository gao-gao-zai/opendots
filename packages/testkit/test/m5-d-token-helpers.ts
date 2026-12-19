// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块场景 130～136 的公用部分（m5-spec 12.4）：在真的 HTTP 端口上用两种身份发请求——
// 网页（配对得来的 Cookie，带 Origin）和外部程序（Authorization: Bearer，不带 Cookie、不带 Origin）；
// 建令牌、领取、调 /mcp 的工具；最小的 SSE 客户端（照 s28，node:http，头完全由测试决定）。
import { randomUUID } from "node:crypto";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import type { Scenario } from "../src/index.ts";

export const API = "/api/v1";

export interface Res {
  status: number;
  headers: Headers;
  text: string;
  /** 响应体按 JSON 解析（不是 JSON 时是 null）。 */
  json: any;
}

function baseOf(sc: Scenario): string {
  const http = sc.app.http;
  if (!http) throw new Error("场景没有起 HTTP：Scenario.create 时给 http: true");
  return `http://127.0.0.1:${http.port}`;
}

/** 发一个请求。headers 里值为 undefined 的不发。 */
export async function send(sc: Scenario, method: string, path: string, opts: { headers?: Record<string, string | undefined>; body?: unknown } = {}): Promise<Res> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) if (v !== undefined) headers[k] = v;
  const hasBody = opts.body !== undefined;
  if (hasBody && typeof opts.body !== "string") headers["Content-Type"] ??= "application/json";
  const res = await fetch(`${baseOf(sc)}${path}`, {
    method,
    headers,
    ...(hasBody ? { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) } : {}),
    redirect: "manual",
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

/** 配对过的浏览器：带 Cookie 和本机的 Origin。 */
export interface Browser {
  cookie: string;
  origin: string;
  call(method: string, path: string, body?: unknown): Promise<Res>;
  /** 提交一条命令路由（自动带一个新的 commandId）。 */
  command(method: string, path: string, body?: Record<string, unknown>): Promise<Res>;
}

export async function browser(sc: Scenario): Promise<Browser> {
  const base = baseOf(sc);
  const pair = await fetch(sc.app.pairing!.issue(), { redirect: "manual" });
  if (pair.status !== 302) throw new Error(`配对失败：${pair.status}`);
  const cookie = pair.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const call = (method: string, path: string, body?: unknown) => send(sc, method, `${API}${path}`, { headers: { Cookie: cookie, Origin: base }, body });
  return {
    cookie,
    origin: base,
    call,
    command: (method, path, body = {}) => call(method, path, { commandId: `web-${randomUUID()}`, ...body }),
  };
}

/** 外部程序：带令牌，不带 Cookie、不带 Origin。 */
export function bearer(sc: Scenario, token: string, method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}): Promise<Res> {
  return send(sc, method, `${API}${path}`, { headers: { Authorization: `Bearer ${token}`, ...headers }, body });
}

export type Scope = "read" | "operate" | "admin";

export interface Created {
  tokenId: string;
  pairingCode: string;
  pairingExpiresAt: string;
}

/** 你在网页上建一个令牌，返回编号和配对码。 */
export async function createToken(web: Browser, scope: Scope, name = `脚本-${scope}`, expiresAt: string | null = null): Promise<Created> {
  const r = await web.command("POST", "/api-tokens", { name, scope, expiresAt });
  if (r.status !== 200) throw new Error(`建令牌失败：${r.status} ${r.text}`);
  return { tokenId: r.json.result.tokenId, pairingCode: r.json.pairingCode, pairingExpiresAt: r.json.pairingExpiresAt };
}

/** 外部程序用配对码领取令牌。 */
export function claim(sc: Scenario, code: string): Promise<Res> {
  return send(sc, "POST", `${API}/api-tokens/claim`, { body: { code } });
}

/** 建好并领取，返回令牌原文。 */
export async function activeToken(web: Browser, sc: Scenario, scope: Scope, name = `脚本-${scope}`): Promise<{ tokenId: string; token: string; name: string }> {
  const t = await createToken(web, scope, name);
  const r = await claim(sc, t.pairingCode);
  if (r.status !== 200) throw new Error(`领取失败：${r.status} ${r.text}`);
  return { tokenId: t.tokenId, token: r.json.token, name };
}

let rpcNo = 0;

/** 发一条 MCP 的 JSON-RPC 请求（POST /mcp）。 */
export function mcp(sc: Scenario, token: string | null, body: unknown, headers: Record<string, string | undefined> = {}): Promise<Res> {
  return send(sc, "POST", "/mcp", {
    headers: { Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body,
  });
}

export function rpc(method: string, params?: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: ++rpcNo, method, ...(params === undefined ? {} : { params }) };
}

export interface ToolOut {
  isError: boolean;
  text: string;
}

/** 调一个 MCP 工具，返回是否出错和合起来的文字。 */
export async function tool(sc: Scenario, token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolOut> {
  const r = await mcp(sc, token, rpc("tools/call", { name, arguments: args }));
  if (r.status !== 200) throw new Error(`调 ${name} 失败：${r.status} ${r.text}`);
  const result = r.json.result as { content: { text?: string }[]; isError?: boolean };
  return { isError: result.isError === true, text: result.content.map((c) => c.text ?? "").join("\n") };
}

export async function toolNames(sc: Scenario, token: string): Promise<string[]> {
  const r = await mcp(sc, token, rpc("tools/list"));
  if (r.status !== 200) throw new Error(`tools/list 失败：${r.status} ${r.text}`);
  return (r.json.result.tools as { name: string }[]).map((t) => t.name);
}

// ---------- 最小的 SSE 客户端（照 s28） ----------

export interface Frame {
  id: string | null;
  event: string | null;
  data: string;
}

export class Sse {
  readonly frames: Frame[] = [];
  status = 0;
  ended = false;
  /** 连接结束的时刻（Date.now()）。 */
  endedAt = 0;
  private buf = "";
  private waiters: { pred: (f: Frame[]) => boolean; resolve: () => void; reject: (e: Error) => void }[] = [];
  private endWaiters: (() => void)[] = [];
  private req: ClientRequest | null = null;
  private res: IncomingMessage | null = null;

  static open(sc: Scenario, path: string, headers: Record<string, string> = {}, track?: Sse[]): Promise<Sse> {
    const c = new Sse();
    track?.push(c);
    const port = sc.app.http!.port;
    return new Promise((resolve, reject) => {
      c.req = httpRequest({ host: "127.0.0.1", port, method: "GET", path, agent: false, headers: { Host: `127.0.0.1:${port}`, Accept: "text/event-stream", ...headers } }, (res) => {
        c.res = res;
        c.status = res.statusCode ?? 0;
        res.setEncoding("utf8");
        res.on("error", () => c.finish());
        res.on("data", (chunk: string) => c.feed(chunk));
        res.on("end", () => c.finish());
        res.on("close", () => c.finish());
        resolve(c);
      });
      c.req.on("error", (e) => {
        if (!c.ended) reject(e);
      });
      c.req.end();
    });
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n\n")) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      let id: string | null = null;
      let event: string | null = null;
      const data: string[] = [];
      let any = false;
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue;
        any = true;
        const k = line.indexOf(":");
        const field = k < 0 ? line : line.slice(0, k);
        const value = k < 0 ? "" : line.slice(k + 1).replace(/^ /, "");
        if (field === "id") id = value;
        else if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      if (any) this.frames.push({ id, event, data: data.join("\n") });
    }
    this.check();
  }

  private check(): void {
    for (const w of Array.from(this.waiters)) {
      if (w.pred(this.frames)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve();
      }
    }
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.endedAt = Date.now();
    this.check();
    for (const w of this.waiters.splice(0)) w.reject(new Error(`SSE 连接结束了，还没等到条件；已收到 ${this.frames.length} 帧`));
    for (const w of this.endWaiters.splice(0)) w();
  }

  until(pred: (f: Frame[]) => boolean): Promise<void> {
    if (pred(this.frames)) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ pred, resolve, reject }));
  }

  untilEvent(name: string): Promise<void> {
    return this.until((f) => f.some((x) => x.event === name));
  }

  /** 等服务端把连接关掉。 */
  closed(): Promise<void> {
    if (this.ended) return Promise.resolve();
    return new Promise((resolve) => this.endWaiters.push(resolve));
  }

  /** 收到的持久化事件（data 解析成 StoredEvent）。 */
  events(): { sequence: number; body: { type: string; payload: Record<string, unknown> } }[] {
    return this.frames.filter((f) => f.event === "event").map((f) => JSON.parse(f.data) as never);
  }

  close(): void {
    this.ended = true;
    this.res?.destroy();
    this.req?.destroy();
  }
}
