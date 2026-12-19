// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块：外部程序令牌的 HTTP 层（m5-spec 5.3～5.5、5.7、5.11、11.1）。认证顺序、查询串里的令牌、带 Origin 的令牌请求、
// 每条路由的档位、领取（单次、5 分钟、限流）、临时凭证、令牌连的事件流、吊销和过期时断开、命令编号和限流、日志里没有令牌原文。
import {
  COMMAND_ROUTES,
  PROBE_ROUTES,
  READ_ROUTES,
  type ApiTokenScope,
  type CommandRoute,
} from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { API_PAIRING_TTL_MS, apiTokenView, normalizePairingCode, PAIRING_CODE_ALPHABET, STREAM_TICKET_TTL_MS } from "./api-tokens.ts";
import { routeAccess } from "./auth.ts";
import { API, concretePath, tokenHarness, type TokenHarness } from "./m5-d-harness.ts";
import { RUNTIME_COMMAND_ROUTES, RUNTIME_READ_ROUTES } from "./runtimes.ts";
import { parseFrames, SseReader } from "./test-helpers.ts";

const open: TokenHarness[] = [];
async function harness(): Promise<TokenHarness> {
  const h = await tokenHarness();
  open.push(h);
  return h;
}
afterEach(async () => {
  for (const h of open.splice(0)) await h.svc.stop();
});

async function body(res: Response): Promise<{ error?: { code: string; message: string } } & Record<string, unknown>> {
  return (await res.json()) as never;
}

async function seedDot(h: TokenHarness): Promise<string> {
  const r = (await h.sink.user({ type: "dot.create", payload: { name: `点${Math.random()}`, model: { provider: "faux", modelId: "faux-1" } } })) as { dotId: string };
  return r.dotId;
}

describe("专业 Dot 归档", () => {
  it("要求网页确认，归档后默认列表和层级图不再列出，历史和重试回执仍在", async () => {
    const h = await harness();
    const dotId = await seedDot(h);
    await h.sink.user({
      type: "dot.session.rotated",
      payload: { dotId, oldSessionId: null, newSession: { nonce: "abcd1234", systemPrompt: "sys", tools: [] } },
    });
    const path = `${API}/dots/${dotId}/archive`;
    const { token } = await h.activeToken("admin");
    const body = { commandId: "archive-1", confirm: true };
    expect((await h.bearer("POST", path, token, { body })).status).toBe(403);
    expect((await h.request("POST", path, { body: { commandId: "archive-no-confirm" } })).status).toBe(400);
    expect((await h.request("POST", path, { body })).status).toBe(200);
    expect((await h.request("POST", path, { body })).status).toBe(200);
    const get = async (suffix: string) => (await h.request("GET", `${API}/dots${suffix}`)).json();
    expect(await get("")).toMatchObject({ items: [] });
    expect(await get("/hierarchy")).toMatchObject({ specialists: [] });
    expect(await get("?archived=true")).toMatchObject({ items: [{ id: dotId, archivedAt: h.clock.now(), contextWindow: null, compactionTrigger: null }] });
    expect(await get(`/${dotId}/sessions`)).toMatchObject({ items: [{ dotId, status: "ended", systemPrompt: "sys" }] });
  });
});

