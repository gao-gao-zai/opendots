// SPDX-License-Identifier: GPL-3.0-or-later
// 模型接口代理（m4-spec 9.2，D-269）：外部智能体拿到的是代理令牌和本机地址，真密钥只在这里换进去。
// - 只听 127.0.0.1，端口随机，避开 fetch 规范禁用的端口；
// - 路径 /p/<条目编号>/<上游路径>，令牌（x-api-key 或 Authorization: Bearer）只能用在它绑定的条目上，别的条目一律 401；
// - 只放行 POST /v1/messages、POST /v1/messages/count_tokens、GET /v1/models，加上条目的 extraPaths（前缀），其他 404；
// - 去掉令牌，按客户端用的那种头（x-api-key 或 Bearer）放进从密钥库取的真密钥；查询串、anthropic-* 头、请求体原样转发，
//   请求体不解析、不改写；响应原样流式透传，不缓冲；
// - 上游地址只用条目上记的；上游回 401、403 时报给调用方（条目标为 needs_auth）；
// - 顺手从响应里读用量，读不出不影响转发；
// - 日志里不写密钥、令牌和请求头。
// 里程碑 5（m5-spec 4.11、6.2、6.5）：令牌按 owner（Agent，或者外部大脑的 Dot 会话）绑定，用量按 owner 记、按单价算钱
// （pricing.ts），记账的监听（proxy/spend.ts）挂在 onUsageEvent 上；Dot 的令牌到了花费上限时由挡板（addGate）拒绝，
// 回专用的错误（402、billing_error、消息前缀 opendots_budget_cap:、x-should-retry: false），CLI 不重试、不当成认证出错（V29）。
// 请求体照旧不改写；/v1/messages 的请求体旁听一下，看到 clear_thinking 以外的上下文编辑记一条警告（V25）。
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import type { AgentRuntime } from "@opendots/contracts";
import { isFetchBadPort } from "./ports.ts";
import { choosePrice, costOf, loadCatalog, type TokenCounts } from "./pricing.ts";
import { ownerKey, type ProxyBinding, type ProxyOwner, type ProxyOwnerBinding, type ProxyTokens } from "./tokens.ts";
import { contextEditsOf, RequestBodySniffer, UsageReader, type ModelUsage } from "./usage.ts";

export interface ProxyLogger {
  warn(msg: string, meta?: Record<string, unknown>): void;
  info?(msg: string, meta?: Record<string, unknown>): void;
}

/** 三条模型接口（m4-spec 9.2 第 4 条）。 */
export const MODEL_API_ENDPOINTS: readonly { method: string; path: string }[] = [
  { method: "POST", path: "/v1/messages" },
  { method: "POST", path: "/v1/messages/count_tokens" },
  { method: "GET", path: "/v1/models" },
];

/** extraPaths 下的接口允许的方法（内置 dsh 的 /v1/files：上传、列出、取、删）。 */
const EXTRA_METHODS = new Set(["GET", "POST", "DELETE"]);

