// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的 MCP 服务（m5-spec 2.5）：外部大脑（Codex、Claude）通过它调 OpenDots 的工具。和汇报服务共用一个 127.0.0.1 监听，
// 路径 /dot-mcp（McpReportServer.mount）；照汇报服务做 Host 检查、拒绝任何 Origin、用可流式 HTTP。
//
// 凭据：32 字节随机数的十六进制，内存里只存 sha256；绑定 {dotId, dotSessionId, generation}，generation 是落库的 brainGeneration。
// 每次开会话、恢复会话前签一个新的，同时吊销这个 Dot 的旧代；会话结束、进程退出、删除、换大脑、关闭时吊销。重启后内存里没有凭据。
// 每个凭据最多 8 个 MCP 会话，多了拒绝。两个路径的凭据表分开：汇报服务的令牌这里不认，这里的凭据汇报服务也不认。
//
// tools/list 原样返回会话冻结的工具集（名字、描述、参数 JSON Schema，顺序不变），不发 list_changed。
// tools/call 交给运行时（ExternalDotRuntime.mcpCall → dispatchDotTool）；改动类工具的命令编号
// cmd:dot:<会话>:mcp:<代数>:<MCP 会话序号>:<JSON-RPC 请求编号的 sha256 前 16 位>（ids.dotMcpCommand）。
import { createHash, randomBytes as nodeRandomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { DOT_MCP_SERVER_NAME, ids } from "@opendots/contracts";
import type { DotMcpBinding } from "../dot/external/runtime.ts";
import type { DotToolOutcome } from "../dot/tool-dispatch.ts";
import type { Logger } from "../process/api.ts";

export const DOT_MCP_PATH = "/dot-mcp";
/** 每个凭据最多几个 MCP 会话（m5-spec 2.5）：多了拒绝。 */
export const MAX_DOT_MCP_SESSIONS = 8;
/** 凭据不对、作废了、会话不是现在的（m5-spec 2.5）。 */
export const DOT_MCP_SESSION_ENDED = "会话已结束";

export interface DotMcpServerDeps {
  /** 汇报服务监听的端口（Host 检查、拼地址用）。 */
  port(): number;
  /** 执行一次工具调用：交给这个 Dot 的外部大脑运行时；没有运行时返回"会话已结束"。不抛错。 */
  call(binding: DotMcpBinding, name: string, args: unknown, commandId: string): Promise<DotToolOutcome>;
  logger?: Logger;
  /** 测试里换成固定的。 */
  randomBytes?(n: number): Uint8Array;
}

interface Credential {
  hash: string;
  binding: DotMcpBinding;
  /** 这个凭据下开过几个 MCP 会话（命令编号里的 mcpSessionSeq）。 */
  sessionCount: number;
  sessions: Set<McpSession>;
  revoked: boolean;
}

interface McpSession {
  id: string | null;
  seq: number;
  credential: Credential;
  transport: StreamableHTTPServerTransport;
  server: Server;
}

const noopLogger: Logger = { warn: () => {}, error: () => {} };

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function sendJson(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: status === 401 ? -32001 : -32000, message }, id: null }));
}

/** JSON-RPC 请求编号的散列（m5-spec 2.5）：sha256 前 16 个十六进制。数字和字符串的编号不会撞（JSON 文字不同）。 */
export function rpcIdHash(requestId: string | number): string {
  return sha256(JSON.stringify(requestId)).slice(0, 16);
}

export class DotMcpServer {
  readonly #deps: DotMcpServerDeps;
  readonly #logger: Logger;
  /** sha256(凭据) → 凭据。 */
  readonly #credentials = new Map<string, Credential>();
  readonly #sessions = new Map<string, McpSession>();

  constructor(deps: DotMcpServerDeps) {
    this.#deps = deps;
    this.#logger = deps.logger ?? noopLogger;
  }

  /** 给大脑的地址（open() 的 mcp.url）。 */
  url(): string {
    return `http://127.0.0.1:${this.#deps.port()}${DOT_MCP_PATH}`;
  }

