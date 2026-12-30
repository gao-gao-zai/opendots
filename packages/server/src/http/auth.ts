// SPDX-License-Identifier: GPL-3.0-or-later
// 网页配对和会话 Cookie（7.4，D-72、D-77、D-128）。
// 配对码只在内存里，5 分钟有效、用一次就作废；会话 Cookie 30 天有效，库里只存它的 sha256。
// 里程碑 6（m6-spec 5.6）：控制模式下的核对式配对的路由（registerTrayPairRoutes）：配对页、POST /pair/requests、GET /pair/requests/:id。
import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";
import {
  API_TOKEN_SCOPE_RANK,
  COMMAND_ROUTES,
  PROBE_ROUTES,
  READ_ROUTES,
  type ApiTokenScope,
  type Gate,
  type PairRequestCreated,
  type PairRequestView,
} from "@opendots/contracts";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { TrayLink } from "../control/link.ts";
import { PAIR_PAGE_CSS, PAIR_PAGE_JS } from "../control/pair-page.ts";
import { PAIR_APPROVED_GRACE_MS, PAIR_REQUEST_TTL_MS } from "../control/pairing.ts";
import type { Clock, WebSessionStore } from "../types.ts";
import type { ApiTokenService, ClientAuth } from "./api-tokens.ts";
import { apiErrorResponse } from "./errors.ts";
import { gateErrorResponse } from "./gate.ts";
import { RUNTIME_ACTION_ROUTES, RUNTIME_COMMAND_ROUTES, RUNTIME_READ_ROUTES } from "./runtimes.ts";
import { realScheduler, setStreamPolicy, type Scheduler } from "./sse.ts";

export const SESSION_COOKIE = "od_session";
export const PAIRING_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
/** lastSeenAt 最多每分钟写一次，免得每个请求都写库。 */
export const SESSION_TOUCH_INTERVAL_MS = 60_000;

export interface PairingManagerOptions {
  port: number;
  clock: Clock;
  ttlMs?: number;
  /** 随机字节来源（测试可注入）。 */
  randomBytes?: (n: number) => Uint8Array;
}

function sha256(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest();
}

/** Cookie 令牌 → 库里存的哈希（hex）。 */
export function sessionHashOf(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * 一次性配对码。同一时间只有一个有效：再次 issue() 时旧的作废。
 * 配对链接只返回给调用方（终端、托盘）显示，这里不写任何日志。
 */
export class PairingManager {
  private readonly port: number;
  private readonly clock: Clock;
  private readonly ttlMs: number;
  private readonly random: (n: number) => Uint8Array;
  private current: { hash: Buffer; expiresAtMs: number } | null = null;

  constructor(opts: PairingManagerOptions) {
    this.port = opts.port;
    this.clock = opts.clock;
    this.ttlMs = opts.ttlMs ?? PAIRING_TTL_MS;
    this.random = opts.randomBytes ?? ((n) => nodeRandomBytes(n));
  }

  /** 生成新的配对链接 http://127.0.0.1:<port>/pair?code=…（旧链接作废）。 */
  issue(): string {
    const code = Buffer.from(this.random(24)).toString("base64url");
    this.current = { hash: sha256(code), expiresAtMs: this.clock.nowMs() + this.ttlMs };
    return `http://127.0.0.1:${this.port}/pair?code=${code}`;
  }

  /** 核对配对码：有效就用掉并返回 true。 */
  consume(code: string): boolean {
    const cur = this.current;
    if (!cur || code.length === 0) return false;
    if (this.clock.nowMs() >= cur.expiresAtMs) {
      this.current = null;
      return false;
    }
    if (!timingSafeEqual(sha256(code), cur.hash)) return false;
    this.current = null;
    return true;
  }

  /** 有没有还能用的配对码。 */
  hasActiveCode(): boolean {
    return this.current !== null && this.clock.nowMs() < this.current.expiresAtMs;
  }
}

export interface IssuedSession {
  token: string;
  cookie: string;
}

/** 配对成功：生成会话令牌，只把哈希写进库，返回 Set-Cookie 的值。 */
export function createWebSession(
  sessions: WebSessionStore,
  clock: Clock,
  random: (n: number) => Uint8Array = (n) => nodeRandomBytes(n),
): IssuedSession {
  const token = Buffer.from(random(32)).toString("base64url");
  const nowMs = clock.nowMs();
  const now = clock.now();
  sessions.put({
    sessionHash: sessionHashOf(token),
    createdAt: now,
    expiresAt: new Date(nowMs + SESSION_TTL_MS).toISOString(),
    lastSeenAt: now,
  });
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return { token, cookie: `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}` };
}

/** 从 Cookie 头里取一个 Cookie 的值（第一个同名的；空值当没有）。 */
export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const v = part.slice(eq + 1).trim();
    return v.length > 0 ? v : null;
  }
  return null;
}

