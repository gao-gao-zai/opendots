// SPDX-License-Identifier: GPL-3.0-or-later
// 搜索来源：用本机服务器回放各家接口的响应（照官方文档的格式录的），模型自带搜索用假的 streamFn 回放原始流事件。
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { SearchSourceConfig } from "@opendots/contracts";
import { createSearchSource, enabledSources, SearchError } from "./search/index.ts";
import { addNativeSearchTool, CitationCollector, modelNativeSource } from "./search/model-native.ts";
import { SEARCH_JSON_MAX_DEPTH } from "./search/types.ts";
import { startHttp, type TestServer } from "./testing/servers.ts";
import { Settings } from "@opendots/contracts";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

/** 起一个回放服务器：按路径返回录好的 JSON。 */
async function replay(routes: Record<string, { status?: number; body: unknown }>): Promise<TestServer> {
  const s = await startHttp((req, res) => {
    const path = (req.url ?? "").split("?")[0]!;
    const r = routes[path];
    if (!r) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.writeHead(r.status ?? 200, { "content-type": "application/json" });
    res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
  });
  servers.push(s);
  return s;
}

const cfg = (over: Partial<SearchSourceConfig>): SearchSourceConfig => ({ id: "s1", kind: "brave", label: "测试来源", baseUrl: null, apiKeySecret: "key1", enabled: true, ...over });
const secrets: Record<string, string> = { key1: "test-key-123" };
const deps = { revealSecret: (n: string) => secrets[n] ?? null, env: {} };
const sig = () => new AbortController().signal;

// Brave Web Search API 的响应（https://api-dashboard.search.brave.com/app/documentation/web-search/responses）
const BRAVE_RESPONSE = {
  type: "search",
  query: { original: "opendots" },
  web: {
    type: "search",
    results: [
      { title: "OpenDots &amp; <strong>agents</strong>", url: "https://example.org/a", description: "A <strong>platform</strong> for dots.", page_age: "2026-10-01T00:00:00", age: "October 1, 2026" },
      { title: "Second", url: "https://example.org/b", description: "Another result" },
      { title: "Bad url", url: "javascript:alert(1)", description: "dropped" },
      { title: "Dup", url: "https://example.org/a", description: "dup" },
    ],
  },
};

// Tavily /search 的响应（https://docs.tavily.com/documentation/api-reference/endpoint/search）
const TAVILY_RESPONSE = {
  query: "opendots",
  answer: null,
  results: [
    { title: "Tavily hit", url: "https://example.net/t", content: "Snippet from tavily", score: 0.9, published_date: "2026-09-09" },
    { title: "No date", url: "https://example.net/u", content: "Other", score: 0.5 },
  ],
  response_time: 1.2,
};

// SearXNG /search?format=json 的响应
const SEARX_RESPONSE = {
  query: "opendots",
  number_of_results: 2,
  results: [
    { url: "https://example.com/x", title: "Searx X", content: "content x", engine: "duckduckgo", publishedDate: "2026-08-08T00:00:00" },
    { url: "https://example.com/y", title: "Searx Y", content: "content y", engine: "bing", publishedDate: null },
  ],
};

describe("brave", () => {
  it("GET /res/v1/web/search，密钥在 X-Subscription-Token；摘要去掉标签", async () => {
    const s = await replay({ "/res/v1/web/search": { body: BRAVE_RESPONSE } });
    const src = createSearchSource(cfg({ baseUrl: `http://127.0.0.1:${s.port}` }), deps);
    const out = await src.search({ query: "open dots", count: 30 }, sig());
    const req = s.requests[0]!;
    expect(req.method).toBe("GET");
    expect(new URL(req.url, "http://x").searchParams.get("q")).toBe("open dots");
    expect(new URL(req.url, "http://x").searchParams.get("count")).toBe("20");
    expect(req.headers["x-subscription-token"]).toBe("test-key-123");
    expect(out.hits).toEqual([
      { title: "OpenDots & agents", url: "https://example.org/a", snippet: "A platform for dots.", publishedAt: "2026-10-01T00:00:00" },
      { title: "Second", url: "https://example.org/b", snippet: "Another result" },
    ]);
  });

  it("401：说人话的错误，不带密钥；没配密钥直接报错不发请求", async () => {
    const s = await replay({ "/res/v1/web/search": { status: 401, body: { error: "bad token" } } });
    const err = await createSearchSource(cfg({ baseUrl: `http://127.0.0.1:${s.port}` }), deps).search({ query: "q", count: 5 }, sig()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SearchError);
    expect((err as Error).message).toContain("HTTP 401");
    expect((err as Error).message).not.toContain("test-key-123");
    const none = createSearchSource(cfg({ baseUrl: `http://127.0.0.1:${s.port}`, apiKeySecret: "missing" }), deps);
    await expect(none.search({ query: "q", count: 5 }, sig())).rejects.toThrow(/没有配置密钥/);
    expect(s.requests).toHaveLength(1);
  });
});

