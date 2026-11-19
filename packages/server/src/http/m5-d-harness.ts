// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块的 HTTP 测试用的东西（不是测试文件）：真的决策函数接在假的读模型上（DecidingSink），令牌服务的内存实现，
// 建令牌、领取、带令牌发请求、发 MCP 请求的几个帮手。命令都在内存里处理，不碰数据库和网络。
import { Command, CommandRejected, ID_PREFIX, type CommandBodyInput, type CommandOutcome, type CommandRoute } from "@opendots/contracts";
import { decide } from "@opendots/core";
import type { CommandSink } from "../types.ts";
import { createApiTokenCore, type ApiTokenService, type WebSessionAdmin } from "./api-tokens.ts";
import type { HttpAppDeps } from "./deps.ts";
import { FakeClock, FakeFeed, FakeReadStore, ManualScheduler, makeHarness, type Harness, type RequestOptions } from "./test-helpers.ts";

export const API = "/api/v1";

/** 照命令队列的规则：同一个编号再来返回原结果（duplicate），否则跑决策函数、逐条入库并推给订阅者。 */
export class DecidingSink implements CommandSink {
  readonly commands: Command[] = [];
  private n = 0;
  readonly store: FakeReadStore;
  readonly feed: FakeFeed;
  readonly clock: FakeClock;

  constructor(store: FakeReadStore, feed: FakeFeed, clock: FakeClock) {
    this.store = store;
    this.feed = feed;
    this.clock = clock;
  }

  async submit(cmd: Command): Promise<CommandOutcome> {
    this.commands.push(cmd);
    const prev = this.store.receipts.get(cmd.commandId);
    if (prev) {
      if (prev.status === "accepted") return { status: "accepted", commandId: cmd.commandId, sequence: prev.resultSequence ?? 0, result: prev.result, duplicate: true };
      const err = JSON.parse(prev.error ?? "{}") as { code: string; message: string };
      return { status: "rejected", commandId: cmd.commandId, code: err.code, message: err.message, duplicate: true };
    }
    try {
      const out = decide(this.store, cmd, { now: this.clock.now(), newId: (k) => `${ID_PREFIX[k]}_${String(++this.n).padStart(8, "0")}` });
      let sequence = 0;
      for (const body of out.events) {
        const e = this.store.append(body, cmd.commandId);
        this.feed.publish(e);
        sequence = e.sequence;
      }
      const result = out.result ?? null;
      this.store.receipts.set(cmd.commandId, { commandId: cmd.commandId, commandType: cmd.body.type, status: "accepted", resultSequence: sequence, result, error: null });
      return { status: "accepted", commandId: cmd.commandId, sequence, result, duplicate: false };
    } catch (err) {
      if (!(err instanceof CommandRejected)) throw err;
      this.store.receipts.set(cmd.commandId, {
        commandId: cmd.commandId,
        commandType: cmd.body.type,
        status: "rejected",
        resultSequence: null,
        result: null,
        error: JSON.stringify({ code: err.code, message: err.message }),
      });
      return { status: "rejected", commandId: cmd.commandId, code: err.code, message: err.message, duplicate: false };
    }
  }

  /** 以你的身份直接提交（准备数据用）。 */
  async user(body: CommandBodyInput): Promise<unknown> {
    const out = await this.submit(Command.parse({ commandId: `cmd:test:seed:${++this.n}`, actor: "user", issuedAt: this.clock.now(), body }));
    if (out.status !== "accepted") throw new Error(`准备数据失败：${out.message}`);
    return out.result;
  }
}

export interface LogLine {
  level: string;
  msg: string;
  fields: unknown;
}

export interface TokenHarness extends Harness {
  sink: DecidingSink & Harness["sink"];
  svc: ApiTokenService;
  logs: LogLine[];
  tokenScheduler: ManualScheduler;
  /** 带令牌（不带 Cookie、不带 Origin）发请求。 */
  bearer(method: string, path: string, token: string, init?: RequestOptions): Promise<Response>;
  /** 网页上建令牌，返回编号和配对码。 */
  createToken(scope: "read" | "operate" | "admin", extra?: { name?: string; expiresAt?: string | null }): Promise<{ tokenId: string; pairingCode: string }>;
  claim(code: string, init?: RequestOptions): Promise<Response>;
  /** 建好并领取，返回令牌原文。 */
  activeToken(scope: "read" | "operate" | "admin", extra?: { name?: string; expiresAt?: string | null }): Promise<{ tokenId: string; token: string }>;
  /** 发一条 MCP 的 JSON-RPC 请求。 */
  mcp(token: string | null, body: unknown, init?: RequestOptions): Promise<Response>;
}

let nameNo = 0;

export async function tokenHarness(overrides: Partial<HttpAppDeps> = {}): Promise<TokenHarness> {
  const store = new FakeReadStore();
  const feed = new FakeFeed();
  const clock = new FakeClock();
  const sink = new DecidingSink(store, feed, clock);
  const logs: LogLine[] = [];
  const logger = {
    info: (msg: string, fields?: unknown) => void logs.push({ level: "info", msg, fields }),
    warn: (msg: string, fields?: unknown) => void logs.push({ level: "warn", msg, fields }),
    error: (msg: string, fields?: unknown) => void logs.push({ level: "error", msg, fields }),
  };
  const tokenScheduler = new ManualScheduler();
  let harness: Harness | null = null;
  const webSessions: WebSessionAdmin = {
    list: (now) => [...harness!.sessions.rows.values()].filter((s) => s.expiresAt > now),
    delete: (hash) => harness!.sessions.delete(hash),
  };
  const svc = createApiTokenCore({ store, feed, clock, logger, scheduler: tokenScheduler, webSessions });
  await svc.start();
  const base = await makeHarness({ sink, store, feed, output: feed, clock, apiTokens: svc, logger, ...overrides });
  harness = base;
  const h = base as TokenHarness;
  Object.assign(h, { sink, store, feed, clock, svc, logs, tokenScheduler });
  h.bearer = (method, path, token, init = {}) =>
    base.request(method, path, { cookie: null, origin: null, ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
  h.createToken = async (scope, extra = {}) => {
    const res = await base.request("POST", `${API}/api-tokens`, {
      body: { commandId: `web-${++nameNo}`, name: extra.name ?? `脚本${nameNo}`, scope, expiresAt: extra.expiresAt ?? null },
    });
    const v = (await res.json()) as { result: { tokenId: string }; pairingCode: string };
    if (res.status !== 200) throw new Error(`建令牌失败：${JSON.stringify(v)}`);
    return { tokenId: v.result.tokenId, pairingCode: v.pairingCode };
  };
  h.claim = (code, init = {}) => base.request("POST", `${API}/api-tokens/claim`, { cookie: null, origin: null, body: { code }, ...init });
  h.activeToken = async (scope, extra) => {
    const t = await h.createToken(scope, extra);
    const res = await h.claim(t.pairingCode);
    const v = (await res.json()) as { token: string };
    if (res.status !== 200) throw new Error(`领取失败：${JSON.stringify(v)}`);
    return { tokenId: t.tokenId, token: v.token };
  };
  h.mcp = (token, body, init = {}) =>
    base.request("POST", "/mcp", {
      cookie: null,
      origin: null,
      body,
      ...init,
      headers: { Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
    });
  return h;
}

/** 按路由的路径拼一个具体的地址（参数填 x）。 */
export function concretePath(route: Pick<CommandRoute, "path">): string {
  return API + route.path.replace(/:[A-Za-z]+/g, "x");
}
