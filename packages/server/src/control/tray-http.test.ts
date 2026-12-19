// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道和 HTTP 接起来（m6-spec 5.6、5.8、6.3、10.1，不变量 1、11、12）：
// - 核对式配对：托盘的 open（没有会话）、pairing 开窗口，回不带码的 /pair；配对页 POST /pair/requests 拿 6 位数字、等待凭证（只在 Cookie 里），
//   托盘收到 pair.confirm，回 pair.answer；页面带凭证来取会话 Cookie。窗口外拒绝、不弹窗；两个申请都作废；超时；限频；Host、Origin；
//   等待凭证只给本页；跨站、同站（Sec-Fetch-Site）的一律拒绝；6 位数字、等待凭证不进日志和错误信息；终端模式照旧。
//   窗口开着时被限频：窗口作废，托盘收到"可能有程序在冒充"（审查 P2）。
// - 事件流按认证方式数在线连接；"已锁定"的气泡等 15 秒宽限，宽限里网页连上过就不发（审查 N1）。
// - TrayServices.trayInfo（GET /system 的 tray）。
// - /autostart 经控制通道转给托盘，2 秒没回、没有托盘是 unsupported；只给网页会话；locked 时也能用，maintenance 回 503。
import { type AutostartInfo, type Gate, type ServiceMessage } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import type { ApiTokenService } from "../http/api-tokens.ts";
import { PAGE_CSP, createHttpApp } from "../http/app.ts";
import { PAIR_NO_WINDOW_MESSAGE, PAIR_WAIT_COOKIE, readSessionToken, sessionHashOf } from "../http/auth.ts";
import type { AutostartJudge } from "../http/autostart.ts";
import { BASE, PORT, SseReader, makeHarness, type Harness } from "../http/test-helpers.ts";
import { AUTOSTART_TIMEOUT_MS } from "./autostart-link.ts";
import { ControlChannel, type ControlLog } from "./channel.ts";
import type { EarlyControl } from "./early.ts";
import { registerServiceHandlers, type HandlerService } from "./handlers.ts";
import { PAIR_FAILURE_LIMIT, PAIR_REQUEST_TTL_MS, PAIR_WINDOW_MS } from "./pairing.ts";
import { LOCKED_GRACE_MS, TRAY_NOTIFY_TEXT } from "./notify.ts";
import { WEB_REFUSAL_TEXT } from "../runtime/autostart.ts";
import { ManualTimers } from "./test-timers.ts";

function fakeOut(): EarlyControl & { sent: ServiceMessage[]; close(): void } {
  const closedFns: (() => void)[] = [];
  let closed = false;
  const o = {
    sent: [] as ServiceMessage[],
    send(m: ServiceMessage) {
      if (!closed) o.sent.push(m);
    },
    async flush() {},
    get outputClosed() {
      return closed;
    },
    onOutputClosed(fn: () => void) {
      if (closed) fn();
      else closedFns.push(fn);
    },
    close() {
      closed = true;
      for (const fn of closedFns.splice(0)) fn();
    },
  };
  return o;
}

interface LogLine {
  level: string;
  msg: string;
  extra?: Record<string, unknown> | undefined;
}

function recorder(): ControlLog & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    info: (msg, extra) => void lines.push({ level: "info", msg, extra }),
    warn: (msg, extra) => void lines.push({ level: "warn", msg, extra }),
    error: (msg, extra) => void lines.push({ level: "error", msg, extra }),
  };
}

const TOKEN_CLIENT = { tokenId: "tok_1", name: "脚本", scope: "admin" as const, expiresAt: null };
/** 只认 Bearer odt_good 的假令牌服务（事件流、/autostart 的令牌规则用）。 */
const fakeApiTokens = {
  authenticate: (b: string) => (b === "odt_good" ? TOKEN_CLIENT : null),
  consumeTicket: () => null,
  touch: () => {},
  connect: () => ({ signal: new AbortController().signal, release: () => {} }),
} as unknown as ApiTokenService;

