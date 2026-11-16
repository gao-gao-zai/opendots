// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集用的 HTTP 客户端（m2-spec 4.3 第 2 条、第 11 节第 3 项）。不用 Node 自带的 fetch：它拿不到"连哪个 IP、CONNECT 写什么、
// SNI 用什么"的控制权。这里自己建连接：
// - 直连：连检查过的 IP（钉住，防 DNS 重绑定），TLS 的 SNI 和证书校验用原主机名，Host 头用原主机名；
// - 走代理：CONNECT 写检查过的 IP 字面量（代理不再替我们解析主机名），隧道建好后 TLS 的 SNI 和 Host 仍用原主机名。
// 响应体按解压后的字节流式计数，超过上限就中止（防压缩炸弹）。不跟随重定向，由调用方逐跳检查。
import { request as httpRequestRaw, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { Duplex, Readable } from "node:stream";
import * as zlib from "node:zlib";
import { authority, proxyAuthHeader } from "./proxy.ts";

export interface ConnectPlan {
  /** 直连时连哪个地址；null 表示按主机名连（可信客户端，系统解析）。 */
  address: string | null;
  /** 走哪个代理；null 直连。 */
  proxy: URL | null;
  /** 走代理时 CONNECT 写的目标（抓取写检查过的 IP，可信客户端写主机名）。 */
  connectTo?: string;
}

export interface HttpRequestOptions {
  method: "GET" | "POST";
  url: URL;
  headers?: Record<string, string>;
  body?: string;
  plan: ConnectPlan;
  /** 响应体（解压后）最多读多少字节，超过就中止、截断。 */
  maxBytes: number;
  signal: AbortSignal;
  /** 额外信任的证书（只给测试用：本机起的 HTTPS 服务器用自签证书）。 */
  ca?: string | Buffer | readonly (string | Buffer)[];
}

export interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** 超过 maxBytes 被截断了。 */
  truncated: boolean;
}

/** 请求失败（连不上、超时、TLS 不对、代理拒绝等）。message 是给模型和日志看的中文说明。 */
export class HttpClientError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HttpClientError";
    this.code = code;
  }
}

const ZSTD = (zlib as unknown as { createZstdDecompress?: () => zlib.Zlib & Duplex }).createZstdDecompress;
export const ACCEPT_ENCODING = ZSTD ? "gzip, deflate, br, zstd" : "gzip, deflate, br";

function abortError(signal: AbortSignal): HttpClientError {
  const r = signal.reason as { name?: string } | undefined;
  return r?.name === "TimeoutError" ? new HttpClientError("timeout", "请求超时") : new HttpClientError("aborted", "请求被中止");
}

/** 等一个事件，或者出错、被中止。 */
function once<T>(emitter: NodeJS.EventEmitter, ok: string, signal: AbortSignal, onAbort: () => void, map: (...a: any[]) => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      emitter.off(ok, onOk);
      emitter.off("error", onErr);
      signal.removeEventListener("abort", abort);
    };
    const onOk = (...a: unknown[]) => {
      cleanup();
      resolve(map(...a));
    };
    const onErr = (e: Error) => {
      cleanup();
      reject(e);
    };
    const abort = () => {
      cleanup();
      onAbort();
      reject(abortError(signal));
    };
    if (signal.aborted) return abort();
    emitter.on(ok, onOk);
    emitter.on("error", onErr);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** 结果已经由 Promise 交出去之后，连接上再来的错误（对方断开、销毁时的 socket hang up）不能变成未处理的异常。 */
const ignore = (): void => {};

function connectErr(e: unknown, what: string): HttpClientError {
  if (e instanceof HttpClientError) return e;
  const code = (e as NodeJS.ErrnoException).code ?? "error";
  return new HttpClientError(code, `${what}失败：${code === "error" ? (e as Error).message : code}`);
}

async function tcp(host: string, port: number, signal: AbortSignal): Promise<Socket> {
  const s = netConnect({ host, port });
  s.on("error", ignore);
  try {
    return await once(s, "connect", signal, () => s.destroy(), () => s);
  } catch (e) {
    s.destroy();
    throw connectErr(e, `连接 ${authority(host, port)} `);
  }
}

