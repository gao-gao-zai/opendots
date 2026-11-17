// SPDX-License-Identifier: GPL-3.0-or-later
// 兼容性检查：dsh 的 MCP 客户端（@modelcontextprotocol/client 2.x，先发 server/discover）
// 能不能连上 OpenDots 现在的汇报服务（packages/server/src/mcp/report-server.ts，MCP SDK 1.x）。
// 中间放一个只记日志的 127.0.0.1 转发器，看每个请求的方法和状态码。不发 session/prompt，不调用模型。
import * as acp from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { McpReportServer } from "../../../packages/server/src/mcp/report-server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const LOG = join(here, "..", "logs", "dsh-mcp-compat.jsonl");
writeFileSync(LOG, "");
const t0 = performance.now();
const log = (kind: string, data: unknown) =>
  appendFileSync(LOG, JSON.stringify({ ms: Math.round(performance.now() - t0), kind, data }) + "\n");

const ROOT = "/tmp/opendots-acp-spike/run-mcp";
rmSync("/tmp/opendots-acp-spike/run-mcp", { recursive: true, force: true });
const HOME = join(ROOT, "home");
for (const d of [HOME, join(ROOT, "launch"), join(ROOT, "ws"), join(ROOT, "tmp")]) mkdirSync(d, { recursive: true });

// 真的 OpenDots 汇报服务；sink/clock/paths 只在 submit_report 时用到，这里不会走到。
const report = new McpReportServer({ sink: {} as never, clock: {} as never, paths: {} as never });
const { port: reportPort } = await report.start();
const token = report.issueToken("agt_spike", 1);

// 记日志的转发器
const proxy = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    let rpc: string | null = null;
    try {
      rpc = JSON.parse(body.toString("utf8")).method ?? "(response)";
    } catch {
      rpc = null;
    }
    const up = httpRequest(
      { host: "127.0.0.1", port: reportPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${reportPort}` } },
      (upRes) => {
        const out: Buffer[] = [];
        upRes.on("data", (c: Buffer) => out.push(c));
        upRes.on("end", () => {
          const text = Buffer.concat(out).toString("utf8");
          log("mcp", { http: req.method, rpc, status: upRes.statusCode, protocolHeader: req.headers["mcp-protocol-version"] ?? null, body: text.slice(0, 300) });
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          res.end(Buffer.concat(out));
        });
      },
    );
    up.on("error", (e) => (log("proxy-error", String(e)), res.writeHead(502).end()));
    up.end(body);
  });
});
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/mcp`;

const child = spawn("/tmp/opendots-acp-spike/dsh/node_modules/.bin/dsh", ["--profile", "acp"], {
  cwd: join(ROOT, "launch"),
  env: {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME,
    DSH_HOME: join(HOME, ".dsh"),
    TMPDIR: join(ROOT, "tmp"),
    DSH_TELEMETRY_DISABLED: "1",
    DEEPSEEK_API_KEY: "sk-fake-spike",
    DEEPSEEK_BASE_URL: "http://127.0.0.1:9",
  },
  stdio: ["pipe", "pipe", "inherit"],
});
const conn = acp
  .client({ name: "opendots-spike" })
  .onNotification(acp.methods.client.session.update, ({ params }) => log("session/update", params))
  .connect(acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>));
const a = conn.agent;
const withTimeout = <T>(p: Promise<T>) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 30_000))]);

await withTimeout(a.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }));
for (const [label, tok] of [["good token", token], ["revoked-style bad token", "0".repeat(64)]] as const) {
  try {
    const r = await withTimeout(
      a.request(acp.methods.agent.session.new, {
        cwd: join(ROOT, "ws"),
        mcpServers: [{ type: "http", name: "opendots", url: proxyUrl, headers: [{ name: "Authorization", value: `Bearer ${tok}` }] }],
      }),
    );
    log(`session/new ${label}`, { ok: true, sessionId: r.sessionId });
  } catch (e) {
    log(`session/new ${label}`, e instanceof acp.RequestError ? { code: e.code, message: e.message, data: e.data } : String(e));
  }
}
conn.close();
child.stdin!.end();
const killTimer = setTimeout(() => child.kill("SIGTERM"), 15_000);
await new Promise((r) => child.on("exit", r));
clearTimeout(killTimer);
proxy.close();
await report.stop();
console.log(`done; log: ${LOG}`);