interface Req {
  cookie?: string | null;
  origin?: string | null;
  host?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

async function wire(o: { gate?: Gate; judge?: AutostartJudge } = {}) {
  // 网页会话的列表和吊销接在这个测试的假会话表上（吊销以后网页的事件流要断开）
  let hh: Harness | null = null;
  const apiTokens = {
    ...fakeApiTokens,
    webSessions: {
      list: (now: string) => [...hh!.sessions.rows.values()].filter((x) => x.expiresAt > now),
      delete: (hash: string) => hh!.sessions.delete(hash),
    },
  } as unknown as ApiTokenService;
  const h = await makeHarness({ apiTokens });
  hh = h;
  const st = { gate: o.gate ?? ("open" as Gate) };
  const out = fakeOut();
  const log = recorder();
  const httpLog = recorder();
  const ch = new ControlChannel(out, { log: () => log });
  const timers = new ManualTimers(h.clock.nowMs());
  const svc: HandlerService = {
    gate: () => st.gate,
    http: { port: PORT },
    clock: { now: () => h.clock.now() },
    webSessions: { activeCount: () => h.sessions.rows.size },
    store: h.store,
    submit: async (cmd) => ({ status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false }),
  };
  const tray = registerServiceHandlers(ch, { app: () => svc, log }, { pairing: { timers }, notify: { timers }, autostart: { timers } });
  const app = createHttpApp({ ...h.deps, gate: () => st.gate, logger: httpLog, tray: tray.link, ...(o.judge ? { autostartJudge: o.judge } : {}) });
  const request = (method: string, path: string, init: Req = {}): Promise<Response> => {
    const headers: Record<string, string> = { Host: init.host ?? `127.0.0.1:${PORT}`, ...init.headers };
    if (init.cookie) headers.Cookie = init.cookie;
    const origin = init.origin === undefined ? BASE : init.origin;
    if (origin) headers.Origin = origin;
    let body: string | undefined;
    if (init.body !== undefined) {
      body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
      headers["Content-Type"] = "application/json";
    }
    return Promise.resolve(app.request(`${BASE}${path}`, { method, headers, body }));
  };
  const line = (m: Record<string, unknown>) => ch.handleLine(JSON.stringify(m));
  const sentOf = <T extends ServiceMessage["t"]>(t: T) => out.sent.filter((m): m is Extract<ServiceMessage, { t: T }> => m.t === t);
  /** 配对页申请一次：返回响应、申请、等待凭证的 Cookie 头。 */
  const apply = async (init: Req = {}) => {
    const res = await request("POST", "/pair/requests", { cookie: null, ...init });
    const text = await res.text();
    const set = res.headers.getSetCookie();
    const wait = set.find((c) => c.startsWith(`${PAIR_WAIT_COOKIE}=`)) ?? null;
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    return { res, text, json, setCookies: set, waitCookie: wait ? wait.split(";")[0]! : null };
  };
  const poll = (id: string, cookie: string | null) => request("GET", `/pair/requests/${encodeURIComponent(id)}`, { cookie, origin: null });
  return { h, st, out, log, httpLog, ch, tray, timers, app, request, line, sentOf, apply, poll };
}

/** 等 HTTP 处理函数跑到发出控制消息那一步（不是睡固定时间：最多让出几十次事件循环）。 */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setImmediate(r));
  if (!cond()) throw new Error("等不到");
}