/** 不转发给上游的请求头：逐跳的、认证的、会暴露本机信息的。accept-encoding 也去掉：上游回未压缩的，用量才读得出。 */
const DROP_REQUEST = new Set([
  "host",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "forwarded",
  "x-real-ip",
  "accept-encoding",
  "origin",
  "referer",
]);
/** 不回给客户端的响应头（逐跳的）。 */
const DROP_RESPONSE = new Set(["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "set-cookie"]);

/** 代理读到的一个 Agent 的用量（m4-spec 9.2 第 6 条，GET /api/agents/:id/model-usage）。 */
export interface AgentModelUsage {
  /** 读到用量的请求数。 */
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

/** 一个 owner（Agent 或 Dot 会话）的累计用量和按单价算的钱（m5-spec 6.2）。只在内存里，平台重启后从零算。 */
export interface OwnerUsage extends TokenCounts {
  /** 读到用量的请求数。 */
  requests: number;
  /** 最近一次回应里的模型名。 */
  model: string | null;
  /** 查到单价的那些请求的花费之和；一次都没查到为 null（单价未知，m5-spec 6.8）。 */
  costUsd: number | null;
  /** 查不到单价的请求数。 */
  unpricedRequests: number;
  /** 最近一次用的哪份单价。 */
  priceRef: string | null;
}

/** 一个请求读到用量（onUsageEvent 的参数）。 */
export interface ProxyUsageEvent {
  binding: ProxyOwnerBinding;
  usage: ModelUsage;
  tokens: TokenCounts;
  /** 这一个请求的花费；查不到单价为 null。 */
  costUsd: number | null;
  priceRef: string | null;
}

/** 挡板拒绝请求时回的错误（Anthropic 的错误格式）。 */
export interface ProxyRejection {
  status: number;
  type: string;
  message: string;
  headers?: Record<string, string>;
}

/** 到花费上限的专用错误的消息前缀（m5-spec 4.11）：适配器在 result 文字里认出它，映射成 errorKind "budget"。 */
export const BUDGET_CAP_PREFIX = "opendots_budget_cap:";

/**
 * 到花费上限的专用错误（m5-spec 4.11，V29）：402、billing_error、消息以 opendots_budget_cap: 开头、x-should-retry: false。
 * 不是 401、403（M4 当成认证出错），也不是 CLI 会重试的 408、409、429、5xx；400 也不行（CLI 去掉 beta 和思考参数重试）。
 */
export function budgetCapRejection(text: string): ProxyRejection {
  return { status: 402, type: "billing_error", message: `${BUDGET_CAP_PREFIX} ${text}`, headers: { "x-should-retry": "false" } };
}

function emptyOwnerUsage(): OwnerUsage {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: null, costUsd: null, unpricedRequests: 0, priceRef: null };
}

/** 读到的用量换成算钱用的 token 数：cache_creation_input_tokens 含 1 小时的部分，5 分钟的是减掉它剩下的。 */
export function tokensOf(u: ModelUsage): TokenCounts {
  const oneHour = Math.min(u.cacheCreation1hInputTokens, u.cacheCreationInputTokens);
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadInputTokens,
    cacheWriteTokens: u.cacheCreationInputTokens - oneHour,
    cacheWrite1hTokens: oneHour,
  };
}

/** 日志里写的 owner（编号，不含令牌）。 */
function ownerLabel(b: ProxyOwnerBinding): Record<string, string> {
  return b.owner === "agent" ? { agentId: b.agentId } : { dotId: b.dotId, dotSessionId: b.dotSessionId };
}

export interface ModelApiProxyDeps {
  tokens: ProxyTokens;
  /** 按编号取条目。每次请求时取：改了上游地址、换了密钥，下一个请求就用新的。 */
  runtime: (id: string) => AgentRuntime | null;
  /** 从密钥库取真密钥，没有返回 null。 */
  secret: (name: string) => string | null;
  /** 上游回了 401、403（m4-spec 9.2 第 7 条）。 */
  onUpstreamAuthError?: (runtimeId: string, status: number) => void;
  /** 读到一个 Agent 的请求的用量（另见 onUsageEvent：所有 owner，带上按单价算的钱）。 */
  onUsage?: (binding: ProxyBinding, usage: ModelUsage) => void;
  logger?: ProxyLogger;
  /** 只给测试：监听用的端口（返回 0 表示随机），验证避开禁用端口用。 */
  pickPort?: () => number;
}

/** 能不能原样放进请求头（和 node 发请求时的检查一样：制表符、可见 ASCII、0x80–0xFF）。 */
function headerValueOk(v: string): boolean {
  return !/[^\t\x20-\x7e\x80-\xff]/.test(v);
}

class ProxyError extends Error {
  readonly status: number;
  readonly type: string;
  readonly headers: Record<string, string>;
  constructor(status: number, type: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.type = type;
    this.headers = headers;
  }
}

function sendError(res: ServerResponse, status: number, type: string, message: string, extra: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  // Anthropic 的错误格式：客户端（SDK、CLI）能按它显示原因。
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { ...extra, "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** 原始路径里不许有编码过的点、斜杠、反斜杠和 NUL，不许有 `.`、`..` 段和空段：拼到上游路径上之前先挡掉穿越。 */
function unsafePath(rawPath: string): boolean {
  if (/%(2e|2f|5c|00)/i.test(rawPath) || rawPath.includes("\\")) return true;
  const segs = rawPath.split("/").slice(1);
  return segs.some((s, i) => s === "." || s === ".." || (s === "" && i < segs.length - 1));
}

function normalizeExtra(p: string): string | null {
  const t = p.trim().replace(/\/+$/, "");
  if (!t.startsWith("/") || t === "" || unsafePath(t)) return null;
  return t;
}

const GEMINI_MODEL_PATH = /^\/v1beta\/models\/([\w.-]+):(generateContent|streamGenerateContent|countTokens)$/;

/** 这条接口放不放行（m4-spec 9.2 第 4 条）。 */
export function endpointAllowed(
  method: string,
  path: string,
  extraPaths: readonly string[] = [],
  runtimeKind?: AgentRuntime["kind"],
): boolean {
  if (runtimeKind === "antigravity") {
    return (method === "GET" && path === "/v1beta/models") || (method === "POST" && GEMINI_MODEL_PATH.test(path));
  }
  if (MODEL_API_ENDPOINTS.some((e) => e.method === method && e.path === path)) return true;
  if (!EXTRA_METHODS.has(method)) return false;
  return extraPaths.some((x) => {
    const base = normalizeExtra(x);
    return base !== null && (path === base || path.startsWith(`${base}/`));
  });
}

function bearerOf(header: string | undefined): string | null | undefined {
  if (header === undefined) return undefined;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1]! : null;
}

export class ModelApiProxy {
  readonly #deps: ModelApiProxyDeps;
  #server: Server | null = null;
  #port = 0;
  /** 还在进行的请求，按令牌的哈希：令牌作废时一起断开。 */
  readonly #inflight = new Map<string, Set<() => void>>();
  readonly #usage = new Map<string, AgentModelUsage>();
  /** 按 owner（ownerKey）的累计用量和花费。 */
  readonly #owners = new Map<string, OwnerUsage>();
  /** Dot 会话已经记进 Dot 轮次的花费（markDotSessionRecorded 时的累计值）。 */
  readonly #recorded = new Map<string, number>();
  readonly #usageListeners = new Set<(e: ProxyUsageEvent) => void>();
  readonly #gates = new Set<(b: ProxyOwnerBinding) => ProxyRejection | null>();
  /** 已经警告过的上下文编辑（owner 加编辑种类），每种只记一次。 */
  readonly #warnedEdits = new Set<string>();
  #offRevoke: (() => void) | null = null;

  constructor(deps: ModelApiProxyDeps) {
    this.#deps = deps;
  }

  get port(): number {
    return this.#port;
  }

  /** 外部智能体的接口地址（ANTHROPIC_BASE_URL、DEEPSEEK_BASE_URL）。 */
  baseUrl(runtimeId: string): string {
    if (!this.#server) throw new Error("模型接口代理还没起来");
    return `http://127.0.0.1:${this.#port}/p/${runtimeId}`;
  }

  /** 代理读到的这个 Agent 的用量（只在内存里，平台重启后从零算）。 */
  usageOf(agentId: string): AgentModelUsage | null {
    const u = this.#usage.get(agentId);
    return u ? { ...u } : null;
  }

  /** 一个 owner 的累计用量和花费（m5-spec 6.2）。外部大脑的 Dot 用 dotSessionUsage；Agent 的按轮次记账在 proxy/spend.ts。 */
  ownerUsage(owner: ProxyOwner): OwnerUsage | null {
    const u = this.#owners.get(ownerKey(owner));
    return u ? { ...u } : null;
  }

  /**
   * 外部大脑的 Dot 会话经代理的累计用量和花费（m5-spec 2.15、6.2）：外部大脑的运行时按"这一轮结束时减这一轮开始时"
   * 算出这一轮的 costUsd，提交 dot.turn.record 时带 costSource: "proxy_estimate"。
   */
  dotSessionUsage(dotId: string, dotSessionId: string): OwnerUsage | null {
    return this.ownerUsage({ owner: "dot", dotId, dotSessionId });
  }

  /** Dot 会话现在的累计花费已经记进 Dot 轮次了（proxy/spend.ts 在 dot.turn.updated 之后调）：挡板只把这之后的算作还没记下的。 */
  markDotSessionRecorded(dotId: string, dotSessionId: string): void {
    const key = ownerKey({ owner: "dot", dotId, dotSessionId });
    this.#recorded.set(key, this.#owners.get(key)?.costUsd ?? 0);
  }

  /** Dot 会话经代理花了、还没记进 Dot 轮次的钱（挡板查上限时加上，m5-spec 6.3 的 extraUsd）。 */
  unrecordedDotCost(dotId: string, dotSessionId: string): number {
    const key = ownerKey({ owner: "dot", dotId, dotSessionId });
    return Math.max(0, (this.#owners.get(key)?.costUsd ?? 0) - (this.#recorded.get(key) ?? 0));
  }

  /** Dot 会话结束：忘掉它的累计（令牌已经作废）。 */
  forgetDotSession(dotId: string, dotSessionId: string): void {
    const key = ownerKey({ owner: "dot", dotId, dotSessionId });
    this.#owners.delete(key);
    this.#recorded.delete(key);
  }

  /** 每读到一个请求的用量通知一次（带上按单价算的钱）。返回取消监听的函数。 */
  onUsageEvent(listener: (e: ProxyUsageEvent) => void): () => void {
    this.#usageListeners.add(listener);
    return () => this.#usageListeners.delete(listener);
  }

  /**
   * 挡板（m5-spec 6.5）：转发 POST /v1/messages 前调用，返回拒绝的错误就不转发。proxy/spend.ts 挂花费上限的挡板
   * （只挡 Dot 的令牌，Agent 不会收到这个错误）。挡板出错当没挡（记警告）。返回取消的函数。
   */
  addGate(gate: (b: ProxyOwnerBinding) => ProxyRejection | null): () => void {
    this.#gates.add(gate);
    return () => this.#gates.delete(gate);
  }

  async start(): Promise<{ port: number }> {
    if (this.#server) return { port: this.#port };
    // 单价目录先加载好：记用量时同步按单价算钱。加载不了的当单价都未知。
    await loadCatalog();

    for (let attempt = 0; attempt < 32; attempt++) {
      const server = createServer((req, res) => {
        this.#handle(req, res).catch((e: unknown) => {
          this.#deps.logger?.warn("模型接口代理处理请求失败", { error: e instanceof Error ? e.name : "unknown" });
          sendError(res, 500, "api_error", "OpenDots 模型接口代理内部错误");
        });
      });
      const wanted = this.#deps.pickPort?.() ?? 0;
      const listened = await new Promise<boolean>((resolve, reject) => {
        const onError = (e: NodeJS.ErrnoException) => {
          // 指定的端口被占了、没权限：换一个（随机端口不会碰到）
          if (wanted !== 0 && (e.code === "EADDRINUSE" || e.code === "EACCES")) resolve(false);
          else reject(e);
        };
        server.once("error", onError);
        server.listen(wanted, "127.0.0.1", () => {
          server.off("error", onError);
          resolve(true);
        });
      });
      if (!listened) continue;
      const port = (server.address() as AddressInfo).port;
      if (isFetchBadPort(port)) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        continue;
      }
      this.#server = server;
      this.#port = port;
      this.#offRevoke = this.#deps.tokens.onRevoke((hash) => this.#abortInflight(hash));
      return { port };
    }
    throw new Error("模型接口代理找不到可用的端口");
  }

  async stop(): Promise<void> {
    this.#offRevoke?.();
    this.#offRevoke = null;
    for (const hash of Array.from(this.#inflight.keys())) this.#abortInflight(hash);
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  #abortInflight(hash: string): void {
    const set = this.#inflight.get(hash);
    if (!set) return;
    this.#inflight.delete(hash);
    for (const kill of set) {
      try {
        kill();
      } catch {
        // 一个断不掉不影响别的，也不影响作废令牌、停止代理
      }
    }
  }

  #hostAllowed(host: string | undefined): boolean {
    const h = (host ?? "").toLowerCase();
    return h === `127.0.0.1:${this.#port}` || h === `localhost:${this.#port}`;
  }

  /** 核对令牌：x-api-key、x-goog-api-key、Authorization: Bearer 里带了的都要是同一个有效令牌。 */
  #authenticate(req: IncomingMessage): ProxyOwnerBinding & { hash: string; viaApiKey: boolean; viaGoogApiKey: boolean; viaBearer: boolean } {
    const apiKeyHeader = req.headers["x-api-key"];
    const apiKey = Array.isArray(apiKeyHeader) ? null : apiKeyHeader;
    const googHeader = req.headers["x-goog-api-key"];
    const googKey = Array.isArray(googHeader) ? null : googHeader;
    const bearer = bearerOf(req.headers.authorization);
    const presented: string[] = [];
    if (apiKey !== undefined) {
      if (!apiKey) throw new ProxyError(401, "authentication_error", "代理令牌无效或已过期");
      presented.push(apiKey.trim());
    }
    if (googKey !== undefined) {
      if (!googKey) throw new ProxyError(401, "authentication_error", "代理令牌无效或已过期");
      presented.push(googKey.trim());
    }
    if (bearer !== undefined) {
      if (bearer === null) throw new ProxyError(401, "authentication_error", "代理令牌无效或已过期");
      presented.push(bearer);
    }
    if (presented.length === 0) throw new ProxyError(401, "authentication_error", "缺少代理令牌");
    let binding: (ProxyOwnerBinding & { hash: string }) | null = null;
    for (const t of presented) {
      const b = this.#deps.tokens.lookup(t);
      if (!b || (binding && b.hash !== binding.hash)) throw new ProxyError(401, "authentication_error", "代理令牌无效或已过期");
      binding = b;
    }
    return { ...binding!, viaApiKey: apiKey !== undefined, viaGoogApiKey: googKey !== undefined, viaBearer: bearer !== undefined };
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // 防 DNS 重绑定和网页里的跨站请求：只认本机的 Host，带 Origin 的一律拒绝。
      if (!this.#hostAllowed(req.headers.host) || req.headers.origin !== undefined) throw new ProxyError(403, "permission_error", "Forbidden");
      const url = req.url ?? "/";
      const q = url.indexOf("?");
      const rawPath = q >= 0 ? url.slice(0, q) : url;
      const rawQuery = q >= 0 ? url.slice(q + 1) : null;
      const m = /^\/p\/([^/]+)(\/.*)$/.exec(rawPath);
      if (!m || unsafePath(rawPath)) throw new ProxyError(404, "not_found_error", "没有这个接口");
      let runtimeId: string;
      try {
        runtimeId = decodeURIComponent(m[1]!);
      } catch {
        throw new ProxyError(404, "not_found_error", "没有这个接口");
      }
      const rest = m[2]!;
      const binding = this.#authenticate(req);
      // 令牌只能用在它绑定的条目的路径上（m4-spec 9.2 第 3 条）。
      if (binding.runtimeId !== runtimeId) throw new ProxyError(401, "authentication_error", "这个令牌不能用在这个条目上");
      const rt = this.#deps.runtime(runtimeId);
      const api = rt?.modelApi ?? null;
      if (!rt || !api || !api.useProxy) throw new ProxyError(403, "permission_error", "这个条目没有经代理的模型接口");
      if (binding.viaGoogApiKey && rt.kind !== "antigravity") throw new ProxyError(401, "authentication_error", "条目不接受此认证头");
      if (rt.kind === "antigravity") {
        const params = new URLSearchParams(rawQuery ?? "");
        if ([...params.keys()].some(name => name.toLowerCase() === "key")) {
          throw new ProxyError(400, "invalid_request_error", "请用请求头传递代理令牌");
        }
      }
      const method = (req.method ?? "GET").toUpperCase();
      if (!endpointAllowed(method, rest, api.extraPaths ?? [], rt.kind)) throw new ProxyError(404, "not_found_error", "代理只放行模型接口");
      // 挡板（花费上限，m5-spec 6.5）：只挡模型请求，列模型、数 token 不花钱，不挡。
      const isModelGeneration =
        method === "POST" && (rest === "/v1/messages" || /:(?:generateContent|streamGenerateContent)$/.test(rest));
      if (isModelGeneration) {
        const rejection = this.#checkGates(binding);
        if (rejection) throw new ProxyError(rejection.status, rejection.type, rejection.message, rejection.headers ?? {});
      }
      const key = api.secretName ? this.#deps.secret(api.secretName) : null;
      if (!key) throw new ProxyError(401, "authentication_error", `密钥库里没有条目 ${rt.name} 的模型接口密钥`);
      // 密钥里有换行、零宽字符这类放不进请求头的字符时，发请求会同步抛错：先挡住，回明确的错误
      if (!headerValueOk(key)) throw new ProxyError(500, "api_error", `条目 ${rt.name} 的模型接口密钥里有不能放进请求头的字符（比如换行），请重新设置这个密钥`);
      let upstream: URL;
      try {
        upstream = new URL(api.upstreamUrl);
      } catch {
        throw new ProxyError(502, "api_error", `条目 ${rt.name} 的上游地址不对`);
      }
      if (upstream.protocol !== "http:" && upstream.protocol !== "https:") throw new ProxyError(502, "api_error", `条目 ${rt.name} 的上游地址不对`);
      const gemini = rt.kind === "antigravity";
      const model = gemini && isModelGeneration ? GEMINI_MODEL_PATH.exec(rest)?.[1] : undefined;
      this.#forward(req, res, { binding, key, upstream, gemini, model, path: `${upstream.pathname.replace(/\/+$/, "")}${rest}${rawQuery !== null ? `?${rawQuery}` : ""}`, method });
    } catch (e) {
      req.resume();
      if (e instanceof ProxyError) return sendError(res, e.status, e.type, e.message, e.headers);
      throw e;
    }
  }

  #forward(
    req: IncomingMessage,
    res: ServerResponse,
    x: { binding: ProxyOwnerBinding & { hash: string; viaApiKey: boolean; viaGoogApiKey: boolean; viaBearer: boolean }; key: string; upstream: URL; gemini: boolean; model: string | undefined; path: string; method: string },
  ): void {
    const { binding, upstream } = x;
    const headers: OutgoingHttpHeaders = {};
    const raw = req.rawHeaders;
    const seen = new Map<string, string>();
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = raw[i]!;
      const lower = name.toLowerCase();
      if (DROP_REQUEST.has(lower) || lower.startsWith("proxy-") || lower.startsWith("x-forwarded-")) continue;
      const first = seen.get(lower);
      if (first === undefined) {
        seen.set(lower, name);
        headers[name] = raw[i + 1]!;
      } else {
        headers[first] = `${String(headers[first])}, ${raw[i + 1]!}`;
      }
    }
    if (x.gemini) headers["x-goog-api-key"] = x.key;
    else {
      if (binding.viaApiKey) headers["x-api-key"] = x.key;
      if (binding.viaBearer) headers.authorization = "Bearer " + x.key;
    }

    const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
    let upReq: ClientRequest;
    try {
      upReq = send({
        protocol: upstream.protocol,
        hostname: upstream.hostname.replace(/^\[|\]$/g, ""),
        ...(upstream.port ? { port: Number(upstream.port) } : {}),
        method: x.method,
        path: x.path,
        headers,
      });
    } catch (e) {
      // 请求头、路径里有不合法的字符等：同步抛错，还没发出去。不登记在途请求，只记错误码
      req.resume();
      this.#deps.logger?.warn("模型接口代理发不出上游请求", { runtimeId: binding.runtimeId, ...ownerLabel(binding), error: (e as NodeJS.ErrnoException).code ?? "unknown" });
      return sendError(res, 502, "api_error", `OpenDots 模型接口代理发不出上游请求：${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
    }
    let finished = false;
    // 用量每个请求结一次账（审查 C-PROXY-1）：正常结束、上游出错或中途断、客户端先断、令牌作废或代理停止时断掉在途请求，
    // 都把已经读到的记下（读到了 message_start 就有用量）；记过的不再记。状态码 300 及以上的不读（reader 为 null）。
    let reader: UsageReader | null = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      const usage = reader?.end() ?? null;
      if (usage) this.#record(binding, { ...usage, model: usage.model ?? x.model ?? null });
    };
    const set = this.#inflight.get(binding.hash) ?? new Set<() => void>();
    this.#inflight.set(binding.hash, set);
    const kill = () => {
      upReq.destroy();
      res.destroy();
      settle();
    };
    const done = () => {
      finished = true;
      set.delete(kill);
      if (set.size === 0 && this.#inflight.get(binding.hash) === set) this.#inflight.delete(binding.hash);
    };
    set.add(kill);
    upReq.on("response", (upRes) => {
      const status = upRes.statusCode ?? 502;
      if (status === 401 || status === 403) this.#deps.onUpstreamAuthError?.(binding.runtimeId, status);
      const out: Record<string, string | string[]> = {};
      const rh = upRes.rawHeaders;
      for (let i = 0; i + 1 < rh.length; i += 2) {
        const name = rh[i]!;
        const lower = name.toLowerCase();
        if (DROP_RESPONSE.has(lower) || lower.startsWith("proxy-")) continue;
        const prev = out[name];
        out[name] = prev === undefined ? rh[i + 1]! : [...(Array.isArray(prev) ? prev : [prev]), rh[i + 1]!];
      }
      const encoded = upRes.headers["content-encoding"] && upRes.headers["content-encoding"] !== "identity";
      const r = status < 300 && !encoded && (!x.gemini || x.model) ? new UsageReader(upRes.headers["content-type"]) : null;
      reader = r;
      res.writeHead(status, out);
      res.flushHeaders();
      if (r) upRes.on("data", (c: Buffer) => r.feed(c));
      upRes.on("end", () => {
        done();
        settle();
      });
      upRes.on("error", () => {
        done();
        settle();
        res.destroy();
      });
      // 上游中途断开（socket 被关、没收完）：Node 发 aborted 或者只发 close，不发 end。
      upRes.on("aborted", () => {
        done();
        settle();
      });
      upRes.on("close", () => {
        if (!finished) done();
        settle();
        if (!upRes.complete) res.destroy();
      });
      upRes.pipe(res);
    });
    upReq.on("error", (e: NodeJS.ErrnoException) => {
      done();
      settle();
      // 只记错误码，不记请求头和地址里的东西
      this.#deps.logger?.warn("模型接口代理连不上上游", { runtimeId: binding.runtimeId, ...ownerLabel(binding), error: e.code ?? e.name });
      sendError(res, 502, "api_error", `OpenDots 模型接口代理连不上上游：${e.code ?? e.name}`);
    });
    // 客户端先断开：上游请求也断开，不在没人收的情况下接着跑。
    res.on("close", () => {
      if (!finished) {
        done();
        upReq.destroy();
        settle();
      }
    });
    // 旁听 /v1/messages 的请求体（不改写）：看到 clear_thinking 以外的上下文编辑记一条警告（V25）。
    if (x.method === "POST" && (x.path.split("?")[0] ?? "").endsWith("/v1/messages")) {
      const sniffer = new RequestBodySniffer();
      req.on("data", (c: Buffer) => sniffer.feed(c));
      req.on("end", () => this.#checkContextEdits(binding, sniffer.end()));
    }
    req.pipe(upReq);
  }

  #checkGates(binding: ProxyOwnerBinding): ProxyRejection | null {
    for (const gate of this.#gates) {
      try {
        const r = gate(binding);
        if (r) return r;
      } catch (e) {
        this.#deps.logger?.warn("模型接口代理的挡板出错，当没挡", { ...ownerLabel(binding), error: e instanceof Error ? e.message : "unknown" });
      }
    }
    return null;
  }

  #checkContextEdits(binding: ProxyOwnerBinding, body: Buffer | null): void {
    if (!body) return;
    for (const type of contextEditsOf(body)) {
      if (type.startsWith("clear_thinking")) continue;
      const key = `${ownerKey(binding)}:${type}`;
      if (this.#warnedEdits.has(key)) continue;
      this.#warnedEdits.add(key);
      this.#deps.logger?.warn("模型请求里带了 clear_thinking 以外的上下文编辑：旧的工具结果可能被清掉，缓存也会失效（m5-spec V25）", {
        runtimeId: binding.runtimeId,
        ...ownerLabel(binding),
        edit: type.slice(0, 80),
      });
    }
  }

  #record(binding: ProxyOwnerBinding, usage: ModelUsage): void {
    if (binding.owner === "agent") {
      const cur = this.#usage.get(binding.agentId) ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
      this.#usage.set(binding.agentId, {
        requests: cur.requests + 1,
        inputTokens: cur.inputTokens + usage.inputTokens,
        outputTokens: cur.outputTokens + usage.outputTokens,
        cacheCreationInputTokens: cur.cacheCreationInputTokens + usage.cacheCreationInputTokens,
        cacheReadInputTokens: cur.cacheReadInputTokens + usage.cacheReadInputTokens,
      });
    }
    // 按单价算钱：条目里填的优先，否则目录（pricing.ts）。查不到单价的花费为 null，不计入（m5-spec 6.8）。
    let rt: AgentRuntime | null = null;
    try {
      rt = this.#deps.runtime(binding.runtimeId);
    } catch {
      rt = null;
    }
    const tokens = tokensOf(usage);
    const choice = choosePrice(rt, usage.model);
    const costUsd = choice ? costOf(tokens, choice.price) : null;
    const key = ownerKey(binding);
    const o = this.#owners.get(key) ?? emptyOwnerUsage();
    this.#owners.set(key, {
      requests: o.requests + 1,
      inputTokens: o.inputTokens + tokens.inputTokens,
      outputTokens: o.outputTokens + tokens.outputTokens,
      cacheReadTokens: o.cacheReadTokens + tokens.cacheReadTokens,
      cacheWriteTokens: o.cacheWriteTokens + tokens.cacheWriteTokens,
      cacheWrite1hTokens: o.cacheWrite1hTokens + tokens.cacheWrite1hTokens,
      model: usage.model ?? o.model,
      costUsd: costUsd === null ? o.costUsd : (o.costUsd ?? 0) + costUsd,
      unpricedRequests: o.unpricedRequests + (costUsd === null ? 1 : 0),
      priceRef: choice?.ref ?? o.priceRef,
    });
    if (binding.owner === "agent") {
      try {
        this.#deps.onUsage?.({ owner: "agent", agentId: binding.agentId, generation: binding.generation, runtimeId: binding.runtimeId }, usage);
      } catch {
        // 记用量出错不影响转发
      }
    }
    const event: ProxyUsageEvent = { binding, usage, tokens, costUsd, priceRef: choice?.ref ?? null };
    for (const l of this.#usageListeners) {
      try {
        l(event);
      } catch (e) {
        this.#deps.logger?.warn("模型接口代理的用量监听出错", { ...ownerLabel(binding), error: e instanceof Error ? e.message : "unknown" });
      }
    }
  }
}