describe("tavily", () => {
  it("POST /search，密钥在 Authorization: Bearer，请求体带 query、max_results", async () => {
    const s = await replay({ "/search": { body: TAVILY_RESPONSE } });
    const out = await createSearchSource(cfg({ kind: "tavily", baseUrl: `http://127.0.0.1:${s.port}/` }), deps).search({ query: "opendots", count: 4 }, sig());
    const req = s.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.headers.authorization).toBe("Bearer test-key-123");
    expect(JSON.parse(req.body)).toMatchObject({ query: "opendots", max_results: 4, search_depth: "basic" });
    expect(out.hits).toEqual([
      { title: "Tavily hit", url: "https://example.net/t", snippet: "Snippet from tavily", publishedAt: "2026-09-09" },
      { title: "No date", url: "https://example.net/u", snippet: "Other" },
    ]);
  });

  it("响应不是 JSON、重定向：报错", async () => {
    const s = await replay({ "/search": { body: "<html>oops</html>" } });
    await expect(createSearchSource(cfg({ kind: "tavily", baseUrl: `http://127.0.0.1:${s.port}` }), deps).search({ query: "q", count: 1 }, sig())).rejects.toThrow(/不是 JSON/);
    const r = await replay({ "/search": { status: 302, body: {} } });
    await expect(createSearchSource(cfg({ kind: "tavily", baseUrl: `http://127.0.0.1:${r.port}` }), deps).search({ query: "q", count: 1 }, sig())).rejects.toThrow(/重定向/);
  });
});

describe("searxng", () => {
  it("GET <baseUrl>/search?format=json；不要密钥", async () => {
    const s = await replay({ "/searx/search": { body: SEARX_RESPONSE } });
    const out = await createSearchSource(cfg({ kind: "searxng", baseUrl: `http://127.0.0.1:${s.port}/searx`, apiKeySecret: null }), deps).search({ query: "opendots", count: 8 }, sig());
    const q = new URL(s.requests[0]!.url, "http://x").searchParams;
    expect(q.get("format")).toBe("json");
    expect(q.get("q")).toBe("opendots");
    expect(out.hits).toEqual([
      { title: "Searx X", url: "https://example.com/x", snippet: "content x", publishedAt: "2026-08-08T00:00:00" },
      { title: "Searx Y", url: "https://example.com/y", snippet: "content y" },
    ]);
  });

  it("403：提示在 settings.yml 里开 json；没配地址报错", async () => {
    const s = await replay({ "/search": { status: 403, body: "Forbidden" } });
    await expect(createSearchSource(cfg({ kind: "searxng", baseUrl: `http://127.0.0.1:${s.port}` }), deps).search({ query: "q", count: 1 }, sig())).rejects.toThrow(/search\.formats/);
    await expect(createSearchSource(cfg({ kind: "searxng", baseUrl: null }), deps).search({ query: "q", count: 1 }, sig())).rejects.toThrow(/没有配置地址/);
  });

  it("返回的 JSON 嵌套太深：不解析，报错（JSON.parse 在主线程上，2 MB 一层套一层的数组要解析一秒左右）", async () => {
    // 原来不管多深都先 JSON.parse，再当普通结果处理
    const deep = `{"results":${"[".repeat(SEARCH_JSON_MAX_DEPTH)}${"]".repeat(SEARCH_JSON_MAX_DEPTH)}}`;
    const s = await replay({ "/search": { body: deep } });
    await expect(createSearchSource(cfg({ kind: "searxng", baseUrl: `http://127.0.0.1:${s.port}`, apiKeySecret: null }), deps).search({ query: "q", count: 1 }, sig())).rejects.toThrow(
      /嵌套太深/,
    );
    // 不深的照常
    const ok = await replay({ "/search": { body: `{"results":[],"x":${"[".repeat(SEARCH_JSON_MAX_DEPTH - 1)}${"]".repeat(SEARCH_JSON_MAX_DEPTH - 1)}}` } });
    const out = await createSearchSource(cfg({ kind: "searxng", baseUrl: `http://127.0.0.1:${ok.port}`, apiKeySecret: null }), deps).search({ query: "q", count: 1 }, sig());
    expect(out.hits).toEqual([]);
  });
});