describe("核对式配对：托盘开窗口、配对页", () => {
  it("打开（没有任何网页会话）：开 2 分钟的窗口，回不带码的 /pair；页面、脚本、样式由服务自己给，CSP 照旧（不许内联脚本）", async () => {
    const w = await wire();
    w.h.sessions.rows.clear();
    w.line({ t: "open" });
    expect(w.sentOf("open.url")).toEqual([{ t: "open.url", url: `http://127.0.0.1:${PORT}/pair` }]);
    expect(w.tray.link.pairing.windowOpen()).toBe(true);
    const page = await w.request("GET", "/pair", { origin: null });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toBe(PAGE_CSP);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain('<script src="/pair/pair.js"></script>');
    expect(html).not.toMatch(/<script>|<style>|\son\w+=/);
    const js = await w.request("GET", "/pair/pair.js", { origin: null });
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(await js.text()).toContain('fetch("/pair/requests"');
    expect((await w.request("GET", "/pair/pair.css", { origin: null })).status).toBe(200);
    // 有会话以后再点"打开"：普通地址，不开窗口
    const fresh = await wire();
    fresh.line({ t: "open" });
    expect(fresh.sentOf("open.url")).toEqual([{ t: "open.url", url: `http://127.0.0.1:${PORT}/` }]);
    expect(fresh.tray.link.pairing.windowOpen()).toBe(false);
  });

  it("完整流程：6 位数字给页面和托盘；等待凭证只在 HttpOnly、SameSite=Strict 的临时 Cookie 里；点'是我'后带凭证取到会话；发'刚有一个浏览器完成了配对'", async () => {
    const w = await wire();
    w.line({ t: "pairing" });
    expect(w.sentOf("pairing")).toEqual([{ t: "pairing", url: `http://127.0.0.1:${PORT}/pair` }]);
    const a = await w.apply();
    expect(a.res.status).toBe(201);
    expect(a.res.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(a.json!).sort()).toEqual(["code", "expiresAt", "requestId"]);
    const { requestId, code } = a.json as { requestId: string; code: string };
    expect(code).toMatch(/^\d{6}$/);
    expect(a.setCookies).toHaveLength(1);
    expect(a.setCookies[0]).toMatch(/^od_pair_wait=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Strict; Path=\/pair\/requests; Max-Age=180$/);
    const wait = a.waitCookie!;
    // 等待凭证不在响应体里
    expect(a.text).not.toContain(wait.split("=")[1]);
    expect(w.sentOf("pair.confirm")).toEqual([{ t: "pair.confirm", requestId, code }]);

    expect(await (await w.poll(requestId, wait)).json()).toEqual({ requestId, status: "pending" });
    w.line({ t: "pair.answer", requestId, ok: true });
    const done = await w.poll(requestId, wait);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ requestId, status: "approved" });
    const set = done.headers.getSetCookie();
    const session = set.find((c) => c.startsWith("od_session="))!;
    expect(session).toMatch(/^od_session=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=/);
    expect(set).toContain("od_pair_wait=; HttpOnly; SameSite=Strict; Path=/pair/requests; Max-Age=0");
    const token = readSessionToken(session.split(";")[0])!;
    expect(w.h.sessions.get(sessionHashOf(token))).not.toBeNull();
    expect((await w.request("GET", "/api/v1/settings", { cookie: `od_session=${token}`, origin: null })).status).toBe(200);
    // 用一次就没了
    expect((await w.poll(requestId, wait)).status).toBe(404);
    // 配对完成的气泡，点了去会话列表
    const notes = w.sentOf("notify");
    expect(notes).toEqual([{ t: "notify", id: notes[0]!.id, title: "刚有一个浏览器完成了配对", body: "点这里查看已配对的浏览器；不是你配的，在那里吊销它。" }]);
    w.line({ t: "open", notifyId: notes[0]!.id });
    expect(w.sentOf("open.url").at(-1)).toEqual({ t: "open.url", url: `http://127.0.0.1:${PORT}/#/settings/tokens` });
  });

  it("窗口外的申请：403，不发 pair.confirm（不弹窗），不给 Cookie；窗口 2 分钟后关", async () => {
    const w = await wire();
    const a = await w.apply();
    expect(a.res.status).toBe(403);
    expect(a.json).toEqual({ error: { code: "forbidden", message: PAIR_NO_WINDOW_MESSAGE } });
    expect(a.setCookies).toEqual([]);
    w.line({ t: "pairing" });
    w.timers.advance(PAIR_WINDOW_MS);
    expect((await w.apply()).res.status).toBe(403);
    expect(w.sentOf("pair.confirm")).toEqual([]);
  });

  it("同一个窗口里来了第二个申请：409，两个都作废，托盘收到 pair.cancel duplicate；第一个页面问到 cancelled，托盘再点'是我'也不算", async () => {
    const w = await wire();
    w.line({ t: "pairing" });
    const a = await w.apply();
    const id = (a.json as { requestId: string }).requestId;
    const b = await w.apply();
    expect(b.res.status).toBe(409);
    expect((b.json as { error: { code: string } }).error.code).toBe("conflict");
    expect(b.setCookies).toEqual([]);
    expect(w.sentOf("pair.confirm")).toHaveLength(1);
    expect(w.sentOf("pair.cancel")).toEqual([{ t: "pair.cancel", requestId: id, reason: "duplicate" }]);
    w.line({ t: "pair.answer", requestId: id, ok: true });
    const r = await w.poll(id, a.waitCookie);
    expect(await r.json()).toEqual({ requestId: id, status: "cancelled" });
    expect(r.headers.getSetCookie()).toEqual([]);
    // 窗口关了：第三个也不收
    expect((await w.apply()).res.status).toBe(403);
  });

  it("2 分钟没核对：托盘收到 pair.cancel expired，页面问到 expired，不发会话", async () => {
    const w = await wire();
    w.line({ t: "pairing" });
    const a = await w.apply();
    const id = (a.json as { requestId: string }).requestId;
    w.timers.advance(PAIR_REQUEST_TTL_MS);
    expect(w.sentOf("pair.cancel")).toEqual([{ t: "pair.cancel", requestId: id, reason: "expired" }]);
    const r = await w.poll(id, a.waitCookie);
    expect(await r.json()).toEqual({ requestId: id, status: "expired" });
    expect(r.headers.getSetCookie()).toEqual([]);
  });

  it("托盘点'不是'：页面问到 rejected，不发会话 Cookie，也没有配对完成的气泡", async () => {
    const w = await wire();
    const before = w.h.sessions.rows.size;
    w.line({ t: "pairing" });
    const a = await w.apply();
    const id = (a.json as { requestId: string }).requestId;
    w.line({ t: "pair.answer", requestId: id, ok: false });
    const r = await w.poll(id, a.waitCookie);
    expect(await r.json()).toEqual({ requestId: id, status: "rejected" });
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(w.h.sessions.rows.size).toBe(before);
    expect(w.sentOf("notify")).toEqual([]);
  });

  it("限频：一分钟内失败超过 10 次，新的申请回 429，不弹窗；窗口开着时被限频，窗口作废、托盘收到警告，限频解除后冒充的申请是窗口外 403（审查 P2）", async () => {
    const w = await wire();
    for (let i = 0; i < PAIR_FAILURE_LIMIT + 1; i++) expect((await w.apply()).res.status).toBe(403);
    expect(w.sentOf("notify")).toEqual([]);
    w.line({ t: "pairing" });
    const a = await w.apply();
    expect(a.res.status).toBe(429);
    expect((a.json as { error: { code: string } }).error.code).toBe("busy");
    expect(a.setCookies).toEqual([]);
    expect(w.sentOf("pair.confirm")).toEqual([]);
    const warn = w.sentOf("notify");
    expect(warn).toEqual([{ t: "notify", id: warn[0]!.id, title: TRAY_NOTIFY_TEXT.rateLimitedTitle, body: TRAY_NOTIFY_TEXT.rateLimitedBody }]);
    expect(w.tray.link.pairing.windowOpen()).toBe(false);
    // 限频解除以后，冒充的程序抢先来申请：窗口已经没了
    w.timers.advance(60_000);
    expect(w.tray.link.pairing.blocked()).toBe(false);
    expect((await w.apply()).res.status).toBe(403);
    expect(w.sentOf("pair.confirm")).toEqual([]);
    expect(w.sentOf("notify")).toHaveLength(1);
    // 轮询瞎猜等待凭证也算失败
    const v = await wire();
    for (let i = 0; i < PAIR_FAILURE_LIMIT + 1; i++) expect((await v.poll(`pr_guess${i}`, `${PAIR_WAIT_COOKIE}=guess`)).status).toBe(404);
    v.line({ t: "pairing" });
    expect((await v.apply()).res.status).toBe(429);
    // 过了这一分钟恢复
    v.timers.advance(60_000);
    v.line({ t: "pairing" });
    expect((await v.apply()).res.status).toBe(201);
  });

  it("Host、Origin 照常校验：Host 不对、POST 不带 Origin 或 Origin 是别的网站都是 403，不登记申请；之后同源的照常", async () => {
    const w = await wire();
    w.line({ t: "pairing" });
    for (const init of [{ origin: null }, { origin: "http://evil.example" }, { origin: "null" }, { host: "evil.example:4100" }, { host: `attacker.localhost:${PORT}` }] as Req[]) {
      const r = await w.apply(init);
      expect(r.res.status).toBe(403);
      expect(r.setCookies).toEqual([]);
    }
    expect((await w.request("GET", "/pair/requests/pr_x", { host: "evil.example:4100", origin: null })).status).toBe(403);
    expect((await w.request("GET", "/pair", { host: "evil.example:4100", origin: null })).status).toBe(403);
    expect(w.sentOf("pair.confirm")).toEqual([]);
    expect(w.tray.link.pairing.windowOpen()).toBe(true);
    expect((await w.apply({ origin: `http://localhost:${PORT}`, host: `localhost:${PORT}` })).res.status).toBe(201);
  });

  it("Sec-Fetch-Site 是 cross-site、same-site（本机别的端口上的页面）的：申请、取会话都 403，在算失败之前挡掉；same-origin、没有这个头的照常（审查 P4）", async () => {
    const w = await wire();
    w.line({ t: "pairing" });
    for (let i = 0; i < PAIR_FAILURE_LIMIT * 2; i++) {
      for (const site of ["cross-site", "same-site", "Same-Site"]) {
        const r = await w.apply({ headers: { "Sec-Fetch-Site": site } });
        expect(r.res.status).toBe(403);
        expect(r.setCookies).toEqual([]);
        const p = await w.request("GET", "/pair/requests/pr_x", { origin: null, cookie: `${PAIR_WAIT_COOKIE}=guess`, headers: { "Sec-Fetch-Site": site } });
        expect(p.status).toBe(403);
      }
    }
    expect(w.sentOf("pair.confirm")).toEqual([]);
    expect(w.tray.link.pairing.blocked()).toBe(false);
    expect(w.tray.link.pairing.windowOpen()).toBe(true);
    const a = await w.apply({ headers: { "Sec-Fetch-Site": "same-origin" } });
    expect(a.res.status).toBe(201);
    const id = (a.json as { requestId: string }).requestId;
    // 已经登记了的申请：跨站的轮询带着对的凭证也拿不到
    w.line({ t: "pair.answer", requestId: id, ok: true });
    expect((await w.request("GET", `/pair/requests/${id}`, { origin: null, cookie: a.waitCookie, headers: { "Sec-Fetch-Site": "same-site" } })).status).toBe(403);
    expect(await (await w.poll(id, a.waitCookie)).json()).toEqual({ requestId: id, status: "approved" });
    // 没有这个头（老浏览器、非浏览器的客户端）：照旧靠 Origin
    w.line({ t: "pairing" });
    expect((await w.apply()).res.status).toBe(201);
  });

  it("没带等待凭证的轮询：404，不算失败；带错的才算（审查 P4）", async () => {
    const w = await wire();
    for (let i = 0; i < PAIR_FAILURE_LIMIT * 3; i++) expect((await w.poll(`pr_x${i}`, null)).status).toBe(404);
    expect(w.tray.link.pairing.blocked()).toBe(false);
    for (let i = 0; i <= PAIR_FAILURE_LIMIT; i++) expect((await w.poll(`pr_x${i}`, `${PAIR_WAIT_COOKIE}=wrong`)).status).toBe(404);
    expect(w.tray.link.pairing.blocked()).toBe(true);
  });

  it("等待凭证只给本页：不带 Cookie、只带会话 Cookie、带别的申请的凭证都问不到（404），地址里带凭证也不认", async () => {
    const w = await wire();
    w.line({ t: "pairing" });
    const a = await w.apply();
    const aId = (a.json as { requestId: string }).requestId;
    w.line({ t: "pair.answer", requestId: aId, ok: false });
    w.line({ t: "pairing" });
    const b = await w.apply();
    const bId = (b.json as { requestId: string }).requestId;
    w.line({ t: "pair.answer", requestId: bId, ok: true });
    expect((await w.poll(bId, null)).status).toBe(404);
    expect((await w.poll(bId, w.h.cookie)).status).toBe(404);
    expect((await w.poll(bId, a.waitCookie)).status).toBe(404);
    const token = b.waitCookie!.split("=")[1]!;
    expect((await w.request("GET", `/pair/requests/${bId}?wait=${token}&${PAIR_WAIT_COOKIE}=${token}`, { origin: null })).status).toBe(404);
    // 真的页面照样取得到
    const ok = await w.poll(bId, `${w.h.cookie}; ${b.waitCookie}`);
    expect(await ok.json()).toEqual({ requestId: bId, status: "approved" });
  });

  it("关口：maintenance 时申请、取会话都回 503（不登记、不算失败，通过了的留着）；locked、confirm_move 照常配对", async () => {
    const w = await wire({ gate: "maintenance" });
    w.line({ t: "pairing" });
    for (let i = 0; i < PAIR_FAILURE_LIMIT + 2; i++) expect((await w.apply()).res.status).toBe(503);
    expect(w.sentOf("pair.confirm")).toEqual([]);
    w.st.gate = "locked";
    const a = await w.apply();
    expect(a.res.status).toBe(201);
    const id = (a.json as { requestId: string }).requestId;
    w.line({ t: "pair.answer", requestId: id, ok: true });
    w.st.gate = "maintenance";
    expect((await w.poll(id, a.waitCookie)).status).toBe(503);
    w.st.gate = "confirm_move";
    expect(await (await w.poll(id, a.waitCookie)).json()).toEqual({ requestId: id, status: "approved" });
  });

  it("6 位数字和等待凭证不进日志、错误信息（不变量 1）：只出现在 POST 的响应体（数字）、Cookie（凭证）和给托盘的 pair.confirm 里", async () => {
    const w = await wire();
    const codes: string[] = [];
    const tokens: string[] = [];
    const bodies: string[] = [];
    const record = async (r: Awaited<ReturnType<typeof w.apply>>) => {
      if (r.json && typeof r.json.code === "string") codes.push(r.json.code);
      else bodies.push(r.text);
      if (r.waitCookie) tokens.push(r.waitCookie.split("=")[1]!);
      return r;
    };
    // 通过
    w.line({ t: "pairing" });
    const a = await record(await w.apply());
    w.line({ t: "pair.answer", requestId: a.json!.requestId, ok: true });
    await w.poll(a.json!.requestId as string, a.waitCookie);
    // 拒绝
    w.line({ t: "pairing" });
    const b = await record(await w.apply());
    w.line({ t: "pair.answer", requestId: b.json!.requestId, ok: false });
    bodies.push(await (await w.poll(b.json!.requestId as string, b.waitCookie)).text());
    // 两个申请
    w.line({ t: "pairing" });
    const c = await record(await w.apply());
    await record(await w.apply());
    bodies.push(await (await w.poll(c.json!.requestId as string, c.waitCookie)).text());
    // 超时、带错的凭证、窗口外、限频
    w.line({ t: "pairing" });
    const d = await record(await w.apply());
    w.timers.advance(PAIR_REQUEST_TTL_MS);
    bodies.push(await (await w.poll(d.json!.requestId as string, `${PAIR_WAIT_COOKIE}=${tokens[0]}`)).text());
    for (let i = 0; i < PAIR_FAILURE_LIMIT + 2; i++) await record(await w.apply());
    expect(codes).toHaveLength(4);
    expect(tokens).toHaveLength(4);
    const secrets = [...codes, ...tokens];
    const logs = JSON.stringify([w.log.lines, w.httpLog.lines]);
    expect(w.log.lines.length).toBeGreaterThan(5);
    for (const x of secrets) {
      expect(logs).not.toContain(x);
      for (const body of bodies) expect(body).not.toContain(x);
    }
    // 给托盘的消息里，数字只在 pair.confirm 里；凭证一条都没有
    const others = JSON.stringify(w.out.sent.filter((m) => m.t !== "pair.confirm"));
    for (const x of secrets) expect(others).not.toContain(x);
    const confirms = JSON.stringify(w.sentOf("pair.confirm"));
    for (const t of tokens) expect(confirms).not.toContain(t);
  });

  it("终端模式（没有托盘这条线，不变量 12）：GET /pair 不带码照旧 403、带码照旧 302；/pair/requests、配对页的脚本都是 404", async () => {
    const h = await makeHarness();
    expect((await h.request("GET", "/pair", { cookie: null, origin: null })).status).toBe(403);
    const url = new URL(h.pairing.issue());
    expect((await h.request("GET", `/pair${url.search}`, { cookie: null, origin: null })).status).toBe(302);
    expect((await h.request("POST", "/pair/requests", { cookie: null })).status).toBe(404);
    expect((await h.request("GET", "/pair/requests/pr_x", { cookie: null, origin: null })).status).toBe(404);
    expect((await h.request("GET", "/pair/pair.js", { cookie: null, origin: null })).status).toBe(404);
    // 控制模式下带码的也照旧（只是控制模式下不会打印带码的链接）
    const w = await wire();
    const u = new URL(w.h.pairing.issue());
    expect((await w.request("GET", `/pair${u.search}`, { origin: null })).status).toBe(302);
  });
});

