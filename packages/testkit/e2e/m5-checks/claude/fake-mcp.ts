// SPDX-License-Identifier: GPL-3.0-or-later
// 一个最小的 HTTP MCP 服务（Streamable HTTP，只回 JSON，要 Bearer 令牌），扮演 `/dot-mcp`（m5-spec 2.5）。
// 不依赖 MCP 的包，免得 CLI 那边的行为和 SDK 的实现搅在一起。工具和每个工具的耗时都可以配。
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeTool {
  name: string;
  description?: string;
  /** 调用时先等这么久（模拟慢的工具）。 */
  delayMs?: number;
  /** 回给模型的文字；不给就回 "<name> ok"。 */
  reply?: (args: unknown) => string;
}

export interface FakeMcpCall {
  name: string;
  arguments: unknown;
  startedAt: number;
  endedAt?: number;
  /** 回结果之前连接就断了。 */
  aborted?: boolean;
}

export interface FakeMcp {
  url: string;
  token: string;
  calls: FakeMcpCall[];
  methods: string[];
  httpMethods: string[];
  unauthorized: number;
  /** tools/list 回的工具（和 CLI 送进请求的比字数用）。 */
  listedTools: unknown[];
  close(): Promise<void>;
}

export async function startFakeMcp(opts: { token: string; tools: FakeTool[] }): Promise<FakeMcp> {
  const calls: FakeMcpCall[] = [];
  const methods: string[] = [];
  const httpMethods: string[] = [];
  let unauthorized = 0;
  const listedTools = opts.tools.map((t) => ({
    name: t.name,
    description: t.description ?? `Fake OpenDots tool ${t.name}.`,
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  }));
  const server = http.createServer((req, res) => {
    void (async () => {
      httpMethods.push(req.method ?? "");
      if (req.headers.authorization !== `Bearer ${opts.token}`) {
        unauthorized++;
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      methods.push(String(msg.method));
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      let result: unknown;
      switch (msg.method) {
        case "initialize":
          result = { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "opendots-dot-fake", version: "0.0.0" } };
          break;
        case "tools/list":
          result = { tools: listedTools };
          break;
        case "tools/call": {
          const name = String(msg.params?.name);
          const call: FakeMcpCall = { name, arguments: msg.params?.arguments, startedAt: Date.now() };
          calls.push(call);
          const tool = opts.tools.find((t) => t.name === name);
          let closed = false;
          res.on("close", () => {
            if (!res.writableEnded) {
              closed = true;
              call.aborted = true;
            }
          });
          if (tool?.delayMs) await new Promise((r) => setTimeout(r, tool.delayMs).unref());
          call.endedAt = Date.now();
          if (closed) return;
          result = tool
            ? { content: [{ type: "text", text: tool.reply ? tool.reply(msg.params?.arguments) : `${name} ok` }] }
            : { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
          break;
        }
        default:
          result = {};
      }
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/dot-mcp`,
    token: opts.token,
    calls,
    methods,
    httpMethods,
    listedTools,
    get unauthorized() {
      return unauthorized;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
