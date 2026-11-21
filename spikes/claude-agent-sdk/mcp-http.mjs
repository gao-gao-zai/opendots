// SPDX-License-Identifier: MIT
// Minimal MCP server over Streamable HTTP on 127.0.0.1 that requires a bearer token and exposes
// one tool, submit_report. Stateless: a new server + transport per request.
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export async function startMcpHttp({ token = "spike-token" } = {}) {
  const log = [];
  const reports = [];
  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? null;
    log.push({ t: Date.now(), method: req.method, url: req.url, authOk: auth === `Bearer ${token}`, hasAuth: !!auth });
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "unauthorized" }));
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    if (body?.method) log.at(-1).rpc = body.method + (body.params?.name ? `:${body.params.name}` : "");
    const mcp = new McpServer({ name: "opendots-spike", version: "0.0.0" });
    mcp.registerTool(
      "submit_report",
      { description: "Submit the final report of this task to OpenDots.", inputSchema: { text: z.string() } },
      async ({ text }) => {
        reports.push(text);
        return { content: [{ type: "text", text: `report stored (${text.length} chars)` }] };
      },
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, token, log, reports, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
