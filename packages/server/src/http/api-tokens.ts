// SPDX-License-Identifier: GPL-3.0-or-later
// 外部程序的令牌（m5-spec 第 5 节）：令牌列表、配对码（只在内存里）、领取、自己的信息、最近的命令、事件流的临时凭证，
// 以及按令牌登记的连接表（吊销、过期时断开）。认证（Bearer、档位、Origin 的规则）写在 http/auth.ts 的两个中间件里；
// 令牌的命令路由在 contracts 的 COMMAND_ROUTES，新建令牌的响应在这里多带配对码。
//
// 令牌原文只在领取那一次的响应里出现：内存、库、事件、回执、日志里都只有 sha256。配对码、临时凭证也只存哈希。
import { createHash, randomBytes as nodeRandomBytes } from "node:crypto";
import { CLIENT_COMMANDS_PER_MINUTE, COMMAND_ROUTES, Command, ids, type ApiToken, type ApiTokenListMeta, type ApiTokenScope, type StoredEvent } from "@opendots/contracts";
import { apiTokenUsable } from "@opendots/core";
import type { Context, Hono } from "hono";
import { posix, win32 } from "node:path";
import type { Db } from "../db/database.ts";
import { denyReadPaths, type DenyReadEntry } from "../runtime/env.ts";
import { masterKeyConfigDir, type MasterKeyLocationInput } from "../runtime/master-key.ts";
import type { Clock, EventFeed, ReadStore } from "../types.ts";
import type { BlockDeps, BlockService } from "../wiring.ts";
import { CLAIM_PATH, clientOf, readSessionToken, sessionHashOf } from "./auth.ts";
import { API_PREFIX, submitCommandRoute } from "./commands.ts";
import type { HttpAppDeps } from "./deps.ts";
import { apiErrorResponse, badRequest, notFound } from "./errors.ts";
import { realScheduler, type Scheduler } from "./sse.ts";

/** 令牌本身：`odt_` 加 32 字节随机数的 base64url（m5-spec 5.1）。事件流的临时凭证同样长，前缀 `ods_`（5.5）。 */
export const API_TOKEN_PREFIX = "odt_";
export const STREAM_TICKET_PREFIX = "ods_";
const SECRET_RE = /^(odt|ods)_[A-Za-z0-9_-]{43}$/;

/** 配对码（m5-spec 5.3 第 2 点）：12 位，字符取自这 32 个（照 T3 Code），5 分钟有效，用一次就作废。 */
export const PAIRING_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIRING_CODE_LENGTH = 12;
export const API_PAIRING_TTL_MS = 5 * 60_000;
/** 领取限流（5.3 第 5 点）：所有领取请求合计，一分钟内失败超过 10 次，这一分钟剩下的时间都回 429。 */
export const CLAIM_FAILURE_LIMIT = 10;
export const CLAIM_WINDOW_MS = 60_000;
/** 临时凭证 60 秒内用一次（5.5）。 */
export const STREAM_TICKET_TTL_MS = 60_000;
/** 每个令牌每分钟最多 60 条命令（5.4）。 */
export const COMMAND_WINDOW_MS = 60_000;
/** 最后使用时间每个令牌每分钟最多写一次（5.1）；认证失败的汇报每分钟最多一条（5.7）。 */
export const USAGE_WRITE_INTERVAL_MS = 60_000;
export const AUTH_FAILURE_LOG_INTERVAL_MS = 60_000;
/** 连接表的巡检间隔：过期的令牌 1 秒内断开（5.5、5.11 每分钟扫一次的加强）。 */
export const CONNECTION_SWEEP_MS = 1_000;
/** 令牌详情里列最近几条命令（5.7）。 */
export const ACTIVITY_LIMIT = 50;

/** 认证过的外部程序：令牌编号、名字、档位。 */
export interface ClientAuth {
  tokenId: string;
  name: string;
  scope: ApiTokenScope;
  expiresAt: string | null;
}

/** 连接表里的一条（开着的事件流、在等的 opendots_wait、正在处理的 MCP 请求）。 */
export interface ClientConnection {
  /** 令牌被吊销、过期，或者平台关闭时触发；reason 是 Error，message 说明原因。 */
  signal: AbortSignal;
  release(): void;
}

/** 令牌详情里的一条命令（来自命令回执，5.7）。 */
export interface ApiTokenActivity {
  commandId: string;
  commandType: string;
  status: "accepted" | "rejected";
  at: string;
  error: { code: string; message: string } | null;
}