/** 从 Cookie 头里取会话令牌。 */
export function readSessionToken(cookieHeader: string | undefined): string | null {
  return readCookie(cookieHeader, SESSION_COOKIE);
}

/** 校验会话：存在且没过期就返回 true，并按需更新 lastSeenAt；过期的顺手删掉。 */
export function verifyWebSession(sessions: WebSessionStore, clock: Clock, token: string | null): boolean {
  if (!token) return false;
  const hash = sessionHashOf(token);
  const s = sessions.get(hash);
  if (!s) return false;
  const nowMs = clock.nowMs();
  if (Date.parse(s.expiresAt) <= nowMs) {
    sessions.delete(hash);
    return false;
  }
  const seen = Date.parse(s.lastSeenAt);
  if (!(nowMs - seen < SESSION_TOUCH_INTERVAL_MS)) sessions.touch(hash, clock.now());
  return true;
}

/** 网页会话的事件流的巡检间隔：会话被删（吊销）、过期以后 1 秒内断开它开着的流。 */
export const WEB_STREAM_SWEEP_MS = 1_000;

/**
 * 网页会话开着的事件流，按会话哈希登记（m5-spec 5.11 的网页会话这一半；整体审查 sec-pairing-1）。
 * 吊销（DELETE /api/v1/web-sessions/:id）以后马上断开这个会话的所有流；会话过期、被别的路径删掉的，由巡检在 1 秒内断开。
 * 不断开的话流会一直开到重启：网页其实已经没了会话，托盘那边的 StreamCounter 却一直当作"网页在看"，压着事件气泡。
 * 断开走事件流自己的收尾（sse.ts 的 StreamPolicy.close），StreamCounter 的计数随之减掉。
 * 巡检的定时器只在有流登记着时跑（每秒每条流查一次库），最后一条流关掉就停。只在内存里。
 */
export class WebSessionStreams {
  private readonly conns = new Map<string, Set<AbortController>>();
  private readonly o: { sessions: Pick<WebSessionStore, "get">; clock: Clock };
  private readonly scheduler: Scheduler;
  private readonly sweepMs: number;
  private timer: unknown = null;

  constructor(o: { sessions: Pick<WebSessionStore, "get">; clock: Clock; scheduler?: Scheduler | undefined; sweepMs?: number }) {
    this.o = o;
    this.scheduler = o.scheduler ?? realScheduler;
    this.sweepMs = o.sweepMs ?? WEB_STREAM_SWEEP_MS;
  }

  /** 登记一条流；signal 在会话被吊销、过期时触发，release 在流关掉时调（多调几次只算一次）。 */
  connect(sessionHash: string): { signal: AbortSignal; release(): void } {
    const ac = new AbortController();
    let set = this.conns.get(sessionHash);
    if (!set) this.conns.set(sessionHash, (set = new Set()));
    set.add(ac);
    this.timer ??= this.scheduler.setInterval(() => this.sweep(), this.sweepMs);
    return {
      signal: ac.signal,
      release: () => {
        const cur = this.conns.get(sessionHash);
        if (!cur?.delete(ac)) return;
        if (cur.size === 0) this.conns.delete(sessionHash);
        this.stopIfIdle();
      },
    };
  }

  /** 断开这个会话的所有流（吊销时马上调）。 */
  revoke(sessionHash: string, reason = "网页会话已被吊销"): void {
    const set = this.conns.get(sessionHash);
    if (!set) return;
    this.conns.delete(sessionHash);
    for (const ac of set) ac.abort(new Error(reason));
    this.stopIfIdle();
  }

