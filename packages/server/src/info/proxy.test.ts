// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { authority, proxyAuthHeader, proxyFor } from "./net/proxy.ts";

const u = (s: string) => new URL(s);

describe("proxyFor：照 curl 的习惯读代理设置", () => {
  it("没配代理就直连；https 读 https_proxy，http 读 http_proxy，小写优先", () => {
    expect(proxyFor(u("https://example.com/"), {})).toEqual({ kind: "direct" });
    const env = { HTTPS_PROXY: "http://upper:1", https_proxy: "http://lower:2", HTTP_PROXY: "http://plain:3" };
    const https = proxyFor(u("https://example.com/"), env);
    expect(https.kind === "proxy" && https.url.host).toBe("lower:2");
    const http = proxyFor(u("http://example.com/"), env);
    expect(http.kind === "proxy" && http.url.host).toBe("plain:3");
    const bare = proxyFor(u("https://example.com/"), { HTTPS_PROXY: "127.0.0.1:10808" });
    expect(bare.kind === "proxy" && bare.url.href).toBe("http://127.0.0.1:10808/");
  });

  it("NO_PROXY：*、域名后缀、IP、CIDR、带端口", () => {
    const env = (no: string) => ({ HTTPS_PROXY: "http://p:1", NO_PROXY: no });
    expect(proxyFor(u("https://example.com/"), env("*")).kind).toBe("direct");
    expect(proxyFor(u("https://a.example.com/"), env("example.com")).kind).toBe("direct");
    expect(proxyFor(u("https://a.example.com/"), env(".example.com")).kind).toBe("direct");
    expect(proxyFor(u("https://notexample.com/"), env("example.com")).kind).toBe("proxy");
    expect(proxyFor(u("https://127.0.0.1/"), env("localhost,127.0.0.1,::1")).kind).toBe("direct");
    expect(proxyFor(u("https://[::1]:8443/"), env("localhost,127.0.0.1,::1")).kind).toBe("direct");
    expect(proxyFor(u("https://10.1.2.3/"), env("10.0.0.0/8")).kind).toBe("direct");
    expect(proxyFor(u("https://11.1.2.3/"), env("10.0.0.0/8")).kind).toBe("proxy");
    expect(proxyFor(u("https://example.com:8443/"), env("example.com:8443")).kind).toBe("direct");
    expect(proxyFor(u("https://example.com/"), env("example.com:8443")).kind).toBe("proxy");
  });

  it("只支持 http 代理：socks 之类当成配置错误，不悄悄直连", () => {
    const r = proxyFor(u("https://example.com/"), { HTTPS_PROXY: "socks5://127.0.0.1:1080" });
    expect(r.kind).toBe("unsupported");
  });

  it("代理的用户名密码变成 Basic 认证；CONNECT 目标给 IPv6 加方括号", () => {
    expect(proxyAuthHeader(new URL("http://u%40x:p%3Aw@proxy:1"))).toBe(`Basic ${Buffer.from("u@x:p:w").toString("base64")}`);
    expect(proxyAuthHeader(new URL("http://proxy:1"))).toBeNull();
    expect(authority("2001:db8::1", 443)).toBe("[2001:db8::1]:443");
    expect(authority("[::1]", 80)).toBe("[::1]:80");
    expect(authority("example.com", 443)).toBe("example.com:443");
  });
});
