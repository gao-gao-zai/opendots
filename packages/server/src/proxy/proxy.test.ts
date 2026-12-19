// SPDX-License-Identifier: GPL-3.0-or-later
// 模型接口代理（m4-spec 12.4）：令牌核对和条目匹配、只放行模型接口、换认证头、原样转发、流式不缓冲、
// 令牌作废、读用量、日志里没有真密钥和令牌。上游是 127.0.0.1 上的假服务，不出门。
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";
import { FETCH_BAD_PORTS, isFetchBadPort } from "./ports.ts";
import { ModelApiProxy, endpointAllowed } from "./server.ts";
import { ProxyTokens, type ProxyBinding } from "./tokens.ts";
import { UsageReader, type ModelUsage } from "./usage.ts";

const DEEPSEEK_KEY = "sk-real-deepseek-0001";
const ANTHROPIC_KEY = "sk-ant-real-0002";
const NOW = "2026-11-18T00:00:00.000Z";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  closedEarly: boolean;
}

function runtime(id: string, kind: "claude" | "acp" | "antigravity", upstreamUrl: string, secretName: string, extra: Partial<AgentRuntime["modelApi"] & object> = {}): AgentRuntime {
  return AgentRuntime.parse({
    id,
    kind,
    name: id,
    source: "builtin",
    enabled: true,
    accountId: `acc:${id}`,
    antigravity: kind === "antigravity" ? { auth: "api_key" } : null,
    modelApi: { upstreamUrl, secretName, useProxy: true, ...extra },
    status: { state: "ready" },
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

let upstream: Server;
let upPort: number;
let seen: Seen[];
let handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;
let tokens: ProxyTokens;
let proxy: ModelApiProxy;
let runtimes: Map<string, AgentRuntime>;
let secrets: Map<string, string>;
let logs: unknown[];
let authErrors: { runtimeId: string; status: number }[];
let usages: { binding: ProxyBinding; usage: ModelUsage }[];

function send(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port: proxy.port,
      method: opts.method ?? "POST",
      path,
      headers: { host: opts.host ?? `127.0.0.1:${proxy.port}`, ...opts.headers },
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

/** 发请求，拿到响应头就返回（流式测试用）。 */
function open(path: string, headers: Record<string, string>, body: string): Promise<{ res: IncomingMessage; req: ReturnType<typeof request> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxy.port, method: "POST", path, headers: { host: `127.0.0.1:${proxy.port}`, ...headers } });
    req.on("response", (res) => resolve({ res, req }));
    req.on("error", reject);
    req.end(body);
  });
}

function nextChunk(res: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    res.once("data", (c: Buffer) => resolve(c.toString("utf8")));
    res.once("error", reject);
  });
}

const CLAUDE_PATH = `/p/${CLAUDE_RUNTIME_ID}`;
const DSH_PATH = `/p/${DEEPSEEK_HARNESS_RUNTIME_ID}`;

beforeEach(async () => {
  seen = [];
  handler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    const s: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.alloc(0), closedEarly: false };
    seen.push(s);
    res.on("close", () => {
      if (!res.writableFinished) s.closedEarly = true;
    });
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      s.body = Buffer.concat(chunks);
      handler(req, res, s.body);
    });
  });
  upPort = await listen(upstream);
  runtimes = new Map([
    [CLAUDE_RUNTIME_ID, runtime(CLAUDE_RUNTIME_ID, "claude", `http://127.0.0.1:${upPort}`, "anthropic")],
    [DEEPSEEK_HARNESS_RUNTIME_ID, runtime(DEEPSEEK_HARNESS_RUNTIME_ID, "acp", `http://127.0.0.1:${upPort}/anthropic/`, "deepseek", { extraPaths: ["/v1/files"] })],
  ]);
  secrets = new Map([
    ["anthropic", ANTHROPIC_KEY],
    ["deepseek", DEEPSEEK_KEY],
  ]);
  logs = [];
  authErrors = [];
  usages = [];
  tokens = new ProxyTokens();
  const log = (msg: string, meta?: Record<string, unknown>) => logs.push({ msg, meta });
  proxy = new ModelApiProxy({
    tokens,
    runtime: (id) => runtimes.get(id) ?? null,
    secret: (name) => secrets.get(name) ?? null,
    onUpstreamAuthError: (runtimeId, status) => authErrors.push({ runtimeId, status }),
    onUsage: (binding, usage) => usages.push({ binding, usage }),
    logger: { warn: log, info: log },
  });
  await proxy.start();
});