describe("认证顺序（5.4）", () => {
  it("查询串里有 token=、access_token= 的一律 400，带 Cookie 也一样；/mcp 也挡", async () => {
    const h = await harness();
    expect((await h.request("GET", `${API}/dots?token=odt_x`)).status).toBe(400);
    expect((await h.request("GET", `${API}/events?access_token=abc`)).status).toBe(400);
    expect((await h.request("POST", "/mcp?token=x", { cookie: null, origin: null })).status).toBe(400);
    // 只是名字像的参数不挡
    expect((await h.request("GET", `${API}/dots?tokens=1`)).status).toBe(200);
  });

  it("带 Bearer 的、领取、/mcp 带 Origin 的一律 403；不要 Origin", async () => {
    const h = await harness();
    const { token } = await h.activeToken("operate");
    expect((await h.bearer("GET", `${API}/dots`, token, { origin: "http://127.0.0.1:4100" })).status).toBe(403);
    expect((await h.claim("AAAA-BBBB-CCCC", { origin: "http://127.0.0.1:4100" })).status).toBe(403);
    expect((await h.mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "http://127.0.0.1:4100" })).status).toBe(403);
    // 不带 Origin 的写请求照常（网页会话的写请求仍要 Origin）
    const dotId = await seedDot(h);
    expect((await h.bearer("POST", `${API}/dots/${dotId}/messages`, token, { body: { commandId: "m1", text: "你好" } })).status).toBe(200);
    expect((await h.request("POST", `${API}/dots/${dotId}/messages`, { origin: null, body: { commandId: "m2", text: "x" } })).status).toBe(403);
  });

  it("Bearer 不对、没领取、吊销、过期：一律 401，带 WWW-Authenticate，不说是哪种；不看 Cookie", async () => {
    const h = await harness();
    const pending = await h.createToken("read");
    const exp = await h.activeToken("read", { expiresAt: new Date(h.clock.nowMs() + 60_000).toISOString() });
    const rev = await h.activeToken("read");
    await h.request("POST", `${API}/api-tokens/${rev.tokenId}/revoke`, { body: { commandId: "rv1" } });
    h.clock.advance(61_000);
    const tries = ["odt_" + "A".repeat(43), "garbage", `odt_${pending.pairingCode}`, exp.token, rev.token];
    for (const t of tries) {
      // 带着有效的 Cookie 也不行：有 Bearer 就只认令牌
      const res = await h.request("GET", `${API}/dots`, { origin: null, headers: { Authorization: `Bearer ${t}` } });
      expect(res.status, t.slice(0, 8)).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
      expect((await body(res)).error?.message).toBe("令牌无效");
    }
  });

  it("令牌专用的路由（self、stream-tickets）网页会话 403；self 给名字、档位、到期时间", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("read", { name: "看板脚本" });
    expect((await h.request("GET", `${API}/api-tokens/self`)).status).toBe(403);
    expect((await h.request("POST", `${API}/stream-tickets`, { body: {} })).status).toBe(403);
    const res = await h.bearer("GET", `${API}/api-tokens/self`, token);
    expect(await res.json()).toEqual({ tokenId, name: "看板脚本", scope: "read", expiresAt: null });
  });

  it("最后使用时间每分钟最多写一次", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("read");
    await h.bearer("GET", `${API}/dots`, token);
    const first = h.svc.lastUsedAt(tokenId);
    expect(first).toBe(h.clock.now());
    h.clock.advance(30_000);
    await h.bearer("GET", `${API}/dots`, token);
    expect(h.svc.lastUsedAt(tokenId)).toBe(first);
    h.clock.advance(31_000);
    await h.bearer("GET", `${API}/dots`, token);
    expect(h.svc.lastUsedAt(tokenId)).toBe(h.clock.now());
  });
});

