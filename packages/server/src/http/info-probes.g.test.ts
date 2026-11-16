// SPDX-License-Identifier: GPL-3.0-or-later
// G 块：两个探测接口（m2-spec 8.1 PROBE_ROUTES）——参数校验、Origin 校验、没接上时的错误、实现出错时的处理。
import { DEFAULT_SETTINGS, type EventBody, type InfoSearchTestRequest, type McpToolsResponse, type Settings } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import type { HttpLogger, InfoProbeCall, InfoProbes } from "./deps.ts";
import { HttpError } from "./errors.ts";
import { BASE, PORT, makeHarness, type Harness } from "./test-helpers.ts";

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  info: {
    ...DEFAULT_SETTINGS.info,
    searchSources: [
      { id: "src_brave", kind: "brave", label: "Brave", apiKeySecret: "BRAVE_KEY", enabled: true },
      { id: "src_off", kind: "searxng", label: "本机", baseUrl: "http://127.0.0.1:8888", enabled: false },
    ],
    mcpServers: [{ id: "mcp_docs", label: "文档", url: "https://mcp.example/mcp", allowedTools: [], enabled: true }],
  },
};

const TOOLS: McpToolsResponse = {
  tools: [{ name: "search_docs", description: "查文档", inputSchema: { type: "object", properties: { q: { type: "string" } } }, hash: "h1" }],
};

class FakeProbes implements InfoProbes {
  readonly searches: InfoSearchTestRequest[] = [];
  readonly listed: string[] = [];
  readonly calls: InfoProbeCall[] = [];
  searchImpl: (req: InfoSearchTestRequest, call: InfoProbeCall) => Promise<unknown> = async (req) => ({
    hits: [{ title: `关于 ${req.query}`, url: "https://example.com/", snippet: "摘要" }],
  });
  toolsImpl: (id: string) => Promise<unknown> = async () => TOOLS;
  async searchTest(req: InfoSearchTestRequest, call: InfoProbeCall = {}) {
    this.searches.push(req);
    this.calls.push(call);
    return (await this.searchImpl(req, call)) as Awaited<ReturnType<InfoProbes["searchTest"]>>;
  }
  async mcpTools(id: string, call: InfoProbeCall = {}) {
    this.listed.push(id);
    this.calls.push(call);
    return (await this.toolsImpl(id)) as McpToolsResponse;
  }
}

async function setup(probes: InfoProbes | null = new FakeProbes(), secrets: { name: string; value: string }[] = [], logger?: HttpLogger): Promise<Harness> {
  const h = await makeHarness({ ...(probes ? { infoProbes: probes } : {}), ...(logger ? { logger } : {}) });
  h.vault.values = () => secrets;
  h.store.append({ type: "settings.updated", payload: SETTINGS } as EventBody);
  return h;
}

async function errorOf(res: Response): Promise<{ code: string; message: string; details?: unknown }> {
  return ((await res.json()) as { error: { code: string; message: string; details?: unknown } }).error;
}

const SEARCH = "/api/v1/info/search-test";
const TOOLS_PATH = "/api/v1/info/mcp-servers/mcp_docs/tools";