afterEach(async () => {
  await proxy.stop();
  await closeServer(upstream);
});

describe("Antigravity 的 Gemini 代理", () => {
  const id = "rt:antigravity";
  const path = "/p/rt:antigravity/v1beta/models/gemini-test:";
  const first = { modelVersion: "gemini-test", usageMetadata: { promptTokenCount: 20, cachedContentTokenCount: 7, candidatesTokenCount: 2 } };
  const last = { usageMetadata: { candidatesTokenCount: 5, thoughtsTokenCount: 6, toolUsePromptTokenCount: 1 } };
  const expected = { inputTokens: 14, outputTokens: 11, cacheReadInputTokens: 7, model: "gemini-test" };

  beforeEach(() => {
    runtimes.set(id, runtime(id, "antigravity", `http://127.0.0.1:${upPort}`, "google"));
    secrets.set("google", "fake-upstream-key");
  });

  it("代理替换令牌，按最后一份累计用量记录一次，查询字符串不传密钥", async () => {
    const headers = { "x-goog-api-key": tokens.issue("agt_1", 1, id) };
    handler = (_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of [first, last, last]) res.write("data: " + JSON.stringify(frame) + "\n\n");
      res.end();
    };
    expect((await send(path + "streamGenerateContent?alt=sse", { headers })).status).toBe(200);
    expect(seen[0]?.headers["x-goog-api-key"]).toBe("fake-upstream-key");
    expect(seen[0]?.url).toBe("/v1beta/models/gemini-test:streamGenerateContent?alt=sse");
    expect(usages).toHaveLength(1);
    expect(usages[0]?.usage).toMatchObject(expected);
    expect((await send(path + "generateContent?%6bey=test", { headers })).status).toBe(400);
    expect((await send(path + "generateContent", { headers, method: "GET" })).status).toBe(404);
    expect((await send("/p/rt:antigravity/v1/messages", { headers })).status).toBe(404);
    expect(seen).toHaveLength(1);
  });

  it("非流式请求可从 URL 补模型名，countTokens 不记账", async () => {
    const headers = { "x-goog-api-key": tokens.issue("agt_1", 1, id) };
    handler = (_, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usageMetadata: { promptTokenCount: 8, cachedContentTokenCount: 10 } }));
    };
    expect((await send(path + "countTokens", { headers })).status).toBe(200);
    expect((await send(path + "generateContent", { headers })).status).toBe(200);
    expect(usages).toHaveLength(1);
    expect(usages[0]?.usage).toMatchObject({ model: "gemini-test", inputTokens: 0, cacheReadInputTokens: 8 });
  });

  it("流式数组与断流都只保留已收到的用量", () => {
    const json = new UsageReader("application/json");
    json.feed(Buffer.from(JSON.stringify([first, last])));
    expect(json.end()).toMatchObject(expected);
    const sse = new UsageReader("text/event-stream");
    sse.feed(Buffer.from("data: " + JSON.stringify(first) + "\n\ndata: {"));
    expect(sse.end()).toMatchObject({ inputTokens: 13, outputTokens: 2, cacheReadInputTokens: 7 });
  });
});

describe("监听", () => {
  it("只听 127.0.0.1，地址带条目编号", () => {
    expect(isFetchBadPort(proxy.port)).toBe(false);
    expect(proxy.baseUrl(CLAUDE_RUNTIME_ID)).toBe(`http://127.0.0.1:${proxy.port}/p/${CLAUDE_RUNTIME_ID}`);
  });

  it("随机到 fetch 禁用的端口就换一个", async () => {
    const picks = [10080, 0];
    const p = new ModelApiProxy({ tokens, runtime: () => null, secret: () => null, pickPort: () => picks.shift() ?? 0 });
    const { port } = await p.start();
    expect(port).not.toBe(10080);
    expect(isFetchBadPort(port)).toBe(false);
    expect(picks).toEqual([]);
    await p.stop();
    expect(FETCH_BAD_PORTS.has(6000)).toBe(true);
    expect(FETCH_BAD_PORTS.has(7787)).toBe(false);
  });

  it("Host 不是本机的、带 Origin 的拒绝（防 DNS 重绑定和网页跨站）", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t }, host: "evil.example:80" })).status).toBe(403);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t, origin: "http://evil.example" } })).status).toBe(403);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t }, host: `localhost:${proxy.port}` })).status).toBe(200);
    expect(seen).toHaveLength(1);
  });
});

