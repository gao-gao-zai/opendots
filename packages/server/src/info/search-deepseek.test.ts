// SPDX-License-Identifier: GPL-3.0-or-later
// DeepSeek 搜索来源（search/deepseek.ts）：用本机服务器回放 Search API 的响应（照官方文档的格式写的），不联网。
// 覆盖请求的形状（地址、请求头、字段、count、ori_question）、结果解析、空结果、各种错误码和重试、超长搜索词、
// 响应太大、JSON 嵌套太深、密钥不存在；还有 web_search 在来源没发出去时不记外发、试搜接口走这个来源。
import { afterEach, describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Settings, type SearchSourceConfig } from "@opendots/contracts";
import { createSearchSource, SearchError, sourceHttp, SOURCE_MAX_BYTES } from "./search/index.ts";
import { DEEPSEEK_QUERY_MAX_CHARS, deepseekRetryable, deepseekSource } from "./search/deepseek.ts";
import { SEARCH_JSON_MAX_DEPTH, type SourceHttp } from "./search/types.ts";
import { createInfoProbes } from "./probes.ts";
import { HttpError } from "../http/errors.ts";
import { isNotSent } from "./tool-results.ts";
import { webSearchTool } from "./web/search-tool.ts";
import type { InfoToolContext } from "./provider.ts";
import { startConnectProxy, startHttp, type TestServer } from "./testing/servers.ts";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

const KEY = "sk-test-deepseek-0001";
const secrets: Record<string, string> = { deepseek_api_key: KEY };
const deps = { revealSecret: (n: string) => secrets[n] ?? null, env: {} };
const sig = () => new AbortController().signal;

