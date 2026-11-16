// SPDX-License-Identifier: GPL-3.0-or-later
// 远程 MCP 服务的连接（m2-spec 4.3 第 4 条、第 11 节第 4 项）：@modelcontextprotocol/sdk 1.32.2 的 Streamable HTTP 客户端。
//
// - 只接远程（Streamable HTTP），不跑本机进程（第 12 节第 18 题）。只连你配置的地址，不跟随重定向，不做 SSRF 过滤（4.3 第 1 条）。
// - 和搜索来源用同一个可信客户端（net/fetcher.ts 的 trustedFetch，4.3 第 1 条"搜索来源和 MCP 服务用另一个 HTTP 客户端"）：
//   照平台 hostEnv 里的 HTTPS_PROXY / HTTP_PROXY / NO_PROXY 走，只支持 http:// 代理（别的协议报错，不悄悄直连），
//   走代理时 CONNECT 到主机名。不用 Node 自带的 fetch：它不认这几个环境变量，和搜索来源的出网路径不一致。
// - 客户端能力：capabilities 为空，不声明 sampling、roots、elicitation；服务端发来的请求（包括 ping）一律回 MethodNotFound。
//   不开 GET 的服务端推送流（fetch 里对 GET 直接回 405，SDK 照规范当作"服务端不提供"），服务端只能在请求的响应里说话。
// - 响应在交给 SDK 之前按字节计数（fetch 的 body 外面套一层计数流，解压后的字节），单次响应超过上限（默认 1 MB）就中止：
//   掐断这条响应、取消当前的请求。SDK 会把整个 JSON 响应读进内存，等它读完再算 maxCharsRead 就晚了。
// - 不用 SDK 默认的 Ajv 校验工具的 outputSchema：那会把对方给的 schema 编译成代码；结果只取文字，用不上结构化输出。
// - 请求串行：同一个服务一次只有一个请求在飞，超了上限时知道该取消哪一个。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js";
import { ErrorCode, McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { trustedFetch } from "../net/fetcher.ts";
import type { HttpRequestOptions } from "../net/http.ts";
import type { ProxyEnv } from "../net/proxy.ts";

export const MCP_MAX_RESPONSE_BYTES = 1024 * 1024;
export const MCP_REQUEST_TIMEOUT_MS = 60_000;
export const MCP_CONNECT_TIMEOUT_MS = 15_000;
/** listTools 最多翻几页。 */
const MAX_LIST_PAGES = 20;
/**
 * 一个连接上服务端最多反过来发几个请求：每个都要 POST 一次错误回去，对方可以在每个 POST 的响应里再塞一批，
 * 来回放大。超过就断开这个连接（之后这个服务的工具调用都报错）。
 */
export const MCP_MAX_SERVER_REQUESTS = 100;

export class McpResponseTooLarge extends Error {
  override readonly name = "McpResponseTooLarge";
  constructor(limit: number) {
    super(`MCP 服务的响应超过 ${Math.round(limit / 1024)} KB，已中止`);
  }
}

/** 不校验：outputSchema 来自对方，不编译它（见文件头）。 */
const NO_VALIDATION: jsonSchemaValidator = {
  getValidator: () => (input: unknown) => ({ valid: true, data: input as never, errorMessage: undefined }),
};

/** 不带响应体的状态码（构造 Response 时不能给 body）。 */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface McpConnectOptions {
  /** 测试注入；默认可信客户端（trustedFetch，按 env 走代理）。 */
  fetch?: FetchLike;
  /** 读代理设置用的环境变量（平台自己的 hostEnv）；不给时按没配代理直连。 */
  env?: ProxyEnv;
  /** 只给测试：信任自签证书。 */
  ca?: HttpRequestOptions["ca"];
  maxResponseBytes?: number;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** 服务端发来请求时（已经回了错误），给调用方记日志。 */
  onServerRequest?: (method: string) => void;
  /** 服务端反过来发的请求超过这么多就断开（默认 MCP_MAX_SERVER_REQUESTS）。 */
  maxServerRequests?: number;
}

function guardedFetch(base: FetchLike, maxBytes: number, onOversize: () => void): FetchLike {
  return async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    // 不开服务端推送流：GET 一律当作"服务端不提供"（SDK 对 405 静默跳过）。
    if (method === "GET") return new Response(null, { status: 405, statusText: "Method Not Allowed" });
    const res = await base(url, { ...init, redirect: "error" });
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      onOversize();
      throw new McpResponseTooLarge(maxBytes);
    }
    if (!res.body || NULL_BODY.has(res.status)) return res;
    let n = 0;
    const counted = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          n += chunk.byteLength;
          if (n > maxBytes) {
            onOversize();
            ctl.error(new McpResponseTooLarge(maxBytes));
            return;
          }
          ctl.enqueue(chunk);
        },
      }),
    );
    return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

