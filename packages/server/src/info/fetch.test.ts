// SPDX-License-Identifier: GPL-3.0-or-later
// 抓取客户端：本机起的 HTTP / HTTPS 服务器和假代理，主机名一律用假的解析（测试不联网）。
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerResponse } from "node:http";
import { FetchRefusedError, guardedFetch, trustedFetch, trustedRequest, type FetchHop, type GuardedFetchOptions } from "./net/fetcher.ts";
import { HttpClientError } from "./net/http.ts";
import { fakeLookup, startConnectProxy, startHttp, startHttps, type TestProxy, type TestServer } from "./testing/servers.ts";
import { TEST_CERT } from "./testing/tls-fixture.ts";

const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) await s.close();
});
async function keep<T extends TestServer | TestProxy>(p: Promise<T>): Promise<T> {
  const s = await p;
  opened.push(s);
  return s;
}

const signal = () => new AbortController().signal;
const base = (o: Partial<GuardedFetchOptions> = {}): GuardedFetchOptions => ({
  policy: { allowLoopbackForTests: true, localAddresses: () => [] },
  env: {},
  lookup: fakeLookup({ "fetch.test": ["127.0.0.1"], "other.test": ["127.0.0.1"], "evil.test": ["10.0.0.7"] }),
  ...o,
});