/** 经代理建 CONNECT 隧道。 */
async function tunnel(proxy: URL, target: string, signal: AbortSignal): Promise<Socket> {
  const headers: Record<string, string> = { Host: target };
  const auth = proxyAuthHeader(proxy);
  if (auth) headers["Proxy-Authorization"] = auth;
  const req = httpRequestRaw({
    host: proxy.hostname.replace(/^\[|\]$/g, ""),
    port: proxy.port ? Number(proxy.port) : 80,
    method: "CONNECT",
    path: target,
    headers,
    agent: false,
  });
  req.on("error", ignore);
  req.end();
  let res: IncomingMessage;
  let socket: Socket;
  let head: Buffer;
  try {
    [res, socket, head] = await once(req, "connect", signal, () => req.destroy(), (r: IncomingMessage, s: Socket, h: Buffer) => [r, s, h] as const);
  } catch (e) {
    req.destroy();
    throw connectErr(e, "连接代理");
  }
  if (res.statusCode !== 200) {
    socket.destroy();
    throw new HttpClientError("proxy_refused", `代理拒绝了 CONNECT ${target}（HTTP ${res.statusCode}）`);
  }
  socket.on("error", ignore);
  if (head.length > 0) socket.unshift(head);
  return socket;
}

async function startTls(raw: Socket, host: string, ca: HttpRequestOptions["ca"], signal: AbortSignal): Promise<TLSSocket> {
  const s = tlsConnect({
    socket: raw,
    // SNI 不能是 IP 字面量；证书校验照样按原主机名（或 IP）做。
    ...(isIP(host) ? {} : { servername: host }),
    host,
    ALPNProtocols: ["http/1.1"],
    ...(ca ? { ca: ca as string | Buffer | (string | Buffer)[] } : {}),
  });
  s.on("error", ignore);
  try {
    return await once(s, "secureConnect", signal, () => s.destroy(), () => s);
  } catch (e) {
    s.destroy();
    raw.destroy();
    const code = (e as NodeJS.ErrnoException).code;
    if (e instanceof HttpClientError) throw e;
    throw new HttpClientError(code ?? "tls", `TLS 握手失败：${code ?? (e as Error).message}`);
  }
}

function decoderFor(encoding: string): Duplex | null | "unsupported" {
  switch (encoding) {
    case "":
    case "identity":
      return null;
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    case "zstd":
      return ZSTD ? ZSTD() : "unsupported";
    default:
      return "unsupported";
  }
}

/** 按 Content-Encoding 接上解压流（最多两层）。 */
function decoded(res: IncomingMessage): { stream: Readable; parts: Duplex[] } {
  const raw = String(res.headers["content-encoding"] ?? "").toLowerCase();
  const encs = raw.split(",").map((s) => s.trim()).filter((s) => s && s !== "identity");
  if (encs.length > 2) throw new HttpClientError("encoding", `压缩层数太多：${raw}`);
  let stream: Readable = res;
  const parts: Duplex[] = [];
  for (const enc of encs.reverse()) {
    const d = decoderFor(enc);
    if (d === "unsupported") throw new HttpClientError("encoding", `不支持的压缩方式：${enc}`);
    if (!d) continue;
    stream = stream.pipe(d);
    parts.push(d);
  }
  return { stream, parts };
}

/** 读响应体，按解压后的字节数计，到上限就停下（剩下的丢掉、断开连接）。 */
function readBody(res: IncomingMessage, maxBytes: number, signal: AbortSignal, destroyAll: () => void): Promise<{ body: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    let parts: Duplex[] = [];
    let stream: Readable;
    try {
      ({ stream, parts } = decoded(res));
    } catch (e) {
      destroyAll();
      reject(e);
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (err: Error | null, truncated = false) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      if (err) {
        for (const p of parts) p.destroy();
        destroyAll();
        reject(err);
        return;
      }
      if (truncated) {
        for (const p of parts) p.destroy();
        destroyAll();
      }
      resolve({ body: Buffer.concat(chunks, Math.min(total, maxBytes)), truncated });
    };
    const onAbort = () => finish(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      const room = maxBytes - total;
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        total = maxBytes;
        finish(null, true);
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    stream.on("end", () => finish(null));
    stream.on("error", (e: NodeJS.ErrnoException) => finish(new HttpClientError(e.code ?? "body", `读响应失败：${e.code ?? e.message}`)));
    res.on("error", (e: NodeJS.ErrnoException) => finish(new HttpClientError(e.code ?? "body", `读响应失败：${e.code ?? e.message}`)));
    res.on("aborted", () => finish(new HttpClientError("body", "连接在读响应时断开了")));
    for (const p of parts) p.on("error", (e: NodeJS.ErrnoException) => finish(new HttpClientError("decode", `解压失败：${e.code ?? e.message}`)));
  });
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function portOf(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}

