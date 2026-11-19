// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 135（m5-spec 12.4、5.5）：事件流的临时凭证。
// - 带令牌 POST /stream-tickets 拿 ods_…，60 秒内用 GET /events?ticket= 连一次，用掉作废；过期、复用都 401；
// - 临时凭证不是令牌：当 Bearer 用、拿去别的接口都不认；网页的 Cookie 拿不到临时凭证；
// - 令牌连的流（带令牌的、用临时凭证的）不推 api_token.* 事件：补发的和实时的都不推；网页的流照推，但没有哈希。
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";
import { activeToken, bearer, browser, createToken, send, Sse } from "./m5-d-token-helpers.ts";

let s: Scenario | null = null;
const streams: Sse[] = [];
afterEach(async () => {
  for (const c of streams.splice(0)) c.close();
  await s?.close();
  s = null;
});

const SEC = 1000;
const q = (t: string) => encodeURIComponent(t);

test("场景 135：临时凭证 60 秒内用一次；复用、过期都 401；不是令牌，别处不认", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const ro = await activeToken(web, sc, "read", "看板");

  const got = await bearer(sc, ro.token, "POST", "/stream-tickets", { commandId: "tk-1" });
  expect(got.status).toBe(200);
  const ticket = got.json.ticket as string;
  expect(ticket).toMatch(/^ods_[A-Za-z0-9_-]{43}$/);
  const left = Date.parse(got.json.expiresAt) - sc.clock!.nowMs();
  expect(left).toBeGreaterThan(59 * SEC);
  expect(left).toBeLessThanOrEqual(60 * SEC);
  // 网页的 Cookie 拿不到（这个接口给外部程序用）
  expect((await web.command("POST", "/stream-tickets")).status).toBe(403);

  const after = sc.app.store.lastSequence();
  const c = await Sse.open(sc, `/api/v1/events?after=${after}&ticket=${q(ticket)}`, {}, streams);
  expect(c.status).toBe(200);
  await c.untilEvent("synchronized");
  // 复用：401（第一条流还开着也一样）
  const reuse = await Sse.open(sc, `/api/v1/events?after=${after}&ticket=${q(ticket)}`, {}, streams);
  expect(reuse.status).toBe(401);
  expect(c.ended).toBe(false);

  // 过期：60 秒没用就作废
  const t2 = (await bearer(sc, ro.token, "POST", "/stream-tickets", { commandId: "tk-2" })).json.ticket as string;
  await sc.advance(60 * SEC);
  expect((await Sse.open(sc, `/api/v1/events?after=${after}&ticket=${q(t2)}`, {}, streams)).status).toBe(401);
  // 59 秒内用的照常
  const t3 = (await bearer(sc, ro.token, "POST", "/stream-tickets", { commandId: "tk-3" })).json.ticket as string;
  await sc.advance(59 * SEC);
  const c3 = await Sse.open(sc, `/api/v1/events?after=${after}&ticket=${q(t3)}`, {}, streams);
  expect(c3.status).toBe(200);
  await c3.untilEvent("synchronized");

  // 不是令牌：当 Bearer 用 401；拿去别的接口不认（只在 /events 上认）
  const t4 = (await bearer(sc, ro.token, "POST", "/stream-tickets", { commandId: "tk-4" })).json.ticket as string;
  expect((await bearer(sc, t4, "GET", "/dots")).status).toBe(401);
  expect((await send(sc, "GET", `/api/v1/dots?ticket=${q(t4)}`)).status).toBe(401);
  // 拿临时凭证换临时凭证也不行：没带令牌的 POST 照网页的规则要 Origin，403
  const chained = await send(sc, "POST", `/api/v1/stream-tickets?ticket=${q(t4)}`, { body: { commandId: "tk-5" } });
  expect(chained.status).toBe(403);
  expect(chained.text).not.toContain("ods_");
  // 带 Origin 用临时凭证 403（令牌请求不能带 Origin）
  expect((await Sse.open(sc, `/api/v1/events?after=${after}&ticket=${q(t4)}`, { Origin: web.origin }, streams)).status).toBe(403);
});

test("场景 135：令牌连的流不推 api_token.* 事件（补发的、实时的都不推）；网页的流照推，但没有哈希", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const ro = await activeToken(web, sc, "read", "看板");
  const ticket = (await bearer(sc, ro.token, "POST", "/stream-tickets", { commandId: "tk" })).json.ticket as string;

  // 从头补发：库里已经有建令牌、领取的事件
  expect(sc.events("api_token.updated").length).toBeGreaterThan(0);
  const viaTicket = await Sse.open(sc, `/api/v1/events?after=0&ticket=${q(ticket)}`, {}, streams);
  const viaBearer = await Sse.open(sc, "/api/v1/events?after=0", { Authorization: `Bearer ${ro.token}` }, streams);
  const viaWeb = await Sse.open(sc, "/api/v1/events?after=0", { Cookie: web.cookie }, streams);
  for (const c of [viaTicket, viaBearer, viaWeb]) {
    expect(c.status).toBe(200);
    await c.untilEvent("synchronized");
  }

  // 实时：再建一个令牌、改一条设置
  await createToken(web, "operate", "第二个");
  await web.command("PATCH", "/settings", { patch: { runaway: { toolCallsPerBatch: 13 } } });
  const last = sc.app.store.lastSequence();
  for (const c of [viaTicket, viaBearer]) {
    await c.until(() => c.events().some((e) => e.body.type === "settings.updated"));
    expect(c.events().filter((e) => e.body.type.startsWith("api_token."))).toEqual([]);
    expect(c.events().length).toBeGreaterThan(0);
  }
  await viaWeb.until(() => viaWeb.events().some((e) => e.sequence === last));
  const tokenEvents = viaWeb.events().filter((e) => e.body.type === "api_token.updated");
  expect(tokenEvents.map((e) => e.body.payload.name)).toContain("第二个");
  for (const e of tokenEvents) expect(e.body.payload).not.toHaveProperty("tokenHash");
  // 令牌的流的事件编号有空洞（被藏的那些），和网页的流对得上
  const hidden = new Set(tokenEvents.map((e) => e.sequence));
  expect(viaTicket.events().map((e) => e.sequence)).toEqual(viaWeb.events().map((e) => e.sequence).filter((n) => !hidden.has(n) && n <= Math.max(...viaTicket.events().map((x) => x.sequence))));
});
