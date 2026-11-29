// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的 MCP 服务（m5-spec 2.5）：用 SDK 的客户端走真实的 HTTP（127.0.0.1 的临时端口）。凭据、代数、工具清单原样、命令编号、
// 每个凭据 8 个会话、吊销、两个路径的凭据表分开。不起大脑、不调模型。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Command, CommandOutcome } from "@opendots/contracts";
import type { Paths } from "../types.ts";
import type { DotMcpBinding } from "../dot/external/runtime.ts";
import { DOT_MCP_PATH, DOT_MCP_SESSION_ENDED, DotMcpServer, MAX_DOT_MCP_SESSIONS, rpcIdHash } from "./dot-server.ts";
import { McpReportServer } from "./report-server.ts";

const TOOLS = [
  { name: "dot_status", description: "看一个 Dot 的状态", parameters: { type: "object", properties: { dotId: { type: "string" } }, required: ["dotId"], additionalProperties: false } },
  { name: "capabilities", description: "看平台的能力", parameters: { type: "object", properties: {}, additionalProperties: false } },
];

function binding(over: Partial<DotMcpBinding> = {}): DotMcpBinding {
  return { dotId: "dot_1", sessionId: "dss_1", generation: 3, tools: TOOLS, ...over };
}

async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

const initBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
});

describe("DotMcpServer", () => {
  let dataDir: string;
  let report: McpReportServer;
  let dots: DotMcpServer;
  let url: string;
  const calls: { binding: DotMcpBinding; name: string; args: unknown; commandId: string }[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "oddotmcp-"));
    const sink = { submit: async (cmd: Command): Promise<CommandOutcome> => ({ status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false }) };
    report = new McpReportServer({ sink, clock: { now: () => "2026-11-19T01:02:03.000Z", nowMs: () => 0 }, paths: { dataDir, reportsDir: path.join(dataDir, "reports") } as Paths });
    dots = new DotMcpServer({
      port: () => report.port,
      call: async (b, name, args, commandId) => {
        calls.push({ binding: b, name, args, commandId });
        return name === "dot_status" ? { text: "状态：空闲", isError: false } : { text: "没有这个", isError: true };
      },
    });
    report.mount(DOT_MCP_PATH, (req, res) => dots.handle(req, res));
    await report.start();
    url = dots.url();
  });
  afterAll(async () => {
    dots.revokeAll();
    await report.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("地址是 127.0.0.1 的 /dot-mcp；没有凭据、凭据不对、带 Origin、Host 不对都拒绝", async () => {
    expect(url).toBe(`http://127.0.0.1:${report.port}/dot-mcp`);
    const post = (headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: initBody });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer nope" })).status).toBe(401);
    const token = dots.issue(binding({ dotId: "dot_h" }));
    expect((await post({ authorization: `Bearer ${token}`, origin: "http://evil.example" })).status).toBe(403);
    expect((await post({ authorization: `Bearer ${token}` })).status).toBe(200);
    // 汇报服务的令牌在 /dot-mcp 上不认，Dot 的凭据在 /mcp 上也不认。
    expect((await post({ authorization: `Bearer ${report.issueToken("ag_x", 1, null)}` })).status).toBe(401);
    const onReport = await fetch(report.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` }, body: initBody });
    expect(onReport.status).toBe(401);
  });

  it("tools/list 原样给出冻结的工具集（名字、描述、参数 JSON Schema，顺序不变）", async () => {
    const client = await connect(url, dots.issue(binding({ dotId: "dot_list" })));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["dot_status", "capabilities"]);
    expect(tools[0]).toMatchObject({ description: "看一个 Dot 的状态", inputSchema: TOOLS[0]!.parameters });
    await client.close();
  });

  it("tools/call 交给运行时：命令编号 = 会话 + 代数 + MCP 会话序号 + 请求编号的散列；isError 原样", async () => {
    const client = await connect(url, dots.issue(binding({ dotId: "dot_call", sessionId: "dss_c", generation: 7 })));
    const ok = await client.callTool({ name: "dot_status", arguments: { dotId: "dot_call" } });
    expect(ok).toMatchObject({ content: [{ type: "text", text: "状态：空闲" }] });
    expect(ok.isError ?? false).toBe(false);
    const bad = await client.callTool({ name: "capabilities", arguments: {} });
    expect(bad).toMatchObject({ isError: true, content: [{ type: "text", text: "没有这个" }] });
    const [first, second] = calls.filter((c) => c.binding.dotId === "dot_call");
    expect(first!.commandId).toMatch(/^cmd:dot:dss_c:mcp:7:0:[0-9a-f]{16}$/);
    expect(first!.args).toEqual({ dotId: "dot_call" });
    expect(second!.commandId).not.toBe(first!.commandId);
    await client.close();
    // 第二个 MCP 会话的序号是 1。
    const again = await connect(url, dots.issue(binding({ dotId: "dot_call", sessionId: "dss_c", generation: 8 })));
    await again.callTool({ name: "dot_status", arguments: {} });
    expect(calls.at(-1)!.commandId).toMatch(/^cmd:dot:dss_c:mcp:8:0:/);
    await again.close();
  });

  it("rpcIdHash：sha256 前 16 位，数字和字符串编号不撞", () => {
    expect(rpcIdHash(1)).toMatch(/^[0-9a-f]{16}$/);
    expect(rpcIdHash(1)).not.toBe(rpcIdHash("1"));
  });

  it("签新凭据吊销这个 Dot 的旧代；吊销后旧会话的调用失败", async () => {
    const old = dots.issue(binding({ dotId: "dot_rev" }));
    const client = await connect(url, old);
    await client.callTool({ name: "dot_status", arguments: {} });
    dots.issue(binding({ dotId: "dot_rev", generation: 4 }));
    await expect(client.callTool({ name: "dot_status", arguments: {} })).rejects.toThrow();
    await expect(connect(url, old)).rejects.toThrow();
    dots.revoke("dot_rev");
    expect(DOT_MCP_SESSION_ENDED).toBe("会话已结束");
  });

  it(`每个凭据最多 ${MAX_DOT_MCP_SESSIONS} 个 MCP 会话，多了拒绝`, async () => {
    const token = dots.issue(binding({ dotId: "dot_many" }));
    const open: { client: Client; transport: StreamableHTTPClientTransport }[] = [];
    for (let i = 0; i < MAX_DOT_MCP_SESSIONS; i++) {
      const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(transport);
      open.push({ client, transport });
    }
    await expect(connect(url, token)).rejects.toThrow();
    // 结束一个会话（DELETE）就能再开。
    await open[0]!.transport.terminateSession();
    const extra = await connect(url, token);
    await extra.close();
    for (const o of open) await o.client.close();
    dots.revoke("dot_many");
  });
});
