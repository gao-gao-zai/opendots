// SPDX-License-Identifier: GPL-3.0-or-later
// 本机的 MCP 服务（m1-spec 4.7、D-159）：Streamable HTTP，只监听 127.0.0.1，路径 /mcp。
// 每代 Agent 进程一个临时令牌，令牌绑定这个 Agent 和代次。除只读手册外提供 submit_report，
// 被调用时提交命令 agent.report.submit，编号 cmd:mcp:<agentId>:<代次>:<MCP 请求编号>（5.2）。
//
// 里程碑 7（m7-spec 第 5 节）：服务器上的 Agent 经助手的转发端口连回来。转发进来的连接不经本机的监听，
// 由 S/remote/ingress.ts 交给 handleIngress：只走 /mcp，Host 按这台机器的转发端口核对。令牌绑定多一个 machineId：
// 远端令牌只在它那台机器的转发上认，本机监听收到远端令牌拒绝，转发上收到本机令牌、别的机器的令牌也拒绝。
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Report, ids as cmdIds } from "@opendots/contracts";
import { guideInput, readGuide, guideDescription } from "../agent-guide/guide.ts";
import type { Clock, CommandSink, IdGen, Paths } from "../types.ts";
import type { Logger } from "../process/api.ts";
import { REPORT_TEXT_LIMIT, renderReportText, reportTextLength, truncateReport } from "./report-text.ts";

export interface McpReportServerDeps {
  sink: CommandSink;
  /** 目前不用（会话编号用随机 UUID），留着和其他块的构造方式一致。 */
  ids?: IdGen;
  clock: Clock;
  paths: Paths;
  logger?: Logger;
  /** 汇报全文存盘前脱敏（D-134 第 4 点）。 */
  redactText?: (text: string) => string;
}

/** 汇报服务自报的名字（initialize 的 serverInfo）。智能体按注入时的键（Agent.reportServerName）称呼它，和这个无关。 */
export const MCP_SERVER_NAME = "opendots";
export const SUBMIT_REPORT_TOOL = "submit_report";

/** 一个令牌最多同时开几个会话；超出时关掉最早的。 */
const MAX_SESSIONS_PER_TOKEN = 8;

/**
 * submit_report 的说明。不预设有 Dot（m2-spec 6.3）：你直接建的 Agent 也看得到，汇报的读者可能是 Dot，也可能是你。
 * 说法和 supervisor.ts 的开发者指令、core 的 FOLLOWUP_TEXT 一致。
 */
export const SUBMIT_REPORT_DESCRIPTION = [
  "向 OpenDots 提交这一轮工作的汇报。做完这一轮的工作、结束之前调用一次；只做记录，不会触发其他操作，也不需要等待审批。",
  "字段：status 状态（done 完成、partial 部分完成、blocked 被卡住、failed 失败）；summary 做了什么；",
  "changes 改动在哪里（分支、文件）；openIssues 遗留问题；decisionsNeeded 需要别人决定的事。",
  `请写得简洁；超过约 ${REPORT_TEXT_LIMIT} 字时全文会另存，对方先只看到前面一部分。`,
].join("");

/** 工具参数：照 contracts 的 Report，加上中文说明。 */
export const submitReportInput = {
  status: Report.shape.status.describe("状态：done 完成、partial 部分完成、blocked 被卡住、failed 失败"),
  summary: Report.shape.summary.describe("做了什么"),
  changes: Report.shape.changes.describe("改动在哪里：分支、文件"),
  openIssues: Report.shape.openIssues.describe("遗留问题"),
  decisionsNeeded: Report.shape.decisionsNeeded.describe("需要别人决定的事"),
};

interface TokenBinding {
  token: string;
  tokenHash: string;
  agentId: string;
  generation: number;
  /** 本机的 Agent 为 null；服务器上的 Agent 是它那台机器（5.3）。 */
  machineId: string | null;
  /** 这个令牌开过几个会话，用来区分重连后从头计数的 JSON-RPC 请求编号。 */
  sessionCount: number;
}

