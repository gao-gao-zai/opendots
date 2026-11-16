// SPDX-License-Identifier: GPL-3.0-or-later
// 探测接口：试搜一次、列出 MCP 工具（m2-spec 8.1）。搜索来源用假的或本机回放服务器，不联网。
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { Settings } from "@opendots/contracts";
import type { InfoProbeUsage } from "../http/deps.ts";
import { HttpError } from "../http/errors.ts";
import { FakeMcpServer } from "./mcp/fake-server.ts";
import { mcpToolHash } from "./mcp/index.ts";
import { createInfoProbes, type InfoProbeDeps } from "./probes.ts";
import { startConnectProxy, startHttp, type TestProxy, type TestServer } from "./testing/servers.ts";

const servers: TestServer[] = [];
const mcpServers: FakeMcpServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const s of mcpServers.splice(0)) await s.stop();
});

function probes(info: unknown, over: Partial<InfoProbeDeps> = {}) {
  const settings = Settings.parse({ info });
  return createInfoProbes({
    settings: () => settings,
    revealSecret: (n) => (n === "brave_key" ? "brave-secret-1" : null),
    env: {},
    redact: (t) => t.replaceAll("brave-secret-1", "‹secret:brave_key›"),
    ...over,
  });
}

async function codeOf(p: Promise<unknown>): Promise<[string, string]> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(HttpError);
  return [(e as HttpError).code, (e as HttpError).message];
}

describe("searchTest", () => {
  it("用设置里的来源试搜 5 条；标题、摘要脱敏", async () => {
    let asked: { query: string; count: number } | null = null;
    const p = probes(
      { searchSources: [{ id: "s1", kind: "brave", label: "B", enabled: false }] },
      {
        searchSource: (cfg) => ({
          id: cfg.id,
          kind: cfg.kind,
          label: cfg.label,
          search: async (q) => {
            asked = q;
            return { hits: [{ title: "含 brave-secret-1 的标题", url: "https://e.org/", snippet: "摘要 brave-secret-1" }] };
          },
        }),
      },
    );
    // 停用的来源也能试搜（设置页上先试再启用）
    expect(await p.searchTest({ sourceId: "s1", query: "  hello  " })).toEqual({ hits: [{ title: "含 ‹secret:brave_key› 的标题", url: "https://e.org/", snippet: "摘要 ‹secret:brave_key›" }] });
    expect(asked).toEqual({ query: "hello", count: 5 });
  });

  it("真的发到（本机回放的）Brave 接口：带上密钥；失败时说人话、不带密钥", async () => {
    const ok = await startHttp((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ web: { results: [{ title: "T", url: "https://x.org/", description: "D" }] }, key: req.headers["x-subscription-token"] }));
    });
    servers.push(ok);
    const p = probes({ searchSources: [{ id: "b", kind: "brave", label: "B", baseUrl: `http://127.0.0.1:${ok.port}`, apiKeySecret: "brave_key", enabled: true }] });
    expect(await p.searchTest({ sourceId: "b", query: "q" })).toEqual({ hits: [{ title: "T", url: "https://x.org/", snippet: "D" }] });
    expect(ok.requests[0]!.headers["x-subscription-token"]).toBe("brave-secret-1");
    expect(new URL(ok.requests[0]!.url, "http://x").searchParams.get("count")).toBe("5");

    const bad = await startHttp((_req, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end("{}");
    });
    servers.push(bad);
    const q = probes({ searchSources: [{ id: "b", kind: "brave", label: "B", baseUrl: `http://127.0.0.1:${bad.port}`, apiKeySecret: "brave_key", enabled: true }] });
    const [code, msg] = await codeOf(q.searchTest({ sourceId: "b", query: "q" }));
    expect(code).toBe("rejected");
    expect(msg).toContain("429");
    expect(msg).not.toContain("brave-secret-1");
  });

  it("搜索词为空或太长：bad_request；没有这个来源：not_found", async () => {
    const p = probes({ searchSources: [] });
    expect((await codeOf(p.searchTest({ sourceId: "x", query: "   " })))[0]).toBe("bad_request");
    expect((await codeOf(p.searchTest({ sourceId: "x", query: "q".repeat(401) })))[0]).toBe("bad_request");
    expect(await codeOf(p.searchTest({ sourceId: "nope", query: "q" }))).toEqual(["not_found", "没有这个搜索来源：nope"]);
  });

  it("模型自带搜索但没配信息搜集模型：rejected", async () => {
    const p = probes({ searchSources: [{ id: "n", kind: "model_native", label: "N", enabled: true }] });
    const [code, msg] = await codeOf(p.searchTest({ sourceId: "n", query: "q" }));
    expect(code).toBe("rejected");
    expect(msg).toContain("还没配置信息搜集模型");
  });
});