/** 网页会话的列表项（5.11）：编号是会话哈希再算一次哈希的前 16 位，不给出查库用的哈希。 */
export interface WebSessionView {
  id: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
  current: boolean;
}

export interface WebSessionAdmin {
  list(nowIso: string): { sessionHash: string; createdAt: string; expiresAt: string; lastSeenAt: string }[];
  delete(sessionHash: string): void;
}

export interface ApiTokenUsageStore {
  read(tokenId: string): string | null;
  write(tokenId: string, at: string): void;
}

export interface ReceiptLister {
  /** 这个令牌的命令回执（编号范围 `cmd:ext:<id>:` ～ `cmd:ext:<id>;`），按时间倒序。 */
  list(tokenId: string, limit: number): ApiTokenActivity[];
}

/** 令牌在服务端的部分（配对码、临时凭证、连接表、限流计数，都只在内存里，平台重启后作废，5.11）。 */
export interface ApiTokenService extends BlockService {
  /** 按令牌原文认证：不存在、pending、吊销、过期一律 null（计一次认证失败）。 */
  authenticate(raw: string): ClientAuth | null;
  /** 按编号认证（已经认准了令牌，比如临时凭证、MCP 长请求的中途）。 */
  byId(tokenId: string): ClientAuth | null;
  /** 记最后使用时间（每分钟最多写一次）。 */
  touch(tokenId: string): void;
  lastUsedAt(tokenId: string): string | null;
  /** 给等待领取的令牌生成配对码，旧的作废；令牌不是 pending（或已过期）返回 null。 */
  issuePairingCode(tokenId: string): { code: string; expiresAt: string } | null;
  pairingExpiresAt(tokenId: string): string | null;
  /** 用掉一个配对码，返回令牌编号；不对、过期、已被重新生成的返回 null。用过的再用照样返回（领取会被拒，409）。 */
  takePairingCode(code: string): string | null;
  claimBlocked(): boolean;
  claimFailed(): void;
  newRawToken(): string;
  issueTicket(client: ClientAuth): { ticket: string; expiresAt: string };
  /** 用掉一张临时凭证：不对、过期、用过、令牌失效都 null。 */
  consumeTicket(ticket: string): ClientAuth | null;
  /** 在连接表里登记一条连接。 */
  connect(tokenId: string): ClientConnection;
  /** 这个令牌现在开着几条连接（测试和网页用）。 */
  connectionCount(tokenId: string): number;
  /** 每个令牌每分钟最多 60 条命令：还能发返回 true 并计一条。 */
  takeCommandSlot(tokenId: string): boolean;
  activity(tokenId: string, limit?: number): ApiTokenActivity[];
  readonly webSessions: WebSessionAdmin | null;
  /** 巡检一次（测试直接调；平时由定时器每秒调）。 */
  sweep(): void;
}

export interface ApiTokenCoreDeps {
  store: Pick<ReadStore, "get" | "find">;
  feed: EventFeed;
  clock: Clock;
  randomBytes?: (n: number) => Uint8Array;
  usage?: ApiTokenUsageStore;
  receipts?: ReceiptLister;
  webSessions?: WebSessionAdmin | null;
  logger?: { warn(msg: string, extra?: unknown): void };
  scheduler?: Scheduler;
  /** 每条命令占用的时间窗内最多几条，默认 CLIENT_COMMANDS_PER_MINUTE。 */
  commandsPerMinute?: number;
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** 输入的配对码：不分大小写，忽略 `-` 和空白；格式不对返回 null。 */
export function normalizePairingCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[-\s]/g, "");
  if (s.length !== PAIRING_CODE_LENGTH) return null;
  for (const ch of s) if (!PAIRING_CODE_ALPHABET.includes(ch)) return null;
  return s;
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}

/** 关闭时最多等被打断的连接收尾多久。 */
const STOP_DRAIN_MS = 1000;

function shutdownError(): Error {
  return new Error("OpenDots 正在关闭");
}