describe("G 块：POST /info/search-test", () => {
  it("校验通过后交给实现，返回结果；不产生命令", async () => {
    const probes = new FakeProbes();
    const h = await setup(probes);
    const res = await h.request("POST", SEARCH, { body: { sourceId: "src_brave", query: "  OpenDots  " } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ hits: [{ title: "关于 OpenDots", url: "https://example.com/", snippet: "摘要" }] });
    expect(probes.searches).toEqual([{ sourceId: "src_brave", query: "OpenDots" }]);
    // 没启用的来源也能试；网页的写接口客户端带的 commandId 不算多余参数，也不交给实现
    expect((await h.request("POST", SEARCH, { body: { sourceId: "src_off", query: "q", commandId: "c-1" } })).status).toBe(200);
    expect(probes.searches[1]).toEqual({ sourceId: "src_off", query: "q" });
    expect(h.sink.commands).toEqual([]);
  });

  it("Origin 不对、没有配对时拒绝，不调实现", async () => {
    const probes = new FakeProbes();
    const h = await setup(probes);
    const body = { sourceId: "src_brave", query: "q" };
    for (const origin of [null, "http://evil.example", `http://127.0.0.1:${PORT + 1}`, "null"]) {
      const res = await h.request("POST", SEARCH, { body, origin });
      expect(res.status, String(origin)).toBe(403);
      expect((await errorOf(res)).code).toBe("forbidden");
    }
    expect((await h.request("POST", SEARCH, { body, cookie: null })).status).toBe(401);
    expect(probes.searches).toEqual([]);
    expect((await h.request("POST", SEARCH, { body, origin: `http://localhost:${PORT}` })).status).toBe(200);
    expect((await h.request("POST", SEARCH, { body, origin: BASE })).status).toBe(200);
  });

  it("参数不对 400，来源不存在 404，都不调实现", async () => {
    const probes = new FakeProbes();
    const h = await setup(probes);
    for (const body of [
      {},
      { sourceId: "src_brave" },
      { query: "q" },
      { sourceId: "src_brave", query: "   " },
      { sourceId: "", query: "q" },
      { sourceId: 1, query: "q" },
      { sourceId: "src_brave", query: "q".repeat(1001) },
      { sourceId: "src_brave", query: "q", extra: true },
      "[1]",
      "不是 JSON",
    ]) {
      const res = await h.request("POST", SEARCH, { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await errorOf(res)).code).toBe("bad_request");
    }
    const missing = await h.request("POST", SEARCH, { body: { sourceId: "src_nope", query: "q" } });
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).message).toContain("搜索来源 src_nope 不存在");
    expect(probes.searches).toEqual([]);
  });

  it("没接上实现时返回明确的错误", async () => {
    const h = await setup(null);
    const res = await h.request("POST", SEARCH, { body: { sourceId: "src_brave", query: "q" } });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).message).toBe("未实现：搜索来源试搜还没有接上");
  });

  it("实现抛 HttpError 时照原样返回；别的错误脱敏、截断后按 rejected 返回；结果形状不对时 500", async () => {
    const probes = new FakeProbes();
    const h = await setup(probes, [{ name: "BRAVE_KEY", value: "sk-very-secret-key" }]);
    const body = { sourceId: "src_brave", query: "q" };

    probes.searchImpl = async () => {
      throw new HttpError("limit_exceeded", "搜索来源限流了");
    };
    let res = await h.request("POST", SEARCH, { body });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({ code: "limit_exceeded", message: "搜索来源限流了" });

    probes.searchImpl = async () => {
      throw { error: { code: "forbidden", message: "密钥无效" } };
    };
    res = await h.request("POST", SEARCH, { body });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).message).toBe("密钥无效");

    probes.searchImpl = async () => {
      throw new Error(`request to https://api.example/?key=sk-very-secret-key failed ${"x".repeat(2000)}`);
    };
    res = await h.request("POST", SEARCH, { body });
    expect(res.status).toBe(409);
    const err = await errorOf(res);
    expect(err.code).toBe("rejected");
    expect(err.message).toContain("探测失败：request to https://api.example/?key=‹secret:BRAVE_KEY› failed");
    expect(err.message).not.toContain("sk-very-secret-key");
    expect(err.message.length).toBeLessThanOrEqual("探测失败：".length + 500);

    probes.searchImpl = async () => ({ hits: [{ title: 1 }] });
    res = await h.request("POST", SEARCH, { body });
    expect(res.status).toBe(500);
    expect(await errorOf(res)).toEqual({ code: "internal", message: "探测结果的格式不对" });
  });

  it("实现自己抛的 HttpError、ApiError 形状的错误：保留错误码，文字和 details 照样脱敏、截断", async () => {
    const probes = new FakeProbes();
    const h = await setup(probes, [{ name: "BRAVE_KEY", value: "sk-very-secret-key" }]);
    const body = { sourceId: "src_brave", query: "q" };

    probes.searchImpl = async () => {
      throw new HttpError("rejected", `Brave 返回 401：invalid token sk-very-secret-key ${"y".repeat(2000)}`, { echoed: "sk-very-secret-key" });
    };
    let res = await h.request("POST", SEARCH, { body });
    expect(res.status).toBe(409);
    let err = await errorOf(res);
    expect(err.code).toBe("rejected");
    expect(err.message).toContain("invalid token ‹secret:BRAVE_KEY›");
    expect(err.message.length).toBeLessThanOrEqual(500);
    expect(JSON.stringify(err)).not.toContain("sk-very-secret-key");

    probes.searchImpl = async () => {
      throw { error: { code: "forbidden", message: "密钥 sk-very-secret-key 无效" } };
    };
    res = await h.request("POST", SEARCH, { body });
    expect(res.status).toBe(403);
    err = await errorOf(res);
    expect(err.message).toBe("密钥 ‹secret:BRAVE_KEY› 无效");
  });
});