  /** 巡检一次：库里没有了（被删）、过期了的会话，断开它的流。读库出错的这次跳过。 */
  sweep(): void {
    const now = this.o.clock.nowMs();
    // 一边遍历一边删（revoke）：Map 允许，删掉的不会再遍历到
    for (const hash of this.conns.keys()) {
      let s: ReturnType<WebSessionStore["get"]>;
      try {
        s = this.o.sessions.get(hash);
      } catch {
        continue;
      }
      if (!s) this.revoke(hash, "网页会话已被吊销");
      else if (Date.parse(s.expiresAt) <= now) this.revoke(hash, "网页会话已过期");
    }
  }

  /** 开着的流的条数（给了哈希只数这个会话的；测试用）。 */
  count(sessionHash?: string): number {
    if (sessionHash !== undefined) return this.conns.get(sessionHash)?.size ?? 0;
    let n = 0;
    for (const set of this.conns.values()) n += set.size;
    return n;
  }

  private stopIfIdle(): void {
    if (this.conns.size > 0 || this.timer === null) return;
    this.scheduler.clearInterval(this.timer);
    this.timer = null;
  }
}

/** 允许的 Host 和 Origin（D-77）。 */
export function allowedHosts(port: number): Set<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}

export function allowedOrigins(port: number): Set<string> {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

const STATE_CHANGING = new Set(["POST", "PATCH", "PUT", "DELETE"]);

/** 和 commands.ts 的 API_PREFIX 一样（这里不引用 commands.ts：它引用这个文件）。 */
const PREFIX = "/api/v1";
/** 领取令牌：不要 Cookie、不要令牌（m5-spec 5.3 第 3 点）。 */
export const CLAIM_PATH = `${PREFIX}/api-tokens/claim`;
export const EVENTS_PATH = `${PREFIX}/events`;
/** 外部程序的 MCP 端点（m5-spec 5.8），不在 /api 下，认证由 mcp-endpoint.ts 自己做（只认 Bearer）。 */
export const MCP_PATH = "/mcp";
/** 查询串里出现就一律 400 的参数（m5-spec 5.4 第 2 点）：长期令牌不能进地址和日志。 */
export const TOKEN_QUERY_KEYS: readonly string[] = ["token", "access_token"];

/** `Authorization: Bearer <x>` 里的 x；没有 Bearer 返回 null（别的认证方式当没带）。 */
export function bearerOf(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^\s*bearer\s+(.*)$/i.exec(header);
  return m ? m[1]!.trim() : null;
}

function hasTokenInQuery(url: string): boolean {
  const q = url.indexOf("?");
  if (q < 0) return false;
  const params = new URLSearchParams(url.slice(q + 1));
  return TOKEN_QUERY_KEYS.some((k) => params.has(k));
}

/** 带令牌或临时凭证、或者是领取接口的请求（m5-spec 5.3～5.5、5.8）：不要 Origin，带了一律 403。 */
function isTokenRequest(c: Context): boolean {
  if (bearerOf(c.req.header("authorization")) !== null) return true;
  const path = c.req.path;
  if (path === MCP_PATH) return true;
  if (path === CLAIM_PATH && c.req.method === "POST") return true;
  return path === EVENTS_PATH && c.req.query("ticket") !== undefined;
}

/**
 * 每个请求都校验 Host（防 DNS 重绑定），会改变状态的请求再校验 Origin（7.4，D-77）。http/app.ts 挂在最前面。
 * 里程碑 5（m5-spec 5.4）：Host 之后，查询串里有 token=、access_token= 的一律 400；带 `Authorization: Bearer`、
 * 事件流的 `?ticket=`、领取接口和 /mcp 是给外部程序的：带 Origin 的一律 403（浏览器里的网页不能用令牌，不回 CORS 预检），
 * 不要 Origin。别的照旧。
 */
export function hostOriginGuard(port: number): MiddlewareHandler {
  const hosts = allowedHosts(port);
  const origins = allowedOrigins(port);
  return async (c, next) => {
    const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
    if (!hosts.has(host)) return apiErrorResponse("forbidden", "Host 不被允许");
    if (hasTokenInQuery(c.req.url)) return apiErrorResponse("bad_request", "令牌不能放在地址里（查询串里的 token=、access_token=），请用 Authorization 请求头");
    if (isTokenRequest(c)) {
      if (c.req.header("origin") !== undefined) return apiErrorResponse("forbidden", "浏览器里的网页不能用令牌（请求带了 Origin）");
      return next();
    }
    if (STATE_CHANGING.has(c.req.method)) {
      const origin = c.req.header("origin")?.toLowerCase();
      if (!origin || !origins.has(origin)) return apiErrorResponse("forbidden", "Origin 不被允许");
    }
    return next();
  };
}

// ---------- 令牌的路由表（m5-spec 5.2、5.4、11.1） ----------

/**
 * 一条路由给令牌开到哪一档：read、operate、admin 是最低档位；web 只认网页会话（令牌 403"这件事只能在网页上做"）；
 * token 只认令牌（网页会话 403）；public 不要认证（领取）。
 */
export type RouteAccess = ApiTokenScope | "web" | "token" | "public";

interface RouteRule {
  methods: readonly string[];
  re: RegExp;
  access: RouteAccess;
}

function pathRe(path: string): RegExp {
  const body = path
    .split("/")
    .map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return new RegExp(`^${PREFIX}${body}/?$`);
}

const GET = ["GET", "HEAD"] as const;

/**
 * 里程碑 5 各块新加的、不在 contracts 路由表里的路由（m5-spec 11.1）。先于别的规则核对。
 * 读接口都是只读档；不是命令的 POST 按它做的事定档（试算定时任务给管理档：建定时任务本身要管理档）。
 */
const EXTRA_RULES: readonly { methods: readonly string[]; path: string; access: RouteAccess }[] = [
  // Can only deliver a draft to a pre-opened, one-use local window. No read or approval authority.
  { methods: ["POST"], path: "/config-drafts", access: "operate" },
  { methods: ["POST"], path: "/api-tokens/claim", access: "public" },
  { methods: GET, path: "/api-tokens/self", access: "token" },
  { methods: ["POST"], path: "/stream-tickets", access: "token" },
  { methods: GET, path: "/events", access: "read" },
  { methods: GET, path: "/openapi.json", access: "read" },
  { methods: GET, path: "/dots/:id/costs", access: "read" },
  { methods: GET, path: "/costs", access: "read" },
  { methods: GET, path: "/quotas", access: "read" },
  { methods: GET, path: "/schedules", access: "read" },
  { methods: ["POST"], path: "/schedules/preview", access: "admin" },
];

/** 整段只认网页的前缀（m5-spec 11.1 末尾）：令牌管理、网页会话、密钥库、数据目录。 */
const WEB_ONLY_PREFIXES: readonly string[] = ["/api-tokens", "/web-sessions", "/vault", "/data-dir"].map((p) => PREFIX + p);

let rules: RouteRule[] | null = null;
function routeRules(): RouteRule[] {
  if (rules) return rules;
  const out: RouteRule[] = EXTRA_RULES.map((r) => ({ methods: r.methods, re: pathRe(r.path), access: r.access }));
  for (const r of [...COMMAND_ROUTES, ...RUNTIME_COMMAND_ROUTES]) out.push({ methods: [r.method], re: pathRe(r.path), access: r.tokenScope });
  for (const p of [...READ_ROUTES, ...RUNTIME_READ_ROUTES]) out.push({ methods: GET, re: pathRe(p), access: "read" });
  // 会联网、可能花钱的探测（试搜、列远程 MCP 的工具）：管理档（m5-spec 5.2 最后一行）
  for (const r of PROBE_ROUTES) out.push({ methods: [r.method], re: pathRe(r.path), access: "admin" });
  // 外部智能体条目的写接口不是命令的那几个（重新核对）：和条目的命令一样只认网页
  for (const r of RUNTIME_ACTION_ROUTES) out.push({ methods: [r.method], re: pathRe(r.path), access: "web" });
  rules = out;
  return rules;
}

/**
 * 这条路由令牌能不能用、要哪一档（m5-spec 5.4）。按顺序找第一条对得上的；整段只认网页的前缀、表里都没有的路由一律 web
 * （新加的路由忘了登记，令牌也用不了，不会悄悄放开）。
 */
export function routeAccess(method: string, path: string): RouteAccess {
  const m = method.toUpperCase();
  const p = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  for (const r of routeRules()) if (r.methods.includes(m) && r.re.test(p)) return webOnlyPrefix(p) && r.access !== "public" && r.access !== "token" ? "web" : r.access;
  return "web";
}

function webOnlyPrefix(path: string): boolean {
  return WEB_ONLY_PREFIXES.some((pre) => path === pre || path.startsWith(`${pre}/`));
}

/** 令牌档位不够时的 403（m5-spec 5.4）；够了返回 null。 */
export function scopeDenial(scope: ApiTokenScope, access: RouteAccess): Response | null {
  if (access === "public" || access === "token") return null;
  if (access === "web") return apiErrorResponse("web_only", "这件事只能在网页上做");
  if (API_TOKEN_SCOPE_RANK[scope] >= API_TOKEN_SCOPE_RANK[access]) return null;
  return apiErrorResponse("forbidden", scope === "read" ? "这个令牌是只读的" : "这个令牌没有管理权限");
}

/** 401：令牌不存在、没领取、吊销、过期都是这一个，不说是哪种（m5-spec 5.4）。 */
export function invalidTokenResponse(): Response {
  const r = apiErrorResponse("invalid_token", "令牌无效");
  r.headers.set("WWW-Authenticate", 'Bearer error="invalid_token"');
  return r;
}

/** 按 Hono 的 Context 记（同一个请求的中间件和处理函数共用一个；c.req.raw 会被 bodyLimit 换掉，不能拿来当键）。 */
const CLIENTS = new WeakMap<Context, ClientAuth>();

/** 这个请求是哪个令牌发的（Bearer 或事件流的临时凭证）；网页会话返回 null。 */
export function clientOf(c: Context): ClientAuth | null {
  return CLIENTS.get(c) ?? null;
}

/**
 * 令牌连的事件流（m5-spec 5.5）：不推 api_token.* 事件；令牌被吊销、过期（连接表）时关掉。
 * 事件流的处理函数在 app.ts 里，按请求的 signal 取这里登记的规则（sse.ts 的 setStreamPolicy）。
 */
function attachClientStream(c: Context, svc: ApiTokenService, client: ClientAuth): () => void {
  const conn = svc.connect(client.tokenId);
  setStreamPolicy(c.req.raw.signal, { legacyOnly: true, hide: (type) => type.startsWith("api_token."), close: conn.signal, onClose: () => conn.release() });
  return () => conn.release();
}

/**
 * /api/* 的认证（7.4、m5-spec 5.3～5.5）：
 * - POST /api/v1/api-tokens/claim 不要认证（凭配对码，api-tokens.ts 自己核对和限流）；
 * - 带 `Authorization: Bearer`：按令牌认证，不看 Cookie；无效一律 401；按路由表核对档位；记最后使用时间；
 * - GET /api/v1/events 带 `?ticket=ods_…`：用掉临时凭证，按它绑定的令牌认证；
 * - 别的照旧走会话 Cookie。令牌专用的路由（/api-tokens/self、/stream-tickets）网页会话 403。
 */
export function apiAuth(deps: {
  sessions: WebSessionStore;
  clock: Clock;
  apiTokens?: ApiTokenService | undefined;
  /** 网页会话开着的事件流（吊销、过期时断开）；不给就不登记。 */
  webStreams?: WebSessionStreams | undefined;
}): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    const access = routeAccess(c.req.method, path);
    if (path === CLAIM_PATH && c.req.method === "POST") return next();
    const svc = deps.apiTokens;
    const bearer = bearerOf(c.req.header("authorization"));
    const ticket = path === EVENTS_PATH ? c.req.query("ticket") : undefined;
    if (bearer !== null || ticket !== undefined) {
      const client = !svc ? null : bearer !== null ? svc.authenticate(bearer) : svc.consumeTicket(ticket!);
      if (!client) return invalidTokenResponse();
      const denied = scopeDenial(client.scope, access);
      if (denied) return denied;
      CLIENTS.set(c, client);
      svc!.touch(client.tokenId);
      if (path !== EVENTS_PATH || c.req.method !== "GET") return next();
      const release = attachClientStream(c, svc!, client);
      try {
        await next();
      } finally {
        // 没开成事件流（参数不对、平台不可用）：连接表里的登记马上释放；开成了由流关掉时释放
        if (!(c.res.headers.get("content-type") ?? "").startsWith("text/event-stream")) release();
      }
      return;
    }
    const token = readSessionToken(c.req.header("cookie"));
    if (!verifyWebSession(deps.sessions, deps.clock, token)) return apiErrorResponse("unauthorized", "没有配对或会话已过期");
    if (access === "token") return apiErrorResponse("forbidden", "这个接口给外部程序用，要带令牌");
    if (path !== EVENTS_PATH || c.req.method !== "GET" || !deps.webStreams) return next();
    // 网页会话的事件流：按会话哈希登记，吊销、过期时断开（sse.ts 按请求的 signal 取这里的规则）
    const conn = deps.webStreams.connect(sessionHashOf(token!));
    setStreamPolicy(c.req.raw.signal, { close: conn.signal, onClose: () => conn.release() });
    try {
      await next();
    } finally {
      // 没开成事件流（参数不对之类）：马上释放；开成了由流关掉时释放
      if (!(c.res.headers.get("content-type") ?? "").startsWith("text/event-stream")) conn.release();
    }
  };
}