describe("事件流按认证方式数（第 5.8 节）", () => {
  it("网页会话的流算 web，令牌的流算 token；流关了就减", async () => {
    const w = await wire();
    const streams = w.tray.link.streams;
    const web = await w.request("GET", "/api/v1/events", { cookie: w.h.cookie, origin: null });
    expect(web.status).toBe(200);
    const webReader = new SseReader(web.body!);
    await webReader.frames(1);
    expect(streams.count("web")).toBe(1);
    const tok = await w.request("GET", "/api/v1/events", { origin: null, headers: { Authorization: "Bearer odt_good" } });
    expect(tok.status).toBe(200);
    const tokReader = new SseReader(tok.body!);
    await tokReader.frames(1);
    expect(streams.count("token")).toBe(1);
    expect(streams.count("web")).toBe(1);
    await webReader.cancel();
    expect(streams.count("web")).toBe(0);
    await tokReader.cancel();
    expect(streams.count("token")).toBe(0);
  });
});

const FACTS = { runValue: null, approved: null, selfCommand: '"C:\\OpenDots\\OpenDots.exe" --autostart', targetExists: false };
/** 测试用的判断：Run 里没有就是 off，有就是 on；reenable 一律不行。 */
const testJudge: AutostartJudge = {
  info: (f) => ({ status: f.runValue ? "on" : "off", command: f.selfCommand, otherPath: null, limitNote: null }),
  refuse: (action) => (action === "reenable" ? "只有你在任务管理器里关掉了才能重新打开" : null),
};

