// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 验收里"你在网页上的操作"：经平台自己起的 HTTP 服务（只听 127.0.0.1）调 REST 接口，和网页走同一条路。
// 用一次性配对码换会话 Cookie；写接口自动补 commandId、带同源的 Origin。用 node:http 直接连本机，不经过代理。
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";

export interface WebResponse<T = any> {
  status: number;
  body: T;
}

export interface WebApi {
  port: number;
  get<T = any>(path: string): Promise<WebResponse<T>>;
  post<T = any>(path: string, body?: Record<string, unknown>): Promise<WebResponse<T>>;
  patch<T = any>(path: string, body?: Record<string, unknown>): Promise<WebResponse<T>>;
}

/** 你的服务正在用的端口：验收的平台绝不能用它（m3-spec 12.1"不碰正在跑的服务"）。 */
export const USER_SERVICE_PORT = 7787;

/** 找一个空闲端口（127.0.0.1），不会是 7787。 */
export async function freePort(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    if (port !== USER_SERVICE_PORT) return port;
  }
  throw new Error("找不到 7787 以外的空闲端口");
}

function call(port: number, method: string, path: string, opts: { cookie?: string; body?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; text: string }> {
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (method !== "GET") headers.Origin = `http://127.0.0.1:${port}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.setTimeout(60_000, () => req.destroy(new Error(`HTTP ${method} ${path} 超过 60 秒没有回应`)));
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/** 配对（一次性链接 → Cookie），返回调 /api/v1 的客户端。pairingLink 是 app.pairing.issue() 给的链接。 */
export async function connectWeb(port: number, pairingLink: string): Promise<WebApi> {
  const link = new URL(pairingLink);
  if (link.hostname !== "127.0.0.1" || Number(link.port) !== port) throw new Error(`配对链接不是本机这个端口：${link.host}`);
  const res = await call(port, "GET", link.pathname + link.search);
  if (res.status !== 302) throw new Error(`配对失败：HTTP ${res.status}`);
  const raw = res.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [String(raw ?? "")])
    .map((c: string) => c.split(";")[0])
    .filter(Boolean)
    .join("; ");
  if (!cookie) throw new Error("配对没有拿到 Cookie");
  const request = async <T>(method: string, path: string, body?: Record<string, unknown>): Promise<WebResponse<T>> => {
    const data = method === "GET" ? undefined : JSON.stringify({ commandId: `web-m3-${randomUUID()}`, ...body });
    const r = await call(port, method, `/api/v1${path}`, { cookie, ...(data !== undefined ? { body: data } : {}) });
    let parsed: unknown = r.text;
    try {
      parsed = JSON.parse(r.text);
    } catch {
      // 不是 JSON 的给原文
    }
    return { status: r.status, body: parsed as T };
  };
  return {
    port,
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
    patch: (path, body) => request("PATCH", path, body),
  };
}