// ---------- 核对式配对（m6-spec 5.6、10.1） ----------

/** 等待凭证的 Cookie：只给发申请的那个配对页（HttpOnly，脚本读不到；SameSite=Strict；只发给 /pair/requests 下）。 */
export const PAIR_WAIT_COOKIE = "od_pair_wait";
export const PAIR_WAIT_PATH = "/pair/requests";
/** 等待凭证的 Cookie 活多久（秒）：申请作废的时间，再加通过以后来取会话的宽限。 */
export const PAIR_WAIT_MAX_AGE_S = Math.ceil((PAIR_REQUEST_TTL_MS + PAIR_APPROVED_GRACE_MS) / 1000);

/** 配对相关的响应都不缓存、不带 Referer。 */
const PAIR_HEADERS: Record<string, string> = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

/** 申请时发的等待凭证。 */
export function pairWaitCookie(token: string): string {
  return `${PAIR_WAIT_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=${PAIR_WAIT_PATH}; Max-Age=${PAIR_WAIT_MAX_AGE_S}`;
}

/** 用掉以后清掉等待凭证。 */
export function clearPairWaitCookie(): string {
  return `${PAIR_WAIT_COOKIE}=; HttpOnly; SameSite=Strict; Path=${PAIR_WAIT_PATH}; Max-Age=0`;
}