/** 令牌在服务端的部分，不碰数据库（测试直接用；createApiTokenService 接上 SQLite）。 */
export function createApiTokenCore(deps: ApiTokenCoreDeps): ApiTokenService {
  const random = deps.randomBytes ?? ((n: number) => new Uint8Array(nodeRandomBytes(n)));
  const scheduler = deps.scheduler ?? realScheduler;
  const perMinute = deps.commandsPerMinute ?? CLIENT_COMMANDS_PER_MINUTE;
  const memUsage = new Map<string, string>();
  const usage: ApiTokenUsageStore = deps.usage ?? { read: (id) => memUsage.get(id) ?? null, write: (id, at) => void memUsage.set(id, at) };
  const lastWrite = new Map<string, number>();
  /**
   * 配对码的哈希 → 令牌和到期时间；每个令牌同时只有一个。用过的留到原来的到期时间（spent）：再用同一个码时照样去领，
   * 领取命令算重复，回 409（m5-spec 5.3 第 4 点"配对码照样作废"、场景 130），而不是当成不认识的码。
   */
  const codes = new Map<string, { tokenId: string; expiresMs: number; spent: boolean }>();
  const codeOfToken = new Map<string, string>();
  const tickets = new Map<string, { tokenId: string; expiresMs: number }>();
  const conns = new Map<string, Set<AbortController>>();
  /** 关闭时等被打断的连接收尾（各自写完"OpenDots 正在关闭"并 release），再让 app.ts 关 HTTP。 */
  let onDrained: (() => void) | null = null;
  const commandTimes = new Map<string, number[]>();
  let claimWindowStart = 0;
  let claimFailures = 0;
  let authFailures = 0;
  let lastAuthLog = 0;
  let stopped = false;
  let timer: unknown = null;
  let unsubscribe: (() => void) | null = null;

  const nowMs = () => Date.parse(deps.clock.now());

  function toClient(t: ApiToken): ClientAuth {
    return { tokenId: t.id, name: t.name, scope: t.scope, expiresAt: t.expiresAt };
  }

  function usableToken(tokenId: string): ApiToken | null {
    const t = deps.store.get("apiTokens", tokenId);
    return t && apiTokenUsable(t, deps.clock.now()) ? t : null;
  }

  function randomSecret(prefix: string): string {
    return prefix + Buffer.from(random(32)).toString("base64url");
  }

  function dropCode(tokenId: string): void {
    const h = codeOfToken.get(tokenId);
    if (h !== undefined) codes.delete(h);
    codeOfToken.delete(tokenId);
  }

  /** 断开这个令牌的所有连接（吊销、过期）。 */
  function disconnect(tokenId: string, reason: string): void {
    const set = conns.get(tokenId);
    if (set) for (const c of Array.from(set)) c.abort(new Error(reason));
    conns.delete(tokenId);
    for (const [h, t] of tickets) if (t.tokenId === tokenId) tickets.delete(h);
    commandTimes.delete(tokenId);
  }

  /** 吊销：1 秒内断开这个令牌的连接、作废它的临时凭证（5.11）。配对码不删：吊销之后再领，领取命令被拒，回 409（5.3 第 4 点）。 */
  function onEvent(e: StoredEvent): void {
    if (e.body.type !== "api_token.updated") return;
    const t = e.body.payload;
    if (t.status === "revoked") disconnect(t.id, "令牌已被吊销");
  }

  function flushAuthLog(force: boolean): void {
    const now = nowMs();
    if (authFailures === 0 || (!force && now - lastAuthLog < AUTH_FAILURE_LOG_INTERVAL_MS)) return;
    // 只记次数：令牌原文、哈希都不写（5.7）
    deps.logger?.warn("外部程序的令牌认证失败", { count: authFailures });
    authFailures = 0;
    lastAuthLog = now;
  }

  const svc: ApiTokenService = {
    async start() {
      stopped = false;
      unsubscribe ??= deps.feed.subscribe(onEvent);
      timer ??= scheduler.setInterval(() => svc.sweep(), CONNECTION_SWEEP_MS);
    },

    async stop() {
      stopped = true;
      unsubscribe?.();
      unsubscribe = null;
      if (timer !== null) scheduler.clearInterval(timer);
      timer = null;
      const live = [...conns.values()].reduce((n, set) => n + set.size, 0);
      for (const set of conns.values()) for (const c of set) c.abort(shutdownError());
      if (live > 0) {
        // 有上限地等：处理函数收到 abort 后写回答复、release；超时就不等了（关 HTTP 时会断开剩下的）。
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, STOP_DRAIN_MS);
          t.unref?.();
          onDrained = () => {
            clearTimeout(t);
            resolve();
          };
        });
        onDrained = null;
        // release 在处理函数返回答复之前调；让 HTTP 层把答复写出去
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      conns.clear();
      codes.clear();
      codeOfToken.clear();
      tickets.clear();
      commandTimes.clear();
      flushAuthLog(true);
    },

    authenticate(raw) {
      const t = SECRET_RE.test(raw) && raw.startsWith(API_TOKEN_PREFIX) ? deps.store.find("apiTokens", { tokenHash: sha256Hex(raw) })[0] : undefined;
      if (!t || !apiTokenUsable(t, deps.clock.now()) || stopped) {
        authFailures++;
        flushAuthLog(false);
        return null;
      }
      return toClient(t);
    },

    byId(tokenId) {
      const t = usableToken(tokenId);
      return t ? toClient(t) : null;
    },

    touch(tokenId) {
      const now = nowMs();
      const last = lastWrite.get(tokenId);
      if (last !== undefined && now - last < USAGE_WRITE_INTERVAL_MS) return;
      lastWrite.set(tokenId, now);
      usage.write(tokenId, deps.clock.now());
    },

    lastUsedAt(tokenId) {
      return usage.read(tokenId);
    },

    issuePairingCode(tokenId) {
      const t = deps.store.get("apiTokens", tokenId);
      if (!t || t.status !== "pending" || (t.expiresAt !== null && Date.parse(t.expiresAt) <= nowMs())) return null;
      dropCode(tokenId);
      const bytes = random(PAIRING_CODE_LENGTH);
      let code = "";
      // 256 是 32 的倍数，取模不偏
      for (let i = 0; i < PAIRING_CODE_LENGTH; i++) code += PAIRING_CODE_ALPHABET[bytes[i]! % PAIRING_CODE_ALPHABET.length];
      const expiresMs = nowMs() + API_PAIRING_TTL_MS;
      const h = sha256Hex(code);
      codes.set(h, { tokenId, expiresMs, spent: false });
      codeOfToken.set(tokenId, h);
      return { code: formatPairingCode(code), expiresAt: new Date(expiresMs).toISOString() };
    },

    pairingExpiresAt(tokenId) {
      const h = codeOfToken.get(tokenId);
      const c = h === undefined ? undefined : codes.get(h);
      return c && !c.spent && c.expiresMs > nowMs() ? new Date(c.expiresMs).toISOString() : null;
    },

    takePairingCode(input) {
      const code = normalizePairingCode(input);
      if (code === null) return null;
      const h = sha256Hex(code);
      const c = codes.get(h);
      if (!c) return null;
      if (c.expiresMs <= nowMs()) {
        codes.delete(h);
        if (codeOfToken.get(c.tokenId) === h) codeOfToken.delete(c.tokenId);
        return null;
      }
      // 用一次就作废：记成用过，再用时领取命令算重复（409）
      c.spent = true;
      return c.tokenId;
    },

    claimBlocked() {
      if (nowMs() - claimWindowStart >= CLAIM_WINDOW_MS) return false;
      return claimFailures > CLAIM_FAILURE_LIMIT;
    },

    claimFailed() {
      const now = nowMs();
      if (now - claimWindowStart >= CLAIM_WINDOW_MS) {
        claimWindowStart = now;
        claimFailures = 0;
      }
      claimFailures++;
    },

    newRawToken() {
      return randomSecret(API_TOKEN_PREFIX);
    },

    issueTicket(client) {
      const ticket = randomSecret(STREAM_TICKET_PREFIX);
      const expiresMs = nowMs() + STREAM_TICKET_TTL_MS;
      tickets.set(sha256Hex(ticket), { tokenId: client.tokenId, expiresMs });
      return { ticket, expiresAt: new Date(expiresMs).toISOString() };
    },

    consumeTicket(ticket) {
      const h = SECRET_RE.test(ticket) && ticket.startsWith(STREAM_TICKET_PREFIX) ? sha256Hex(ticket) : null;
      const t = h === null ? undefined : tickets.get(h);
      if (h !== null) tickets.delete(h);
      const client = t && t.expiresMs > nowMs() && !stopped ? svc.byId(t.tokenId) : null;
      if (!client) {
        authFailures++;
        flushAuthLog(false);
      }
      return client;
    },

    connect(tokenId) {
      const ac = new AbortController();
      if (stopped) ac.abort(shutdownError());
      else if (!usableToken(tokenId)) ac.abort(new Error("令牌无效（吊销或过期）"));
      else {
        let set = conns.get(tokenId);
        if (!set) conns.set(tokenId, (set = new Set()));
        set.add(ac);
      }
      return {
        signal: ac.signal,
        release() {
          const set = conns.get(tokenId);
          set?.delete(ac);
          if (set?.size === 0) conns.delete(tokenId);
          if (onDrained && conns.size === 0) onDrained();
        },
      };
    },

    connectionCount(tokenId) {
      return conns.get(tokenId)?.size ?? 0;
    },

    takeCommandSlot(tokenId) {
      const now = nowMs();
      const times = (commandTimes.get(tokenId) ?? []).filter((t) => now - t < COMMAND_WINDOW_MS);
      if (times.length >= perMinute) {
        commandTimes.set(tokenId, times);
        return false;
      }
      times.push(now);
      commandTimes.set(tokenId, times);
      return true;
    },

    activity(tokenId, limit = ACTIVITY_LIMIT) {
      return deps.receipts?.list(tokenId, Math.min(Math.max(1, limit), ACTIVITY_LIMIT)) ?? [];
    },

    webSessions: deps.webSessions ?? null,

    sweep() {
      const now = nowMs();
      for (const tokenId of Array.from(conns.keys())) if (!usableToken(tokenId)) disconnect(tokenId, "令牌已过期");
      for (const [h, c] of codes) {
        if (c.expiresMs <= now) {
          codes.delete(h);
          if (codeOfToken.get(c.tokenId) === h) codeOfToken.delete(c.tokenId);
        }
      }
      for (const [h, t] of tickets) if (t.expiresMs <= now) tickets.delete(h);
      flushAuthLog(false);
    },
  };
  return svc;
}