describe("令牌核对", () => {
  it("没令牌、不认识的令牌、两处令牌不一致：401，不转发", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    const other = tokens.issue("agt_2", 1, CLAUDE_RUNTIME_ID);
    const none = await send(`${CLAUDE_PATH}/v1/messages`, { body: "{}" });
    expect(none.status).toBe(401);
    expect(JSON.parse(none.body.toString())).toMatchObject({ type: "error", error: { type: "authentication_error" } });
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": "f".repeat(64) } })).status).toBe(401);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { authorization: `Basic ${t}` } })).status).toBe(401);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t, authorization: `Bearer ${other}` } })).status).toBe(401);
    // 真密钥本身也不是令牌
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": ANTHROPIC_KEY } })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("令牌只能用在它绑定的条目上，别的条目 401", async () => {
    const dsh = tokens.issue("agt_1", 1, DEEPSEEK_HARNESS_RUNTIME_ID);
    const claude = tokens.issue("agt_2", 1, CLAUDE_RUNTIME_ID);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": dsh } })).status).toBe(401);
    expect((await send(`${DSH_PATH}/v1/messages`, { headers: { authorization: `Bearer ${claude}` } })).status).toBe(401);
    expect((await send(`/p/rt_nope/v1/messages`, { headers: { "x-api-key": claude } })).status).toBe(401);
    expect(seen).toHaveLength(0);
    // 编号里的冒号编码了也是同一个条目
    expect((await send(`/p/${encodeURIComponent(DEEPSEEK_HARNESS_RUNTIME_ID)}/v1/messages`, { headers: { "x-api-key": dsh } })).status).toBe(200);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": claude } })).status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  it("条目没有密钥、关了代理、没了：不转发", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    secrets.delete("anthropic");
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } })).status).toBe(401);
    secrets.set("anthropic", ANTHROPIC_KEY);
    const rt = runtimes.get(CLAUDE_RUNTIME_ID)!;
    runtimes.set(CLAUDE_RUNTIME_ID, { ...rt, modelApi: { ...rt.modelApi!, useProxy: false } });
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } })).status).toBe(403);
    runtimes.delete(CLAUDE_RUNTIME_ID);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });
});

describe("只放行模型接口", () => {
  it("三条路径放行，其他 404", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    const h = { "x-api-key": t };
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: h, body: "{}" })).status).toBe(200);
    expect((await send(`${CLAUDE_PATH}/v1/messages/count_tokens`, { headers: h, body: "{}" })).status).toBe(200);
    expect((await send(`${CLAUDE_PATH}/v1/models`, { method: "GET", headers: h })).status).toBe(200);
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(["POST /v1/messages", "POST /v1/messages/count_tokens", "GET /v1/models"]);
    seen.length = 0;
    const denied: [string, string][] = [
      ["GET", "/v1/messages"],
      ["DELETE", "/v1/models"],
      ["POST", "/v1/complete"],
      ["POST", "/v1/messages/batches"],
      ["GET", "/v1/models/claude-x"],
      ["POST", "/v1/files"],
      ["POST", "/v1/messages/"],
      ["POST", "/v1/messages/../../admin"],
      ["POST", "/v1/%2e%2e/admin"],
      ["POST", "/v1//messages"],
      ["POST", "/v1/messages%2fcount_tokens"],
      ["POST", "/"],
    ];
    for (const [method, p] of denied) {
      const r = await send(`${CLAUDE_PATH}${p}`, { method, headers: h, body: "{}" });
      expect(r.status, `${method} ${p}`).toBe(404);
    }
    expect((await send(`/v1/messages`, { headers: h })).status).toBe(404);
    expect((await send(`/p/${CLAUDE_RUNTIME_ID}`, { headers: h })).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it("条目的 extraPaths 多放行（dsh 的 /v1/files），只对这个条目", async () => {
    const dsh = tokens.issue("agt_1", 1, DEEPSEEK_HARNESS_RUNTIME_ID);
    expect((await send(`${DSH_PATH}/v1/files`, { headers: { "x-api-key": dsh }, body: "x" })).status).toBe(200);
    expect((await send(`${DSH_PATH}/v1/files/file_1`, { method: "GET", headers: { "x-api-key": dsh } })).status).toBe(200);
    expect((await send(`${DSH_PATH}/v1/files/file_1`, { method: "DELETE", headers: { "x-api-key": dsh } })).status).toBe(200);
    expect((await send(`${DSH_PATH}/v1/filesystem`, { method: "GET", headers: { "x-api-key": dsh } })).status).toBe(404);
    expect((await send(`${DSH_PATH}/v1/files/../messages/batches`, { headers: { "x-api-key": dsh } })).status).toBe(404);
    expect((await send(`${DSH_PATH}/v1/files`, { method: "PUT", headers: { "x-api-key": dsh } })).status).toBe(404);
    // 上游地址带路径前缀（/anthropic/），拼在前面
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(["POST /anthropic/v1/files", "GET /anthropic/v1/files/file_1", "DELETE /anthropic/v1/files/file_1"]);
  });

  it("endpointAllowed 不认坏的 extraPaths", () => {
    expect(endpointAllowed("GET", "/v1/anything", ["/"])).toBe(false);
    expect(endpointAllowed("GET", "/v1/anything", ["v1"])).toBe(false);
    expect(endpointAllowed("GET", "/v1/files/x", ["/v1/files/"])).toBe(true);
  });
});