function pairJson(body: unknown, status: 200 | 201, cookies: readonly string[] = []): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=UTF-8", ...PAIR_HEADERS });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * 浏览器标明是跨站、同站（本机别的端口、别的子域）发来的：一律拒绝，在登记申请、算失败之前就挡掉（审查 P4）。
 * 配对页自己发的是 same-origin；没有这个头的（老浏览器、非浏览器的客户端）照旧靠 hostOriginGuard 的 Host、Origin 校验。
 */
function crossSiteFetch(c: Context): boolean {
  const v = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  return v === "cross-site" || v === "same-site";
}

function withPairHeaders(res: Response): Response {
  for (const [k, v] of Object.entries(PAIR_HEADERS)) res.headers.set(k, v);
  return res;
}

export interface TrayPairRouteDeps {
  sessions: WebSessionStore;
  clock: Clock;
  gate?: (() => Gate) | undefined;
}

/** 没开配对窗口时的说法（第 5.6 节第 4 点：窗口外的申请直接拒绝，不弹窗）。 */
export const PAIR_NO_WINDOW_MESSAGE = "现在没有开配对窗口：在任务栏右下角的 OpenDots 图标上点右键，选'配对新的浏览器'，再点'重新申请'。";
export const PAIR_DUPLICATE_MESSAGE = "同时来了两个配对申请，都已作废：不是你开的话，可能有程序在冒充。请在托盘里重新点'配对新的浏览器'。";
export const PAIR_RATE_LIMITED_MESSAGE = "配对申请失败的次数太多（可能有程序在冒充），这次的配对窗口已作废：请过一分钟再从托盘重新点'配对新的浏览器'。";
export const PAIR_CROSS_SITE_MESSAGE = "别的网站（含本机别的端口上的页面）不能发配对申请";
export const PAIR_UNKNOWN_MESSAGE = "没有这个配对申请（或者已经用过了）";
export const PAIR_NO_TRAY_MESSAGE = "在终端里运行时，用终端打印的配对链接（输入 p 回车生成）";

