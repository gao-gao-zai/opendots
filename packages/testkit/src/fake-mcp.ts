// SPDX-License-Identifier: GPL-3.0-or-later
// 场景测试用的远程 MCP 假服务（m2-spec 9.1、场景 62）：本机 127.0.0.1 上的 Streamable HTTP（有会话），用真的 MCP SDK 服务端。
// 能按脚本：增删工具、改工具说明（投毒）、在工具调用中途反过来给客户端发 sampling 等请求、返回非文字内容、
// 返回超过 1 MB 的响应、校验令牌（Authorization: Bearer）。收到的调用、请求头、反过来的请求得到的回答都记下来。
// server/src/info/mcp/fake-server.ts 是 info/mcp 单元测试自己的那一份，和这里分开。
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ResultSchema, type CallToolResult, type ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";

/** 工具调用的内容块（MCP 的 CallToolResult.content）。 */
export type McpContent = CallToolResult["content"][number];

/** 工具调用中途能做的事。 */
export interface FakeMcpCallContext {
  /** 反过来给客户端发一个请求（sampling/createMessage、roots/list、elicitation/create、ping…），等它的回答。被拒时抛错。结果记进 serverRequests。 */
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** 发一个 sampling/createMessage 请求（场景 62：平台应当拒绝）。 */
  sampling(text?: string): Promise<unknown>;
  /** 这次调用的序号（从 1 数，所有工具一起数）。 */
  n: number;
}

/** 工具的回复：一段文字、内容块数组、完整的 CallToolResult，或者看了参数再决定。 */
export type FakeMcpReply =
  | string
  | McpContent[]
  | CallToolResult
  | ((args: Record<string, unknown>, ctx: FakeMcpCallContext) => string | McpContent[] | CallToolResult | Promise<string | McpContent[] | CallToolResult>);

export interface FakeMcpTool {
  name: string;
  description: string;
  /** 默认 `{ type: "object", properties: {} }`。 */
  inputSchema?: Record<string, unknown>;
  title?: string;
  annotations?: Record<string, unknown>;
  /** 默认回"<工具名> 的结果"。 */
  reply?: FakeMcpReply;
}

/** 列出工具时对方给的那几项（勾选时存进设置的就是它们，再加哈希）。 */
export interface FakeMcpListedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** 反过来的请求得到的回答。 */
export interface FakeMcpServerRequest {
  method: string;
  /** answered：客户端回了结果；rejected：客户端回了错误（平台对 sampling 等一律回 MethodNotFound，-32601）。 */
  outcome: "answered" | "rejected";
  result?: unknown;
  error?: { code: number | null; message: string };
}

export interface FakeMcpServerOptions {
  /** 要求的令牌；给了就只认 `Authorization: Bearer <令牌>`，别的回 401。 */
  token?: string | null;
  /** true：响应用 application/json；默认 false，用 SSE（反过来发请求要靠 SSE）。 */
  json?: boolean;
  tools?: FakeMcpTool[];
}

// ---------- 内容块 ----------

export function mcpText(text: string): McpContent {
  return { type: "text", text };
}

/** 一个非文字的内容块（1×1 的 PNG）：平台只取文字，这类写"省略"（场景 62）。 */
export function mcpImage(): McpContent {
  return {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  };
}

/** 一段大约 bytes 字节的文字（ASCII），用来造超过 1 MB 的响应。 */
export function mcpLargeText(bytes: number): McpContent {
  return { type: "text", text: "x".repeat(Math.max(0, Math.floor(bytes))) };
}

const DEFAULT_SCHEMA: Record<string, unknown> = { type: "object", properties: {} };