describe("/autostart 的转发（第 6.3、10.1 节）", () => {
  it("没有托盘（终端里跑）：GET、POST 都是 unsupported 加原因", async () => {
    const h = await makeHarness();
    const g = await h.request("GET", "/api/v1/autostart", { origin: null });
    expect(g.status).toBe(200);
    const info = (await g.json()) as AutostartInfo;
    expect(info).toMatchObject({ status: "unsupported", command: null, otherPath: null });
    expect(info.limitNote).toContain("没有托盘连着");
    const p = await h.request("POST", "/api/v1/autostart", { body: { action: "enable" } });
    expect(((await p.json()) as AutostartInfo).status).toBe("unsupported");
  });

  it("GET：发 autostart.query，托盘回 autostart.facts，按判断给状态", async () => {
    const w = await wire({ judge: testJudge });
    const p = w.request("GET", "/api/v1/autostart", { cookie: w.h.cookie, origin: null });
    await until(() => w.sentOf("autostart.query").length === 1);
    const q = w.sentOf("autostart.query")[0]!;
    w.line({ t: "autostart.facts", id: q.id, ...FACTS });
    const res = await p;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "off", command: FACTS.selfCommand, otherPath: null, limitNote: null });
    // 算出的状态推给托盘（菜单上的勾，第 6.3 节，E 块）
    expect(w.sentOf("autostart.status")).toEqual([{ t: "autostart.status", status: "off" }]);
  });

  it("一次只做一件（E 块）：两个请求同时来，第二个等第一个问完才问托盘", async () => {
    const w = await wire({ judge: testJudge });
    const a = w.request("GET", "/api/v1/autostart", { cookie: w.h.cookie, origin: null });
    const b = w.request("GET", "/api/v1/autostart", { cookie: w.h.cookie, origin: null });
    await until(() => w.sentOf("autostart.query").length === 1);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(w.sentOf("autostart.query")).toHaveLength(1);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[0]!.id, ...FACTS });
    expect(((await (await a).json()) as AutostartInfo).status).toBe("off");
    await until(() => w.sentOf("autostart.query").length === 2);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[1]!.id, ...FACTS, runValue: FACTS.selfCommand });
    expect(((await (await b).json()) as AutostartInfo).status).toBe("on");
    expect(w.sentOf("autostart.status").map((m) => m.status)).toEqual(["off", "on"]);
  });

  it("托盘 2 秒没回：unsupported 加原因；之后才来的回答不影响下一次", async () => {
    const w = await wire({ judge: testJudge });
    const p = w.request("GET", "/api/v1/autostart", { cookie: w.h.cookie, origin: null });
    await until(() => w.sentOf("autostart.query").length === 1);
    w.timers.advance(AUTOSTART_TIMEOUT_MS);
    const info = (await (await p).json()) as AutostartInfo;
    expect(info.status).toBe("unsupported");
    expect(info.limitNote).toContain("2 秒内没有回答");
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[0]!.id, ...FACTS });
  });

  it("POST：先问状态、判断能不能做，再发 autostart.apply，做完重新问一次，返回改完的；记一行日志", async () => {
    const w = await wire({ judge: testJudge });
    const p = w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "enable" } });
    await until(() => w.sentOf("autostart.query").length === 1);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[0]!.id, ...FACTS });
    await until(() => w.sentOf("autostart.apply").length === 1);
    const a = w.sentOf("autostart.apply")[0]!;
    expect(a.action).toBe("enable");
    w.line({ t: "autostart.done", id: a.id, ok: true, error: null });
    await until(() => w.sentOf("autostart.query").length === 2);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[1]!.id, ...FACTS, runValue: FACTS.selfCommand, targetExists: true });
    const res = await p;
    expect(res.status).toBe(200);
    expect(((await res.json()) as AutostartInfo).status).toBe("on");
    expect(w.httpLog.lines).toEqual([{ level: "info", msg: "网页改了登录时自启", extra: { action: "enable" } }]);
  });

  it("POST：判断说不能做回 409、不发 apply；托盘没改成回 409 带原因；动作不认识回 400", async () => {
    const w = await wire({ judge: testJudge });
    const p = w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "reenable" } });
    await until(() => w.sentOf("autostart.query").length === 1);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[0]!.id, ...FACTS });
    const r = await p;
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: { code: "invalid_state", message: "只有你在任务管理器里关掉了才能重新打开" } });
    expect(w.sentOf("autostart.apply")).toEqual([]);

    const p2 = w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "disable" } });
    await until(() => w.sentOf("autostart.query").length === 2);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[1]!.id, ...FACTS });
    await until(() => w.sentOf("autostart.apply").length === 1);
    w.line({ t: "autostart.done", id: w.sentOf("autostart.apply")[0]!.id, ok: false, error: "拒绝访问" });
    // 没改成也再问一次、推给托盘（E 块）
    await until(() => w.sentOf("autostart.query").length === 3);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[2]!.id, ...FACTS });
    const r2 = await p2;
    expect(r2.status).toBe(409);
    expect(((await r2.json()) as { error: { message: string } }).error.message).toContain("拒绝访问");

    expect((await w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "rm -rf" } })).status).toBe(400);
    expect((await w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: "不是 JSON" })).status).toBe(400);
  });

  it("只给网页会话：令牌 403 web_only；没有会话 401；POST 不带 Origin 403", async () => {
    const w = await wire({ judge: testJudge });
    const t = await w.request("GET", "/api/v1/autostart", { origin: null, headers: { Authorization: "Bearer odt_good" } });
    expect(t.status).toBe(403);
    expect(((await t.json()) as { error: { code: string } }).error.code).toBe("web_only");
    expect((await w.request("GET", "/api/v1/autostart", { origin: null })).status).toBe(401);
    expect((await w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, origin: null, body: { action: "enable" } })).status).toBe(403);
    expect(w.sentOf("autostart.query")).toEqual([]);
  });

  it("关口：locked、confirm_move 时 GET、POST 照常转给托盘；maintenance 回 503", async () => {
    const w = await wire({ judge: testJudge, gate: "locked" });
    const p = w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "enable" } });
    await until(() => w.sentOf("autostart.query").length === 1);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[0]!.id, ...FACTS });
    await until(() => w.sentOf("autostart.apply").length === 1);
    w.line({ t: "autostart.done", id: w.sentOf("autostart.apply")[0]!.id, ok: true, error: null });
    await until(() => w.sentOf("autostart.query").length === 2);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[1]!.id, ...FACTS });
    expect((await p).status).toBe(200);
    w.st.gate = "confirm_move";
    const g = w.request("GET", "/api/v1/autostart", { cookie: w.h.cookie, origin: null });
    await until(() => w.sentOf("autostart.query").length === 3);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[2]!.id, ...FACTS });
    expect((await g).status).toBe(200);
    w.st.gate = "maintenance";
    expect((await w.request("GET", "/api/v1/autostart", { cookie: w.h.cookie, origin: null })).status).toBe(503);
    expect((await w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "enable" } })).status).toBe(503);
    expect(w.sentOf("autostart.query")).toHaveLength(3);
  });

  it("默认的判断（第 6.2 节的表，E 块）：disabled_by_you 时 enable 回 409、不发 apply（不碰 StartupApproved），reenable 才发；托盘没了（stdout 断了），在等的回 unsupported", async () => {
    const w = await wire();
    const offByYou = { ...FACTS, runValue: FACTS.selfCommand, approved: "030000000000000000000000" };
    const p = w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "enable" } });
    await until(() => w.sentOf("autostart.query").length === 1);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[0]!.id, ...offByYou });
    const r = await p;
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: { code: "invalid_state", message: WEB_REFUSAL_TEXT.enableDisabledByYou } });
    expect(w.sentOf("autostart.apply")).toEqual([]);
    expect(w.sentOf("autostart.status")).toEqual([{ t: "autostart.status", status: "disabled_by_you" }]);

    const p2 = w.request("POST", "/api/v1/autostart", { cookie: w.h.cookie, body: { action: "reenable" } });
    await until(() => w.sentOf("autostart.query").length === 2);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[1]!.id, ...offByYou });
    await until(() => w.sentOf("autostart.apply").length === 1);
    expect(w.sentOf("autostart.apply")[0]!.action).toBe("reenable");
    w.line({ t: "autostart.done", id: w.sentOf("autostart.apply")[0]!.id, ok: true, error: null });
    await until(() => w.sentOf("autostart.query").length === 3);
    w.line({ t: "autostart.facts", id: w.sentOf("autostart.query")[2]!.id, ...offByYou, approved: "020000000000000000000000" });
    const r2 = await p2;
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ status: "on", command: FACTS.selfCommand, otherPath: null, limitNote: null });
    expect(w.sentOf("autostart.status").map((m) => m.status)).toEqual(["disabled_by_you", "on"]);

    const g = w.request("GET", "/api/v1/autostart", { cookie: w.h.cookie, origin: null });
    await until(() => w.sentOf("autostart.query").length === 4);
    w.out.close();
    const info = (await (await g).json()) as AutostartInfo;
    expect(info.status).toBe("unsupported");
    expect(info.limitNote).toContain("没有托盘连着");
    expect(w.tray.link.connected()).toBe(false);
  });
});