describe("enabledSources", () => {
  it("只要启用的，按设置里的顺序；override 优先", () => {
    const settings = Settings.parse({
      info: {
        searchSources: [
          { id: "a", kind: "brave", label: "A", enabled: false },
          { id: "b", kind: "searxng", label: "B", baseUrl: "http://127.0.0.1:1", enabled: true },
          { id: "c", kind: "tavily", label: "C", enabled: true },
        ],
      },
    });
    const list = enabledSources(settings, { ...deps, override: (c) => (c.id === "c" ? { id: "c", kind: "tavily", label: "fake", search: async () => ({ hits: [] }) } : null) });
    expect(list.map((s) => [s.id, s.label])).toEqual([
      ["b", "B"],
      ["c", "fake"],
    ]);
  });
});

// ---------------- 模型自带搜索 ----------------

const MODEL = (api: string): Model<any> => ({ id: "m", name: "m", api, provider: "p", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 }) as Model<any>;

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop", errorMessage?: string): AssistantMessage {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "x",
    provider: "p",
    model: "m",
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: 0,
  };
}

/** 假的 streamFn：先调 onPayload（记下改过的请求体），再回放原始流事件，最后给出 assistant 消息。 */
function replayStream(basePayload: Record<string, unknown>, events: unknown[], final: AssistantMessage) {
  const seen: { payload: unknown; signal: AbortSignal | undefined } = { payload: null, signal: undefined };
  const fn: StreamFn = async (model, _ctx, options) => {
    seen.signal = options?.signal;
    const changed = await options?.onPayload?.(basePayload, model);
    seen.payload = changed ?? basePayload;
    for (const e of events) await options?.onProviderStreamEvent?.(e, model);
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      s.push({ type: "done", reason: "stop", message: final } as never);
      s.end(final);
    });
    return s;
  };
  return { fn, seen };
}

// Anthropic Messages 流里服务端搜索的原始事件（web_search_tool_result、citations_delta）。
const ANTHROPIC_EVENTS = [
  { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "opendots" } } },
  {
    type: "content_block_start",
    index: 1,
    content_block: {
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: [
        { type: "web_search_result", url: "https://docs.example.com/a", title: "Docs A", page_age: "2026-01-02", encrypted_content: "xxx" },
        { type: "web_search_result", url: "https://blog.example.com/b", title: "Blog B", encrypted_content: "yyy" },
      ],
    },
  },
  { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "citations_delta", citation: { type: "web_search_result_location", url: "https://blog.example.com/b", title: "Blog B", cited_text: "OpenDots coordinates agents.", encrypted_index: "zz" } },
  },
  { type: "message_delta", delta: { stop_reason: "end_turn" } },
];

// OpenAI Responses 流里的原始事件（web_search_call 的 sources、url_citation 标注）。
const OPENAI_EVENTS = [
  { type: "response.output_item.done", item: { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "opendots", sources: [{ type: "url", url: "https://src.example.com/1" }] } } },
  {
    type: "response.output_item.done",
    item: {
      type: "message",
      content: [{ type: "output_text", text: "OpenDots is...", annotations: [{ type: "url_citation", url: "https://cite.example.com/2", title: "Cited Two", start_index: 0, end_index: 5 }] }],
    },
  },
];