describe("每条路由的档位（5.2、5.4、11.1）", () => {
  const ALL: readonly CommandRoute[] = [...COMMAND_ROUTES, ...RUNTIME_COMMAND_ROUTES];

  it("路由表：命令路由按 tokenScope，读路由只读，探测要管理档；令牌管理、网页会话、密钥库、数据目录整段只认网页；没登记的一律网页", () => {
    for (const r of ALL) {
      const want = /^\/(api-tokens|web-sessions|vault|data-dir)(\/|$)/.test(r.path) ? "web" : r.tokenScope;
      expect(routeAccess(r.method, concretePath(r)), `${r.method} ${r.path}`).toBe(want);
    }
    for (const p of [...READ_ROUTES, ...RUNTIME_READ_ROUTES]) expect(routeAccess("GET", API + p.replace(/:[A-Za-z]+/g, "x")), p).toBe("read");
    for (const r of PROBE_ROUTES) expect(routeAccess(r.method, concretePath(r))).toBe("admin");
    expect(routeAccess("GET", `${API}/api-tokens`)).toBe("web");
    expect(routeAccess("GET", `${API}/api-tokens/tok_x/activity`)).toBe("web");
    expect(routeAccess("POST", `${API}/api-tokens/tok_x/pairing-code`)).toBe("web");
    expect(routeAccess("POST", `${API}/api-tokens/claim`)).toBe("public");
    expect(routeAccess("GET", `${API}/api-tokens/self`)).toBe("token");
    expect(routeAccess("GET", `${API}/web-sessions`)).toBe("web");
    expect(routeAccess("DELETE", `${API}/web-sessions/abc`)).toBe("web");
    expect(routeAccess("GET", `${API}/vault`)).toBe("web");
    expect(routeAccess("POST", `${API}/vault/unlock`)).toBe("web");
    expect(routeAccess("GET", `${API}/data-dir`)).toBe("web");
    expect(routeAccess("POST", `${API}/stream-tickets`)).toBe("token");
    expect(routeAccess("GET", `${API}/events`)).toBe("read");
    expect(routeAccess("POST", `${API}/schedules/preview`)).toBe("admin");
    expect(routeAccess("GET", `${API}/dots/x/brain`)).toBe("read");
    expect(routeAccess("POST", `${API}/something-new`)).toBe("web");
    expect(routeAccess("GET", `${API}/something-new`)).toBe("web");
  });

  it("HTTP 层先挡一次：每条命令路由对每一档，档位不够的 403，不提交命令；够的交给决策函数", async () => {
    const h = await harness();
    const tokens = {} as Record<ApiTokenScope, string>;
    for (const s of ["read", "operate", "admin"] as const) tokens[s] = (await h.activeToken(s)).token;
    const rank = { read: 0, operate: 1, admin: 2 } as const;
    let n = 0;
    for (const r of ALL) {
      const access = routeAccess(r.method, concretePath(r));
      for (const s of ["read", "operate", "admin"] as const) {
        const before = h.sink.commands.length;
        const res = await h.bearer(r.method, concretePath(r), tokens[s], { body: { commandId: `scope-${++n}` } });
        const allowed = access !== "web" && access !== "token" && access !== "public" && rank[s] >= rank[access as ApiTokenScope];
        if (allowed) {
          expect(res.status, `${r.method} ${r.path} ${s}`).not.toBe(403);
        } else {
          expect(res.status, `${r.method} ${r.path} ${s}`).toBe(403);
          const e = (await body(res)).error!;
          expect(e.code).toBe(access === "web" ? "web_only" : "forbidden");
          expect(h.sink.commands.length).toBe(before);
        }
      }
    }
  });

  it("档位不够的说法；网页专属路由 403「这件事只能在网页上做」", async () => {
    const h = await harness();
    const ro = (await h.activeToken("read")).token;
    const op = (await h.activeToken("operate")).token;
    const admin = (await h.activeToken("admin")).token;
    const dotId = await seedDot(h);
    expect((await body(await h.bearer("POST", `${API}/dots/${dotId}/messages`, ro, { body: { commandId: "a", text: "x" } }))).error?.message).toBe("这个令牌是只读的");
    expect((await body(await h.bearer("POST", `${API}/dots`, op, { body: { commandId: "b", name: "x" } }))).error?.message).toBe("这个令牌没有管理权限");
    for (const [m, p] of [
      ["GET", `${API}/api-tokens`],
      ["POST", `${API}/api-tokens`],
      ["GET", `${API}/web-sessions`],
      ["GET", `${API}/vault`],
      ["POST", `${API}/maintenance/purge-leak`],
    ] as const) {
      const res = await h.bearer(m, p, admin, m === "GET" ? {} : { body: { commandId: "c" } });
      expect(res.status, p).toBe(403);
      expect((await body(res)).error).toMatchObject({ code: "web_only", message: "这件事只能在网页上做" });
    }
  });
});