/** 起一个本机服务器：每个请求交给 handler（按收到的先后编号，从 0 数）。 */
async function serve(handler: (n: number, req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  let n = 0;
  const s = await startHttp((req, res) => handler(n++, req, res));
  servers.push(s);
  return s;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

const cfg = (s: TestServer | null, over: Partial<SearchSourceConfig> = {}): SearchSourceConfig => ({
  id: "ds",
  kind: "deepseek",
  label: "深度求索",
  baseUrl: s ? `http://127.0.0.1:${s.port}` : null,
  apiKeySecret: "deepseek_api_key",
  enabled: true,
  ...over,
});

/** 不等重试间隔的来源（直接用 deepseekSource，走同一个可信客户端）。 */
function fastSource(s: TestServer, over: Partial<SearchSourceConfig> = {}, key: string | null = KEY) {
  return deepseekSource(cfg(s, over), key, sourceHttp({ env: {} }), { retryDelaysMs: [0, 0] });
}

async function errOf(p: Promise<unknown>): Promise<SearchError> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(SearchError);
  return e as SearchError;
}

// DeepSeek Search API 的响应（https://api-docs.deepseek.com/guides/search/）
const RESPONSE = {
  results: [
    {
      rerank_score: 0.93,
      title: "Semantic Versioning 2.0.0 &amp; <b>pre-release</b>",
      url: "https://semver.org/",
      snippet: "给界面看的短摘要",
      summary: "给模型读的长摘要：A pre-release version MAY be denoted by appending a hyphen.",
      content: "",
      site_name: "semver.org",
      site_icon: "https://semver.org/favicon.ico",
      date: "2026-01-02T03:04:05Z",
      authority: 4,
    },
    { rerank_score: 0.5, title: "只有 snippet", url: "https://example.org/b", snippet: "短摘要 <em>b</em>", summary: "", content: "", site_name: null, site_icon: null, date: null, authority: -1 },
    { rerank_score: 0.4, title: "坏网址", url: "javascript:alert(1)", snippet: "丢掉", summary: "丢掉", date: null },
    { rerank_score: 0.3, title: "重复", url: "https://semver.org/", snippet: "重复", summary: "重复", date: null },
    null,
    "不是对象",
    { rerank_score: 0.2, title: "第三条", url: "https://example.org/c", snippet: "c", date: "  " },
  ],
};

describe("deepseek：请求和结果", () => {
  it("POST /v1/tools/search：Bearer 密钥、JSON 请求体（query、count、need_content=false），不给原始问题时不带 ori_question", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, RESPONSE));
    const out = await createSearchSource(cfg(s), deps).search({ query: "  semver pre-release  ", count: 30 }, sig());
    const req = s.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/tools/search");
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req.headers["content-type"]).toBe("application/json");
    // count 照 web_search 的上限截到 20；搜索词去掉首尾空白
    expect(JSON.parse(req.body)).toEqual({ query: "semver pre-release", count: 20, need_content: false });
    // 摘要优先用 summary，没有再用 snippet；date 进 publishedAt，空白的不带；site_name、authority 不带；坏网址、重复的去掉
    expect(out.hits).toEqual([
      {
        title: "Semantic Versioning 2.0.0 & pre-release",
        url: "https://semver.org/",
        snippet: "给模型读的长摘要：A pre-release version MAY be denoted by appending a hyphen.",
        publishedAt: "2026-01-02T03:04:05Z",
      },
      { title: "只有 snippet", url: "https://example.org/b", snippet: "短摘要 b" },
      { title: "第三条", url: "https://example.org/c", snippet: "c" },
    ]);
    expect(out.answer).toBeUndefined();
  });

  it("count 对应结果条数：发出去的 count 就是要的条数，返回的多了也只留这么多", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, RESPONSE));
    const out = await createSearchSource(cfg(s), deps).search({ query: "q", count: 1 }, sig());
    expect(JSON.parse(s.requests[0]!.body).count).toBe(1);
    expect(out.hits.map((h) => h.url)).toEqual(["https://semver.org/"]);
    await createSearchSource(cfg(s), deps).search({ query: "q", count: 0 }, sig());
    expect(JSON.parse(s.requests[1]!.body).count).toBe(1);
  });

  it("给了原始问题：带上 ori_question，超过 128 字截到 128 字（按 Unicode 字符数）", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, { results: [] }));
    const src = createSearchSource(cfg(s), deps);
    await src.search({ query: "q", count: 5, question: "  SemVer 的预发布版本用什么分隔？  " }, sig());
    expect(JSON.parse(s.requests[0]!.body)).toEqual({ query: "q", count: 5, need_content: false, ori_question: "SemVer 的预发布版本用什么分隔？" });
    const long = "😀".repeat(DEEPSEEK_QUERY_MAX_CHARS + 10);
    await src.search({ query: "q", count: 5, question: long }, sig());
    expect(JSON.parse(s.requests[1]!.body).ori_question).toBe("😀".repeat(DEEPSEEK_QUERY_MAX_CHARS));
    // 只有空白的原始问题不带
    await src.search({ query: "q", count: 5, question: "   " }, sig());
    expect(JSON.parse(s.requests[2]!.body)).not.toHaveProperty("ori_question");
  });

  it("没有结果：空数组；响应里没有 results 也当没有结果", async () => {
    const s = await serve((n, _req, res) => json(res, 200, n === 0 ? { results: [] } : { other: 1 }));
    expect((await createSearchSource(cfg(s), deps).search({ query: "q", count: 5 }, sig())).hits).toEqual([]);
    expect((await createSearchSource(cfg(s), deps).search({ query: "q", count: 5 }, sig())).hits).toEqual([]);
  });

  it("地址：默认 https://api.deepseek.com/v1/tools/search；改成别的兼容地址时接在它后面", async () => {
    const urls: string[] = [];
    const http: SourceHttp = async (req) => {
      urls.push(req.url.href);
      return { status: 200, headers: {}, body: Buffer.from('{"results":[]}'), truncated: false };
    };
    await deepseekSource(cfg(null), KEY, http).search({ query: "q", count: 3 }, sig());
    await deepseekSource(cfg(null, { baseUrl: "https://gw.example.com/deepseek/" }), KEY, http).search({ query: "q", count: 3 }, sig());
    expect(urls).toEqual(["https://api.deepseek.com/v1/tools/search", "https://gw.example.com/deepseek/v1/tools/search"]);
  });

  it("代理：照平台环境里的代理变量走 CONNECT（和别的搜索来源同一个可信客户端）", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, RESPONSE));
    const proxy = await startConnectProxy();
    try {
      const out = await createSearchSource(cfg(s), { ...deps, env: { HTTP_PROXY: proxy.url } }).search({ query: "q", count: 1 }, sig());
      expect(out.hits.map((h) => h.url)).toEqual(["https://semver.org/"]);
      expect(proxy.connects).toEqual([`127.0.0.1:${s.port}`]);
      expect(s.requests[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
      // 密钥只在发给对方的请求头里，不进 CONNECT（代理看不到）
      expect(proxy.auths).toEqual([null]);
    } finally {
      await proxy.close();
    }
  });
});