describe("model_native（第 11 节第 1 项的结论：pi-ai 丢掉的引用从 onProviderStreamEvent 收）", () => {
  it("Anthropic：请求加上 web_search 工具；从原始事件收结果和引用，引用过的排前面；计数钩子各调一次", async () => {
    const { fn, seen } = replayStream({ model: "claude", tools: [{ name: "existing" }] }, ANTHROPIC_EVENTS, assistant("回答：OpenDots 是一个平台。"));
    const counted: AssistantMessage[] = [];
    let before = 0;
    const src = modelNativeSource(cfg({ kind: "model_native", apiKeySecret: null }), {
      resolveModel: async () => ({ model: MODEL("anthropic-messages"), apiKey: "k" }),
      streamSimple: fn,
      beforeRequest: () => {
        before++;
        return null;
      },
      afterRequest: (m) => counted.push(m),
      maxUses: 2,
    });
    const out = await src.search({ query: "opendots", count: 8 }, sig());
    expect((seen.payload as { tools: unknown[] }).tools).toEqual([{ name: "existing" }, { type: "web_search_20250305", name: "web_search", max_uses: 2 }]);
    expect(seen.signal).toBeDefined();
    expect(out.answer).toBe("回答：OpenDots 是一个平台。");
    expect(out.hits).toEqual([
      { title: "Blog B", url: "https://blog.example.com/b", snippet: "OpenDots coordinates agents." },
      { title: "Docs A", url: "https://docs.example.com/a", snippet: "", publishedAt: "2026-01-02" },
    ]);
    expect(before).toBe(1);
    expect(counted).toHaveLength(1);
  });

  it("OpenAI Responses：tools 加 web_search，include 加 sources；从 url_citation 和 sources 收网址", async () => {
    const { fn, seen } = replayStream({ model: "gpt", input: [] }, OPENAI_EVENTS, assistant("OpenDots is..."));
    const src = modelNativeSource(cfg({ kind: "model_native" }), { resolveModel: async () => ({ model: MODEL("openai-responses") }), streamSimple: fn });
    const out = await src.search({ query: "opendots", count: 8 }, sig());
    expect(seen.payload).toMatchObject({ tools: [{ type: "web_search" }], include: ["web_search_call.action.sources"] });
    expect(out.hits.map((h) => h.url)).toEqual(["https://cite.example.com/2", "https://src.example.com/1"]);
    expect(out.hits[0]!.title).toBe("Cited Two");
  });

  it("不支持的接口直接报错，不发请求；计数钩子拒绝时不发请求；请求失败照样计用量", async () => {
    let calls = 0;
    const fn: StreamFn = async () => {
      calls++;
      const s = createAssistantMessageEventStream();
      const m = assistant("", "error", "overloaded");
      queueMicrotask(() => {
        s.push({ type: "error", reason: "error", error: m } as never);
        s.end(m);
      });
      return s;
    };
    const unsupported = modelNativeSource(cfg({ kind: "model_native" }), { resolveModel: async () => ({ model: MODEL("openai-completions") }), streamSimple: fn });
    await expect(unsupported.search({ query: "q", count: 3 }, sig())).rejects.toThrow(/不支持自带搜索/);
    const refused = modelNativeSource(cfg({ kind: "model_native" }), { resolveModel: async () => ({ model: MODEL("anthropic-messages") }), streamSimple: fn, beforeRequest: () => "到上限了" });
    await expect(refused.search({ query: "q", count: 3 }, sig())).rejects.toThrow("到上限了");
    expect(calls).toBe(0);
    const counted: AssistantMessage[] = [];
    const failing = modelNativeSource(cfg({ kind: "model_native" }), { resolveModel: async () => ({ model: MODEL("anthropic-messages") }), streamSimple: fn, afterRequest: (m) => counted.push(m) });
    const err = await failing.search({ query: "q", count: 3 }, sig()).then(
      () => null,
      (e: unknown) => e,
    );
    // 供应商的错误文字是外部内容：不拼进平台的说明，另放在 external（交给模型时截短、包信封）
    expect(err).toBeInstanceOf(SearchError);
    expect((err as SearchError).message).toBe("模型自带搜索失败（模型供应商返回了错误）。");
    expect((err as SearchError).external).toEqual({ from: "p/m", text: "overloaded" });
    expect(counted).toHaveLength(1);
  });

  it("没配信息搜集模型时，model_native 来源报用不了", async () => {
    await expect(createSearchSource(cfg({ kind: "model_native" }), deps).search({ query: "q", count: 1 }, sig())).rejects.toThrow(/还没配置信息搜集模型/);
  });

  it("addNativeSearchTool 不认识的接口返回 null；CitationCollector 去重、补标题", () => {
    expect(addNativeSearchTool("google-generative-ai", {}, 3)).toBeNull();
    const c = new CitationCollector();
    c.onEvent({ type: "url", url: "https://a.example/" });
    c.onEvent({ deep: [{ type: "url_citation", url: "https://a.example/", title: "A" }] });
    expect(c.hits()).toEqual([{ title: "A", url: "https://a.example/", snippet: "" }]);
  });
});