describe("guardedFetch", () => {
  it("连检查过的地址（钉住），Host 用原主机名；每一跳只解析一次", async () => {
    const srv = await keep(startHttp((_req, res) => res.end("hello")));
    const lookup = fakeLookup({ "fetch.test": ["127.0.0.1"] });
    const hops: FetchHop[] = [];
    const r = await guardedFetch(`http://fetch.test:${srv.port}/a?b=1#frag`, 1000, signal(), base({ lookup, onHop: (h) => hops.push(h) }));
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe("hello");
    expect(r.url).toBe(`http://fetch.test:${srv.port}/a?b=1`);
    expect(srv.requests[0]!.headers.host).toBe(`fetch.test:${srv.port}`);
    expect(srv.requests[0]!.url).toBe("/a?b=1");
    expect(lookup.calls).toEqual(["fetch.test"]);
    expect(hops).toEqual([{ url: `http://fetch.test:${srv.port}/a?b=1`, address: "127.0.0.1", via: "direct", status: 200, error: null }]);
  });

  it("没开测试开关时回环被挡住；开了也挡住 OpenDots 自己的端口", async () => {
    const srv = await keep(startHttp((_req, res) => res.end("x")));
    await expect(guardedFetch(`http://127.0.0.1:${srv.port}/`, 1000, signal(), base({ policy: { localAddresses: () => [] } }))).rejects.toThrow(FetchRefusedError);
    await expect(
      guardedFetch(`http://fetch.test:${srv.port}/`, 1000, signal(), base({ policy: { allowLoopbackForTests: true, localAddresses: () => [], ownPorts: () => [srv.port] } })),
    ).rejects.toThrow(/OpenDots 自己的接口/);
    expect(srv.requests).toHaveLength(0);
  });

  it("重定向每一跳重新检查：跳到内网被挡住；相对地址照常跟随", async () => {
    const srv = await keep(
      startHttp((req, res) => {
        if (req.url === "/to-evil") {
          res.writeHead(302, { location: "http://evil.test/secret" });
          res.end();
        } else if (req.url === "/to-meta") {
          res.writeHead(301, { location: "http://169.254.169.254/latest/meta-data/" });
          res.end();
        } else if (req.url === "/rel") {
          res.writeHead(307, { location: "/final" });
          res.end();
        } else res.end(`at ${req.url}`);
      }),
    );
    await expect(guardedFetch(`http://fetch.test:${srv.port}/to-evil`, 1000, signal(), base())).rejects.toThrow(/10\.0\.0\.7/);
    await expect(guardedFetch(`http://fetch.test:${srv.port}/to-meta`, 1000, signal(), base())).rejects.toThrow(FetchRefusedError);
    const ok = await guardedFetch(`http://fetch.test:${srv.port}/rel`, 1000, signal(), base());
    expect(ok.body.toString()).toBe("at /final");
    expect(ok.chain).toEqual([`http://fetch.test:${srv.port}/rel`, `http://fetch.test:${srv.port}/final`]);
  });

  it("重定向最多 5 次", async () => {
    const srv = await keep(
      startHttp((req, res) => {
        const n = Number((req.url ?? "/0").slice(1));
        res.writeHead(302, { location: `/${n + 1}` });
        res.end();
      }),
    );
    await expect(guardedFetch(`http://fetch.test:${srv.port}/0`, 1000, signal(), base())).rejects.toThrow(/重定向超过 5 次/);
    expect(srv.requests).toHaveLength(6);
  });

  it("响应体按解压后的字节计数，超过上限就截断（压缩炸弹）", async () => {
    const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(100_000);
    const srv = await keep(
      startHttp((_req, res) => {
        res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
        res.end(bomb);
      }),
    );
    const r = await guardedFetch(`http://fetch.test:${srv.port}/`, 64 * 1024, signal(), base());
    expect(r.truncated).toBe(true);
    expect(r.body.length).toBe(64 * 1024);
  });

  it("总时限包括读正文：慢慢吐的响应照样超时", async () => {
    const srv = await keep(
      startHttp((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        const t = setInterval(() => res.write("."), 50);
        res.on("close", () => clearInterval(t));
      }),
    );
    const t0 = Date.now();
    const err = await guardedFetch(`http://fetch.test:${srv.port}/`, 1_000_000, signal(), base({ timeoutMs: 300 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpClientError);
    expect((err as HttpClientError).code).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("外面的 signal 中止时立刻停下", async () => {
    const srv = await keep(startHttp(() => {}));
    const ac = new AbortController();
    const p = guardedFetch(`http://fetch.test:${srv.port}/`, 1000, ac.signal, base());
    setTimeout(() => ac.abort(), 50);
    const err = await p.catch((e: unknown) => e);
    expect((err as HttpClientError).code).toBe("aborted");
  });

  it("一个主机名同时解析到公网和内网：拒绝", async () => {
    const lookup = fakeLookup({ "mixed.test": ["8.8.8.8", "192.168.1.10"] });
    await expect(guardedFetch("http://mixed.test/", 1000, signal(), base({ lookup }))).rejects.toThrow(/192\.168\.1\.10/);
  });

  it("走代理：CONNECT 写检查过的 IP 字面量，TLS 的 SNI 和 Host 仍用原主机名（第 11 节第 3 项）", async () => {
    const srv = await keep(startHttps((_req, res) => res.end("secure")));
    const proxy = await keep(startConnectProxy());
    const r = await guardedFetch(`https://fetch.test:${srv.port}/p`, 1000, signal(), base({ env: { HTTPS_PROXY: `http://user:pw@127.0.0.1:${proxy.port}` }, ca: TEST_CERT }));
    expect(r.body.toString()).toBe("secure");
    expect(proxy.connects).toEqual([`127.0.0.1:${srv.port}`]);
    expect(proxy.auths[0]).toBe(`Basic ${Buffer.from("user:pw").toString("base64")}`);
    expect(srv.requests[0]!.servername).toBe("fetch.test");
    expect(srv.requests[0]!.headers.host).toBe(`fetch.test:${srv.port}`);
  });

  it("走代理时 http 网址也用 CONNECT 到检查过的地址；NO_PROXY 命中的直连", async () => {
    const srv = await keep(startHttp((_req, res) => res.end("plain")));
    const proxy = await keep(startConnectProxy());
    const r = await guardedFetch(`http://fetch.test:${srv.port}/`, 1000, signal(), base({ env: { HTTP_PROXY: proxy.url } }));
    expect(r.body.toString()).toBe("plain");
    expect(proxy.connects).toEqual([`127.0.0.1:${srv.port}`]);
    const direct = await guardedFetch(`http://fetch.test:${srv.port}/`, 1000, signal(), base({ env: { HTTP_PROXY: proxy.url, NO_PROXY: "fetch.test" } }));
    expect(direct.body.toString()).toBe("plain");
    expect(proxy.connects).toHaveLength(1);
  });

  it("证书不对（主机名不匹配）就失败", async () => {
    const srv = await keep(startHttps((_req, res) => res.end("x")));
    const lookup = fakeLookup({ "wrong.test": ["127.0.0.1"] });
    const err = await guardedFetch(`https://wrong.test:${srv.port}/`, 1000, signal(), base({ lookup, ca: TEST_CERT })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpClientError);
  });

  it("代理拒绝 CONNECT、不支持的代理协议都报错", async () => {
    const srv = await keep(startHttps((_req, res) => res.end("x")));
    const proxy = await keep(startConnectProxy({ refuse: true }));
    await expect(guardedFetch(`https://fetch.test:${srv.port}/`, 1000, signal(), base({ env: { HTTPS_PROXY: proxy.url }, ca: TEST_CERT }))).rejects.toThrow(/代理拒绝/);
    await expect(guardedFetch(`https://fetch.test:${srv.port}/`, 1000, signal(), base({ env: { HTTPS_PROXY: "socks5://127.0.0.1:1" } }))).rejects.toThrow(/不支持 socks5/);
  });
});

describe("trustedRequest（搜索来源和 MCP 用）", () => {
  it("不做 SSRF 过滤、不跟随重定向：3xx 原样返回", async () => {
    const srv = await keep(
      startHttp((_req, res) => {
        res.writeHead(302, { location: "http://example.com/" });
        res.end();
      }),
    );
    const r = await trustedRequest({ method: "GET", url: new URL(`http://127.0.0.1:${srv.port}/s`), maxBytes: 1000, signal: signal(), env: {} });
    expect(r.status).toBe(302);
    expect(srv.requests).toHaveLength(1);
  });

  it("POST 带请求体；走代理时 CONNECT 写主机名", async () => {
    const srv = await keep(startHttps((req, res) => res.end(`got ${req.method}`)));
    const proxy = await keep(startConnectProxy());
    // 假代理只连 127.0.0.1：用 IP 字面量的网址，CONNECT 目标就是它本身。
    const r = await trustedRequest({
      method: "POST",
      url: new URL(`https://127.0.0.1:${srv.port}/search`),
      body: JSON.stringify({ q: 1 }),
      headers: { "Content-Type": "application/json" },
      maxBytes: 1000,
      signal: signal(),
      env: { HTTPS_PROXY: proxy.url },
      ca: TEST_CERT,
    }).catch((e: unknown) => e);
    // 自签证书只签了 fetch.test / other.test，IP 字面量的证书校验失败：说明确实建了 TLS 隧道并校验了证书。
    expect(r).toBeInstanceOf(HttpClientError);
    expect(proxy.connects).toEqual([`127.0.0.1:${srv.port}`]);
  });
});

describe("trustedFetch（MCP 的 SDK 用的 fetch，和 trustedRequest 同一套规则）", () => {
  it("响应体按流交出：收到响应头之后不再受 headersTimeoutMs 限制（SSE 可以慢慢来）", async () => {
    const held: { res: ServerResponse | null } = { res: null };
    const srv = await keep(
      startHttp((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: 1\n\n");
        held.res = res;
      }),
    );
    // 时限留足：机器负载高时连上本机、等到响应头也可能要几百毫秒（太紧会在拿到响应头之前就超时，测的就不是这件事了）
    const r = await trustedFetch({ env: {}, headersTimeoutMs: 1000 })(`http://127.0.0.1:${srv.port}/mcp`, { method: "POST", body: "{}" });
    expect(r.status).toBe(200);
    const reader = r.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value!).toString()).toBe("data: 1\n\n");
    // 等过了响应头的时限再给剩下的
    await new Promise((done) => setTimeout(done, 1300));
    held.res!.end("data: 2\n\n");
    let tail = "";
    for (;;) {
      const x = await reader.read();
      if (x.done) break;
      tail += Buffer.from(x.value).toString();
    }
    expect(tail).toBe("data: 2\n\n");
  });

  it("请求头：调用方的 Authorization 照带，Host、长度、压缩由客户端自己定；gzip 的响应体解压后交出，去掉对不上的头", async () => {
    const srv = await keep(
      startHttp((_req, res) => {
        const z = gzipSync(Buffer.from('{"ok":true}'));
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": String(z.length) });
        res.end(z);
      }),
    );
    const r = await trustedFetch({ env: {} })(new URL(`http://127.0.0.1:${srv.port}/mcp`), {
      method: "POST",
      body: '{"a":1}',
      headers: new Headers({ Authorization: "Bearer t", Host: "evil.test", "Content-Length": "1", "Accept-Encoding": "identity" }),
    });
    expect(await r.json()).toEqual({ ok: true });
    expect(r.headers.get("content-encoding")).toBeNull();
    expect(r.headers.get("content-length")).toBeNull();
    const got = srv.requests[0]!;
    expect(got.headers.authorization).toBe("Bearer t");
    expect(got.headers.host).toBe(`127.0.0.1:${srv.port}`);
    expect(got.headers["content-length"]).toBe("7");
    expect(got.headers["accept-encoding"]).not.toBe("identity");
    expect(got.body).toBe('{"a":1}');
  });

  it("读响应体时中止：流报错、连接断开", async () => {
    const srv = await keep(
      startHttp((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: 1\n\n");
      }),
    );
    const ac = new AbortController();
    const r = await trustedFetch({ env: {} })(`http://127.0.0.1:${srv.port}/`, { method: "POST", body: "{}", signal: ac.signal });
    const reader = r.body!.getReader();
    await reader.read();
    ac.abort();
    await expect(reader.read()).rejects.toThrow();
  });

  it("对方的状态码 Response 不认（HTTP 999）：报 HttpClientError，连接当场断开，不挂着等对方关", async () => {
    let closed: () => void = () => {};
    const gone = new Promise<void>((r) => (closed = r));
    const srv = await keep(
      startHttp((req, res) => {
        req.socket.once("close", () => closed());
        res.writeHead(999, { "content-type": "text/event-stream" });
        res.write("data: 1\n\n");
      }),
    );
    const err = await trustedFetch({ env: {} })(`http://127.0.0.1:${srv.port}/`, { method: "POST", body: "{}" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpClientError);
    expect((err as HttpClientError).message).toContain("999");
    // 服务端从不结束响应：连接断开只能是客户端这边断的
    await gone;
  });

  it("重定向：redirect 为 error 时报错，别的照原样交回 3xx，都不跟过去；不支持的代理协议、请求体、网址报错", async () => {
    const srv = await keep(
      startHttp((_req, res) => {
        res.writeHead(307, { location: "http://127.0.0.1:1/x" });
        res.end();
      }),
    );
    const f = trustedFetch({ env: {} });
    await expect(f(`http://127.0.0.1:${srv.port}/`, { method: "POST", body: "{}", redirect: "error" })).rejects.toThrow(/重定向/);
    expect((await f(`http://127.0.0.1:${srv.port}/`, { method: "POST", body: "{}", redirect: "manual" })).status).toBe(307);
    expect(srv.requests).toHaveLength(2);
    await expect(trustedFetch({ env: { HTTP_PROXY: "socks5://127.0.0.1:1" } })(`http://127.0.0.1:${srv.port}/`)).rejects.toThrow(/不支持 socks5/);
    await expect(f(`http://127.0.0.1:${srv.port}/`, { method: "POST", body: new Uint8Array([1]) })).rejects.toThrow(/字符串请求体/);
    await expect(f("file:///etc/passwd")).rejects.toThrow(/只支持 http、https/);
  });
});