describe("deepseek：搜索词和密钥", () => {
  it("搜索词超过 128 个 Unicode 字符：不截断、不发出去，报错让模型改短（标了没发出去）", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, { results: [] }));
    const src = fastSource(s);
    const e = await errOf(src.search({ query: "a".repeat(DEEPSEEK_QUERY_MAX_CHARS + 1), count: 5 }, sig()));
    expect(e.message).toContain(`最多 ${DEEPSEEK_QUERY_MAX_CHARS} 字，这次 ${DEEPSEEK_QUERY_MAX_CHARS + 1} 字`);
    expect(e.notSent).toBe(true);
    expect(s.requests).toHaveLength(0);
    // 正好 128 字照常发；按码点数：128 个表情是 256 个 UTF-16 码元，也照常发
    await src.search({ query: "字".repeat(DEEPSEEK_QUERY_MAX_CHARS), count: 5 }, sig());
    await src.search({ query: "😀".repeat(DEEPSEEK_QUERY_MAX_CHARS), count: 5 }, sig());
    expect(s.requests).toHaveLength(2);
    expect(JSON.parse(s.requests[1]!.body).query).toBe("😀".repeat(DEEPSEEK_QUERY_MAX_CHARS));
    // 只有空白：不发
    expect((await errOf(src.search({ query: "  \n ", count: 5 }, sig()))).notSent).toBe(true);
    expect(s.requests).toHaveLength(2);
  });

  it("密钥不存在、没填密钥名：搜索时报没有配置密钥，不发请求", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, { results: [] }));
    const missing = await errOf(createSearchSource(cfg(s, { apiKeySecret: "nope" }), deps).search({ query: "q", count: 5 }, sig()));
    expect(missing.message).toMatch(/没有配置密钥/);
    expect(missing.notSent).toBe(true);
    await expect(createSearchSource(cfg(s, { apiKeySecret: null }), deps).search({ query: "q", count: 5 }, sig())).rejects.toThrow(/没有配置密钥/);
    expect(s.requests).toHaveLength(0);
  });
});