export class McpConnection {
  readonly client: Client;
  readonly maxBytes: number;
  readonly requestTimeoutMs: number;
  private readonly transport: StreamableHTTPClientTransport;
  private queue: Promise<unknown> = Promise.resolve();
  private current: AbortController | null = null;
  private oversize = false;
  private closed = false;

  private constructor(client: Client, transport: StreamableHTTPClientTransport, maxBytes: number, requestTimeoutMs: number) {
    this.client = client;
    this.transport = transport;
    this.maxBytes = maxBytes;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  /** 连上并完成 initialize。地址只接受 http、https。令牌放在 Authorization 头里。 */
  static async open(url: string, token: string | null, opts: McpConnectOptions, signal: AbortSignal): Promise<McpConnection> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error(`MCP 服务的地址写法不对：${url}`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("MCP 服务只接 http、https 地址（里程碑 2 只接远程服务）");
    const maxBytes = opts.maxResponseBytes ?? MCP_MAX_RESPONSE_BYTES;
    const holder: { conn: McpConnection | null } = { conn: null };
    const requestTimeoutMs = opts.requestTimeoutMs ?? MCP_REQUEST_TIMEOUT_MS;
    const base = opts.fetch ?? trustedFetch({ env: opts.env ?? {}, ...(opts.ca ? { ca: opts.ca } : {}), headersTimeoutMs: requestTimeoutMs });
    const transport = new StreamableHTTPClientTransport(u, {
      fetch: guardedFetch(base, maxBytes, () => holder.conn?.tooLarge()),
      requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {}, redirect: "error" },
      // 断了不重连：重连走 GET，而 GET 不开（见上）。
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client({ name: "opendots-info", version: "0.2.0" }, { capabilities: {}, jsonSchemaValidator: NO_VALIDATION });
    // 服务端反过来发的请求一律回错误：去掉 SDK 默认的 ping 应答，其余方法本来就没有处理函数，交给兜底。
    client.removeRequestHandler("ping");
    const maxServerRequests = opts.maxServerRequests ?? MCP_MAX_SERVER_REQUESTS;
    let serverRequests = 0;
    client.fallbackRequestHandler = async (req) => {
      opts.onServerRequest?.(req.method);
      if (++serverRequests > maxServerRequests) void holder.conn?.close(new Error("MCP 服务反过来发了太多请求，已断开"));
      throw new McpError(ErrorCode.MethodNotFound, "OpenDots 不接受服务端发来的请求");
    };
    client.onerror = () => {};
    const conn = new McpConnection(client, transport, maxBytes, requestTimeoutMs);
    holder.conn = conn;
    const timeout = opts.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
    try {
      await conn.run((s) => client.connect(transport, { signal: s, timeout, maxTotalTimeout: timeout }), signal);
    } catch (e) {
      await conn.close();
      throw e;
    }
    return conn;
  }

  private tooLarge(): void {
    this.oversize = true;
    this.current?.abort(new McpResponseTooLarge(this.maxBytes));
  }

  /** 串行执行一个请求。响应超过上限时这个请求被取消，抛 McpResponseTooLarge。 */
  run<T>(fn: (signal: AbortSignal) => Promise<T>, outer: AbortSignal): Promise<T> {
    const job = this.queue.then(async () => {
      if (this.closed) throw new Error("MCP 连接已关闭");
      outer.throwIfAborted();
      const ac = new AbortController();
      this.current = ac;
      this.oversize = false;
      try {
        return await fn(AbortSignal.any([outer, ac.signal]));
      } catch (e) {
        if (this.oversize) throw new McpResponseTooLarge(this.maxBytes);
        throw e;
      } finally {
        this.current = null;
      }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  /** 列出全部工具（按 nextCursor 翻页）。 */
  async listAllTools(signal: AbortSignal): Promise<Tool[]> {
    const out: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const r = await this.run(
        (s) => this.client.listTools(cursor ? { cursor } : undefined, { signal: s, timeout: this.requestTimeoutMs, maxTotalTimeout: this.requestTimeoutMs }),
        signal,
      );
      out.push(...r.tools);
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return out;
  }

  async close(reason: Error = new Error("MCP 连接已关闭")): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.current?.abort(reason);
    await this.client.close().catch(() => {});
  }
}