// ---------- 令牌文件的拒绝读取（m5-spec 5.9） ----------

/** 小程序写令牌文件的目录 `<配置目录>/clients`（和 cli/mcp-shim.ts 的 clientTokenDir 一样，单测核对）。 */
export function clientTokenDirOf(loc: MasterKeyLocationInput = {}): string {
  const p = (loc.platform ?? process.platform) === "win32" ? win32 : posix;
  return p.join(masterKeyConfigDir(loc), "clients");
}

/** 这个目录加进 Agent 的拒绝读取清单，不管主密钥放在哪（5.9）。交给 runtime/env.ts 的 extra 参数。 */
export function clientTokenDenyEntries(loc: MasterKeyLocationInput = {}): DenyReadEntry[] {
  return [{ path: clientTokenDirOf(loc), kind: "dir" }];
}

/** 拒绝读取清单加上令牌文件的目录：app.ts 的 denyRead 改调这个（D 块不改 app.ts，见交接说明）。 */
export function denyReadWithClientTokens(input: Parameters<typeof denyReadPaths>[0]): string[] {
  const extra = [...(input.extra ?? []), ...clientTokenDenyEntries({ env: input.env, platform: input.platform, home: input.home })];
  return denyReadPaths({ ...input, extra });
}

// ---------- SQLite 接线 ----------

