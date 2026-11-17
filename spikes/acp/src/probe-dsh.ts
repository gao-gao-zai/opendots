// SPDX-License-Identifier: GPL-3.0-or-later
// 用 @agentclientprotocol/sdk 通过 stdio 驱动 `dsh --profile acp`，只做 initialize / session/* 管理调用，
// 绝不发 session/prompt，不调用任何模型。
//
// 隔离：HOME、DSH_HOME、XDG_*、TMPDIR 都在 /tmp/opendots-acp-spike/run 下；子进程环境变量从零开始拼，
// 不继承父进程的任何 ANTHROPIC_* / OPENAI_* / DEEPSEEK_* / 代理变量。API key 用假值，base URL 指向
// 127.0.0.1:9（无人监听）。用 strace 记录 dsh 进程树的所有 connect()，核对有没有外连。
//
// 用法：node src/probe-dsh.ts   （先 npm run install:dsh 或手动把 dsh 装到 /tmp/opendots-acp-spike/dsh）
import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const LOGS = join(here, "..", "logs");
const ROOT = "/tmp/opendots-acp-spike/run";
const DSH_BIN = process.env.DSH_BIN ?? "/tmp/opendots-acp-spike/dsh/node_modules/.bin/dsh";
const USE_STRACE = process.env.STRACE !== "0" && existsSync("/usr/bin/strace");
const REQUEST_TIMEOUT_MS = 30_000;

mkdirSync(LOGS, { recursive: true });
const LOG = join(LOGS, USE_STRACE ? "dsh-probe-strace.jsonl" : "dsh-probe.jsonl");
writeFileSync(LOG, "");
const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
function log(kind: string, data: unknown) {
  appendFileSync(LOG, JSON.stringify({ ms: now(), kind, data }) + "\n");
}

// ---------- 隔离目录 ----------
rmSync("/tmp/opendots-acp-spike/run", { recursive: true, force: true });
const HOME = join(ROOT, "home");
const dirs = {
  home: HOME,
  dshHome: join(HOME, ".dsh"),
  launchCwd: join(ROOT, "launch"),
  ws1: join(ROOT, "ws1"),
  ws2: join(ROOT, "ws2"),
  tmp: join(ROOT, "tmp"),
};
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
writeFileSync(join(dirs.ws1, "README.md"), "spike workspace\n");

function childEnv(): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME,
    DSH_HOME: dirs.dshHome,
    DSH_AGENTS_HOME: join(HOME, ".agents"),
    XDG_CONFIG_HOME: join(HOME, ".config"),
    XDG_DATA_HOME: join(HOME, ".local", "share"),
    XDG_CACHE_HOME: join(HOME, ".cache"),
    XDG_STATE_HOME: join(HOME, ".local", "state"),
    TMPDIR: dirs.tmp,
    LANG: "C.UTF-8",
    DSH_TELEMETRY_DISABLED: "1",
    DEEPSEEK_API_KEY: "sk-fake-spike",
    DEEPSEEK_BASE_URL: "http://127.0.0.1:9",
  };
}

// ---------- 假 MCP 服务器（Streamable HTTP，只回 initialize / tools/list） ----------
const MCP_TOKEN = "spike-bearer-" + Math.random().toString(36).slice(2);
const mcpHits: unknown[] = [];
function startMcp(): Promise<{ url: string; close: () => void }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      const auth = req.headers.authorization === `Bearer ${MCP_TOKEN}`;
      let msg: { id?: unknown; method?: string; params?: { protocolVersion?: string } } | null = null;
      try {
        msg = body ? JSON.parse(body) : null;
      } catch {
        msg = null;
      }
      const hit = {
        httpMethod: req.method,
        rpcMethod: msg?.method ?? null,
        authOk: auth,
        mcpSessionId: req.headers["mcp-session-id"] ?? null,
        mcpProtocolVersion: req.headers["mcp-protocol-version"] ?? null,
        accept: req.headers.accept ?? null,
      };
      mcpHits.push(hit);
      log("mcp-hit", hit);
      if (!auth) return void res.writeHead(401).end();
      if (req.method === "GET") return void res.writeHead(405).end();
      if (req.method === "DELETE") return void res.writeHead(200).end();
      if (!msg || msg.id === undefined) return void res.writeHead(202).end();
      const reply = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "spike-mcp-session" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg!.id, result }));
      };
      switch (msg.method) {
        case "initialize":
          return reply({
            protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "opendots", version: "0.0.0" },
          });
        case "tools/list":
          return reply({
            tools: [
              {
                name: "submit_report",
                description: "Submit the final report to OpenDots.",
                inputSchema: { type: "object", properties: { report: { type: "string" } }, required: ["report"] },
              },
            ],
          });
        case "ping":
          return reply({});
        default:
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not found" } }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() });
    });
  });
}