  /** 签一个新凭据，同时吊销这个 Dot 的旧代（m5-spec 2.5）。原文只返回给调用方，不存、不记日志。 */
  issue(binding: DotMcpBinding): string {
    this.revoke(binding.dotId);
    const token = Buffer.from((this.#deps.randomBytes ?? nodeRandomBytes)(32)).toString("hex");
    const hash = sha256(token);
    this.#credentials.set(hash, { hash, binding: { ...binding, tools: [...binding.tools] }, sessionCount: 0, sessions: new Set(), revoked: false });
    return token;
  }

  /** 吊销这个 Dot 的全部凭据，关掉它们的 MCP 会话。 */
  revoke(dotId: string): void {
    for (const c of Array.from(this.#credentials.values())) if (c.binding.dotId === dotId) this.#revokeCredential(c);
  }

  /** OpenDots 关闭：全部吊销。 */
  revokeAll(): void {
    for (const c of Array.from(this.#credentials.values())) this.#revokeCredential(c);
  }

  /** 现在有效的凭据数（测试、诊断用）。 */
  get credentialCount(): number {
    return this.#credentials.size;
  }

  #revokeCredential(c: Credential): void {
    c.revoked = true;
    this.#credentials.delete(c.hash);
    for (const s of Array.from(c.sessions)) void this.#closeSession(s);
  }

  async #closeSession(s: McpSession): Promise<void> {
    s.credential.sessions.delete(s);
    if (s.id) this.#sessions.delete(s.id);
    try {
      await s.transport.close();
      await s.server.close();
    } catch {
      // 已经关了
    }
  }

  #hostAllowed(host: string | undefined): boolean {
    const port = this.#deps.port();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  #authenticate(header: string | undefined): Credential | null {
    if (!header) return null;
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    if (!m) return null;
    return this.#credentials.get(sha256(m[1]!)) ?? null;
  }

  /** 挂在汇报服务上的处理函数（McpReportServer.mount(DOT_MCP_PATH, …)）。 */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 防 DNS 重绑定和网页里的跨站请求：只认本机的 Host，带 Origin 的一律拒绝。
    if (!this.#hostAllowed(req.headers.host) || req.headers.origin !== undefined) return sendJson(res, 403, "Forbidden");
    const credential = this.#authenticate(req.headers.authorization);
    if (!credential) return sendJson(res, 401, DOT_MCP_SESSION_ENDED, { "www-authenticate": 'Bearer realm="opendots"' });
    const sid = req.headers["mcp-session-id"];
    if (typeof sid === "string") {
      const s = this.#sessions.get(sid);
      if (!s || s.credential !== credential) return sendJson(res, 404, "会话不存在");
      await s.transport.handleRequest(req, res);
      return;
    }
    if (req.method !== "POST") return sendJson(res, 400, "缺少 Mcp-Session-Id");
    if (credential.sessions.size >= MAX_DOT_MCP_SESSIONS) return sendJson(res, 429, `这个凭据的 MCP 会话已经有 ${MAX_DOT_MCP_SESSIONS} 个，不再开新的`);
    const session = this.#newSession(credential);
    credential.sessions.add(session);
    await session.server.connect(session.transport);
    await session.transport.handleRequest(req, res);
    // 不是初始化请求（SDK 已经回了 400）：这个会话没有建起来。
    if (!session.id) await this.#closeSession(session);
  }

  #newSession(credential: Credential): McpSession {
    const server = new Server({ name: DOT_MCP_SERVER_NAME, version: "0.1.0" }, { capabilities: { tools: { listChanged: false } } });
    const session: McpSession = {
      id: null,
      seq: -1,
      credential,
      server,
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          session.id = id;
          session.seq = credential.sessionCount++;
          this.#sessions.set(id, session);
        },
        onsessionclosed: (id) => {
          this.#sessions.delete(id);
          credential.sessions.delete(session);
        },
      }),
    };
    // 工具清单：会话冻结的工具集原样给出（m5-spec 2.5），参数就是冻结的 JSON Schema。
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: credential.binding.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as Tool["inputSchema"] })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      if (credential.revoked || !this.#credentials.has(credential.hash)) return errorResult(DOT_MCP_SESSION_ENDED);
      const b = credential.binding;
      const commandId = ids.dotMcpCommand(b.sessionId, b.generation, session.seq, rpcIdHash(extra.requestId));
      let out: DotToolOutcome;
      try {
        out = await this.#deps.call(b, request.params.name, request.params.arguments ?? {}, commandId);
      } catch (err) {
        this.#logger.error("Dot 的 MCP 调用出错", { dotId: b.dotId, tool: request.params.name, error: String(err) });
        return errorResult("内部错误，这个调用没有执行");
      }
      return out.isError ? errorResult(out.text) : { content: [{ type: "text", text: out.text }] };
    });
    return session;
  }
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
