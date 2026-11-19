// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 130（m5-spec 12.4、5.1、5.3）：你在网页上建令牌 → 外部程序用配对码领取 → 收件箱"令牌「名字」已被领取" → 用令牌读；
// 同一个配对码再用 409；所有领取请求合计一分钟内失败超过 10 次，这一分钟剩下的时间都回 429。
// 令牌原文只在领取的响应里出现一次：库里只存哈希（任何一张表里都找不到原文），列表和事件流里连哈希也没有。
import { createHash } from "node:crypto";
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";
import { activeToken, bearer, browser, claim, createToken, Sse, tool } from "./m5-d-token-helpers.ts";

let s: Scenario | null = null;
const streams: Sse[] = [];
afterEach(async () => {
  for (const c of streams.splice(0)) c.close();
  await s?.close();
  s = null;
});

const MIN = 60_000;
const CODE_RE = /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;

/** 库里所有表的所有行（找令牌原文用）。 */
function everyRow(sc: Scenario): string {
  const tables = sc.app.db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map((t) => JSON.stringify(sc.app.db.raw.prepare(`SELECT * FROM "${t.name}"`).all())).join("\n");
}

test("场景 130：建令牌 → 配对码领取 → 收件箱「已被领取」→ 用令牌读；同一个配对码再用 409；库里只有哈希", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);

  const t = await createToken(web, "read", "终端 Claude");
  expect(t.pairingCode).toMatch(CODE_RE);
  // 手动时钟每读一次走 1 毫秒
  const left = Date.parse(t.pairingExpiresAt) - sc.clock!.nowMs();
  expect(left).toBeGreaterThan(5 * MIN - 1000);
  expect(left).toBeLessThanOrEqual(5 * MIN);
  const listed = await web.call("GET", "/api-tokens");
  expect(listed.status).toBe(200);
  expect(listed.json.items[0]).toMatchObject({ id: t.tokenId, name: "终端 Claude", scope: "read", status: "pending", lastUsedAt: null });
  expect(listed.json.items[0]).not.toHaveProperty("tokenHash");
  // 领取前令牌还不能用：没有任何通知
  expect(sc.find("notifications", { kind: "api_token_claimed" })).toHaveLength(0);

  // 外部程序领取：不带 Cookie、不带 Origin；配对码大小写、短横线都不讲究
  const got = await claim(sc, t.pairingCode.toLowerCase().replaceAll("-", ""));
  expect(got.status).toBe(200);
  expect(got.json).toMatchObject({ tokenId: t.tokenId, name: "终端 Claude", scope: "read", expiresAt: null });
  const token = got.json.token as string;
  expect(token).toMatch(/^odt_[A-Za-z0-9_-]{43}$/);
  expect(got.headers.get("cache-control")).toBe("no-store");

  // 收件箱："令牌「终端 Claude」已被领取"
  await sc.settle();
  const n = sc.find("notifications", { kind: "api_token_claimed" });
  expect(n).toHaveLength(1);
  expect(n[0]!.title).toBe("令牌「终端 Claude」已被领取");
  expect(sc.get("apiTokens", t.tokenId)).toMatchObject({ status: "active", tokenHash: createHash("sha256").update(token).digest("hex") });

  // 用令牌读
  const dots = await bearer(sc, token, "GET", "/dots");
  expect(dots.status).toBe(200);
  expect((dots.json.items as { id: string }[]).map((d) => d.id)).toContain(sc.dotId);
  const self = await bearer(sc, token, "GET", "/api-tokens/self");
  expect(self.json).toMatchObject({ tokenId: t.tokenId, name: "终端 Claude", scope: "read", expiresAt: null });
  // 网页列表上看得到最后使用时间
  expect((await web.call("GET", "/api-tokens")).json.items[0].lastUsedAt).not.toBeNull();

  // 同一个配对码再用：409，不发第二个令牌
  const again = await claim(sc, t.pairingCode);
  expect(again.status).toBe(409);
  expect(again.text).not.toContain("odt_");
  expect(sc.find("notifications", { kind: "api_token_claimed" })).toHaveLength(1);

  // 原文只出现在领取的响应里：库里任何一张表都没有（只有哈希）；网页的事件流里连哈希也没有
  const rows = everyRow(sc);
  expect(rows).not.toContain(token);
  expect(rows).toContain(createHash("sha256").update(token).digest("hex"));
  const stream = await Sse.open(sc, "/api/v1/events?after=0", { Cookie: web.cookie }, streams);
  await stream.untilEvent("synchronized");
  const tokenEvents = stream.events().filter((e) => e.body.type === "api_token.updated");
  expect(tokenEvents.length).toBeGreaterThan(0);
  for (const e of tokenEvents) expect(e.body.payload).not.toHaveProperty("tokenHash");
  expect(stream.frames.map((f) => f.data).join("\n")).not.toContain(createHash("sha256").update(token).digest("hex"));
});