describe("领取（5.3）", () => {
  it("建令牌的响应带配对码（XXXX-XXXX-XXXX、5 分钟）；领取不分大小写、忽略 - 和空格；收件箱有一条「已被领取」；库里只有哈希", async () => {
    const h = await harness();
    const t = await h.createToken("operate", { name: "终端 Claude" });
    expect(t.pairingCode).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    const list = (await body(await h.request("GET", `${API}/api-tokens`))).items as Record<string, unknown>[];
    expect(list[0]).toMatchObject({ id: t.tokenId, status: "pending", pairingExpiresAt: new Date(h.clock.nowMs() + API_PAIRING_TTL_MS).toISOString() });
    expect(list[0]).not.toHaveProperty("tokenHash");
    const typed = ` ${t.pairingCode.toLowerCase().replace(/-/g, " ")} `;
    const res = await h.claim(typed);
    expect(res.status).toBe(200);
    const v = await body(res);
    expect(v).toMatchObject({ tokenId: t.tokenId, name: "终端 Claude", scope: "operate", expiresAt: null });
    expect(String(v.token)).toMatch(/^odt_[A-Za-z0-9_-]{43}$/);
    const stored = h.store.get("apiTokens", t.tokenId)!;
    expect(stored.status).toBe("active");
    expect(JSON.stringify(h.store.stored)).not.toContain(String(v.token));
    expect(JSON.stringify([...h.store.receipts.values()])).not.toContain(String(v.token));
    expect(JSON.stringify([...h.store.receipts.values()])).not.toContain(t.pairingCode.replace(/-/g, ""));
    expect(h.store.find("notifications", { kind: "api_token_claimed" })).toHaveLength(1);
    // 领取的命令是 actor=client、编号 cmd:ext:<id>:claim
    expect(h.sink.commands.at(-1)).toMatchObject({ actor: "client", commandId: `cmd:ext:${t.tokenId}:claim` });
  });

  it("同一个配对码再用 409；吊销了再领 409；过期（5 分钟）、不认识的 403；重新生成后旧的作废", async () => {
    const h = await harness();
    const a = await h.createToken("read");
    expect((await h.claim(a.pairingCode)).status).toBe(200);
    expect((await h.claim(a.pairingCode)).status).toBe(409);
    const b = await h.createToken("read");
    await h.request("POST", `${API}/api-tokens/${b.tokenId}/revoke`, { body: { commandId: "rv-b" } });
    expect((await h.claim(b.pairingCode)).status).toBe(409);
    const c = await h.createToken("read");
    h.clock.advance(API_PAIRING_TTL_MS);
    expect((await h.claim(c.pairingCode)).status).toBe(403);
    const d = await h.createToken("read");
    const regen = await h.request("POST", `${API}/api-tokens/${d.tokenId}/pairing-code`, { body: {} });
    const fresh = (await body(regen)).pairingCode as string;
    expect(fresh).not.toBe(d.pairingCode);
    expect((await h.claim(d.pairingCode)).status).toBe(403);
    expect((await h.claim(fresh)).status).toBe(200);
    // 领取过的不能再生成
    expect((await h.request("POST", `${API}/api-tokens/${d.tokenId}/pairing-code`, { body: {} })).status).toBe(409);
    expect((await h.request("POST", `${API}/api-tokens/tok_nope/pairing-code`, { body: {} })).status).toBe(404);
  });

  it("必须是 application/json；没有 code 400；不计入失败次数", async () => {
    const h = await harness();
    const res = await h.request("POST", `${API}/api-tokens/claim`, { cookie: null, origin: null, body: "code=x", headers: { "Content-Type": "text/plain" } });
    expect(res.status).toBe(400);
    expect((await h.claim("")).status).toBe(400);
  });

  it("限流：一分钟内失败超过 10 次，这一分钟剩下的时间都回 429（对的配对码也一样）；过了一分钟恢复", async () => {
    const h = await harness();
    const t = await h.createToken("read");
    for (let i = 0; i < 11; i++) expect((await h.claim("2222-2222-2222")).status).toBe(403);
    expect((await h.claim(t.pairingCode)).status).toBe(429);
    h.clock.advance(59_000);
    expect((await h.claim(t.pairingCode)).status).toBe(429);
    h.clock.advance(1_000);
    expect((await h.claim(t.pairingCode)).status).toBe(200);
  });

  it("配对码：字符表 32 个、取模不偏；格式不对的不认", () => {
    expect(PAIRING_CODE_ALPHABET).toHaveLength(32);
    expect(256 % PAIRING_CODE_ALPHABET.length).toBe(0);
    expect(normalizePairingCode("abcd-efgh-jkmn")).toBe("ABCDEFGHJKMN");
    expect(normalizePairingCode("ABCD-EFGH-IJKL")).toBeNull(); // I、L 不在字符表里
    expect(normalizePairingCode("ABCD-EFGH")).toBeNull();
  });
});

