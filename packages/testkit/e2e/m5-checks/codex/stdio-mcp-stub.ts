// SPDX-License-Identifier: GPL-3.0-or-later
// 0 核对 V6、V15 用的 stdio MCP 替身：一行一个 JSON-RPC 消息，只有一个工具 `<名字>_echo`。
// 用法：node stdio-mcp-stub.ts <名字> <输出目录>
// 一启动就把自己拿到的全部环境变量写进 <输出目录>/<名字>-<pid>.env.json（V15 看有没有 TMPDIR），每次被拉起都留一个文件（V6 数启动次数）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const name = process.argv[2] ?? "stub";
const outDir = process.argv[3] ?? "";
if (outDir.startsWith("/tmp/m5chk-")) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${name}-${process.pid}.env.json`), JSON.stringify({ name, pid: process.pid, cwd: process.cwd(), argv: process.argv.slice(2), env: process.env }, null, 1));
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg: { id?: number | string; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return;
  }
  if (msg.id === undefined || !msg.method) return;
  switch (msg.method) {
    case "initialize":
      send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: `m5chk-${name}`, version: "0.0.0" } } });
      return;
    case "tools/list":
      send({ id: msg.id, result: { tools: [{ name: `${name}_echo`, description: `Echo from the ${name} stub.`, inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] } });
      return;
    case "tools/call": {
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      send({ id: msg.id, result: { content: [{ type: "text", text: `${name}:${String(args.msg ?? "")}` }] } });
      return;
    }
    case "ping":
      send({ id: msg.id, result: {} });
      return;
    default:
      send({ id: msg.id, error: { code: -32601, message: `stub: no ${msg.method}` } });
  }
});
rl.on("close", () => process.exit(0));
