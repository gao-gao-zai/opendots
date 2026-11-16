// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { checkAddress, checkFetchUrl, classifyAddress, embeddedIPv4, normalizeAddress, parseAddress, resolveChecked } from "./ssrf.ts";
import { fakeLookup } from "./testing/servers.ts";
import ipaddr from "ipaddr.js";

const noLocal = { localAddresses: () => [] as string[] };

describe("classifyAddress：只放行全球单播", () => {
  it.each([
    ["0.0.0.0", "本网络"],
    ["0.1.2.3", "本网络"],
    ["10.1.2.3", "私网"],
    ["100.64.0.1", "运营商 NAT"],
    ["100.127.255.254", "运营商 NAT"],
    ["127.0.0.1", "回环"],
    ["127.255.255.255", "回环"],
    ["169.254.169.254", "链路本地"],
    ["172.16.0.1", "私网"],
    ["172.31.255.255", "私网"],
    ["192.168.1.1", "私网"],
    ["198.18.0.1", "基准测试"],
    ["198.19.255.255", "基准测试"],
    ["224.0.0.1", "组播"],
    ["239.255.255.250", "组播"],
    ["240.0.0.1", "保留"],
    ["255.255.255.255", "广播"],
    ["192.0.2.1", "不是全球单播"],
    ["::", "未指定"],
    ["::1", "回环"],
    ["::7f00:1", "IPv4 兼容"],
    ["::ffff:127.0.0.1", "IPv4 映射"],
    ["::ffff:8.8.8.8", "IPv4 映射"],
    ["64:ff9b::a00:1", "NAT64"],
    ["64:ff9b:1::1", "本地 NAT64"],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "Teredo"],
    ["2002:c0a8:101::1", "6to4"],
    ["fc00::1", "唯一本地"],
    ["fd12:3456::1", "唯一本地"],
    ["fe80::1", "链路本地"],
    ["fec0::1", "站点本地"],
    ["ff02::1", "组播"],
    ["2001:db8::1", "不是全球单播"],
    ["100::1", "不是全球单播"],
    ["3fff::1", "不是全球单播"],
  ])("%s 被挡住（%s）", (addr, why) => {
    const v = classifyAddress(addr);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain(why);
  });

  it.each(["8.8.8.8", "1.1.1.1", "93.184.215.14", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"])("%s 放行", (addr) => {
    expect(classifyAddress(addr)).toEqual({ ok: true });
  });

  it("内嵌的 IPv4 一并写进理由", () => {
    const v = classifyAddress("64:ff9b::7f00:1");
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain("127.0.0.1");
    const six = classifyAddress("2002:0a00:0001::1");
    if (!six.ok) expect(six.reason).toContain("10.0.0.1");
  });

  it("取出内嵌的地址：映射、兼容、NAT64、6to4、Teredo（客户端按位取反）", () => {
    const e = (a: string) => embeddedIPv4(ipaddr.IPv6.parse(a)).map((x) => x.toString());
    expect(e("::ffff:10.0.0.1")).toEqual(["10.0.0.1"]);
    expect(e("::10.0.0.1")).toEqual(["10.0.0.1"]);
    expect(e("64:ff9b::8.8.8.8")).toEqual(["8.8.8.8"]);
    expect(e("2002:c0a8:0101::")).toEqual(["192.168.1.1"]);
    // Teredo：服务器 65.54.227.120，客户端 192.0.2.45 取反存成 3fff:fdd2
    expect(e("2001:0:4136:e378:8000:63bf:3fff:fdd2")).toEqual(["65.54.227.120", "192.0.2.45"]);
    expect(e("2606:4700::1")).toEqual([]);
  });

  it("不是 IP、非标准写法一律不认", () => {
    expect(parseAddress("0x7f.1")).toBeNull();
    expect(parseAddress("2130706433")).toBeNull();
    expect(parseAddress("example.com")).toBeNull();
    expect(classifyAddress("example.com").ok).toBe(false);
  });

  it("规范写法：RFC 5952，去掉方括号和区域编号", () => {
    expect(normalizeAddress("[2001:DB8:0:0:0:0:0:1]")).toBe("2001:db8::1");
    expect(normalizeAddress("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeAddress("8.8.8.8")).toBe("8.8.8.8");
  });
});

describe("checkAddress：本机接口、测试开关、OpenDots 自己的端口", () => {
  it("回环默认挡住；测试开关放行，但 OpenDots 自己的端口照样挡住", () => {
    expect(checkAddress("127.0.0.1", 80, noLocal).ok).toBe(false);
    expect(checkAddress("::1", 80, noLocal).ok).toBe(false);
    const policy = { ...noLocal, allowLoopbackForTests: true, ownPorts: () => [7787] };
    expect(checkAddress("127.0.0.1", 8080, policy)).toEqual({ ok: true });
    expect(checkAddress("::1", 8080, policy)).toEqual({ ok: true });
    const own = checkAddress("127.0.0.1", 7787, policy);
    expect(own.ok).toBe(false);
    if (!own.ok) expect(own.reason).toContain("OpenDots 自己的接口");
    // 测试开关只放行回环，不放行私网
    expect(checkAddress("10.0.0.1", 8080, policy).ok).toBe(false);
  });

  it("本机网卡的地址一律拒绝（绑在 0.0.0.0 上的服务用公网地址也能抓到）", () => {
    const policy = { localAddresses: () => ["203.0.113.7", "2a01:4f8::7"] };
    const v4 = checkAddress("203.0.113.7", 80, policy);
    expect(v4.ok).toBe(false);
    if (!v4.ok) expect(v4.reason).toContain("本机网卡");
    expect(checkAddress("2a01:4f8:0:0::7", 443, policy).ok).toBe(false);
    expect(checkAddress("::ffff:203.0.113.7", 80, policy).ok).toBe(false);
    expect(checkAddress("8.8.8.8", 80, policy)).toEqual({ ok: true });
  });
});

describe("checkFetchUrl：字面检查", () => {
  it("只许 http、https；不许带用户名密码；不许 localhost", () => {
    expect(checkFetchUrl("file:///etc/passwd").ok).toBe(false);
    expect(checkFetchUrl("ftp://example.com/").ok).toBe(false);
    expect(checkFetchUrl("gopher://example.com/").ok).toBe(false);
    expect(checkFetchUrl("http://user:pw@example.com/").ok).toBe(false);
    expect(checkFetchUrl("http://localhost:7787/").ok).toBe(false);
    expect(checkFetchUrl("http://api.localhost./").ok).toBe(false);
    expect(checkFetchUrl("not a url").ok).toBe(false);
    expect(checkFetchUrl(`https://example.com/${"a".repeat(9000)}`).ok).toBe(false);
  });

  it("主机名先经 WHATWG URL 规范化：十六进制、整数写法的 IP 变成点分十进制再查", () => {
    const hex = checkFetchUrl("http://0x7f.1/");
    expect(hex.ok && hex.value).toMatchObject({ host: "127.0.0.1", literal: true });
    const int = checkFetchUrl("http://2130706433:8080/x#frag");
    expect(int.ok && int.value).toMatchObject({ host: "127.0.0.1", port: 8080, literal: true });
    if (int.ok) expect(int.value.url.hash).toBe("");
    const v6 = checkFetchUrl("http://[::FFFF:7F00:1]/");
    expect(v6.ok && v6.value).toMatchObject({ host: "::ffff:7f00:1", literal: true });
    const name = checkFetchUrl("https://Example.COM/a");
    expect(name.ok && name.value).toMatchObject({ host: "example.com", port: 443, literal: false });
  });
});

describe("resolveChecked：逐个检查解析出的地址", () => {
  it("每个地址都要是全球单播；有一个不行就整个拒绝", async () => {
    const lookup = fakeLookup({ "mixed.test": ["8.8.8.8", "10.0.0.5"], "good.test": ["8.8.8.8", "2606:4700::1"] });
    const mixed = checkFetchUrl("http://mixed.test/");
    const r1 = await resolveChecked(mixed.ok ? mixed.value : (null as never), noLocal, lookup);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toContain("10.0.0.5");
    const good = checkFetchUrl("http://good.test/");
    const r2 = await resolveChecked(good.ok ? good.value : (null as never), noLocal, lookup);
    expect(r2).toEqual({ ok: true, addresses: [{ address: "8.8.8.8", family: 4 }, { address: "2606:4700::1", family: 6 }] });
  });

  it("IP 字面量不查 DNS，同样检查；解析失败、没有结果都拒绝", async () => {
    const lookup = fakeLookup({ "empty.test": [] });
    const lit = checkFetchUrl("http://169.254.169.254/latest/meta-data/");
    const r = await resolveChecked(lit.ok ? lit.value : (null as never), noLocal, lookup);
    expect(r.ok).toBe(false);
    expect(lookup.calls).toEqual([]);
    const missing = checkFetchUrl("http://nowhere.test/");
    expect((await resolveChecked(missing.ok ? missing.value : (null as never), noLocal, lookup)).ok).toBe(false);
    const empty = checkFetchUrl("http://empty.test/");
    expect((await resolveChecked(empty.ok ? empty.value : (null as never), noLocal, lookup)).ok).toBe(false);
  });
});
