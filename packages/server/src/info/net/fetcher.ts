// SPDX-License-Identifier: GPL-3.0-or-later
// 两个 HTTP 客户端（m2-spec 4.3 第 1、2 条）：
// - guardedFetch：fetch_url 用。每一跳都做字面检查、解析、逐个地址检查（ssrf.ts），连接钉住检查过的地址；
//   走代理时 CONNECT 写检查过的 IP 字面量。重定向最多 5 次，30 秒是包括读正文在内的总时限。
// - trustedRequest：搜索来源用；trustedFetch：同一套规则包成 fetch 给 MCP 的 SDK 用（mcp/connection.ts）。
//   只连你配置的地址，不跟随重定向，不做 SSRF 过滤（SearXNG 常在 127.0.0.1），代理照 HTTPS_PROXY / NO_PROXY 走（m2-spec 4.3 第 1 条
//   "搜索来源和 MCP 服务用另一个 HTTP 客户端"）。
import type { IncomingHttpHeaders } from "node:http";
import { Readable } from "node:stream";
import { checkFetchUrl, resolveChecked, systemLookup, type LookupFn, type SsrfPolicy } from "../ssrf.ts";
import { HttpClientError, httpRequest, httpStream, type HttpRequestOptions, type HttpResponse } from "./http.ts";
import { authority, proxyFor, type ProxyEnv } from "./proxy.ts";

export const FETCH_TIMEOUT_MS = 30_000;
export const MAX_REDIRECTS = 5;
export const USER_AGENT = "OpenDots-InfoAgent/0.1 (read-only)";
const ACCEPT = "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,application/json;q=0.9,application/xml;q=0.8,*/*;q=0.5";
const REDIRECT = new Set([301, 302, 303, 307, 308]);
/** 换一个地址再试的连接错误。 */
const CONNECT_ERRORS = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL", "ECONNRESET", "proxy_refused"]);

/** 检查没过，没有发出请求（SSRF、协议、重定向太多等）。 */
export class FetchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FetchRefusedError";
  }
}

export interface FetchHop {
  url: string;
  /** 实际连的地址（直连）或 CONNECT 的目标（走代理）。 */
  address: string;
  via: "direct" | "proxy";
  status: number | null;
  error: string | null;
}

export interface GuardedFetchOptions {
  policy: SsrfPolicy;
  /** 读代理设置用的环境变量（app.ts 传平台自己的 hostEnv；测试一律显式传，不读真实环境）。 */
  env: ProxyEnv;
  lookup?: LookupFn;
  timeoutMs?: number;
  maxRedirects?: number;
  /** 只给测试：信任自签证书。 */
  ca?: HttpRequestOptions["ca"];
  /** 每一跳（含被拒绝的）回调一次，写外发日志用。 */
  onHop?: (hop: FetchHop) => void;
}

export interface FetchResult {
  /** 最终网址（跟随重定向之后）。 */
  url: string;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
  /** 经过的每一跳网址（含最终那个）。 */
  chain: string[];
}

