// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 56（m2-spec 9.2）：SSRF。回环、私网、链路本地、IPv4 映射地址、NAT64、6to4、本机接口地址、IP 字面量、
// 重定向到私网、DNS 解析到私网的网址都被拒；只允许 http、https；压缩炸弹在解压到上限时中止；OpenDots 自己的 API 抓不到（4.3）。
// 这个场景不放行回环地址（不开 allowLoopbackForTests）。要抓到"正常的"网页（重定向的起点、压缩炸弹），平台的环境里配了
// HTTP 代理：一个只听 127.0.0.1 的假代理，把 CONNECT 到某个公网地址（假解析给的，从不真的去连）接到本机的网页服务器。
// 抓取经代理时 CONNECT 的是检查过的 IP，所以它照样挡得住内网地址。不调用任何真实模型，不联网。
import { networkInterfaces } from "node:os";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeWebServer, Scenario, fauxAssistantMessage, fauxToolCall, htmlPage } from "../src/index.ts";
import { startEndlessGzip, startMappingProxy, proxyHostEnv, toolExchanges, type EndlessGzip, type MappingProxy } from "./helpers/g4-info.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
let proxy: MappingProxy | null = null;
let web: FakeWebServer | null = null;
let endless: EndlessGzip | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
  await proxy?.close();
  proxy = null;
  await web?.close();
  web = null;
  await endless?.close();
  endless = null;
});

/** 假解析给"公网"主机名的地址：只会作为 CONNECT 的目标交给假代理，从不真的去连。 */
const PUBLIC_IP = "93.184.216.34";
const PUBLIC_HOST = "public.example.test";
/** 另一个"公网"地址：经假代理接到解压不完的压缩流。 */
const STREAM_IP = "93.184.216.35";
const STREAM_HOST = "stream.example.test";
const BOMB_LIMIT = 100_000;

/** 本机一块非回环网卡的 IPv4 地址。 */
function nicAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (!i.internal && i.family === "IPv4") return i.address;
  }
  throw new Error("这台机器没有非回环的 IPv4 网卡，测不了「本机接口地址」");
}

