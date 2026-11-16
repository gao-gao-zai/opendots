// SPDX-License-Identifier: GPL-3.0-or-later
// 单元测试用的远程 MCP 假服务：本机 127.0.0.1 上的 Streamable HTTP（有会话），工具和说明可以随时改，
// 能在工具调用中途反过来给客户端发 sampling、roots、elicitation、ping 请求，记下收到的 HTTP 方法和客户端声明的能力。
// 场景测试用的 FakeMcpServer（testkit，H 块）另写；这里只给 info/mcp 的单元测试用。
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export interface FakeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** 对方自称的标题（MCP 的 Tool.title）。 */
  title?: string;
  annotations?: Record<string, unknown>;
  /** extra.sendRequest 用来反过来发请求。 */
  handler: (args: Record<string, unknown>, extra: { sendRequest: (method: string, params?: Record<string, unknown>) => Promise<unknown> }) => Promise<CallToolResult>;
}

export interface FakeMcpOptions {
  token?: string;
  /** true：响应用 application/json；false：用 SSE。 */
  json?: boolean;
}

export class FakeMcpServer {
  readonly tools = new Map<string, FakeTool>();
  /** 收到的 HTTP 方法（GET、POST、DELETE）。 */
  readonly httpMethods: string[] = [];
  /** 收到的 JSON-RPC 方法。 */
  readonly rpcMethods: string[] = [];
  /** 每个会话 initialize 时客户端声明的能力。 */
  readonly clientCapabilities: ClientCapabilities[] = [];
  /** 工具调用收到的参数。 */
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  /** 收到的 Authorization 头。 */
  readonly authHeaders: (string | undefined)[] = [];
  private http: HttpServer | null = null;
  private port = 0;
  private readonly sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: Server }>();
  private readonly opts: FakeMcpOptions;

  constructor(opts: FakeMcpOptions = {}) {
    this.opts = opts;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  setTool(t: FakeTool): void {
    this.tools.set(t.name, t);
  }

  async start(): Promise<void> {
    const http = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    this.http = http;
    this.port = (http.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sessions.values()) {
      await s.transport.close().catch(() => {});
      await s.server.close().catch(() => {});
    }
    this.sessions.clear();
    const http = this.http;
    this.http = null;
    if (http) {
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    }
  }

  private newServer(): Server {
    const server = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.oninitialized = () => {
      this.clientCapabilities.push(server.getClientCapabilities() ?? {});
    };
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...this.tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as { type: "object" },
        ...(t.title ? { title: t.title } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const t = this.tools.get(req.params.name);
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      this.calls.push({ name: req.params.name, args });
      if (!t) return { content: [{ type: "text", text: "没有这个工具" }], isError: true };
      return t.handler(args, {
        sendRequest: (method, params) => extra.sendRequest({ method, ...(params ? { params } : {}) } as never, z.unknown() as never, { timeout: 5000 }),
      });
    });
    return server;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.httpMethods.push(req.method ?? "");
    this.authHeaders.push(req.headers.authorization);
    if (this.opts.token && req.headers.authorization !== `Bearer ${this.opts.token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "令牌不对" }, id: null }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as unknown) : undefined;
    for (const m of Array.isArray(body) ? body : body ? [body] : []) {
      const method = (m as { method?: string }).method;
      if (method) this.rpcMethods.push(method);
    }
    const sid = req.headers["mcp-session-id"];
    if (typeof sid === "string") {
      const s = this.sessions.get(sid);
      if (!s) {
        res.writeHead(404).end();
        return;
      }
      await s.transport.handleRequest(req, res, body);
      return;
    }
    const server = this.newServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: this.opts.json ?? false,
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, server });
      },
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