/** 最后使用时间（api_token_usage，不是投影，不产生事件，5.1）。 */
export function sqliteTokenUsage(db: Pick<Db, "get" | "run">): ApiTokenUsageStore {
  return {
    read: (id) => db.get<{ last_used_at: string }>("SELECT last_used_at FROM api_token_usage WHERE token_id = ?", id)?.last_used_at ?? null,
    write: (id, at) =>
      void db.run("INSERT INTO api_token_usage (token_id, last_used_at) VALUES (?, ?) ON CONFLICT (token_id) DO UPDATE SET last_used_at = excluded.last_used_at", id, at),
  };
}

function receiptError(raw: string | null): { code: string; message: string } | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { code?: unknown; message?: unknown };
    return { code: typeof v.code === "string" ? v.code : "rejected", message: typeof v.message === "string" ? v.message : "" };
  } catch {
    return { code: "rejected", message: raw };
  }
}

/** 令牌最近的命令：按编号范围查回执，走主键（5.7）。`;` 紧跟在 `:` 后面，范围正好是这个前缀。 */
export function sqliteReceiptLister(db: Pick<Db, "all">): ReceiptLister {
  return {
    list(tokenId, limit) {
      const lo = `cmd:ext:${tokenId}:`;
      const hi = `cmd:ext:${tokenId};`;
      return db
        .all<{ command_id: string; command_type: string; status: string; error: string | null; accepted_at: string }>(
          "SELECT command_id, command_type, status, error, accepted_at FROM command_receipts WHERE command_id >= ? AND command_id < ? ORDER BY accepted_at DESC, command_id DESC LIMIT ?",
          lo,
          hi,
          limit,
        )
        .map((r) => ({
          commandId: r.command_id,
          commandType: r.command_type,
          status: r.status === "accepted" ? "accepted" : "rejected",
          at: r.accepted_at,
          error: receiptError(r.error),
        }));
    },
  };
}