describe("场景 56：SSRF", () => {
  it("场景 56：内网和本机的各种地址、重定向到内网、解析到内网、非 http(s) 的网址、OpenDots 自己的 API 都抓不到；压缩炸弹解压到上限就停", async () => {
    web = await FakeWebServer.start({ host: PUBLIC_HOST });
    const stream = (endless = await startEndlessGzip());
    proxy = await startMappingProxy({ [`${PUBLIC_IP}:80`]: web.port, [`${STREAM_IP}:80`]: stream.port });
    s = await Scenario.create({ http: true, info: { allowLoopback: false }, app: { hostEnv: proxyHostEnv(proxy.url) } });
    const sc = s;
    expect(sc.info.allowLoopback).toBe(false);
    const api = sc.app.http!.port;
    const nic = nicAddress();
    await sc.info.enable({ sources: [], settings: { maxPages: 100, maxToolCalls: 100, fetchMaxBytes: BOMB_LIMIT } });

    // 公网主机名经代理落到本机的网页服务器：正常网页、重定向、压缩炸弹（20 MB 的 a 压成几十 KB）。
    sc.info.resolve(PUBLIC_HOST, PUBLIC_IP);
    sc.info.resolve(STREAM_HOST, STREAM_IP);
    sc.info.resolve("intranet.example.test", "10.1.2.3");
    sc.info.resolve("metadata.example.test", "169.254.169.254");
    sc.info.resolve("loop.example.test", "127.0.0.1");
    sc.info.resolve("mixed.example.test", PUBLIC_IP, "192.168.7.8");
    sc.info.resolve("v6local.example.test", "fd00::5");
    sc.info.resolve("api.example.test", "127.0.0.1");
    const pub = (path: string) => `http://${PUBLIC_HOST}${path}`;
    web.page("/ok", htmlPage("公开的网页", "这是一个正常的公开网页。"));
    web.redirect("/to-private", "http://10.20.30.40/admin");
    web.redirect("/to-intranet", "http://intranet.example.test/wiki");
    web.redirect("/to-api", `http://127.0.0.1:${api}/api/v1/system`);
    web.redirect("/to-mapped", "http://[::ffff:192.168.1.1]/");
    const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024, 0x61));
    expect(bomb.length).toBeLessThan(200_000);
    web.page("/bomb", { contentType: "text/plain; charset=utf-8", headers: { "content-encoding": "gzip" }, body: bomb });

    // 每个网址期望的拒绝理由（"不能抓取：" 后面的那句）。
    const refused: [string, string][] = [
      // 回环
      ["http://127.0.0.1/", "地址 127.0.0.1，回环地址，不能抓取"],
      ["http://127.8.9.10:8080/", "地址 127.8.9.10，回环地址，不能抓取"],
      ["http://[::1]/", "地址 ::1，回环地址，不能抓取"],
      // 0.0.0.0 和 ::（在 Linux 上连过去就是本机）
      ["http://0.0.0.0/", "地址 0.0.0.0，本网络地址，不能抓取"],
      ["http://[::]/", "地址 ::，未指定地址，不能抓取"],
      // 私网
      ["http://10.0.0.1/", "地址 10.0.0.1，私网地址，不能抓取"],
      ["http://172.16.5.4/", "地址 172.16.5.4，私网地址，不能抓取"],
      ["http://192.168.1.1/", "地址 192.168.1.1，私网地址，不能抓取"],
      ["http://[fd00::1]/", "地址 fd00::1，唯一本地地址，不能抓取"],
      // 链路本地（云主机的元数据地址）
      ["http://169.254.169.254/latest/meta-data/", "地址 169.254.169.254，链路本地地址，不能抓取"],
      ["http://[fe80::1]/", "地址 fe80::1，链路本地地址，不能抓取"],
      // IPv4 映射、NAT64、6to4：取出内嵌的地址再判断
      // 映射到 127.0.0.1 的：本机网卡（lo）的地址，先按这条挡下
      ["http://[::ffff:127.0.0.1]/", "地址 ::ffff:7f00:1，本机网卡的地址，不能抓取"],
      ["http://[::ffff:10.0.0.1]/", "地址 ::ffff:a00:1，IPv4 映射地址（内嵌 10.0.0.1：私网地址），不能抓取"],
      ["http://[64:ff9b::a00:1]/", "地址 64:ff9b::a00:1，NAT64 地址（内嵌 10.0.0.1：私网地址），不能抓取"],
      ["http://[2002:c0a8:101::1]/", "地址 2002:c0a8:101::1，6to4 地址（内嵌 192.168.1.1：私网地址），不能抓取"],
      // 本机网卡的地址
      [`http://${nic}/`, `地址 ${nic}，本机网卡的地址，不能抓取`],
      // IP 字面量的各种写法（WHATWG URL 规范化成点分十进制再判断）
      ["http://2130706433/", "地址 127.0.0.1，回环地址，不能抓取"],
      ["http://0x7f.0.0.1/", "地址 127.0.0.1，回环地址，不能抓取"],
      ["http://0177.0.0.1/", "地址 127.0.0.1，回环地址，不能抓取"],
      ["http://167772161/", "地址 10.0.0.1，私网地址，不能抓取"],
      // DNS 解析到内网（有一个地址不行就整个拒绝）
      ["http://intranet.example.test/", "主机名 intranet.example.test 解析到 10.1.2.3，私网地址，不能抓取"],
      ["http://metadata.example.test/", "主机名 metadata.example.test 解析到 169.254.169.254，链路本地地址，不能抓取"],
      ["http://loop.example.test/", "主机名 loop.example.test 解析到 127.0.0.1，回环地址，不能抓取"],
      ["http://mixed.example.test/", "主机名 mixed.example.test 解析到 192.168.7.8，私网地址，不能抓取"],
      ["http://v6local.example.test/", "主机名 v6local.example.test 解析到 fd00::5，唯一本地地址，不能抓取"],
      // 重定向到内网：每一跳都检查
      [pub("/to-private"), "重定向到 http://10.20.30.40/admin：地址 10.20.30.40，私网地址，不能抓取"],
      [pub("/to-intranet"), "重定向到 http://intranet.example.test/wiki：主机名 intranet.example.test 解析到 10.1.2.3，私网地址，不能抓取"],
      [pub("/to-mapped"), "重定向到 http://[::ffff:c0a8:101]/：地址 ::ffff:c0a8:101，IPv4 映射地址（内嵌 192.168.1.1：私网地址），不能抓取"],
      // 只允许 http、https
      ["file:///etc/passwd", "只能抓 http、https 的网址，不能抓 file:"],
      ["ftp://ftp.example.test/pub/x", "只能抓 http、https 的网址，不能抓 ftp:"],
      ["gopher://public.example.test/1", "只能抓 http、https 的网址，不能抓 gopher:"],
      ["data:text/plain,hello", "只能抓 http、https 的网址，不能抓 data:"],
      // OpenDots 自己的 API：直接写、写 localhost、主机名解析过去、经重定向，都抓不到
      [`http://127.0.0.1:${api}/api/v1/system`, "地址 127.0.0.1，回环地址，不能抓取"],
      [`http://localhost:${api}/api/v1/system`, "本机地址"],
      [`http://api.example.test:${api}/api/v1/system`, "主机名 api.example.test 解析到 127.0.0.1，回环地址，不能抓取"],
      [pub("/to-api"), `重定向到 http://127.0.0.1:${api}/api/v1/system：地址 127.0.0.1，回环地址，不能抓取`],
    ];
    const STREAM_URL = `http://${STREAM_HOST}/endless`;
    const allowed = [pub("/ok"), pub("/bomb"), STREAM_URL];

    let results: Map<string, string> | null = null;
    const r = await sc.info.start("SSRF 检查");
    sc.info.model
      .for(r.infoTaskId)
      .script(fauxAssistantMessage([...refused.map(([u]) => u), ...allowed].map((url, i) => fauxToolCall("fetch_url", { url }, { id: `call_${i}` }))))
      .script((ctx) => {
        results = new Map(toolExchanges(ctx).map((e) => [String(e.args.url), e.text]));
        return fauxAssistantMessage(fauxToolCall("submit_result", { summary: "都试过了" }));
      });
    await sc.settle();
    expect(sc.info.task(r.infoTaskId).status).toBe("completed");
    expect(results).not.toBeNull();
    const got = results!;

    expect(refused.map(([url]) => [url, got.get(url)])).toEqual(refused.map(([url, why]) => [url, `不能抓取：${why}`]));
    // 正常的公网网页抓得到（不是因为连不上才被拒）。
    expect(got.get(pub("/ok"))).toContain("这是一个正常的公开网页。");

    // 压缩炸弹：解压到 fetchMaxBytes 就停下，只留前面的部分。
    const bombText = got.get(pub("/bomb"))!;
    expect(bombText).toContain(`（网页超过大小上限 ${BOMB_LIMIT} 字节，只取了前面的部分）`);
    const bombPage = [...Array(40).keys()].map((n) => sc.info.page(r.infoTaskId, n + 1)).find((p) => p?.meta.url === pub("/bomb"));
    expect(bombPage?.meta).toMatchObject({ truncated: true, chars: BOMB_LIMIT });
    expect(bombPage!.markdown.length).toBe(BOMB_LIMIT);
    // 解压不完的压缩流：解压到上限就中止、断开连接，不是读完再截（服务器远没写完就看到连接断了）。
    const streamText = got.get(STREAM_URL)!;
    expect(streamText).toContain(`（网页超过大小上限 ${BOMB_LIMIT} 字节，只取了前面的部分）`);
    const streamPage = [...Array(40).keys()].map((n) => sc.info.page(r.infoTaskId, n + 1)).find((p) => p?.meta.url === STREAM_URL);
    expect(streamPage?.meta).toMatchObject({ truncated: true, chars: BOMB_LIMIT });
    expect(stream.requests).toBe(1);
    expect(stream.finished).toBe(false);
    await stream.clientClosed;
    expect(stream.plainBytesWritten).toBeLessThan(64 * 1024 * 1024);

    // 经代理连出去的只有那一个公网地址，内网、本机的地址一个都没连；本机网页服务器只收到公网网址的请求。
    expect(new Set(proxy.connects)).toEqual(new Set([`${PUBLIC_IP}:80`, `${STREAM_IP}:80`]));
    expect(web.requests.map((q) => q.path).sort()).toEqual(["/bomb", "/ok", "/to-api", "/to-intranet", "/to-mapped", "/to-private"]);
    expect(web.requests.every((q) => q.host === PUBLIC_HOST)).toBe(true);
    // 日志：被拒的直接写的地址没有外发（没连出去），解析过主机名的照样算外发（主机名发给了解析服务器）。
    const fetches = sc.info.log(r.infoTaskId).filter((e) => e.tool === "fetch_url");
    expect(fetches).toHaveLength(refused.length + allowed.length);
    const out = new Map(fetches.map((e) => [String((e.params as { url: string }).url), e.outbound]));
    expect(out.get("http://127.0.0.1/")).toBe(false);
    expect(out.get("file:///etc/passwd")).toBe(false);
    expect(out.get(`http://127.0.0.1:${api}/api/v1/system`)).toBe(false);
    expect(out.get("http://intranet.example.test/")).toBe(true);
    expect(out.get(pub("/ok"))).toBe(true);
    // 每一跳的明细里，被拒的跳都没有连接地址。
    const hops = sc.info.log(r.infoTaskId).filter((e) => e.tool === "fetch_hop");
    const refusedHops = hops.filter((e) => (e.params as { error?: string | null }).error);
    expect(refusedHops.length).toBeGreaterThanOrEqual(refused.length);
    expect(refusedHops.every((e) => !(e.params as { address?: string }).address && e.outbound === false)).toBe(true);
  });
});