describe("searchTest：模型自带搜索的用量和中止", () => {
  const MODEL = { id: "m", name: "m", api: "anthropic-messages", provider: "p", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 } as Model<any>;
  const INFO = { model: { provider: "p", modelId: "m" }, searchSources: [{ id: "n", kind: "model_native", label: "N", enabled: true }] };

  function reply(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
    return {
      role: "assistant",
      content: stopReason === "stop" ? [{ type: "text", text: "回答" }] : [],
      api: "anthropic-messages",
      provider: "p",
      model: "m",
      usage: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, totalTokens: 1600, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: 0,
    };
  }

  /** 假的模型：回一条消息；hold 时一直等到中止信号再回 aborted。 */
  function fakeModel(final: AssistantMessage, hold = false) {
    const seen: { signal: AbortSignal | undefined; calls: number } = { signal: undefined, calls: 0 };
    const fn: StreamFn = async (_model, _ctx, options) => {
      seen.calls++;
      seen.signal = options?.signal;
      const s = createAssistantMessageEventStream();
      const finish = (m: AssistantMessage) => {
        s.push({ type: "done", reason: m.stopReason, message: m } as never);
        s.end(m);
      };
      if (!hold) queueMicrotask(() => finish(final));
      else options?.signal?.addEventListener("abort", () => finish(reply("aborted")), { once: true });
      return s;
    };
    return { fn, seen };
  }

  function nativeProbes(fn: StreamFn) {
    return probes(INFO, { resolveModel: async () => ({ model: MODEL }), streamSimple: async () => fn });
  }

  it("试搜真的调了一次信息搜集模型：用量和花费报给调用方（HTTP 层写平台日志）", async () => {
    const { fn } = fakeModel(reply("stop"));
    const usage: InfoProbeUsage[] = [];
    await nativeProbes(fn).searchTest({ sourceId: "n", query: "q" }, { onUsage: (u) => usage.push(u) });
    // 输入含缓存读；花费按模型单价：(1000*2 + 100*10) / 1e6
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ modelRequests: 1, inputTokens: 1500, outputTokens: 100 });
    expect(usage[0]!.costUsd).toBeCloseTo((1000 * 2 + 100 * 10) / 1e6, 10);
  });

  it("供应商报错照样报用量；错误里对方的原文脱敏、截短，接在平台的说明后面", async () => {
    const { fn } = fakeModel(reply("error", `overloaded brave-secret-1 ${"x".repeat(2000)}`));
    const usage: InfoProbeUsage[] = [];
    const [code, msg] = await codeOf(nativeProbes(fn).searchTest({ sourceId: "n", query: "q" }, { onUsage: (u) => usage.push(u) }));
    expect(code).toBe("rejected");
    expect(usage).toHaveLength(1);
    expect(msg.startsWith("模型自带搜索失败（模型供应商返回了错误）。对方返回：overloaded ‹secret:brave_key›")).toBe(true);
    expect(msg).not.toContain("brave-secret-1");
    expect(msg.length).toBeLessThan(400);
  });

  it("HTTP 请求的中止信号交给搜索：网页断开就停，不等到时限", async () => {
    const { fn, seen } = fakeModel(reply("stop"), true);
    const ac = new AbortController();
    const p = nativeProbes(fn).searchTest({ sourceId: "n", query: "q" }, { signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    expect(seen.calls).toBe(1);
    expect(seen.signal?.aborted).toBe(false);
    ac.abort();
    const [code, msg] = await codeOf(p);
    expect(code).toBe("rejected");
    expect(msg).toContain("请求被中止");
  });
});