/** 发出请求、等到响应头（连接、隧道、TLS、请求都按 plan 来）。返回响应和断开整个连接的函数。 */
async function openRequest(o: Omit<HttpRequestOptions, "maxBytes" | "method"> & { method: string }): Promise<{ res: IncomingMessage; destroyAll: () => void }> {
  if (o.signal.aborted) throw abortError(o.signal);
  const host = hostOf(o.url);
  const port = portOf(o.url);
  const raw = o.plan.proxy
    ? await tunnel(o.plan.proxy, o.plan.connectTo ?? authority(o.plan.address ?? host, port), o.signal)
    : await tcp(o.plan.address ?? host, port, o.signal);
  let sock: Socket | TLSSocket = raw;
  try {
    if (o.url.protocol === "https:") sock = await startTls(raw, host, o.ca, o.signal);
  } catch (e) {
    raw.destroy();
    throw e;
  }
  const defaultPort = o.url.protocol === "https:" ? 443 : 80;
  const headers: Record<string, string> = {
    Host: port === defaultPort ? (host.includes(":") ? `[${host}]` : host) : authority(host, port),
    "Accept-Encoding": ACCEPT_ENCODING,
    Connection: "close",
    ...o.headers,
  };
  if (o.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(o.body));
  const req = httpRequestRaw({
    method: o.method,
    path: `${o.url.pathname}${o.url.search}`,
    headers,
    setHost: false,
    createConnection: () => sock,
  });
  req.on("error", ignore);
  const destroyAll = () => {
    req.destroy();
    sock.destroy();
  };
  req.end(o.body);
  let res: IncomingMessage;
  try {
    res = await once(req, "response", o.signal, destroyAll, (r: IncomingMessage) => r);
  } catch (e) {
    destroyAll();
    if (e instanceof HttpClientError) throw e;
    const code = (e as NodeJS.ErrnoException).code ?? "error";
    throw new HttpClientError(code, `请求失败：${code === "error" ? (e as Error).message : code}`);
  }
  return { res, destroyAll };
}

/** 发一次请求，读完（或读到上限）响应体。不跟随重定向。 */
export async function httpRequest(o: HttpRequestOptions): Promise<HttpResponse> {
  const { res, destroyAll } = await openRequest(o);
  const { body, truncated } = await readBody(res, o.maxBytes, o.signal, destroyAll);
  destroyAll();
  return { status: res.statusCode ?? 0, headers: res.headers, body, truncated };
}

export interface HttpStreamOptions extends Omit<HttpRequestOptions, "maxBytes" | "method"> {
  method: string;
  /** 只管到收到响应头为止（连接、隧道、TLS、等响应头）；之后读响应体只看 signal。 */
  headersTimeoutMs?: number;
}

export interface HttpStreamResponse {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
  /** 解压过的响应体（照 Content-Encoding 接上解压流）；读完、出错、被中止、或者调用方销毁它时连接一并断开。 */
  body: Readable;
  /** 响应体是不是解压过（这时原来的 Content-Encoding、Content-Length 不再对得上）。 */
  decoded: boolean;
}

/**
 * 发一次请求，拿到响应头就返回，响应体按流交给调用方（MCP 的 SSE 响应要边读边处理，不能等读完）。
 * 字节上限由调用方在流上自己数（mcp/connection.ts）。不跟随重定向。
 */
export async function httpStream(o: HttpStreamOptions): Promise<HttpStreamResponse> {
  const headersSignal = o.headersTimeoutMs ? AbortSignal.any([o.signal, AbortSignal.timeout(o.headersTimeoutMs)]) : o.signal;
  const { res, destroyAll } = await openRequest({ ...o, signal: headersSignal });
  let body: Readable;
  let parts: Duplex[];
  try {
    ({ stream: body, parts } = decoded(res));
  } catch (e) {
    destroyAll();
    throw e;
  }
  const fail = (err: Error) => {
    for (const p of parts) p.destroy();
    if (!body.destroyed) body.destroy(err);
    destroyAll();
  };
  const onAbort = () => fail(abortError(o.signal));
  if (o.signal.aborted) onAbort();
  else o.signal.addEventListener("abort", onAbort, { once: true });
  // 解压流不会自己把底下的错误传上来：对方断开、解压失败都让交出去的流报错
  const onError = (e: NodeJS.ErrnoException) => fail(new HttpClientError(e.code ?? "body", `读响应失败：${e.code ?? e.message}`));
  if (body !== res) res.on("error", onError);
  for (const p of parts) if (p !== body) p.on("error", onError);
  res.on("aborted", () => fail(new HttpClientError("body", "连接在读响应时断开了")));
  body.on("error", ignore);
  body.once("close", () => {
    o.signal.removeEventListener("abort", onAbort);
    destroyAll();
  });
  return { status: res.statusCode ?? 0, statusText: res.statusMessage ?? "", headers: res.headers, body, decoded: parts.length > 0 };
}