describe("deepseek：错误码和重试", () => {
  it("可以重试的只有 408、429、5xx", () => {
    expect([400, 401, 402, 403, 404, 413, 422].filter(deepseekRetryable)).toEqual([]);
    expect([408, 429, 500, 502, 503, 504].every(deepseekRetryable)).toBe(true);
  });

  it("401：不重试；平台的说明不带密钥，对方的 code 和 message 放进 external", async () => {
    const s = await serve((_n, _req, res) =>
      json(res, 401, { error: { message: "Authentication Fails, Your api key is invalid", type: "authentication_error", param: null, code: "invalid_request_error" } }),
    );
    const e = await errOf(fastSource(s).search({ query: "q", count: 5 }, sig()));
    expect(e.message).toBe("DeepSeek（深度求索）拒绝了请求（HTTP 401），请检查密钥");
    expect(e.message).not.toContain(KEY);
    expect(e.external).toEqual({ from: "ds", text: "invalid_request_error：Authentication Fails, Your api key is invalid" });
    expect(s.requests).toHaveLength(1);
  });

  it("402 余额不足、400、413：不重试，各自说人话", async () => {
    for (const [status, text] of [
      [402, "余额不足（HTTP 402）"],
      [400, "说请求不对（HTTP 400）"],
      [413, "说请求太大（HTTP 413）"],
    ] as const) {
      const s = await serve((_n, _req, res) => json(res, status, { error: { message: "nope", type: "invalid_request_error", code: null } }));
      const e = await errOf(fastSource(s).search({ query: "q", count: 5 }, sig()));
      expect(e.message).toContain(text);
      // code 为 null 时用 type
      expect(e.external?.text).toBe("invalid_request_error：nope");
      expect(s.requests).toHaveLength(1);
    }
  });

  it("429、408、5xx：最多重试 2 次，用尽了报错并写明重试过", async () => {
    for (const [status, text] of [
      [429, "限流了（HTTP 429），重试 2 次后仍然失败"],
      [408, "处理超时（HTTP 408），重试 2 次后仍然失败"],
      [504, "服务出错（HTTP 504），重试 2 次后仍然失败"],
    ] as const) {
      const s = await serve((_n, _req, res) => json(res, status, { error: { message: "busy", type: "server_error", code: "busy" } }));
      const e = await errOf(fastSource(s).search({ query: "q", count: 5 }, sig()));
      expect(e.message).toContain(text);
      expect(e.external?.text).toBe("busy：busy");
      expect(s.requests).toHaveLength(3);
      // 每次重发的是同一个请求
      expect(new Set(s.requests.map((r) => r.body)).size).toBe(1);
    }
  });

  it("500 之后成功：照常返回结果", async () => {
    const s = await serve((n, _req, res) => (n === 0 ? json(res, 500, "<html>oops</html>") : n === 1 ? json(res, 503, {}) : json(res, 200, RESPONSE)));
    const out = await fastSource(s).search({ query: "q", count: 2 }, sig());
    expect(out.hits.map((h) => h.url)).toEqual(["https://semver.org/", "https://example.org/b"]);
    expect(s.requests).toHaveLength(3);
  });

  it("错误响应不是 JSON：external 是原文的开头", async () => {
    const s = await serve((_n, _req, res) => {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end(`bad request ${"x".repeat(5000)}`);
    });
    const e = await errOf(fastSource(s).search({ query: "q", count: 5 }, sig()));
    expect(e.external?.text.startsWith("bad request x")).toBe(true);
    expect(e.external!.text.length).toBe(2000);
  });

  it("重试前等着的时候被中止：马上报错，不再发请求", async () => {
    const s = await serve((_n, _req, res) => json(res, 429, {}));
    const ac = new AbortController();
    const src = deepseekSource(cfg(s), KEY, sourceHttp({ env: {} }), { retryDelaysMs: [60_000] });
    const p = src.search({ query: "q", count: 5 }, ac.signal);
    // 等第一次请求到了再中止
    for (let i = 0; i < 200 && s.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    const e = await errOf(p);
    expect(e.message).toContain("请求被中止");
    expect(s.requests).toHaveLength(1);
  });

  it("重定向：报错，不跟随", async () => {
    const s = await serve((_n, _req, res) => {
      res.writeHead(302, { location: "https://elsewhere.example/" });
      res.end();
    });
    await expect(fastSource(s).search({ query: "q", count: 5 }, sig())).rejects.toThrow(/重定向/);
    expect(s.requests).toHaveLength(1);
  });
});

describe("deepseek：响应的上限", () => {
  it("响应超过 2 MB：报响应太大", async () => {
    const s = await serve((_n, _req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"results":[],"pad":"${"x".repeat(SOURCE_MAX_BYTES + 1024)}"}`);
    });
    await expect(createSearchSource(cfg(s), deps).search({ query: "q", count: 5 }, sig())).rejects.toThrow(/响应太大/);
  });

  it("JSON 嵌套太深：不解析，报错；不深的照常", async () => {
    const deep = await serve((_n, _req, res) => json(res, 200, `{"results":${"[".repeat(SEARCH_JSON_MAX_DEPTH)}${"]".repeat(SEARCH_JSON_MAX_DEPTH)}}`));
    await expect(createSearchSource(cfg(deep), deps).search({ query: "q", count: 5 }, sig())).rejects.toThrow(/嵌套太深/);
    const ok = await serve((_n, _req, res) => json(res, 200, `{"results":[],"x":${"[".repeat(SEARCH_JSON_MAX_DEPTH - 1)}${"]".repeat(SEARCH_JSON_MAX_DEPTH - 1)}}`));
    expect((await createSearchSource(cfg(ok), deps).search({ query: "q", count: 5 }, sig())).hits).toEqual([]);
    // 错误响应嵌套太深：不解析，退回原文
    const deepErr = await serve((_n, _req, res) => json(res, 400, `${"[".repeat(SEARCH_JSON_MAX_DEPTH + 1)}${"]".repeat(SEARCH_JSON_MAX_DEPTH + 1)}`));
    const e = await errOf(fastSource(deepErr).search({ query: "q", count: 5 }, sig()));
    expect(e.external?.text.startsWith("[[[")).toBe(true);
  });

  it("不是 JSON：报错", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, "<html>not json</html>"));
    await expect(createSearchSource(cfg(s), deps).search({ query: "q", count: 5 }, sig())).rejects.toThrow(/不是 JSON/);
  });
});

describe("deepseek：和 web_search、试搜接起来", () => {
  function toolCtx(): InfoToolContext {
    return {
      signal: new AbortController().signal,
      redact: (t: string) => t.replaceAll(KEY, "‹secret:deepseek_api_key›"),
      log: () => {},
      budget: { take: () => true },
    } as unknown as InfoToolContext;
  }

  it("web_search：搜索词超过 128 字被来源挡下时，结果标了没发出去（日志里不算外发）；发出去的照常不标", async () => {
    const s = await serve((_n, _req, res) => json(res, 200, RESPONSE));
    const tool = webSearchTool(toolCtx(), [fastSource(s)]);
    const refused = await tool.execute("c1", { query: "长".repeat(DEEPSEEK_QUERY_MAX_CHARS + 1) });
    expect(isNotSent(refused.details)).toBe(true);
    expect((refused.content[0] as { text: string }).text).toContain("没有发出去");
    expect(s.requests).toHaveLength(0);
    const ok = await tool.execute("c2", { query: "semver" });
    expect(isNotSent(ok.details)).toBe(false);
    expect((ok.content[0] as { text: string }).text).toContain("https://semver.org/");
    // 默认 8 条
    expect(JSON.parse(s.requests[0]!.body).count).toBe(8);
  });

  it("试搜：用设置里的 DeepSeek 来源搜 5 条，带上密钥；失败时说人话、不带密钥", async () => {
    const s = await serve((n, _req, res) => (n === 0 ? json(res, 200, RESPONSE) : json(res, 402, { error: { message: `Insufficient Balance for ${KEY}`, type: "x", code: "insufficient" } })));
    const settings = Settings.parse({ info: { searchSources: [cfg(s, { enabled: false })] } });
    const probes = createInfoProbes({
      settings: () => settings,
      revealSecret: deps.revealSecret,
      env: {},
      redact: (t) => t.replaceAll(KEY, "‹secret:deepseek_api_key›"),
    });
    const out = await probes.searchTest({ sourceId: "ds", query: "semver" });
    expect(out.hits[0]).toMatchObject({ url: "https://semver.org/" });
    expect(JSON.parse(s.requests[0]!.body)).toMatchObject({ query: "semver", count: 5 });
    expect(s.requests[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    const e = await probes.searchTest({ sourceId: "ds", query: "semver" }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(HttpError);
    expect((e as HttpError).message).toContain("余额不足");
    expect((e as HttpError).message).toContain("Insufficient Balance");
    expect((e as HttpError).message).not.toContain(KEY);
    // 402 不重试
    expect(s.requests).toHaveLength(2);
  });
});