function withTimeout(signal: AbortSignal, ms: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function abortedBy(sig: AbortSignal): HttpClientError {
  return sig.reason?.name === "TimeoutError" ? new HttpClientError("timeout", "请求超时") : new HttpClientError("aborted", "请求被中止");
}

/**
 * 等 p，但中止或超时就不等了。系统解析器（dns.lookup）走线程池，打断不了：DNS 卡住时不至于把 30 秒的总时限撑破。
 * 被放弃的 p 之后的结果丢掉。
 */
function untilAborted<T>(p: Promise<T>, sig: AbortSignal): Promise<T> {
  if (sig.aborted) {
    p.catch(() => {});
    return Promise.reject(abortedBy(sig));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortedBy(sig));
    sig.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        sig.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        sig.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** 对方给的文字（重定向地址）写进平台的提示前：只留可见的 ASCII，截短。不让对方借它往平台文字里塞内容。 */
function echo(raw: string): string {
  return raw.replace(/[^\x21-\x7e]/g, "?").replaceAll("<<", "<?").slice(0, 200);
}

/** 抓一个外部网址（逐跳检查）。检查不过抛 FetchRefusedError，网络错误抛 HttpClientError。 */
export async function guardedFetch(rawUrl: string, maxBytes: number, signal: AbortSignal, o: GuardedFetchOptions): Promise<FetchResult> {
  const sig = withTimeout(signal, o.timeoutMs ?? FETCH_TIMEOUT_MS);
  const lookup = o.lookup ?? systemLookup;
  const maxRedirects = o.maxRedirects ?? MAX_REDIRECTS;
  const chain: string[] = [];
  let current = rawUrl;
  for (let hop = 0; ; hop++) {
    const checked = checkFetchUrl(current);
    if (!checked.ok) {
      o.onHop?.({ url: current, address: "", via: "direct", status: null, error: checked.reason });
      throw new FetchRefusedError(hop === 0 ? checked.reason : `重定向到 ${current}：${checked.reason}`);
    }
    const target = checked.value;
    const href = target.url.href;
    chain.push(href);
    const resolved = await untilAborted(resolveChecked(target, o.policy, lookup), sig);
    if (!resolved.ok) {
      o.onHop?.({ url: href, address: "", via: "direct", status: null, error: resolved.reason });
      throw new FetchRefusedError(hop === 0 ? resolved.reason : `重定向到 ${href}：${resolved.reason}`);
    }
    const choice = proxyFor(target.url, o.env);
    if (choice.kind === "unsupported") {
      o.onHop?.({ url: href, address: "", via: "proxy", status: null, error: choice.reason });
      throw new FetchRefusedError(choice.reason);
    }
    let res: HttpResponse | null = null;
    let lastErr: unknown = null;
    for (const a of resolved.addresses) {
      const via = choice.kind === "proxy" ? "proxy" : "direct";
      const address = via === "proxy" ? authority(a.address, target.port) : a.address;
      try {
        res = await httpRequest({
          method: "GET",
          url: target.url,
          headers: { "User-Agent": USER_AGENT, Accept: ACCEPT },
          plan: choice.kind === "proxy" ? { address: a.address, proxy: choice.url, connectTo: address } : { address: a.address, proxy: null },
          maxBytes,
          signal: sig,
          ...(o.ca ? { ca: o.ca } : {}),
        });
        o.onHop?.({ url: href, address, via, status: res.status, error: null });
        break;
      } catch (e) {
        lastErr = e;
        o.onHop?.({ url: href, address, via, status: null, error: errMessage(e) });
        if (!(e instanceof HttpClientError) || !CONNECT_ERRORS.has(e.code)) throw e;
      }
    }
    if (!res) throw lastErr instanceof Error ? lastErr : new HttpClientError("error", "连接失败");
    const location = res.headers.location;
    if (REDIRECT.has(res.status) && typeof location === "string" && location) {
      if (hop >= maxRedirects) throw new FetchRefusedError(`重定向超过 ${maxRedirects} 次`);
      let next: URL;
      try {
        next = new URL(location, target.url);
      } catch {
        throw new FetchRefusedError(`重定向的地址格式不对：${echo(location)}`);
      }
      current = next.href;
      continue;
    }
    return { url: href, status: res.status, headers: res.headers, body: res.body, truncated: res.truncated, chain };
  }
}

export interface TrustedRequestOptions {
  method: "GET" | "POST";
  url: URL;
  headers?: Record<string, string>;
  body?: string;
  maxBytes: number;
  signal: AbortSignal;
  env: ProxyEnv;
  timeoutMs?: number;
  ca?: HttpRequestOptions["ca"];
}

/** 搜索来源、MCP 用的客户端：照代理设置走，不检查地址，不跟随重定向（3xx 原样返回，由调用方当错误）。 */
export async function trustedRequest(o: TrustedRequestOptions): Promise<HttpResponse> {
  if (o.url.protocol !== "http:" && o.url.protocol !== "https:") throw new HttpClientError("protocol", `只支持 http、https：${o.url.protocol}`);
  const choice = proxyFor(o.url, o.env);
  if (choice.kind === "unsupported") throw new HttpClientError("proxy", choice.reason);
  const port = o.url.port ? Number(o.url.port) : o.url.protocol === "https:" ? 443 : 80;
  return httpRequest({
    method: o.method,
    url: o.url,
    headers: { "User-Agent": USER_AGENT, ...o.headers },
    ...(o.body !== undefined ? { body: o.body } : {}),
    plan: choice.kind === "proxy" ? { address: null, proxy: choice.url, connectTo: authority(o.url.hostname, port) } : { address: null, proxy: null },
    maxBytes: o.maxBytes,
    signal: withTimeout(o.signal, o.timeoutMs ?? FETCH_TIMEOUT_MS),
    ...(o.ca ? { ca: o.ca } : {}),
  });
}

export interface TrustedFetchOptions {
  /** 读代理设置用的环境变量（平台自己的 hostEnv）。 */
  env: ProxyEnv;
  ca?: HttpRequestOptions["ca"];
  /** 连上、发出请求、等到响应头的时限（之后读响应体只看调用方的 signal），默认 60 秒。 */
  headersTimeoutMs?: number;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** 不带响应体的状态码（构造 Response 时不能给 body）。 */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
/** 这些请求头由客户端自己定（Host、长度、压缩、连接），调用方给的丢掉。 */
const OWN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "accept-encoding", "connection"]);

/**
 * 可信客户端包成 fetch（给 MCP 的 SDK，m2-spec 4.3 第 1、4 条）：和 trustedRequest 同一套代理规则（https 读 HTTPS_PROXY、
 * http 读 HTTP_PROXY，NO_PROXY 命中的直连，只支持 http:// 代理，别的协议报错、不悄悄直连），走代理时 CONNECT 到主机名；
 * 不检查地址；不跟随重定向（redirect 为 "error" 时 3xx 直接报错，令牌不会被带到别的地址）；响应体按流交出去（SSE）。
 * 只认字符串请求体（SDK 发的是 JSON 字符串）。
 */
export function trustedFetch(o: TrustedFetchOptions): FetchLike {
  return async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : String(input));
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new HttpClientError("protocol", `只支持 http、https：${url.protocol}`);
    if (init.body !== undefined && init.body !== null && typeof init.body !== "string") throw new TypeError("trustedFetch 只支持字符串请求体");
    const choice = proxyFor(url, o.env);
    if (choice.kind === "unsupported") throw new HttpClientError("proxy", choice.reason);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = { "User-Agent": USER_AGENT };
    new Headers(init.headers).forEach((v, k) => {
      if (!OWN_HEADERS.has(k)) headers[k] = v;
    });
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    const res = await httpStream({
      method,
      url,
      headers,
      ...(typeof init.body === "string" ? { body: init.body } : {}),
      plan: choice.kind === "proxy" ? { address: null, proxy: choice.url, connectTo: authority(url.hostname, port) } : { address: null, proxy: null },
      signal: init.signal ?? new AbortController().signal,
      headersTimeoutMs: o.headersTimeoutMs ?? 60_000,
      ...(o.ca ? { ca: o.ca } : {}),
    });
    if (init.redirect === "error" && REDIRECT.has(res.status)) {
      res.body.destroy();
      throw new HttpClientError("redirect", `对方返回了重定向（HTTP ${res.status}），不跟随重定向`);
    }
    // 对方给的状态码、状态说明、响应头 Response 不认（比如 HTTP 999）：构造会抛错，这时连接要一并断开，不然一直挂着等对方关
    try {
      if (res.status < 200 || res.status > 599) throw new HttpClientError("status", `对方返回的状态码不对：${res.status}`);
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        // 解压过的响应体：原来的压缩方式和长度对不上了
        if (res.decoded && (k === "content-encoding" || k === "content-length")) continue;
        for (const x of Array.isArray(v) ? v : [v]) out.append(k, x);
      }
      const empty = NULL_BODY.has(res.status) || method === "HEAD";
      if (empty) res.body.destroy();
      const body = empty ? null : (Readable.toWeb(res.body) as ReadableStream<Uint8Array>);
      return new Response(body, { status: res.status, statusText: res.statusText, headers: out });
    } catch (e) {
      res.body.destroy();
      if (e instanceof HttpClientError) throw e;
      throw new HttpClientError("response", `对方的响应格式不对：${e instanceof Error ? e.message : String(e)}`);
    }
  };
}