describe("G 块：探测的中止信号和用量", () => {
  it("HTTP 请求的中止信号交给实现；model_native 试搜报来的用量写进平台日志，不进返回的结果", async () => {
    const probes = new FakeProbes();
    probes.searchImpl = async (req, call) => {
      call.onUsage?.({ modelRequests: 1, inputTokens: 1200, outputTokens: 80, costUsd: 0.0031 });
      return { hits: [], usage: "不该带出去" };
    };
    const infos: [string, Record<string, unknown> | undefined][] = [];
    const logger: HttpLogger = { warn: () => {}, error: () => {}, info: (msg, fields) => infos.push([msg, fields]) };
    const h = await setup(probes, [], logger);
    const res = await h.request("POST", SEARCH, { body: { sourceId: "src_brave", query: "q" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hits: [] });
    expect(infos).toEqual([["[info] 试搜用了信息搜集模型", { sourceId: "src_brave", modelRequests: 1, inputTokens: 1200, outputTokens: 80, costUsd: 0.0031 }]]);
    expect((await h.request("POST", TOOLS_PATH)).status).toBe(200);
    expect(probes.calls).toHaveLength(2);
    for (const c of probes.calls) {
      expect(c.signal).toBeInstanceOf(AbortSignal);
      expect(c.signal!.aborted).toBe(false);
    }
  });
});

describe("G 块：POST /info/mcp-servers/:id/tools", () => {
  it("列出工具和哈希；可以不带请求体，也可以只带 commandId", async () => {
    const probes = new FakeProbes();
    const h = await setup(probes);
    const res = await h.request("POST", TOOLS_PATH);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(TOOLS);
    expect((await h.request("POST", TOOLS_PATH, { body: { commandId: "c-2" } })).status).toBe(200);
    expect(probes.listed).toEqual(["mcp_docs", "mcp_docs"]);
    expect(h.sink.commands).toEqual([]);
  });

  it("Origin 不对、带了别的参数、服务不存在、没接上：拒绝，不调实现", async () => {
    const probes = new FakeProbes();
    const h = await setup(probes);
    expect((await h.request("POST", TOOLS_PATH, { origin: null })).status).toBe(403);
    expect((await h.request("POST", TOOLS_PATH, { origin: "http://evil.example" })).status).toBe(403);
    const extra = await h.request("POST", TOOLS_PATH, { body: { url: "http://127.0.0.1:7787/" } });
    expect(extra.status).toBe(400);
    expect((await errorOf(extra)).message).toContain("url");
    expect((await h.request("POST", TOOLS_PATH, { body: "[]" })).status).toBe(400);
    const missing = await h.request("POST", "/api/v1/info/mcp-servers/mcp_nope/tools");
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).message).toContain("MCP 服务 mcp_nope 不存在");
    expect(probes.listed).toEqual([]);
    // GET 不是这个接口
    expect((await h.request("GET", TOOLS_PATH)).status).toBe(404);

    const bare = await setup(null);
    const res = await bare.request("POST", TOOLS_PATH);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).message).toBe("未实现：列出 MCP 工具还没有接上");
  });

  it("对方标的 title、annotations 原样带给网页（网页拿 readOnlyHint 给你参考），别的字段丢掉", async () => {
    const probes = new FakeProbes();
    const tool = TOOLS.tools[0]!;
    probes.toolsImpl = async () => ({
      tools: [
        { ...tool, title: "查文档", annotations: { readOnlyHint: true, openWorldHint: false, extra: 1 }, extra: "x" },
        { ...tool, name: "plain", hash: "h2" },
      ],
    });
    const h = await setup(probes);
    const res = await h.request("POST", TOOLS_PATH);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      tools: [
        { ...tool, title: "查文档", annotations: { readOnlyHint: true, openWorldHint: false } },
        { ...tool, name: "plain", hash: "h2" },
      ],
    });
    // 标注的类型不对：形状不对
    probes.toolsImpl = async () => ({ tools: [{ ...tool, annotations: { readOnlyHint: "yes" } }] });
    expect((await h.request("POST", TOOLS_PATH)).status).toBe(500);
  });

  it("实现给回的工具形状不对时 500", async () => {
    const probes = new FakeProbes();
    probes.toolsImpl = async () => ({ tools: [{ name: "x" }] });
    const h = await setup(probes);
    const res = await h.request("POST", TOOLS_PATH);
    expect(res.status).toBe(500);
    expect((await errorOf(res)).code).toBe("internal");
  });
});