interface Session {
  id: string | null;
  binding: TokenBinding;
  ordinal: number;
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

const noopLogger: Logger = { warn: () => {}, error: () => {} };

/** 汇报服务的地址给谁用（5.4）：本机的 Agent 用本机监听的端口；服务器上的 Agent 用那台机器助手的转发端口。 */
export type McpUrlTarget = { kind: "local" } | { kind: "remote"; machineId: string; remotePort: number };

/** 转发进来的请求是哪台机器、经哪个转发端口（5.2）。 */
export interface IngressContext {
  machineId: string;
  /** 这台机器当前连接上助手报的转发端口（Host 按它核对）。 */
  remotePort: number;
}

/** 转发上只放行请求目标正好是 /mcp 或 /mcp?... 的（5.2）：不解析、不规范化，//mcp、/mcp/../p/、绝对 URL 形式都不算。 */
export function isIngressTarget(target: string | undefined): boolean {
  return target === "/mcp" || (target !== undefined && target.startsWith("/mcp?"));
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sendJson(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: status === 401 ? -32001 : -32000, message }, id: null }));
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, "_");
}

export class McpReportServer {
  readonly #deps: McpReportServerDeps;
  readonly #logger: Logger;
  readonly #tokens = new Map<string, TokenBinding>();
  readonly #sessions = new Map<string, Session>();
  #http: Server | null = null;
  #port = 0;
  /** 里程碑 5：挂在同一个监听上的别的路径（Dot 的 MCP 服务 /dot-mcp，m5-spec 2.5）。 */
  readonly #mounts = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>();