/** 网页会话（web_sessions，m1-spec 7.4）：列出还有效的、按哈希删。 */
export function sqliteWebSessionAdmin(db: Pick<Db, "all" | "run">): WebSessionAdmin {
  return {
    list: (now) =>
      db
        .all<{ session_hash: string; created_at: string; expires_at: string; last_seen_at: string }>(
          "SELECT session_hash, created_at, expires_at, last_seen_at FROM web_sessions WHERE expires_at > ? ORDER BY created_at DESC",
          now,
        )
        .map((r) => ({ sessionHash: r.session_hash, createdAt: r.created_at, expiresAt: r.expires_at, lastSeenAt: r.last_seen_at })),
    delete: (h) => void db.run("DELETE FROM web_sessions WHERE session_hash = ?", h),
  };
}

export function createApiTokenService(deps: BlockDeps): ApiTokenService {
  return createApiTokenCore({
    store: deps.store,
    feed: deps.bus,
    clock: deps.clock,
    randomBytes: deps.randomBytes,
    usage: sqliteTokenUsage(deps.db),
    receipts: sqliteReceiptLister(deps.db),
    webSessions: sqliteWebSessionAdmin(deps.db),
    logger: deps.logger,
  });
}

// ---------- 路由（m5-spec 11.1） ----------

/** 列表和详情里的令牌：去掉哈希，加最后使用时间、是否过期、配对码的到期时间。 */
export interface ApiTokenView extends Omit<ApiToken, "tokenHash"> {
  lastUsedAt: string | null;
  expired: boolean;
  pairingExpiresAt: string | null;
}

export function apiTokenView(t: ApiToken, svc: ApiTokenService | undefined, nowIso: string): ApiTokenView {
  const { tokenHash: _drop, ...rest } = t;
  return {
    ...rest,
    lastUsedAt: svc?.lastUsedAt(t.id) ?? null,
    expired: t.expiresAt !== null && Date.parse(t.expiresAt) <= Date.parse(nowIso),
    pairingExpiresAt: t.status === "pending" ? (svc?.pairingExpiresAt(t.id) ?? null) : null,
  };
}

function needService(deps: HttpAppDeps): ApiTokenService {
  if (!deps.apiTokens) throw notFound("令牌服务没有启用");
  return deps.apiTokens;
}

async function readClaimCode(c: Context): Promise<string | null> {
  const ct = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (ct !== "application/json") throw badRequest("请求体必须是 application/json");
  let v: unknown;
  try {
    v = JSON.parse(await c.req.text());
  } catch {
    throw badRequest("请求体不是合法的 JSON");
  }
  const code = v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>).code : undefined;
  if (typeof code !== "string" || code.trim() === "") throw badRequest("要带 code（配对码）");
  return code;
}

/** 当前请求的网页会话的哈希（列网页会话时标出"这一个"）。 */
function currentSessionHash(c: Context): string | null {
  const token = readSessionToken(c.req.header("cookie"));
  return token ? sessionHashOf(token) : null;
}

export function webSessionId(sessionHash: string): string {
  return sha256Hex(`web-session:${sessionHash}`).slice(0, 16);
}