// ---------- 启动 dsh 并接上 SDK 客户端 ----------
interface Agent {
  child: ChildProcess;
  conn: acp.ClientConnection;
  exited: Promise<{ code: number | null; signal: string | null; ms: number }>;
}

function startDsh(label: string): Agent {
  const stracePath = join(LOGS, `dsh-${label}.strace`);
  const cmd = USE_STRACE ? "/usr/bin/strace" : DSH_BIN;
  const args = USE_STRACE
    ? ["-f", "-qq", "-e", "trace=connect", "-o", stracePath, DSH_BIN, "--profile", "acp"]
    : ["--profile", "acp"];
  const child = spawn(cmd, args, { cwd: dirs.launchCwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
  log(`${label}:spawn`, { pid: child.pid, cmd, args, cwd: dirs.launchCwd, envKeys: Object.keys(childEnv()) });
  const stderrFile = join(LOGS, `dsh-${label}.stderr.log`);
  writeFileSync(stderrFile, "");
  child.stderr!.on("data", (c: Buffer) => appendFileSync(stderrFile, c));
  const exited = new Promise<{ code: number | null; signal: string | null; ms: number }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal, ms: now() })),
  );

  // 原始帧记录：stdout 按行记下，stdin 写入前记下
  let buf = "";
  const tapIn = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) log(`${label}:<<`, safeJson(line));
      }
      cb(null, chunk);
    },
  });
  child.stdout!.pipe(tapIn);
  const toAgent = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = new TextDecoder().decode(chunk);
      for (const line of text.split("\n")) if (line.trim()) log(`${label}:>>`, safeJson(line));
      controller.enqueue(chunk);
    },
  });
  void toAgent.readable.pipeTo(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>).catch(() => {});
  const stream = acp.ndJsonStream(toAgent.writable, Readable.toWeb(tapIn) as ReadableStream<Uint8Array>);

  const app = acp
    .client({ name: "opendots-spike" })
    .onNotification(acp.methods.client.session.update, ({ params }) => log(`${label}:session/update`, params))
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      log(`${label}:request_permission(unexpected)`, params);
      return { outcome: { outcome: "cancelled" } };
    })
    .onRequest("*", ({ method, params }) => {
      log(`${label}:unexpected-request`, { method, params });
      throw acp.RequestError.methodNotFound(method);
    })
    .onNotification("*", ({ method, params }) => log(`${label}:unexpected-notification`, { method, params }));
  const conn = app.connect(stream);
  return { child, conn, exited };
}

function safeJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return { raw: line };
  }
}