describe("换认证头、原样转发", () => {
  it("x-api-key 里的令牌换成 x-api-key 的真密钥，Bearer 的换成 Bearer；令牌不出现在上游", async () => {
    const t = tokens.issue("agt_1", 1, DEEPSEEK_HARNESS_RUNTIME_ID);
    await send(`${DSH_PATH}/v1/messages`, { headers: { "x-api-key": t }, body: "{}" });
    await send(`${DSH_PATH}/v1/messages`, { headers: { authorization: `Bearer ${t}` }, body: "{}" });
    await send(`${DSH_PATH}/v1/messages`, { headers: { "x-api-key": t, authorization: `Bearer ${t}` }, body: "{}" });
    expect(seen).toHaveLength(3);
    expect(seen[0]!.headers["x-api-key"]).toBe(DEEPSEEK_KEY);
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[1]!.headers.authorization).toBe(`Bearer ${DEEPSEEK_KEY}`);
    expect(seen[1]!.headers["x-api-key"]).toBeUndefined();
    expect(seen[2]!.headers["x-api-key"]).toBe(DEEPSEEK_KEY);
    expect(seen[2]!.headers.authorization).toBe(`Bearer ${DEEPSEEK_KEY}`);
    for (const s of seen) expect(JSON.stringify(s.headers)).not.toContain(t);
    // 每次请求现取密钥：换了密钥，下一个请求就用新的
    secrets.set("deepseek", "sk-real-deepseek-rotated");
    await send(`${DSH_PATH}/v1/messages`, { headers: { "x-api-key": t }, body: "{}" });
    expect(seen[3]!.headers["x-api-key"]).toBe("sk-real-deepseek-rotated");
  });

  it("查询串、anthropic-* 头、请求体原样转发；Cookie、转发头、Host 不带过去", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    // 有 role: system、奇怪的空白和多字节字符，不能被解析重排
    const body = Buffer.from('{"model":"claude-x",  "messages":[{"role":"system","content":"你好\\u0000"}],\n"stream":true, "z":1, "a":2}');
    await send(`${CLAUDE_PATH}/v1/messages?beta=true&x=%20y&x=2`, {
      headers: {
        "x-api-key": t,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31,files-api-2025-04-14",
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1",
        "x-stainless-retry-count": "0",
        cookie: "a=b",
        "x-forwarded-for": "10.0.0.1",
        "proxy-authorization": "Basic eA==",
      },
      body,
    });
    const s = seen[0]!;
    expect(s.url).toBe("/v1/messages?beta=true&x=%20y&x=2");
    expect(s.body.equals(body)).toBe(true);
    expect(s.headers["anthropic-version"]).toBe("2023-06-01");
    expect(s.headers["anthropic-beta"]).toBe("prompt-caching-2024-07-31,files-api-2025-04-14");
    expect(s.headers["content-type"]).toBe("application/json");
    expect(s.headers["user-agent"]).toBe("claude-cli/2.1");
    expect(s.headers["x-stainless-retry-count"]).toBe("0");
    expect(s.headers.cookie).toBeUndefined();
    expect(s.headers["x-forwarded-for"]).toBeUndefined();
    expect(s.headers["proxy-authorization"]).toBeUndefined();
    expect(s.headers.host).toBe(`127.0.0.1:${upPort}`);
  });

  it("上游的状态码、响应头、响应体原样回来；401、403 按条目记下", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    handler = (_req, res) => {
      res.writeHead(401, { "content-type": "application/json", "request-id": "req_1", "set-cookie": "x=y" });
      res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
    };
    const r = await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } });
    expect(r.status).toBe(401);
    expect(r.headers["request-id"]).toBe("req_1");
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(r.body.toString()).toBe('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
    handler = (_req, res) => {
      res.writeHead(403);
      res.end();
    };
    await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } });
    handler = (_req, res) => {
      res.writeHead(429);
      res.end();
    };
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } })).status).toBe(429);
    expect(authErrors).toEqual([
      { runtimeId: CLAUDE_RUNTIME_ID, status: 401 },
      { runtimeId: CLAUDE_RUNTIME_ID, status: 403 },
    ]);
  });
});

