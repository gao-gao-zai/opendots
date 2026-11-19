// SPDX-License-Identifier: GPL-3.0-or-later
// 网页配对和会话 Cookie（7.4，D-72、D-77、D-128）。
// 配对码只在内存里，5 分钟有效、用一次就作废；会话 Cookie 30 天有效，库里只存它的 sha256。
import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { Clock, WebSessionStore } from "../types.ts";
import { apiErrorResponse } from "./errors.ts";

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

/** 从 Cookie 头里取会话令牌。 */
export function readSessionToken(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const v = part.slice(eq + 1).trim();
    return v.length > 0 ? v : null;
  }
  return null;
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

/** 允许的 Host 和 Origin（D-77）。 */
export function allowedHosts(port: number): Set<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}

export function allowedOrigins(port: number): Set<string> {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

const STATE_CHANGING = new Set(["POST", "PATCH", "PUT", "DELETE"]);

/**
 * 每个请求都校验 Host（防 DNS 重绑定），会改变状态的请求再校验 Origin（7.4，D-77）。http/app.ts 挂在最前面。
 * 里程碑 5：带 `Authorization: Bearer odt_…` 的请求另有规则（带 Origin 的一律 403，不要 Origin），由 D 块加在这里（m5-spec 5.4）。
 */
export function hostOriginGuard(port: number): MiddlewareHandler {
  const hosts = allowedHosts(port);
  const origins = allowedOrigins(port);
  return async (c, next) => {
    const host = (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase();
    if (!hosts.has(host)) return apiErrorResponse("forbidden", "Host 不被允许");
    if (STATE_CHANGING.has(c.req.method)) {
      const origin = c.req.header("origin")?.toLowerCase();
      if (!origin || !origins.has(origin)) return apiErrorResponse("forbidden", "Origin 不被允许");
    }
    return next();
  };
}

/**
 * /api/* 的认证：会话 Cookie（7.4）。
 * 里程碑 5：Bearer 令牌、事件流的临时凭证、查询串里带令牌的一律 400、领取接口不要认证，由 D 块加在这里（m5-spec 5.3～5.5）。
 */
export function apiAuth(deps: { sessions: WebSessionStore; clock: Clock }): MiddlewareHandler {
  return async (c, next) => {
    const token = readSessionToken(c.req.header("cookie"));
    if (!verifyWebSession(deps.sessions, deps.clock, token)) return apiErrorResponse("unauthorized", "没有配对或会话已过期");
    return next();
  };
}