  constructor(deps: McpReportServerDeps) {
    this.#deps = deps;
    this.#logger = deps.logger ?? noopLogger;
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}/mcp`;
  }

  /** 给 Agent 的地址（5.4）。远端的是服务器上的 127.0.0.1:<转发端口>，经助手转回本机。 */
  urlFor(target: McpUrlTarget): string {
    if (target.kind === "local") return this.url;
    if (!Number.isInteger(target.remotePort) || target.remotePort < 1 || target.remotePort > 65535) throw new Error(`转发端口不合格：${target.remotePort}`);
    return `http://127.0.0.1:${target.remotePort}/mcp`;
  }

  /** 监听的端口，start() 之后才有（没起来时是 0）。 */
  get port(): number {
    return this.#port;
  }

  /**
   * 里程碑 5 A 块：在同一个监听上挂一个别的路径（m5-spec 2.5 的 /dot-mcp）。处理函数自己做 Host、Origin 检查和认证，
   * 凭据表和这里的分开：汇报服务的令牌在挂上的路径上不认，挂上的路径的凭据在 /mcp 上也不认。
   */
  mount(pathname: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): void {
    if (pathname === "/mcp") throw new Error("/mcp 是汇报服务自己的路径");
    this.#mounts.set(pathname, handler);
  }

  async start(): Promise<{ port: number; url: string }> {
    if (this.#http) return { port: this.#port, url: this.url };
    const server = createServer((req, res) => {
      this.#handle(req, res).catch((e) => {
        this.#logger.error("MCP 请求处理失败", { error: String(e) });
        sendJson(res, 500, "内部错误");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.#http = server;
    this.#port = (server.address() as AddressInfo).port;
    return { port: this.#port, url: this.url };
  }

  async stop(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(sessions.map((s) => this.#closeSession(s)));
    const server = this.#http;
    this.#http = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  /**
   * 给一代进程发令牌（32 字节随机数的十六进制）。同一代重复调用返回同一个；新的一代会作废这个 Agent 旧代次的令牌。
   * machineId：本机的 Agent 给 null，服务器上的给它那台机器（5.3），没有默认值。同一代换了机器不认，抛错。
   */
  issueToken(agentId: string, generation: number, machineId: string | null): string {
    if (machineId !== null && (typeof machineId !== "string" || machineId === "")) throw new Error("机器编号不合格");
    for (const b of this.#tokens.values()) {
      if (b.agentId !== agentId) continue;
      if (b.generation === generation) {
        if (b.machineId !== machineId) throw new Error(`Agent ${agentId} 第 ${generation} 代的令牌绑的是${b.machineId === null ? "本机" : `服务器 ${b.machineId}`}`);
        return b.token;
      }
      if (b.generation < generation) this.#revoke(b);
    }
    const token = randomBytes(32).toString("hex");
    const tokenHash = hashToken(token);
    this.#tokens.set(tokenHash, { token, tokenHash, agentId, generation, machineId, sessionCount: 0 });
    return token;
  }

  /** 作废这个 Agent 的所有令牌，关掉它的会话。 */
  revokeAgent(agentId: string): void {
    // Map 在遍历时删除元素是安全的。
    for (const b of this.#tokens.values()) if (b.agentId === agentId) this.#revoke(b);
  }

  #revoke(b: TokenBinding): void {
    this.#tokens.delete(b.tokenHash);
    for (const s of this.#sessions.values()) {
      if (s.binding.tokenHash === b.tokenHash) {
        if (s.id) this.#sessions.delete(s.id);
        void this.#closeSession(s);
      }
    }
  }

  async #closeSession(s: Session): Promise<void> {
    await s.transport.close().catch(() => {});
    await s.server.close().catch(() => {});
  }

  #authenticate(header: string | undefined): TokenBinding | null {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
    if (!m) return null;
    return this.#tokens.get(hashToken(m[1]!)) ?? null;
  }

  #hostAllowed(host: string | undefined): boolean {
    return host === `127.0.0.1:${this.#port}` || host === `localhost:${this.#port}`;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const mounted = this.#mounts.get(url.pathname);
    if (mounted) return mounted(req, res);
    if (url.pathname !== "/mcp") return sendJson(res, 404, "Not Found");
    // 防 DNS 重绑定和网页里的跨站请求：只认本机的 Host，带 Origin 的一律拒绝。
    if (!this.#hostAllowed(req.headers.host) || req.headers.origin !== undefined) return sendJson(res, 403, "Forbidden");
    const binding = this.#authenticate(req.headers.authorization);
    // 本机监听只认本机 Agent 的令牌：服务器上的 Agent 的令牌在这里不认（5.3）
    if (!binding || binding.machineId !== null) return unauthorized(res);
    await this.#serve(req, res, binding);
  }

  /**
   * 转发进来的请求（5.2）：不走挂载表（/dot-mcp 等），直接走 /mcp 的处理。
   * 请求目标必须正好是 /mcp 或 /mcp?...；带 Upgrade 的拒绝；Host 必须是 127.0.0.1:<转发端口> 或 localhost:<转发端口>，
   * 带 Origin 的拒绝；令牌必须是这台机器上的 Agent 的。
   */
  async handleIngress(req: IncomingMessage, res: ServerResponse, ctx: IngressContext): Promise<void> {
    if (!isIngressTarget(req.url)) return sendJson(res, 404, "Not Found");
    if (req.headers.upgrade !== undefined) return sendJson(res, 400, "不支持 Upgrade", { connection: "close" });
    const host = req.headers.host;
    if ((host !== `127.0.0.1:${ctx.remotePort}` && host !== `localhost:${ctx.remotePort}`) || req.headers.origin !== undefined) {
      return sendJson(res, 403, "Forbidden");
    }
    const binding = this.#authenticate(req.headers.authorization);
    if (!binding || binding.machineId === null || binding.machineId !== ctx.machineId) return unauthorized(res);
    await this.#serve(req, res, binding);
  }

  async #serve(req: IncomingMessage, res: ServerResponse, binding: TokenBinding): Promise<void> {
    const sid = req.headers["mcp-session-id"];
    if (typeof sid === "string") {
      const s = this.#sessions.get(sid);
      // 会话不在、或者属于别的令牌：照协议回 404，客户端会重新初始化。
      if (!s || s.binding.tokenHash !== binding.tokenHash) return sendJson(res, 404, "会话不存在");
      await s.transport.handleRequest(req, res);
      return;
    }
    if (req.method !== "POST") return sendJson(res, 400, "缺少 Mcp-Session-Id");
    const session = this.#newSession(binding);
    await session.server.connect(session.transport);
    await session.transport.handleRequest(req, res);
    // 不是初始化请求（SDK 已经回了 400）：这个会话没有建起来。
    if (!session.id) await this.#closeSession(session);
  }

  #newSession(binding: TokenBinding): Session {
    const server = new McpServer({ name: MCP_SERVER_NAME, version: "0.1.0" });
    const session: Session = {
      id: null,
      binding,
      ordinal: -1,
      server,
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          session.id = id;
          session.ordinal = binding.sessionCount++;
          this.#sessions.set(id, session);
          this.#trimSessions(binding);
        },
        onsessionclosed: (id) => {
          this.#sessions.delete(id);
        },
      }),
    };
    server.registerTool(
      SUBMIT_REPORT_TOOL,
      {
        title: "提交汇报",
        description: SUBMIT_REPORT_DESCRIPTION,
        inputSchema: submitReportInput,
        annotations: { title: "提交汇报", destructiveHint: false, openWorldHint: false },
      },
      async (args, extra) => this.#submitReport(session, Report.parse(args), extra.requestId),
    );
    server.registerTool("read_guide", {
      title: "查阅 OpenDots 手册", description: guideDescription, inputSchema: guideInput.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async args => ({ content: [{ type: "text" as const, text: readGuide(args) }] }));
    return session;
  }

  #trimSessions(binding: TokenBinding): void {
    const mine = [...this.#sessions.values()].filter((s) => s.binding.tokenHash === binding.tokenHash);
    for (const s of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_PER_TOKEN))) {
      if (s.id) this.#sessions.delete(s.id);
      void this.#closeSession(s);
    }
  }

  async #submitReport(session: Session, input: Report, requestId: string | number): Promise<CallToolResult> {
    const { binding } = session;
    if (!this.#tokens.has(binding.tokenHash)) return errorResult("令牌已经作废，这个进程不能再提交汇报。");
    // 第一个会话直接用 JSON-RPC 请求编号；重连后的会话加上会话序号，免得和前面的重号。
    const mcpRequestId = session.ordinal <= 0 ? requestId : `s${session.ordinal}.${requestId}`;
    const commandId = cmdIds.mcp(binding.agentId, binding.generation, mcpRequestId);
    const submittedAt = this.#deps.clock.now();

    let report = input;
    let fullTextFile: string | null = null;
    const length = reportTextLength(input);
    if (length > REPORT_TEXT_LIMIT) {
      try {
        fullTextFile = await this.#saveFullText(binding, mcpRequestId, renderReportText(input, { ...binding, submittedAt }));
      } catch (e) {
        this.#logger.error("保存汇报全文失败", { agentId: binding.agentId, error: String(e) });
        return errorResult("汇报太长，保存全文时出错了，请精简后重新提交。");
      }
      report = truncateReport(input);
    }

    let outcome;
    try {
      outcome = await this.#deps.sink.submit({
        commandId,
        actor: "mcp",
        issuedAt: submittedAt,
        body: { type: "agent.report.submit", payload: { agentId: binding.agentId, generation: binding.generation, report, fullTextFile } },
      });
    } catch (e) {
      this.#logger.error("提交汇报命令失败", { commandId, error: String(e) });
      return errorResult("OpenDots 暂时没能记录这份汇报，请稍后重试。");
    }
    if (outcome.status === "rejected") return errorResult(`汇报没有被接受：${outcome.message}`);
    // 中性写法（m2-spec 6.3）：读汇报的可能是 Dot，也可能是用户。
    const note = fullTextFile ? `全文 ${length} 字已另存，对方会先看到前面一部分。` : "";
    return { content: [{ type: "text", text: `汇报已记录。${note}` }] };
  }

  async #saveFullText(binding: TokenBinding, mcpRequestId: string | number, text: string): Promise<string> {
    const dir = path.join(this.#deps.paths.reportsDir, safeName(binding.agentId));
    await mkdir(dir, { recursive: true });
    // 文件名由命令编号决定，同一个请求重试时覆盖同一个文件。
    const file = path.join(dir, `g${binding.generation}-${safeName(String(mcpRequestId))}.md`);
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, this.#deps.redactText ? this.#deps.redactText(text) : text, "utf8");
    await rename(tmp, file);
    return file;
  }
}

function unauthorized(res: ServerResponse): void {
  sendJson(res, 401, "令牌无效或已过期", { "www-authenticate": 'Bearer realm="opendots"' });
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