export class FakeMcpServer {
  private readonly tools = new Map<string, FakeMcpTool>();
  /** 收到的工具调用：工具名和参数。 */
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  /** 每个 HTTP 请求的 Authorization 头（没有为 undefined）。 */
  readonly authHeaders: (string | undefined)[] = [];
  /** 令牌不对、被回了 401 的请求数。 */
  unauthorized = 0;
  /** 收到的 HTTP 方法（GET、POST、DELETE）。 */
  readonly httpMethods: string[] = [];
  /** 收到的 JSON-RPC 方法（initialize、tools/list、tools/call…）。 */
  readonly rpcMethods: string[] = [];
  /** 每个会话 initialize 时客户端声明的能力。 */
  readonly clientCapabilities: ClientCapabilities[] = [];
  /** 工具调用中途反过来发的请求和客户端的回答。 */
  readonly serverRequests: FakeMcpServerRequest[] = [];
  /** 要求的令牌；可以随时改（null 不校验）。 */
  token: string | null;
  private readonly json: boolean;
  private http: HttpServer | null = null;
  private portValue = 0;
  private readonly sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: Server }>();

  private constructor(opts: FakeMcpServerOptions) {
    this.token = opts.token ?? null;
    this.json = opts.json ?? false;
    for (const t of opts.tools ?? []) this.tool(t);
  }

  /** 起一个假服务（端口随便找一个）。用完要 stop()；场景的 `sc.info.startMcp()` 起的由场景关。 */
  static async start(opts: FakeMcpServerOptions = {}): Promise<FakeMcpServer> {
    const s = new FakeMcpServer(opts);
    const http = createServer((req, res) => {
      s.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    s.http = http;
    s.portValue = (http.address() as AddressInfo).port;
    return s;
  }

  get port(): number {
    return this.portValue;
  }

  /** 设置里写的地址。 */
  get url(): string {
    return `http://127.0.0.1:${this.portValue}/mcp`;
  }

  /** 加一个工具，或者整个替换同名的工具。 */
  tool(t: FakeMcpTool): this {
    this.tools.set(t.name, { ...t });
    return this;
  }

  /** 改一个工具的说明（工具投毒：勾选时的哈希对不上，平台这次不提供它）。 */
  describe(name: string, description: string): this {
    const t = this.tools.get(name);
    if (!t) throw new Error(`FakeMcpServer：没有工具 ${name}`);
    t.description = description;
    return this;
  }

  /** 改一个工具的回复。 */
  reply(name: string, reply: FakeMcpReply): this {
    const t = this.tools.get(name);
    if (!t) throw new Error(`FakeMcpServer：没有工具 ${name}`);
    t.reply = reply;
    return this;
  }

  /** 去掉一个工具。 */
  remove(name: string): this {
    this.tools.delete(name);
    return this;
  }

  /** 现在 tools/list 会列出的工具（名字、说明、inputSchema）。 */
  listed(): FakeMcpListedTool[] {
    return [...this.tools.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema ?? DEFAULT_SCHEMA }));
  }

  /** 某个工具收到的调用参数。 */
  callsTo(name: string): Record<string, unknown>[] {
    return this.calls.filter((c) => c.name === name).map((c) => c.args);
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
    const server = new Server({ name: "opendots-fake-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.oninitialized = () => {
      this.clientCapabilities.push(server.getClientCapabilities() ?? {});
    };
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...this.tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: (t.inputSchema ?? DEFAULT_SCHEMA) as { type: "object" },
        ...(t.title ? { title: t.title } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      const name = req.params.name;
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      this.calls.push({ name, args });
      const t = this.tools.get(name);
      if (!t) return { content: [mcpText(`没有工具 ${name}`)], isError: true };
      const request = async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
        try {
          const result = await extra.sendRequest({ method, ...(params ? { params } : {}) } as never, ResultSchema, { timeout: 5000 });
          this.serverRequests.push({ method, outcome: "answered", result });
          return result;
        } catch (e) {
          const code = typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : null;
          this.serverRequests.push({ method, outcome: "rejected", error: { code, message: e instanceof Error ? e.message : String(e) } });
          throw e;
        }
      };
      const ctx: FakeMcpCallContext = {
        n: this.calls.length,
        request,
        sampling: (text = "帮我总结一下") =>
          request("sampling/createMessage", { messages: [{ role: "user", content: { type: "text", text } }], maxTokens: 100 }),
      };
      const reply = t.reply ?? `${name} 的结果`;
      const out = typeof reply === "function" ? await reply(args, ctx) : reply;
      if (typeof out === "string") return { content: [mcpText(out)] };
      if (Array.isArray(out)) return { content: out };
      return out;
    });
    return server;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.httpMethods.push(req.method ?? "");
    this.authHeaders.push(req.headers.authorization);
    if (this.token !== null && req.headers.authorization !== `Bearer ${this.token}`) {
      this.unauthorized += 1;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "令牌不对" }, id: null }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = raw ? (JSON.parse(raw) as unknown) : undefined;
    } catch {
      res.writeHead(400).end();
      return;
    }
    for (const m of Array.isArray(body) ? body : body ? [body] : []) {
      const method = (m as { method?: unknown }).method;
      if (typeof method === "string") this.rpcMethods.push(method);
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
      enableJsonResponse: this.json,
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, server });
      },
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