describe("令牌的命令（5.4）", () => {
  it("actor=client、编号 cmd:ext:<tokenId>:api:<你给的>，响应给回原来的 commandId；同一个再来返回原结果", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("operate", { name: "脚本" });
    const dotId = await seedDot(h);
    const r1 = await h.bearer("POST", `${API}/dots/${dotId}/messages`, token, { body: { commandId: "hello-1", text: "你好" } });
    const v1 = await body(r1);
    expect(v1.commandId).toBe("hello-1");
    expect(h.sink.commands.at(-1)).toMatchObject({ actor: "client", commandId: `cmd:ext:${tokenId}:api:hello-1` });
    const r2 = await h.bearer("POST", `${API}/dots/${dotId}/messages`, token, { body: { commandId: "hello-1", text: "你好" } });
    expect((await body(r2)).sequence).toBe(v1.sequence);
    const sent = h.store.find("deliveries", { dotId }).filter((d) => d.attrs.via_client === "脚本");
    expect(sent).toHaveLength(1);
  });

  it("你给的 commandId 不能以 cmd: 开头（网页和令牌都是；网页的测试前缀 cmd:test: 除外）；令牌的最长 400 字", async () => {
    const h = await harness();
    const { token } = await h.activeToken("operate");
    const dotId = await seedDot(h);
    const send = (id: string, viaToken: boolean) =>
      viaToken
        ? h.bearer("POST", `${API}/dots/${dotId}/messages`, token, { body: { commandId: id, text: "x" } })
        : h.request("POST", `${API}/dots/${dotId}/messages`, { body: { commandId: id, text: "x" } });
    expect((await send("cmd:wd:schedule_due:x:1", true)).status).toBe(400);
    expect((await send("cmd:ext:tok_other:api:x", true)).status).toBe(400);
    expect((await send("cmd:test:1", true)).status).toBe(400);
    expect((await send("cmd:wd:x", false)).status).toBe(400);
    expect((await send("cmd:test:web-1", false)).status).toBe(200);
    expect((await send("a".repeat(401), true)).status).toBe(400);
    expect((await send("a".repeat(400), true)).status).toBe(200);
    // Idempotency-Key 头一样
    const res = await h.bearer("POST", `${API}/dots/${dotId}/retry`, token, { headers: { "Idempotency-Key": "cmd:x" } });
    expect(res.status).toBe(400);
  });

  it("每个令牌每分钟最多 60 条命令，超出 429；读不限；别的令牌不受影响", async () => {
    const h = await harness();
    const a = await h.activeToken("operate");
    const b = await h.activeToken("operate");
    for (let i = 0; i < 60; i++) expect((await h.bearer("POST", `${API}/dots/dot_nope/retry`, a.token, { body: { commandId: `r${i}` } })).status).toBe(404);
    const over = await h.bearer("POST", `${API}/dots/dot_nope/retry`, a.token, { body: { commandId: "r60" } });
    expect(over.status).toBe(429);
    expect((await body(over)).error?.code).toBe("busy");
    expect((await h.bearer("GET", `${API}/dots`, a.token)).status).toBe(200);
    expect((await h.bearer("POST", `${API}/dots/dot_nope/retry`, b.token, { body: { commandId: "b1" } })).status).toBe(404);
    h.clock.advance(60_000);
    expect((await h.bearer("POST", `${API}/dots/dot_nope/retry`, a.token, { body: { commandId: "r61" } })).status).toBe(404);
  });

  it("排队期间被吊销：决策函数拒绝（invalid_token），HTTP 回 401", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("operate");
    const dotId = await seedDot(h);
    // 认证之后、提交之前吊销：把提交拦一下
    const submit = h.sink.submit.bind(h.sink);
    h.sink.submit = async (cmd) => {
      if (cmd.actor === "client") await h.sink.user({ type: "api_token.revoke", payload: { tokenId } });
      h.sink.submit = submit;
      return submit(cmd);
    };
    const res = await h.bearer("POST", `${API}/dots/${dotId}/messages`, token, { body: { commandId: "late", text: "x" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
  });
});

describe("事件流（5.5）", () => {
  it("Bearer 直接连；令牌连的流不推 api_token.*，网页的流推但没有哈希", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("read");
    const after = h.store.lastSequence();
    const viaToken = await h.bearer("GET", `${API}/events?after=${after}`, token);
    expect(viaToken.status).toBe(200);
    const web = await h.request("GET", `${API}/events?after=${after}`);
    const tr = new SseReader(viaToken.body!);
    const wr = new SseReader(web.body!);
    expect((await tr.frames(1))[0]!.event).toBe("synchronized");
    expect((await wr.frames(1))[0]!.event).toBe("synchronized");
    await h.request("PATCH", `${API}/api-tokens/${tokenId}`, { body: { commandId: "rename", name: "新名字" } });
    const dotId = await seedDot(h);
    const wf = await wr.frames(2);
    expect(wf.map((f) => JSON.parse(f.data!).body.type)).toEqual(["api_token.updated", "dot.created"]);
    expect(JSON.parse(wf[0]!.data!).body.payload).not.toHaveProperty("tokenHash");
    const tf = await tr.frames(1);
    expect(JSON.parse(tf[0]!.data!).body).toMatchObject({ type: "dot.created", payload: { id: dotId } });
    await tr.cancel();
    await wr.cancel();
  });

  it("临时凭证：60 秒内用一次；复用、过期都 401；网页会话拿不到；带令牌的长期令牌不进地址", async () => {
    const h = await harness();
    const { token } = await h.activeToken("read");
    const t1 = (await body(await h.bearer("POST", `${API}/stream-tickets`, token, { body: {} }))) as { ticket: string; expiresAt: string };
    expect(t1.ticket).toMatch(/^ods_[A-Za-z0-9_-]{43}$/);
    expect(t1.expiresAt).toBe(new Date(h.clock.nowMs() + STREAM_TICKET_TTL_MS).toISOString());
    const s1 = await h.request("GET", `${API}/events?ticket=${t1.ticket}`, { cookie: null, origin: null });
    expect(s1.status).toBe(200);
    await s1.body!.cancel();
    expect((await h.request("GET", `${API}/events?ticket=${t1.ticket}`, { cookie: null, origin: null })).status).toBe(401);
    const t2 = (await body(await h.bearer("POST", `${API}/stream-tickets`, token, { body: {} }))) as { ticket: string };
    h.clock.advance(STREAM_TICKET_TTL_MS);
    expect((await h.request("GET", `${API}/events?ticket=${t2.ticket}`, { cookie: null, origin: null })).status).toBe(401);
    // 临时凭证只能用在事件流上
    const t3 = (await body(await h.bearer("POST", `${API}/stream-tickets`, token, { body: {} }))) as { ticket: string };
    expect((await h.request("GET", `${API}/dots?ticket=${t3.ticket}`, { cookie: null, origin: null })).status).toBe(401);
    // 带 Origin 用临时凭证：403
    expect((await h.request("GET", `${API}/events?ticket=${t3.ticket}`, { cookie: null })).status).toBe(403);
  });

  it("吊销：开着的流马上关掉，连接表清空，之后的请求 401；临时凭证跟着作废", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("read");
    const ticket = ((await body(await h.bearer("POST", `${API}/stream-tickets`, token, { body: {} }))) as { ticket: string }).ticket;
    const res = await h.bearer("GET", `${API}/events?after=${h.store.lastSequence()}`, token);
    const reader = new SseReader(res.body!);
    expect((await reader.frames(1))[0]!.event).toBe("synchronized");
    expect(h.svc.connectionCount(tokenId)).toBe(1);
    const started = Date.now();
    await h.request("POST", `${API}/api-tokens/${tokenId}/revoke`, { body: { commandId: "rv" } });
    await expect(reader.frames(1)).rejects.toThrow("SSE 流已结束");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(h.svc.connectionCount(tokenId)).toBe(0);
    expect((await h.bearer("GET", `${API}/dots`, token)).status).toBe(401);
    expect((await h.request("GET", `${API}/events?ticket=${ticket}`, { cookie: null, origin: null })).status).toBe(401);
  });

  it("过期：巡检（每秒一次）断开过期令牌的流；没开成的流不占连接表", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("read", { expiresAt: new Date(h.clock.nowMs() + 10_000).toISOString() });
    expect((await h.bearer("GET", `${API}/events?after=abc`, token)).status).toBe(400);
    expect(h.svc.connectionCount(tokenId)).toBe(0);
    const res = await h.bearer("GET", `${API}/events?after=${h.store.lastSequence()}`, token);
    const reader = new SseReader(res.body!);
    expect((await reader.frames(1))[0]!.event).toBe("synchronized");
    h.tokenScheduler.tick();
    expect(h.svc.connectionCount(tokenId)).toBe(1);
    h.clock.advance(10_000);
    h.tokenScheduler.tick();
    await expect(reader.frames(1)).rejects.toThrow("SSE 流已结束");
    expect(h.svc.connectionCount(tokenId)).toBe(0);
  });

  it("平台关闭：所有连接断开", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("read");
    const reader = new SseReader((await h.bearer("GET", `${API}/events?after=${h.store.lastSequence()}`, token)).body!);
    expect((await reader.frames(1))[0]!.event).toBe("synchronized");
    await h.svc.stop();
    await expect(reader.frames(1)).rejects.toThrow("SSE 流已结束");
    expect(h.svc.connectionCount(tokenId)).toBe(0);
  });
});