/**
 * 控制模式下的核对式配对（第 5.6 节）。GET /pair（不带 code）给配对页，在 http/app.ts 里；这里是页面的脚本、样式和两条接口。
 * 都不在 /api 下、不要会话；Host、Origin 由 hostOriginGuard 照常校验（POST 要同源的 Origin）；浏览器标了 Sec-Fetch-Site 是
 * cross-site、same-site 的两条接口一律 403（不登记、不算失败）。
 * trayOf() 为 null（终端里跑，不带 --control-stdio）时一律 404，配对照旧走 GET /pair?code=（不变量 12）。
 * 响应、错误信息、日志里都不带等待凭证；6 位数字只在 POST 的响应体里给这个页面（经控制通道另给托盘）。
 */
export function registerTrayPairRoutes(app: Hono, deps: TrayPairRouteDeps, trayOf: () => TrayLink | null): void {
  const notFoundText = (c: Context) => c.text("Not Found", 404);
  app.get("/pair/pair.js", (c) => (trayOf() ? c.body(PAIR_PAGE_JS, 200, { "Content-Type": "text/javascript; charset=utf-8", ...PAIR_HEADERS }) : notFoundText(c)));
  app.get("/pair/pair.css", (c) => (trayOf() ? c.body(PAIR_PAGE_CSS, 200, { "Content-Type": "text/css; charset=utf-8", ...PAIR_HEADERS }) : notFoundText(c)));

  app.post(PAIR_WAIT_PATH, (c) => {
    const tray = trayOf();
    if (!tray) return withPairHeaders(apiErrorResponse("not_found", PAIR_NO_TRAY_MESSAGE));
    if (crossSiteFetch(c)) return withPairHeaders(apiErrorResponse("forbidden", PAIR_CROSS_SITE_MESSAGE));
    // 建会话要写库：maintenance 时回 503（页面过一会儿再试），不算失败、不登记申请。locked、confirm_move 照常配对
    if ((deps.gate?.() ?? "open") === "maintenance") return withPairHeaders(gateErrorResponse("maintenance"));
    const r = tray.pairing.create();
    if (!r.ok) {
      switch (r.reason) {
        case "rate_limited":
          return withPairHeaders(apiErrorResponse("busy", PAIR_RATE_LIMITED_MESSAGE));
        case "no_window":
          return withPairHeaders(apiErrorResponse("forbidden", PAIR_NO_WINDOW_MESSAGE));
        case "duplicate":
          return withPairHeaders(apiErrorResponse("conflict", PAIR_DUPLICATE_MESSAGE));
      }
    }
    const body: PairRequestCreated = { requestId: r.requestId, code: r.code, expiresAt: r.expiresAt };
    return pairJson(body, 201, [pairWaitCookie(r.waitToken)]);
  });

  app.get(`${PAIR_WAIT_PATH}/:id`, (c) => {
    const tray = trayOf();
    if (!tray) return withPairHeaders(apiErrorResponse("not_found", PAIR_NO_TRAY_MESSAGE));
    if (crossSiteFetch(c)) return withPairHeaders(apiErrorResponse("forbidden", PAIR_CROSS_SITE_MESSAGE));
    if ((deps.gate?.() ?? "open") === "maintenance") return withPairHeaders(gateErrorResponse("maintenance"));
    const requestId = c.req.param("id");
    // 没带等待凭证的：当成没有这个申请，不算失败（control/pairing.ts 的 poll）；带了不对的算
    const r = tray.pairing.poll(requestId, readCookie(c.req.header("cookie"), PAIR_WAIT_COOKIE));
    if (r.kind === "unknown") return withPairHeaders(apiErrorResponse("not_found", PAIR_UNKNOWN_MESSAGE));
    if (r.kind === "status") {
      const view: PairRequestView = { requestId, status: r.status };
      return pairJson(view, 200);
    }
    // 你在托盘里点了"是我"：建会话（写库）。正在静默、关闭时写不进去：回 503，申请留着，页面过一会儿再来取
    let cookie: string;
    try {
      cookie = createWebSession(deps.sessions, deps.clock).cookie;
    } catch {
      return withPairHeaders(gateErrorResponse("maintenance"));
    }
    tray.pairing.complete(requestId);
    const view: PairRequestView = { requestId, status: "approved" };
    return pairJson(view, 200, [cookie, clearPairWaitCookie()]);
  });
}