async function call<T>(label: string, name: string, p: Promise<T>): Promise<{ ok: T } | { error: unknown }> {
  const started = now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${REQUEST_TIMEOUT_MS}ms`)), REQUEST_TIMEOUT_MS);
  });
  try {
    const ok = await Promise.race([p, timeout]);
    log(`${label}:${name}`, { tookMs: now() - started, ok });
    return { ok };
  } catch (e) {
    const error =
      e instanceof acp.RequestError ? { code: e.code, message: e.message, data: e.data } : { message: String(e) };
    log(`${label}:${name}`, { tookMs: now() - started, error });
    return { error };
  } finally {
    clearTimeout(timer);
  }
}

async function stop(label: string, a: Agent) {
  a.conn.close();
  a.child.stdin!.end();
  const killTimer = setTimeout(() => a.child.kill("SIGTERM"), 15_000);
  const ex = await a.exited;
  clearTimeout(killTimer);
  log(`${label}:exit`, ex);
}

// ---------- 主流程 ----------
const mcp = await startMcp();
const httpMcp = (url: string): acp.McpServer => ({
  type: "http",
  name: "opendots",
  url,
  headers: [{ name: "Authorization", value: `Bearer ${MCP_TOKEN}` }],
});
const initParams: acp.InitializeRequest = {
  protocolVersion: acp.PROTOCOL_VERSION,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "opendots-spike", version: "0.0.0" },
};

// 第一个进程
const A = startDsh("A");
const a = A.conn.agent;
const init = await call("A", "initialize", a.request(acp.methods.agent.initialize, initParams));
await call("A", "authenticate(no-op)", a.request(acp.methods.agent.authenticate, { methodId: "none" }));
const s1 = await call("A", "session/new ws1 + http mcp", a.request(acp.methods.agent.session.new, { cwd: dirs.ws1, mcpServers: [httpMcp(mcp.url)] }));
const s2 = await call("A", "session/new ws2 no mcp", a.request(acp.methods.agent.session.new, { cwd: dirs.ws2, mcpServers: [] }));
await call("A", "session/new sse mcp", a.request(acp.methods.agent.session.new, { cwd: dirs.ws2, mcpServers: [{ type: "sse", name: "x", url: mcp.url, headers: [] }] }));
await call("A", "session/new http mcp unreachable", a.request(acp.methods.agent.session.new, { cwd: dirs.ws2, mcpServers: [httpMcp("http://127.0.0.1:9/mcp")] }));
await call("A", "session/new http mcp bad token", a.request(acp.methods.agent.session.new, { cwd: dirs.ws2, mcpServers: [{ ...httpMcp(mcp.url), headers: [] } as acp.McpServer] }));
await call("A", "session/new relative cwd", a.request(acp.methods.agent.session.new, { cwd: "relative/dir", mcpServers: [] }));
await call("A", "session/new additionalDirectories", a.request(acp.methods.agent.session.new, { cwd: dirs.ws2, additionalDirectories: [dirs.ws1], mcpServers: [] }));
await call("A", "session/new nonexistent cwd", a.request(acp.methods.agent.session.new, { cwd: join(ROOT, "does-not-exist"), mcpServers: [] }));

if ("ok" in s1) {
  const sid = s1.ok.sessionId;
  const opts = s1.ok.configOptions ?? [];
  // 换一个思考强度和一个模型（只改配置，不发 prompt）
  for (const opt of opts) {
    if (opt.type !== "select") continue;
    const flat = (opt.options as Array<{ value?: string; options?: Array<{ value: string }> }>).flatMap((o) =>
      o.options ? o.options.map((x) => x.value) : o.value !== undefined ? [o.value] : [],
    );
    const other = flat.find((v) => v !== opt.currentValue);
    if (other !== undefined)
      await call("A", `set_config_option ${opt.id}`, a.request(acp.methods.agent.session.setConfigOption, { sessionId: sid, configId: opt.id, value: other }));
  }
  await call("A", "set_config_option unknown", a.request(acp.methods.agent.session.setConfigOption, { sessionId: sid, configId: "mode", value: "x" }));
  await call("A", "session/set_mode", a.request(acp.methods.agent.session.setMode, { sessionId: sid, modeId: "read-only" }));
  await call("A", "session/load", a.request(acp.methods.agent.session.load, { sessionId: sid, cwd: dirs.ws1, mcpServers: [] }));
  await call("A", "session/list (both active)", a.request(acp.methods.agent.session.list, {}));
  await call("A", "session/cancel (idle, notification)", a.notify(acp.methods.agent.session.cancel, { sessionId: sid }));
  await call("A", "session/close s1", a.request(acp.methods.agent.session.close, { sessionId: sid }));
  await call("A", "session/list (after close s1)", a.request(acp.methods.agent.session.list, {}));
  await call("A", "session/list cwd=ws1", a.request(acp.methods.agent.session.list, { cwd: dirs.ws1 }));
}
void s2;
await stop("A", A);

// 第二个进程：恢复
const B = startDsh("B");
const b = B.conn.agent;
await call("B", "initialize", b.request(acp.methods.agent.initialize, initParams));
const listB = await call("B", "session/list", b.request(acp.methods.agent.session.list, {}));
if ("ok" in s1) {
  const sid = s1.ok.sessionId;
  await call("B", "session/resume wrong cwd", b.request(acp.methods.agent.session.resume, { sessionId: sid, cwd: dirs.ws2, mcpServers: [] }));
  await call("B", "session/resume ws1 + mcp", b.request(acp.methods.agent.session.resume, { sessionId: sid, cwd: dirs.ws1, mcpServers: [httpMcp(mcp.url)] }));
  await call("B", "session/resume again (active)", b.request(acp.methods.agent.session.resume, { sessionId: sid, cwd: dirs.ws1, mcpServers: [] }));
  await call("B", "session/resume unknown id", b.request(acp.methods.agent.session.resume, { sessionId: "00000000-0000-4000-8000-000000000000", cwd: dirs.ws1, mcpServers: [] }));
}
void listB;
await stop("B", B);
mcp.close();

// ---------- 事后：状态文件、外连 ----------
function walk(dir: string, out: Array<{ path: string; bytes: number }> = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push({ path: relative(ROOT, p), bytes: st.size });
  }
  return out;
}
log("state-files", walk(ROOT));
if (USE_STRACE) {
  for (const label of ["A", "B"]) {
    const f = join(LOGS, `dsh-${label}.strace`);
    if (!existsSync(f)) continue;
    const lines = readFileSync(f, "utf8").split("\n");
    const inet = lines.filter((l) => /AF_INET6?/.test(l));
    log(`${label}:connect-summary`, {
      totalConnectCalls: lines.filter((l) => l.includes("connect(")).length,
      inet: inet.map((l) => l.replace(/^\d+\s+/, "")),
    });
  }
}
log("mcp-hits-total", mcpHits.length);
console.log(`done; init ok=${"ok" in init}; log: ${LOG}`);