describe("令牌页（5.7、5.11、11.1）", () => {
  it("列表带最后使用时间、是否过期，不带哈希；最近的命令来自回执", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("operate");
    await h.bearer("GET", `${API}/dots`, token);
    const items = (await body(await h.request("GET", `${API}/api-tokens`))).items as Record<string, unknown>[];
    expect(items[0]).toMatchObject({ id: tokenId, status: "active", lastUsedAt: h.clock.now(), expired: false, pairingExpiresAt: null });
    expect(items[0]).not.toHaveProperty("tokenHash");
    const t = h.store.get("apiTokens", tokenId)!;
    expect(apiTokenView({ ...t, expiresAt: "2025-01-01T00:00:00.000Z" }, h.svc, h.clock.now()).expired).toBe(true);
    // 没接上回执的内存实现：空列表
    expect((await body(await h.request("GET", `${API}/api-tokens/${tokenId}/activity`))).items).toEqual([]);
    expect((await h.request("GET", `${API}/api-tokens/tok_nope/activity`)).status).toBe(404);
  });

  it("网页会话：列出、标出当前这个、吊销后要重新配对", async () => {
    const h = await harness();
    const items = (await body(await h.request("GET", `${API}/web-sessions`))).items as { id: string; current: boolean }[];
    expect(items).toHaveLength(1);
    expect(items[0]!.current).toBe(true);
    expect(items[0]!.id).toMatch(/^[0-9a-f]{16}$/);
    // 列表里的编号不是查库用的哈希
    expect([...h.sessions.rows.keys()][0]).not.toContain(items[0]!.id);
    expect((await h.request("DELETE", `${API}/web-sessions/nope`)).status).toBe(404);
    expect((await h.request("DELETE", `${API}/web-sessions/${items[0]!.id}`)).status).toBe(200);
    expect((await h.request("GET", `${API}/dots`)).status).toBe(401);
  });
});