describe("mcpTools", () => {
  it("给了实现就转给它", async () => {
    const p = probes({}, { mcpTools: async (id) => ({ serverId: id, tools: [] }) as never });
    expect(await p.mcpTools("m1")).toEqual({ serverId: "m1", tools: [] });
  });

  async function fakeMcp(token?: string): Promise<FakeMcpServer> {
    const s = new FakeMcpServer(token ? { token } : {});
    await s.start();
    mcpServers.push(s);
    const schema = { type: "object", properties: { q: { type: "string" } } };
    s.setTool({ name: "search", description: "查文档", inputSchema: schema, annotations: { readOnlyHint: true }, handler: async () => ({ content: [] }) });
    s.setTool({ name: "write", description: "写", inputSchema: schema, handler: async () => ({ content: [] }) });
    return s;
  }

  const server = (url: string, over: Record<string, unknown> = {}) => ({ id: "m1", label: "文档服务", url, tokenSecret: null, allowedTools: [], enabled: false, ...over });

  it("默认：连上设置里的服务列出工具（没启用也能列），令牌从密钥库取，带上哈希和对方自称的注解", async () => {
    const s = await fakeMcp("mcp-secret-1");
    const p = probes({ mcpServers: [server(s.url, { tokenSecret: "mcp_tok" })] }, { revealSecret: (n) => (n === "mcp_tok" ? "mcp-secret-1" : null) });
    const out = await p.mcpTools("m1");
    const schema = { type: "object", properties: { q: { type: "string" } } };
    expect(out.tools).toEqual([
      { name: "search", description: "查文档", inputSchema: schema, hash: mcpToolHash({ name: "search", description: "查文档", inputSchema: schema }), annotations: { readOnlyHint: true } },
      { name: "write", description: "写", inputSchema: schema, hash: mcpToolHash({ name: "write", description: "写", inputSchema: schema }) },
    ]);
    expect(s.authHeaders).toContain("Bearer mcp-secret-1");
  });

  it("默认：服务不存在 not_found；令牌不在密钥库里 invalid_state，不去连；连不上、令牌不对 rejected（脱敏）", async () => {
    const s = await fakeMcp("mcp-secret-1");
    const cfg = { mcpServers: [server(s.url, { tokenSecret: "mcp_tok" })] };
    expect(await codeOf(probes(cfg).mcpTools("nope"))).toEqual(["not_found", "MCP 服务 nope 不存在"]);
    expect(await codeOf(probes(cfg, { revealSecret: () => null }).mcpTools("m1"))).toEqual(["invalid_state", "令牌 mcp_tok 不在密钥库里"]);
    const broken = probes(cfg, {
      revealSecret: () => {
        throw new Error("主密钥不对");
      },
    });
    expect(await codeOf(broken.mcpTools("m1"))).toEqual(["invalid_state", "令牌 mcp_tok 读不出来：主密钥不对"]);
    expect(s.httpMethods).toEqual([]);
    const [code, msg] = await codeOf(probes(cfg, { revealSecret: () => "wrong-token" }).mcpTools("m1"));
    expect(code).toBe("rejected");
    expect(msg).toContain("列出 MCP 服务「文档服务」的工具失败");
    // 连不上：对方地址里带着已知的密钥值也脱敏
    const down = probes({ mcpServers: [server("http://127.0.0.1:1/mcp?k=brave-secret-1")] });
    const [code2, msg2] = await codeOf(down.mcpTools("m1"));
    expect(code2).toBe("rejected");
    expect(msg2).not.toContain("brave-secret-1");
  });
});

describe("mcpTools：代理和中止", () => {
  const proxies: TestProxy[] = [];
  afterEach(async () => {
    for (const p of proxies.splice(0)) await p.close();
  });

  async function mcp() {
    const s = new FakeMcpServer();
    await s.start();
    mcpServers.push(s);
    s.setTool({ name: "search", description: "搜", inputSchema: { type: "object", properties: {} }, handler: async () => ({ content: [] }) });
    return s;
  }
  const info = (s: FakeMcpServer) => ({ mcpServers: [{ id: "srv", label: "服务", url: s.url, tokenSecret: null, allowedTools: [], enabled: false }] });

  it("默认实现照平台的环境变量走代理（和任务里的 MCP、搜索来源一样）", async () => {
    const s = await mcp();
    const proxy = await startConnectProxy();
    proxies.push(proxy);
    const r = await probes(info(s), { env: { HTTP_PROXY: proxy.url } }).mcpTools("srv");
    expect(r.tools.map((t) => t.name)).toEqual(["search"]);
    expect(proxy.connects.length).toBeGreaterThan(0);
    expect(proxy.connects.every((c) => c === new URL(s.url).host)).toBe(true);
  });

  it("HTTP 请求已经中止：不去连，按 rejected 报", async () => {
    const s = await mcp();
    const ac = new AbortController();
    ac.abort();
    const [code] = await codeOf(probes(info(s)).mcpTools("srv", { signal: ac.signal }));
    expect(code).toBe("rejected");
    expect(s.authHeaders).toEqual([]);
  });
});