describe("托盘气泡接在控制通道上", () => {
  it("进入 locked 过了 15 秒的宽限只发一条'已锁定'，点它（没有会话时）去配对页；控制通道断了以后不再发", async () => {
    const w = await wire();
    w.tray.noteState({ phase: "locked" });
    w.tray.noteState({ phase: "locked" });
    w.timers.advance(LOCKED_GRACE_MS - 1);
    expect(w.sentOf("notify")).toEqual([]);
    w.timers.advance(1);
    const notes = w.sentOf("notify");
    expect(notes).toEqual([{ t: "notify", id: notes[0]!.id, title: "OpenDots 已锁定", body: "点这里解锁" }]);
    w.line({ t: "open", notifyId: notes[0]!.id });
    expect(w.sentOf("open.url").at(-1)).toEqual({ t: "open.url", url: `http://127.0.0.1:${PORT}/` });
    w.h.sessions.rows.clear();
    w.line({ t: "open", notifyId: notes[0]!.id });
    expect(w.sentOf("open.url").at(-1)).toEqual({ t: "open.url", url: `http://127.0.0.1:${PORT}/pair` });
    w.tray.noteState({ phase: "open" });
    w.out.close();
    w.tray.noteState({ phase: "locked" });
    w.timers.advance(LOCKED_GRACE_MS);
    expect(w.sentOf("notify")).toHaveLength(1);
    expect(w.timers.pending).toBe(0);
  });

  it("服务重启、标签页一直开着：宽限里网页的事件流重连上来，就不发'已锁定'（网页自己显示）；连上又断了也算（审查 N1）", async () => {
    const w = await wire({ gate: "locked" });
    w.tray.noteState({ phase: "locked" });
    w.timers.advance(3000);
    const web = await w.request("GET", "/api/v1/events", { cookie: w.h.cookie, origin: null });
    expect(web.status).toBe(200);
    const reader = new SseReader(web.body!);
    await reader.frames(1);
    await reader.cancel();
    expect(w.tray.link.streams.count("web")).toBe(0);
    w.timers.advance(LOCKED_GRACE_MS);
    expect(w.sentOf("notify")).toEqual([]);
  });

  it("外部程序（令牌）的事件流不算网页：宽限里只有它连着，到点照发'已锁定'", async () => {
    // 关口开着（令牌的流锁定时进不来）；托盘这边按 state 的阶段算锁定
    const w = await wire();
    w.tray.noteState({ phase: "locked" });
    const tok = await w.request("GET", "/api/v1/events", { origin: null, headers: { Authorization: "Bearer odt_good" } });
    expect(tok.status).toBe(200);
    const reader = new SseReader(tok.body!);
    await reader.frames(1);
    expect(w.tray.link.streams.opened("token")).toBe(1);
    w.timers.advance(LOCKED_GRACE_MS);
    expect(w.sentOf("notify").map((m) => m.title)).toEqual(["OpenDots 已锁定"]);
    await reader.cancel();
  });

  it("没有网页时攒着的气泡，到点时网页连上来了：不发（审查 N3）", async () => {
    const w = await wire();
    const fire = attachBus(w);
    fire("req_1");
    fire("req_2");
    fire("req_3");
    expect(w.sentOf("notify")).toHaveLength(1);
    const web = await w.request("GET", "/api/v1/events", { cookie: w.h.cookie, origin: null });
    const reader = new SseReader(web.body!);
    await reader.frames(1);
    w.timers.advance(10_000);
    expect(w.sentOf("notify")).toHaveLength(1);
    await reader.cancel();
  });

  it("网页会话被吊销：它开着的事件流马上断开，网页计数回到 0，托盘气泡又能发出（整体审查 sec-pairing-1）", async () => {
    const w = await wire();
    const fire = attachBus(w);
    const web = await w.request("GET", "/api/v1/events", { cookie: w.h.cookie, origin: null });
    const reader = new SseReader(web.body!);
    await reader.frames(1);
    expect(w.tray.link.streams.count("web")).toBe(1);
    fire("req_1");
    expect(w.sentOf("notify")).toEqual([]);
    const list = (await (await w.request("GET", "/api/v1/web-sessions", { cookie: w.h.cookie, origin: null })).json()) as { items: { id: string; current: boolean }[] };
    const del = await w.request("DELETE", `/api/v1/web-sessions/${list.items.find((x) => x.current)!.id}`, { cookie: w.h.cookie });
    expect(del.status).toBe(200);
    await expect(reader.frames(1)).rejects.toThrow("SSE 流已结束");
    expect(w.tray.link.streams.count("web")).toBe(0);
    fire("req_2");
    expect(w.sentOf("notify").map((m) => m.body)).toEqual(["要执行 req_2"]);
  });

  it("网页会话过期：巡检时断开它的事件流，网页计数回到 0，托盘气泡又能发出", async () => {
    const w = await wire();
    const fire = attachBus(w);
    const web = await w.request("GET", "/api/v1/events", { cookie: w.h.cookie, origin: null });
    const reader = new SseReader(web.body!);
    await reader.frames(1);
    expect(w.tray.link.streams.count("web")).toBe(1);
    const hash = sessionHashOf(readSessionToken(w.h.cookie)!);
    const row = w.h.sessions.rows.get(hash)!;
    w.h.sessions.rows.set(hash, { ...row, expiresAt: new Date(w.h.clock.nowMs() - 1).toISOString() });
    // 还没巡检：流还在
    fire("req_1");
    expect(w.sentOf("notify")).toEqual([]);
    w.h.scheduler.tick();
    await expect(reader.frames(10)).rejects.toThrow("SSE 流已结束");
    expect(w.tray.link.streams.count("web")).toBe(0);
    fire("req_2");
    expect(w.sentOf("notify").map((m) => m.body)).toEqual(["要执行 req_2"]);
  });
});