describe("日志里查不到令牌原文（5.7、12.2）", () => {
  it("每条失败路径：认证失败只记一条汇总（次数），不带令牌、配对码、临时凭证", async () => {
    const h = await harness();
    const { token } = await h.activeToken("read");
    const t = await h.createToken("read");
    const ticket = ((await body(await h.bearer("POST", `${API}/stream-tickets`, token, { body: {} }))) as { ticket: string }).ticket;
    const wrong = `odt_${"Z".repeat(43)}`;
    for (let i = 0; i < 5; i++) await h.bearer("GET", `${API}/dots`, wrong);
    await h.bearer("GET", `${API}/dots?access_token=${token}`, token);
    await h.request("GET", `${API}/events?ticket=${ticket}`, { cookie: null, origin: null });
    await h.request("GET", `${API}/events?ticket=${ticket}`, { cookie: null, origin: null });
    await h.claim("2222-3333-4444");
    await h.bearer("GET", `${API}/dots`, token, { origin: "http://evil.example" });
    h.clock.advance(60_000);
    await h.bearer("GET", `${API}/dots`, wrong);
    h.tokenScheduler.tick();
    const all = JSON.stringify(h.logs);
    for (const secret of [token, wrong, ticket, t.pairingCode, t.pairingCode.replace(/-/g, "")]) expect(all).not.toContain(secret);
    const summaries = h.logs.filter((l) => l.msg === "外部程序的令牌认证失败");
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.length).toBeLessThanOrEqual(2);
    expect(summaries.every((l) => Object.keys(l.fields as object).join() === "count")).toBe(true);
  });

  it("SSE 帧也看一眼：令牌原文不在任何事件里", async () => {
    const h = await harness();
    const { token } = await h.activeToken("operate");
    const res = await h.request("GET", `${API}/events?after=0`);
    const reader = new SseReader(res.body!);
    const frames = await reader.frames(3);
    expect(JSON.stringify(frames)).not.toContain(token);
    expect(JSON.stringify(frames)).not.toContain("tokenHash");
    expect(parseFrames("").length).toBe(0);
    await reader.cancel();
  });
});
