// SPDX-License-Identifier: GPL-3.0-or-later
// 探测接口：试搜一次、列出 MCP 工具（m2-spec 8.1）。搜索来源用假的或本机回放服务器，不联网。
import { afterEach, describe, expect, it } from "vitest";
import { Settings } from "@opendots/contracts";
import { HttpError } from "../http/errors.ts";
import { FakeMcpServer } from "./mcp/fake-server.ts";
import { mcpToolHash } from "./mcp/index.ts";
import { createInfoProbes, type InfoProbeDeps } from "./probes.ts";
import { startHttp, type TestServer } from "./testing/servers.ts";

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