export function registerApiTokenRoutes(app: Hono, deps: HttpAppDeps): void {
  const P = `${API_PREFIX}/api-tokens`;
  const createRoute = COMMAND_ROUTES.find((r) => r.command === "api_token.create")!;

  app.get(P, (c) => {
    const now = deps.clock.now();
    const items = deps.store
      .find("apiTokens", {})
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .map((t) => apiTokenView(t, deps.apiTokens, now));
    // 小程序的位置（审查 F-TK-1）：网页把"在终端里领取""接到 Claude Code / Codex"的命令填成真实路径
    const meta: ApiTokenListMeta = { mcpShim: deps.mcpShim?.() ?? null };
    return c.json({ items, ...meta });
  });

  // 新建：走通用的命令提交，被接受后生成配对码（同一个 commandId 重试也重新生成，5.3 第 2 点）
  app.post(P, async (c) => {
    const svc = needService(deps);
    const r = await submitCommandRoute(c, createRoute, deps);
    if (!r.ok) return r.response;
    const tokenId = (r.result as { tokenId?: unknown } | null)?.tokenId;
    const pairing = typeof tokenId === "string" ? svc.issuePairingCode(tokenId) : null;
    return c.json({
      commandId: r.commandId,
      sequence: r.outcome.sequence,
      result: r.result,
      pairingCode: pairing?.code ?? null,
      pairingExpiresAt: pairing?.expiresAt ?? null,
    });
  });

  // 领取（5.3 第 3～5 点）：不要 Cookie、不要令牌（auth.ts 放行），带 Origin 的 403（hostOriginGuard）
  app.post(CLAIM_PATH, async (c) => {
    const svc = needService(deps);
    if (svc.claimBlocked()) return apiErrorResponse("busy", "领取失败的次数太多了，请过一分钟再试");
    const code = await readClaimCode(c);
    const tokenId = svc.takePairingCode(code ?? "");
    if (!tokenId) {
      svc.claimFailed();
      return apiErrorResponse("forbidden", "配对码不对或已过期");
    }
    const raw = svc.newRawToken();
    const parsed = Command.parse({
      commandId: ids.apiTokenClaim(tokenId),
      actor: "client",
      issuedAt: deps.clock.now(),
      body: { type: "api_token.claim", payload: { tokenId, tokenHash: sha256Hex(raw) } },
    });
    const outcome = await deps.sink.submit(parsed);
    if (outcome.status !== "accepted" || outcome.duplicate) {
      // 已经领过、已吊销、已过期：409，配对码照样作废
      svc.claimFailed();
      const why = outcome.status === "rejected" ? outcome.message : "令牌已经领取过了";
      return apiErrorResponse("conflict", `领取失败：${why}`);
    }
    const res = outcome.result as { tokenId: string; name: string; scope: ApiTokenScope; expiresAt: string | null };
    return c.json({ tokenId: res.tokenId, token: raw, name: res.name, scope: res.scope, expiresAt: res.expiresAt });
  });

  app.get(`${P}/self`, (c) => {
    const client = clientOf(c);
    if (!client) return apiErrorResponse("forbidden", "这个接口给外部程序用，要带令牌");
    return c.json({ tokenId: client.tokenId, name: client.name, scope: client.scope, expiresAt: client.expiresAt });
  });

  app.post(`${P}/:id/pairing-code`, (c) => {
    const svc = needService(deps);
    const id = c.req.param("id");
    const t = deps.store.get("apiTokens", id);
    if (!t) throw notFound("没有这个令牌");
    const pairing = svc.issuePairingCode(id);
    if (!pairing) return apiErrorResponse("invalid_state", t.status === "pending" ? "令牌已经过期了" : "只有等待领取的令牌才能重新生成配对码");
    return c.json({ tokenId: id, pairingCode: pairing.code, pairingExpiresAt: pairing.expiresAt });
  });

  app.get(`${P}/:id/activity`, (c) => {
    const id = c.req.param("id");
    if (!deps.store.get("apiTokens", id)) throw notFound("没有这个令牌");
    return c.json({ items: deps.apiTokens?.activity(id) ?? [] });
  });

  // 事件流的临时凭证（5.5）：只认令牌（auth.ts 的路由表把它标成 token）
  app.post(`${API_PREFIX}/stream-tickets`, (c) => {
    const svc = needService(deps);
    const client = clientOf(c);
    if (!client) return apiErrorResponse("forbidden", "这个接口给外部程序用，要带令牌");
    const t = svc.issueTicket(client);
    return c.json({ ticket: t.ticket, expiresAt: t.expiresAt });
  });
}

/** 网页会话的列表项（web-sessions.ts 用）。 */
export function webSessionViews(c: Context, admin: WebSessionAdmin, nowIso: string): WebSessionView[] {
  const current = currentSessionHash(c);
  return admin.list(nowIso).map((s) => ({
    id: webSessionId(s.sessionHash),
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    lastSeenAt: s.lastSeenAt,
    current: s.sessionHash === current,
  }));
}
