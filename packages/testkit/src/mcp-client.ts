// SPDX-License-Identifier: GPL-3.0-or-later
// MCP 客户端替身（m5-spec 12.1）：连平台的 /dot-mcp（扮演外部大脑，A 块）或 /mcp（扮演外部程序，D 块），
// 用真的 MCP SDK 客户端走 Streamable HTTP，带 Authorization: Bearer。只连本机，不连外网。
// 骨架给最少的几个方法；各块按场景需要再加。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export interface McpClientStandInOptions {
  /** 完整地址，比如 http://127.0.0.1:端口/mcp。 */
  url: string;
  /** Bearer 令牌（Dot 的 MCP 凭据，或者外部程序的 odt_ 令牌）。不给就不带 Authorization。 */
  bearerToken?: string;
  /** 另加的请求头（比如测试"带 Origin 的一律 403"）。 */
  headers?: Record<string, string>;
  /** 客户端自报的名字，默认 opendots-testkit。 */
  clientName?: string;
}

export class McpClientStandIn {
  readonly #opts: McpClientStandInOptions;
  #client: Client | null = null;

  constructor(opts: McpClientStandInOptions) {
    this.#opts = opts;
  }

  async connect(): Promise<void> {
    if (this.#client) return;
    const headers: Record<string, string> = { ...this.#opts.headers };
    if (this.#opts.bearerToken) headers.authorization = `Bearer ${this.#opts.bearerToken}`;
    const client = new Client({ name: this.#opts.clientName ?? "opendots-testkit", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.#opts.url), { requestInit: { headers } }));
    this.#client = client;
  }

  /** 列出工具的名字。 */
  async listToolNames(): Promise<string[]> {
    const r = await this.#connected().listTools();
    return r.tools.map((t) => t.name);
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
    return (await this.#connected().callTool({ name, arguments: args })) as CallToolResult;
  }

  /** 工具结果里的文字（各段拼起来）。 */
  static textOf(r: CallToolResult): string {
    return r.content
      .filter((c): c is Extract<CallToolResult["content"][number], { type: "text" }> => c.type === "text")
      .map((c) => c.text)
      .join("\n");
  }

  async close(): Promise<void> {
    const c = this.#client;
    this.#client = null;
    await c?.close().catch(() => {});
  }

  #connected(): Client {
    if (!this.#client) throw new Error("McpClientStandIn 还没 connect()");
    return this.#client;
  }
}