describe("流式透传", () => {
  it("上游写一块就转一块，不等响应结束", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1,"cache_read_input_tokens":3}}}\n\n');
      void released.then(() => {
        res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":40}}\n\n');
        res.end("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
      });
    };
    const { res } = await open(`${CLAUDE_PATH}/v1/messages?beta=true`, { "x-api-key": t }, "{}");
    expect(res.headers["content-type"]).toBe("text/event-stream");
    // 上游还没结束，第一块已经到了（缓冲的话这里会一直等）
    expect(await nextChunk(res)).toContain("message_start");
    const rest: Buffer[] = [];
    res.on("data", (c: Buffer) => rest.push(c));
    const ended = new Promise<void>((r) => res.on("end", () => r()));
    release();
    await ended;
    expect(Buffer.concat(rest).toString()).toContain("message_stop");
    // 用量：message_start 的整份，message_delta 更新输出
    expect(usages).toEqual([
      {
        binding: { owner: "agent", agentId: "agt_1", generation: 1, runtimeId: CLAUDE_RUNTIME_ID },
        usage: { inputTokens: 12, outputTokens: 40, cacheCreationInputTokens: 0, cacheReadInputTokens: 3, cacheCreation1hInputTokens: 0, model: null },
      },
    ]);
    expect(proxy.usageOf("agt_1")).toEqual({ requests: 1, inputTokens: 12, outputTokens: 40, cacheCreationInputTokens: 0, cacheReadInputTokens: 3 });
  });

  it("读不出用量的响应照样原样转发", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    const weird = `data: {not json\n\n: comment\ndata: ${"x".repeat(1_500_000)}\n\nevent: message_start\ndata: {"type":"message_start","message":{"usage":"oops"}}\n\n`;
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(weird);
    };
    const r = await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } });
    expect(r.body.toString()).toBe(weird);
    expect(usages).toEqual([]);
    expect(proxy.usageOf("agt_1")).toBeNull();
    // 非流式的 JSON 响应读顶层的 usage
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"id":"msg_1","usage":{"input_tokens":5,"output_tokens":7,"cache_creation_input_tokens":2}}');
    };
    await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": t } });
    expect(proxy.usageOf("agt_1")).toEqual({ requests: 1, inputTokens: 5, outputTokens: 7, cacheCreationInputTokens: 2, cacheReadInputTokens: 0 });
  });

  it("客户端断开时上游请求也断开", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((r) => (upstreamClosed = r));
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ping\ndata: {}\n\n");
      res.on("close", () => upstreamClosed());
    };
    const { res, req } = await open(`${CLAUDE_PATH}/v1/messages`, { "x-api-key": t }, "{}");
    await nextChunk(res);
    req.destroy();
    await closed;
    expect(seen[0]!.closedEarly).toBe(true);
  });
});

