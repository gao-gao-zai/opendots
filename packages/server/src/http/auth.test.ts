// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PAIRING_TTL_MS, PairingManager, SESSION_TTL_MS, readSessionToken, sessionHashOf } from "./auth.ts";
import { BASE, FakeClock, PORT, makeHarness } from "./test-helpers.ts";

describe("PairingManager", () => {
  it("生成配对链接，配对码只能用一次", () => {
    const clock = new FakeClock();
    const pm = new PairingManager({ port: PORT, clock });
    const url = new URL(pm.issue());
    expect(url.origin).toBe(`http://127.0.0.1:${PORT}`);
    expect(url.pathname).toBe("/pair");
    const code = url.searchParams.get("code") ?? "";
    expect(code.length).toBeGreaterThanOrEqual(32);
    expect(pm.hasActiveCode()).toBe(true);
    expect(pm.consume("wrong")).toBe(false);
    expect(pm.consume(code)).toBe(true);
    expect(pm.consume(code)).toBe(false);
    expect(pm.hasActiveCode()).toBe(false);
  });

  it("5 分钟后过期", () => {
    const clock = new FakeClock();
    const pm = new PairingManager({ port: PORT, clock });
    const code = new URL(pm.issue()).searchParams.get("code") ?? "";
    clock.advance(PAIRING_TTL_MS - 1);
    expect(pm.hasActiveCode()).toBe(true);
    clock.advance(1);
    expect(pm.consume(code)).toBe(false);
  });

  it("重新生成后旧链接作废", () => {
    const pm = new PairingManager({ port: PORT, clock: new FakeClock() });
    const a = new URL(pm.issue()).searchParams.get("code") ?? "";
    const b = new URL(pm.issue()).searchParams.get("code") ?? "";
    expect(a).not.toBe(b);
    expect(pm.consume(a)).toBe(false);
    expect(pm.consume(b)).toBe(true);
  });

  it("可以注入随机源", () => {
    const pm = new PairingManager({ port: 1, clock: new FakeClock(), randomBytes: (n) => new Uint8Array(n).fill(1) });
    expect(pm.issue()).toBe(`http://127.0.0.1:1/pair?code=${Buffer.alloc(24, 1).toString("base64url")}`);
  });
});

describe("GET /pair", () => {
  it("发 HttpOnly、SameSite=Strict 的会话 Cookie，库里只存哈希", async () => {
    const h = await makeHarness();
    const url = new URL(h.pairing.issue());
    const res = await h.request("GET", `/pair${url.search}`, { cookie: null, origin: null });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^od_session=[A-Za-z0-9_-]{40,};/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain(`Max-Age=${SESSION_TTL_MS / 1000}`);
    const token = readSessionToken(setCookie.split(";")[0]) ?? "";
    const row = h.sessions.get(sessionHashOf(token));
    expect(row).not.toBeNull();
    expect(row?.expiresAt).toBe(new Date(h.clock.nowMs() + SESSION_TTL_MS).toISOString());
    // 令牌本身不落库
    expect(JSON.stringify([...h.sessions.rows])).not.toContain(token);
    // 新 Cookie 能用
    const ok = await h.request("GET", "/api/v1/settings", { cookie: `od_session=${token}` });
    expect(ok.status).toBe(200);
  });

  it("配对码用过、错误或过期都返回 403", async () => {
    const h = await makeHarness();
    const url = new URL(h.pairing.issue());
    expect((await h.request("GET", `/pair${url.search}`, { cookie: null })).status).toBe(302);
    const again = await h.request("GET", `/pair${url.search}`, { cookie: null });
    expect(again.status).toBe(403);
    expect(again.headers.get("set-cookie")).toBeNull();
    expect((await h.request("GET", "/pair?code=nope", { cookie: null })).status).toBe(403);
    expect((await h.request("GET", "/pair", { cookie: null })).status).toBe(403);
    const late = new URL(h.pairing.issue());
    h.clock.advance(PAIRING_TTL_MS);
    expect((await h.request("GET", `/pair${late.search}`, { cookie: null })).status).toBe(403);
  });
});