/** 用一条假的总线挂上通知（和 notify.test.ts 一样的事件），返回提交一条待处理请求的函数。这里看的是接在控制通道、事件流计数上。 */
function attachBus(w: Awaited<ReturnType<typeof wire>>): (id: string) => void {
  const listeners = new Set<(e: never) => void>();
  w.tray.attach({
    bus: { subscribe: (fn) => (listeners.add(fn as never), () => void listeners.delete(fn as never)) },
    store: w.h.store,
    gate: () => w.st.gate,
  });
  const at = "2026-11-21T00:00:00.000Z";
  return (id) => {
    const e = w.h.store.append({ type: "request.updated", payload: { id, status: "pending", kind: "agent_approval", title: `要执行 ${id}`, dotId: null, agentId: null, createdAt: at, updatedAt: at } } as never);
    for (const l of Array.from(listeners)) l(e as never);
  };
}

describe("GET /system 的 tray（第 10.1 节）", () => {
  it("控制通道通着就是 connected（hello 之前 trayVersion 为 null）；hello 以后带托盘的版本；版本不一致、托盘没了都是 connected: false", async () => {
    const w = await wire();
    expect(w.tray.trayInfo()).toEqual({ connected: true, trayVersion: null });
    w.line({ t: "hello", v: 1, trayVersion: "0.6.0", exePath: "C:\\OpenDots\\OpenDots.exe", launchedBy: "user" });
    expect(w.tray.trayInfo()).toEqual({ connected: true, trayVersion: "0.6.0" });
    const v = await wire();
    v.line({ t: "hello", v: 99, trayVersion: "9.0.0", exePath: "C:\\OpenDots\\OpenDots.exe", launchedBy: "user" });
    expect(v.tray.trayInfo()).toEqual({ connected: false, trayVersion: "9.0.0" });
    w.out.close();
    expect(w.tray.trayInfo()).toEqual({ connected: false, trayVersion: "0.6.0" });
  });
});