test("场景 130：配对码 5 分钟后过期（403），网页上重新生成一个就能领；已领取的不能再生成", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const t = await createToken(web, "operate", "过期的");
  await sc.advance(5 * MIN);
  const late = await claim(sc, t.pairingCode);
  expect(late.status).toBe(403);
  expect(late.json.error.message).toBe("配对码不对或已过期");
  expect(sc.get("apiTokens", t.tokenId).status).toBe("pending");

  const fresh = await web.command("POST", `/api-tokens/${t.tokenId}/pairing-code`);
  expect(fresh.status).toBe(200);
  expect(fresh.json.pairingCode).toMatch(CODE_RE);
  expect(fresh.json.pairingCode).not.toBe(t.pairingCode);
  // 旧的那个照样不行
  expect((await claim(sc, t.pairingCode)).status).toBe(403);
  expect((await claim(sc, fresh.json.pairingCode)).status).toBe(200);
  expect((await web.command("POST", `/api-tokens/${t.tokenId}/pairing-code`)).status).toBe(409);
});

test("场景 130：连错 11 次之后这一分钟剩下的时间都回 429（对的配对码也一样），一分钟后恢复", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const t = await createToken(web, "read", "限流");
  for (let i = 0; i < 11; i++) {
    const r = await claim(sc, `WRNG-CODE-${String(i).padStart(4, "2")}`);
    expect(r.status, `第 ${i + 1} 次`).toBe(403);
  }
  const blocked = await claim(sc, t.pairingCode);
  expect(blocked.status).toBe(429);
  expect(blocked.json.error.code).toBe("busy");
  expect(sc.get("apiTokens", t.tokenId).status).toBe("pending");
  // 被挡的这段时间里配对码没有作废；一分钟后能领
  await sc.advance(MIN);
  const ok = await claim(sc, t.pairingCode);
  expect(ok.status).toBe(200);
  // 别的令牌不受影响：领取后照常读
  const other = await activeToken(web, sc, "read", "另一个");
  expect((await bearer(sc, other.token, "GET", "/dots")).status).toBe(200);
});

/** 等令牌服务的连接表里有 n 条这个令牌的连接（最多等 5 秒）。 */
async function connections(sc: Scenario, tokenId: string, n: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (sc.app.apiTokens.connectionCount(tokenId) !== n) {
    if (Date.now() > deadline) throw new Error(`连接数一直不是 ${n}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("场景 130：重启：令牌在库里照常可用；配对码、临时凭证在内存里，作废；在等的 opendots_wait 随关闭结束", async () => {
  s = await Scenario.create({ http: true });
  let sc = s;
  let web = await browser(sc);
  const a = await activeToken(web, sc, "read", "重启前领的");
  const b = await createToken(web, "operate", "重启前没领的");
  const ticket = (await bearer(sc, a.token, "POST", "/stream-tickets", { commandId: "tk" })).json.ticket as string;
  const waiting = tool(sc, a.token, "opendots_wait", { timeoutSec: 50 }).then(
    (r) => r.text,
    (e: unknown) => String((e as Error).message),
  );
  await connections(sc, a.tokenId, 1);

  s = await sc.restart({ app: { port: 0 } });
  sc = s;
  // 在等的那个随关闭立即结束，不会挂到 50 秒。app.ts 的 stop() 先关 HTTP 服务（closeAllConnections）再停令牌服务，
  // 所以真端口上收到的是连接被关，而不是「OpenDots 正在关闭」这句（令牌服务先停时返回这句，见 m5-d-mcp.test.ts）。
  const ended = await waiting;
  expect(["OpenDots 正在关闭", "fetch failed"]).toContain(ended);

  web = await browser(sc);
  expect((await bearer(sc, a.token, "GET", "/dots")).status).toBe(200);
  expect((await claim(sc, b.pairingCode)).status).toBe(403);
  expect((await Sse.open(sc, `/api/v1/events?ticket=${encodeURIComponent(ticket)}`, {}, streams)).status).toBe(401);
  // 网页上重新生成配对码就能领
  const fresh = await web.command("POST", `/api-tokens/${b.tokenId}/pairing-code`);
  expect((await claim(sc, fresh.json.pairingCode)).status).toBe(200);
  // 最后使用时间存在库里，重启后还在
  const listed = (await web.call("GET", "/api-tokens")).json.items as { id: string; lastUsedAt: string | null }[];
  expect(listed.find((t) => t.id === a.tokenId)!.lastUsedAt).not.toBeNull();
});