describe("会话 Cookie", () => {
  it("/api 没有 Cookie 或 Cookie 不对返回 401", async () => {
    const h = await makeHarness();
    const none = await h.request("GET", "/api/v1/dots", { cookie: null });
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
    expect((await h.request("GET", "/api/v1/dots", { cookie: "od_session=forged" })).status).toBe(401);
    expect((await h.request("GET", "/api/v1/dots", { cookie: "other=1" })).status).toBe(401);
    expect((await h.request("GET", "/api/v1/dots", { cookie: `x=1; ${h.cookie}` })).status).toBe(200);
    // 不存在的接口也要先过会话
    expect((await h.request("GET", "/api/v1/nope", { cookie: null })).status).toBe(401);
    // URL 编码绕不过去
    expect((await h.request("GET", "/%61pi/v1/dots", { cookie: null })).status).toBe(401);
  });

  it("过期的会话返回 401 并删掉", async () => {
    const h = await makeHarness();
    expect(h.sessions.rows.size).toBe(1);
    h.clock.advance(SESSION_TTL_MS);
    expect((await h.request("GET", "/api/v1/dots")).status).toBe(401);
    expect(h.sessions.rows.size).toBe(0);
  });

  it("lastSeenAt 最多每分钟更新一次", async () => {
    const h = await makeHarness();
    await h.request("GET", "/api/v1/dots");
    expect(h.sessions.touches).toBe(0);
    h.clock.advance(60_000);
    await h.request("GET", "/api/v1/dots");
    await h.request("GET", "/api/v1/dots");
    expect(h.sessions.touches).toBe(1);
    const row = [...h.sessions.rows.values()][0];
    expect(row?.lastSeenAt).toBe(h.clock.now());
  });
});

describe("Host 和 Origin", () => {
  it("Host 必须是 127.0.0.1:<端口> 或 localhost:<端口>", async () => {
    const h = await makeHarness();
    expect((await h.request("GET", "/api/v1/dots", { host: `localhost:${PORT}` })).status).toBe(200);
    expect((await h.request("GET", "/api/v1/dots", { host: `LOCALHOST:${PORT}` })).status).toBe(200);
    for (const host of ["evil.example:4100", `127.0.0.1:${PORT + 1}`, "127.0.0.1", `0.0.0.0:${PORT}`]) {
      const res = await h.request("GET", "/api/v1/dots", { host });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    }
    // 配对链接也校验 Host（防 DNS 重绑定）
    const url = new URL(h.pairing.issue());
    expect((await h.request("GET", `/pair${url.search}`, { host: "evil.example:4100" })).status).toBe(403);
    expect(h.pairing.hasActiveCode()).toBe(true);
  });

  it("写请求必须带对的 Origin，读请求不用", async () => {
    const h = await makeHarness();
    const body = { commandId: "c1", text: "hi" };
    expect((await h.request("POST", "/api/v1/dots/dot_1/messages", { body, origin: null })).status).toBe(403);
    expect((await h.request("POST", "/api/v1/dots/dot_1/messages", { body, origin: "http://evil.example" })).status).toBe(403);
    expect((await h.request("POST", "/api/v1/dots/dot_1/messages", { body, origin: `http://127.0.0.1:${PORT + 1}` })).status).toBe(403);
    expect((await h.request("POST", "/api/v1/dots/dot_1/messages", { body, origin: "null" })).status).toBe(403);
    expect(h.sink.commands).toHaveLength(0);
    expect((await h.request("POST", "/api/v1/dots/dot_1/messages", { body, origin: `http://localhost:${PORT}` })).status).toBe(200);
    expect((await h.request("DELETE", "/api/v1/secrets/K", { headers: { "Idempotency-Key": "c2" }, origin: BASE })).status).toBe(200);
    expect((await h.request("GET", "/api/v1/dots", { origin: null })).status).toBe(200);
  });

  it("加上通用的安全响应头", async () => {
    const h = await makeHarness();
    const res = await h.request("GET", "/api/v1/dots");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("静态文件", () => {
  function webDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "od-web-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>OpenDots</title>");
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
    return dir;
  }

  it("不需要 Cookie，找不到的页面退回 index.html", async () => {
    const h = await makeHarness({ staticDir: webDir() });
    const root = await h.request("GET", "/", { cookie: null });
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("OpenDots");
    const js = await h.request("GET", "/assets/app.js", { cookie: null });
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    const spa = await h.request("GET", "/dots/dot_1", { cookie: null });
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("OpenDots");
    expect((await h.request("GET", "/assets/missing.js", { cookie: null })).status).toBe(404);
    // /api 不会退回 index.html
    const api = await h.request("GET", "/api/v1/nope");
    expect(api.status).toBe(404);
    expect(((await api.json()) as { error: { code: string } }).error.code).toBe("not_found");
    // 静态文件也校验 Host
    expect((await h.request("GET", "/", { cookie: null, host: "evil.example:4100" })).status).toBe(403);
  });

  it("没有 staticDir 时只有 API", async () => {
    const h = await makeHarness();
    expect((await h.request("GET", "/", { cookie: null })).status).toBe(404);
  });
});