describe("令牌作废", () => {
  it("这代进程结束、新的一代、停止或归档后，旧令牌 401", async () => {
    const g1 = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    expect(tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID)).toBe(g1);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": g1 } })).status).toBe(200);
    // 进程退出
    tokens.revokeGeneration("agt_1", 1);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": g1 } })).status).toBe(401);
    // 新的一代作废以前各代
    const g2 = tokens.issue("agt_1", 2, CLAUDE_RUNTIME_ID);
    const g3 = tokens.issue("agt_1", 3, CLAUDE_RUNTIME_ID);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": g2 } })).status).toBe(401);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": g3 } })).status).toBe(200);
    // 停止、归档
    const other = tokens.issue("agt_2", 1, CLAUDE_RUNTIME_ID);
    tokens.revokeAgent("agt_1");
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": g3 } })).status).toBe(401);
    expect((await send(`${CLAUDE_PATH}/v1/messages`, { headers: { "x-api-key": other } })).status).toBe(200);
    expect(tokens.size).toBe(1);
    // 作废的令牌还留着给脱敏
    expect(tokens.values()).toEqual(expect.arrayContaining([g1, g2, g3, other]));
  });

  it("作废时断开还在进行的请求", async () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((r) => (upstreamClosed = r));
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ping\ndata: {}\n\n");
      res.on("close", () => upstreamClosed());
    };
    const { res } = await open(`${CLAUDE_PATH}/v1/messages`, { "x-api-key": t }, "{}");
    await nextChunk(res);
    const clientClosed = new Promise<void>((r) => res.on("close", () => r()));
    tokens.revokeGeneration("agt_1", 1);
    await Promise.all([closed, clientClosed]);
    expect(res.complete).toBe(false);
  });

  it("令牌只在内存里：新的 ProxyTokens 不认旧令牌", () => {
    const t = tokens.issue("agt_1", 1, CLAUDE_RUNTIME_ID);
    expect(new ProxyTokens().lookup(t)).toBeNull();
    expect(t).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("日志", () => {
  it("真密钥和令牌不出现在日志里（包括连不上上游、内部出错）", async () => {
    const t = tokens.issue("agt_1", 1, DEEPSEEK_HARNESS_RUNTIME_ID);
    const dead = createServer();
    const deadPort = await listen(dead);
    await closeServer(dead);
    const rt = runtimes.get(DEEPSEEK_HARNESS_RUNTIME_ID)!;
    runtimes.set(DEEPSEEK_HARNESS_RUNTIME_ID, { ...rt, modelApi: { ...rt.modelApi!, upstreamUrl: `http://127.0.0.1:${deadPort}/anthropic` } });
    const r = await send(`${DSH_PATH}/v1/messages?key=${t}`, { headers: { "x-api-key": t }, body: `{"k":"${t}"}` });
    expect(r.status).toBe(502);
    expect(JSON.parse(r.body.toString())).toMatchObject({ type: "error", error: { type: "api_error" } });
    expect(r.body.toString()).not.toContain(DEEPSEEK_KEY);
    await send(`${DSH_PATH}/v1/messages`, { headers: { "x-api-key": `${t}x` } });
    await send(`${DSH_PATH}/v1/nope`, { headers: { authorization: `Bearer ${t}` } });
    expect(logs.length).toBeGreaterThan(0);
    const text = JSON.stringify(logs);
    expect(text).not.toContain(t);
    expect(text).not.toContain(DEEPSEEK_KEY);
    expect(text).not.toContain(ANTHROPIC_KEY);
  });
});

describe("UsageReader", () => {
  const sse =
    'event: message_start\r\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_creation_input_tokens":7,"output_tokens":1}}}\r\n\r\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"你好"}}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":21,"input_tokens":101}}\n\n';

  it("任意切块（包括切在多字节字符中间）读出同样的用量", () => {
    const bytes = Buffer.from(sse, "utf8");
    for (const size of [1, 2, 3, 7, 64, bytes.length]) {
      const r = new UsageReader("text/event-stream; charset=utf-8");
      for (let i = 0; i < bytes.length; i += size) r.feed(bytes.subarray(i, i + size));
      expect(r.end(), `块大小 ${size}`).toEqual({ inputTokens: 101, outputTokens: 21, cacheCreationInputTokens: 7, cacheReadInputTokens: 0, cacheCreation1hInputTokens: 0, model: null });
    }
  });

  it("没有用量、不是 JSON 也不是 SSE：null", () => {
    const a = new UsageReader("text/event-stream");
    a.feed(Buffer.from("event: ping\ndata: {}\n\n"));
    expect(a.end()).toBeNull();
    const b = new UsageReader("application/octet-stream");
    b.feed(Buffer.from('{"usage":{"input_tokens":1}}'));
    expect(b.end()).toBeNull();
    const c = new UsageReader("application/json");
    c.feed(Buffer.from("{oops"));
    expect(c.end()).toBeNull();
  });
});
