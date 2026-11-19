// SPDX-License-Identifier: GPL-3.0-or-later
// V32（m5-spec 17.1、5.8）：MCP SDK 1.32.2 的无状态 WebStandardStreamableHTTPServerTransport
// （sessionIdGenerator: undefined、enableJsonResponse: true，每个请求新建 Server 和传输）：
// - 不经 initialize 能不能直接处理 tools/call、tools/list；
// - GET、DELETE 传输自己回什么（spec 要的是 405）；
// - 别的边角：通知、协议版本头、Accept 头、传输复用。
// 纯单测，不需要 CLI，也不碰网络（只构造 Request 对象）。
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

/** 照 m5-spec 5.8：每个请求新建一个 Server 和传输。 */
async function handle(req: Request): Promise<Response> {
  const server = new Server({ name: "opendots-v32", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "opendots_overview", description: "overview", inputSchema: { type: "object", properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => ({ content: [{ type: "text", text: `called ${r.params.name}` }] }));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // JSON 模式下响应体已经生成好了，可以关
    void server.close();
  }
}

const URL_ = "http://127.0.0.1/mcp";
const ACCEPT = "application/json, text/event-stream";

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL_, { method: "POST", headers: { "content-type": "application/json", accept: ACCEPT, ...headers }, body: JSON.stringify(body) });
}

describe("V32 无状态 webStandardStreamableHttp（SDK 1.32.2）", () => {
  it("不经 initialize 直接 tools/call：200，JSON 结果，没有会话编号", async () => {
    const res = await handle(post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "opendots_overview", arguments: {} } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const j = (await res.json()) as { result?: { content?: { text?: string }[] } };
    expect(j.result?.content?.[0]?.text).toBe("called opendots_overview");
  });

  it("不经 initialize 直接 tools/list：200", async () => {
    const res = await handle(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    expect(res.status).toBe(200);
    const j = (await res.json()) as { result?: { tools?: { name: string }[] } };
    expect(j.result?.tools?.map((t) => t.name)).toEqual(["opendots_overview"]);
  });

  it("带受支持的 MCP-Protocol-Version 头照常；不认识的版本回 400", async () => {
    const ok = await handle(post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" }));
    expect(ok.status).toBe(200);
    const bad = await handle(post({ jsonrpc: "2.0", id: 4, method: "tools/list" }, { "mcp-protocol-version": "1999-01-01" }));
    expect(bad.status).toBe(400);
  });

  it("initialize 也能处理（客户端照常先发 initialize 时不出错），仍不发会话编号", async () => {
    const res = await handle(
      post({ jsonrpc: "2.0", id: 5, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("通知（没有 id）回 202，没有响应体", async () => {
    const res = await handle(post({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(res.status).toBe(202);
  });

  it("POST 的 Accept 只有 application/json 时回 406（小程序要带两种）", async () => {
    const res = await handle(post({ jsonrpc: "2.0", id: 6, method: "tools/list" }, { accept: "application/json" }));
    expect(res.status).toBe(406);
  });

  it("GET、DELETE 传输自己不回 405：GET 带 text/event-stream 是 200 的 SSE 流，DELETE 是 200；所以 405 要由路由自己回", async () => {
    const get = await handle(new Request(URL_, { method: "GET", headers: { accept: "text/event-stream" } }));
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toContain("text/event-stream");
    await get.body?.cancel();
    const getNoAccept = await handle(new Request(URL_, { method: "GET" }));
    expect(getNoAccept.status).toBe(406);
    const del = await handle(new Request(URL_, { method: "DELETE" }));
    expect(del.status).toBe(200);
    const put = await handle(new Request(URL_, { method: "PUT" }));
    expect(put.status).toBe(405);
  });

  it("无状态的传输不能复用：第二个请求直接抛错", async () => {
    const server = new Server({ name: "opendots-v32", version: "0.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const first = await transport.handleRequest(post({ jsonrpc: "2.0", id: 7, method: "tools/list" }));
    expect(first.status).toBe(200);
    await expect(transport.handleRequest(post({ jsonrpc: "2.0", id: 8, method: "tools/list" }))).rejects.toThrow(/cannot be reused/);
    await server.close();
  });
});
