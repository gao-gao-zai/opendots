// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 条目的 dotToolCheck（m5-spec 3.3，0 核对 V1、V2、V52）：在本机模拟一轮 Dot 线程，看 Codex 实际给模型的工具里是不是
// 只剩 Dot 的工具和 3 个 MCP 资源工具。不调真模型，不改你的 CODEX_HOME：
// 1. 起一个最小的假 Responses 服务（只听 127.0.0.1，记下请求，回固定文字；能回一次带命名空间的 function_call）和一个最小的
//    MCP 端点（Streamable HTTP，带 Bearer，提供 chief、specialist 两套工具的并集，按名字去重）；
// 2. 建临时 CODEX_HOME（0700），只复制你的 config.toml 一个文件（不复制 auth.json、sessions/ 等），用完整个删掉；
// 3. 先**不带**提供方覆盖起一次 app-server（只带 --disable plugins，和 Dot 一样），config/read 算配置指纹、读你的 MCP 服务名
//    （为什么分两次起见 adapter-codex 的 dot-config.ts 开头）；
// 4. 再起一次，用 -c 把模型提供方指到假服务、加断网的键（不检查更新、不上报、OTEL 不导出）。开线程前先用 config/read 和
//    thread/start 的响应确认提供方确实是假服务，不是就不开这一轮（免得请求发到真的模型）；
// 5. 用 Dot 的线程参数（含模型目录）开一轮：工具从请求体顶层 tools 和 input[0].additional_tools 两处读，命名空间
//    mcp__opendots_dot 下必须正好是那份工具名单，另外只许有 list_mcp_resources、list_mcp_resource_templates、read_mcp_resource；
//    再让假服务回一次 function_call 调只读的 capabilities，确认关掉以后 MCP 工具调得通。
// 进程经进程管理器起（owner_kind=runtime、owner_id=rt:codex，和 probe-spawn 一样），超时整个结束。
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  CLIENT_INFO,
  DOT_SANDBOX_EXPECTATION,
  JsonRpcConnection,
  RpcClosedError,
  buildDotThreadStartParams,
  checkSandbox,
  dotAppServerArgs,
  readDotConfigFacts,
  type DotConfigFacts,
  type InboundNotification,
  type InboundRequest,
} from "@opendots/adapter-codex";
import { CODEX_RUNTIME_ID, DOT_MCP_SERVER_NAME, dotToolJsonSchemas, type DotToolCheck, type DotToolCheckFailure, type ManagedChild, type ProcessManager } from "@opendots/contracts";

/** 只要挂了 MCP 服务就有、关不掉的 3 个资源工具（第 3.3 节，放行）。 */
export const DOT_CHECK_RESOURCE_TOOLS: readonly string[] = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

/** Dot 的工具在请求里的命名空间。 */
export const DOT_TOOL_NAMESPACE = `mcp__${DOT_MCP_SERVER_NAME}`;

/** 核对用的模型提供方名。 */
export const DOT_CHECK_PROVIDER = "opendots_dot_check";

/** 让假服务调的只读工具。 */
export const DOT_CHECK_CALL_TOOL = "capabilities";

/** chief、specialist 两套工具的并集，按名字去重（先 chief 后 specialist）。 */
export function dotCheckTools(): { name: string; description: string; parameters: unknown }[] {
  const seen = new Set<string>();
  const out: { name: string; description: string; parameters: unknown }[] = [];
  for (const t of [...dotToolJsonSchemas("chief"), ...dotToolJsonSchemas("specialist")]) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    out.push({ name: t.name, description: t.description, parameters: t.parameters });
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 请求体里的工具，扁平成 "<命名空间>/<名字>" 或 "<名字>"；不是 function 类型的记进 nonFunction。 */
export function requestTools(body: unknown): { names: string[]; nonFunction: string[] } {
  const raw: unknown[] = [];
  if (isRecord(body)) {
    if (Array.isArray(body.tools)) raw.push(...body.tools);
    if (Array.isArray(body.input)) for (const it of body.input) if (isRecord(it) && it.type === "additional_tools" && Array.isArray(it.tools)) raw.push(...it.tools);
  }
  const names: string[] = [];
  const nonFunction: string[] = [];
  const nameOf = (o: Record<string, unknown>) => String(o.name ?? (isRecord(o.function) ? o.function.name : undefined) ?? o.type ?? "?");
  for (const t of raw) {
    if (!isRecord(t)) continue;
    if (t.type === "namespace" && Array.isArray(t.tools)) {
      const ns = String(t.name ?? "?");
      for (const k of t.tools) {
        if (!isRecord(k)) continue;
        const n = `${ns}/${nameOf(k)}`;
        names.push(n);
        if (k.type !== "function") nonFunction.push(n);
      }
    } else {
      const n = nameOf(t);
      names.push(n);
      if (t.type !== "function") nonFunction.push(n);
    }
  }
  return { names, nonFunction };
}

export interface ToolEvaluation {
  ok: boolean;
  visibleTools: string[];
  extra: string[];
  missing: string[];
}

/** 判工具：命名空间 mcp__opendots_dot 下正好是 expected，另外只许有 3 个资源工具（顶层或 functions 命名空间下）。 */
export function evaluateRequestTools(bodies: readonly unknown[], expected: readonly string[]): ToolEvaluation {
  const visible = new Set<string>();
  const nonFunction = new Set<string>();
  for (const b of bodies) {
    const r = requestTools(b);
    for (const n of r.names) visible.add(n);
    for (const n of r.nonFunction) nonFunction.add(n);
  }
  const want = new Set(expected.map((n) => `${DOT_TOOL_NAMESPACE}/${n}`));
  const resources = new Set(DOT_CHECK_RESOURCE_TOOLS.flatMap((n) => [n, `functions/${n}`]));
  const visibleTools = [...visible].sort();
  const extra = visibleTools.filter((n) => (!want.has(n) && !resources.has(n)) || nonFunction.has(n));
  const missing = [...want].filter((n) => !visible.has(n)).sort();
  return { ok: bodies.length > 0 && extra.length === 0 && missing.length === 0, visibleTools, extra, missing };
}

/** TOML 的键：只有字母数字下划线横线的原样写，别的加引号。 */
function tomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

/** 指到假服务的 -c 覆盖和断网的键（V52）。你的配置选了 profile 时，profile 里的 model_provider 也覆盖。 */
export function checkProviderOverrides(baseUrl: string, profile: string | null): string[] {
  const P = DOT_CHECK_PROVIDER;
  const kv = [
    `model_provider="${P}"`,
    `model_providers.${P}.name="OpenDots dotToolCheck"`,
    `model_providers.${P}.base_url=${JSON.stringify(baseUrl)}`,
    `model_providers.${P}.wire_api="responses"`,
    `model_providers.${P}.env_key="OPENDOTS_DOT_CHECK_KEY"`,
    `model_providers.${P}.request_max_retries=0`,
    `model_providers.${P}.stream_max_retries=0`,
    `model_providers.${P}.supports_websockets=false`,
    "check_for_update_on_startup=false",
    "analytics.enabled=false",
    "feedback.enabled=false",
    'otel.exporter="none"',
    'otel.trace_exporter="none"',
    'otel.metrics_exporter="none"',
  ];
  if (profile) kv.push(`profiles.${tomlKey(profile)}.model_provider="${P}"`);
  return kv.flatMap((x) => ["-c", x]);
}

/** 环境里有代理时，把 127.0.0.1、localhost 加进 NO_PROXY（假服务和 MCP 端点都在本机，不能经代理）。 */
export function withLocalNoProxy(env: Record<string, string>): Record<string, string> {
  const proxied = Object.keys(env).some((k) => /^(https?|all)_proxy$/i.test(k) && env[k] !== "");
  if (!proxied) return env;
  const out = { ...env };
  for (const k of ["NO_PROXY", "no_proxy"]) {
    const cur = (out[k] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    for (const h of ["127.0.0.1", "localhost"]) if (!cur.includes(h)) cur.push(h);
    out[k] = cur.join(",");
  }
  return out;
}

// ---------- 假 Responses 服务（最小的 responses-lite） ----------

interface CheckResponses {
  baseUrl: string;
  /** /responses 的请求体。 */
  bodies: unknown[];
  /** 回过 function_call、并且之后收到了它的 function_call_output。 */
  callAnswered(): boolean;
  stop(): Promise<void>;
}

function decodeBody(buf: Buffer, enc: string | undefined): Buffer {
  switch ((enc ?? "").toLowerCase()) {
    case "zstd":
      return zlib.zstdDecompressSync(buf);
    case "gzip":
      return zlib.gunzipSync(buf);
    case "br":
      return zlib.brotliDecompressSync(buf);
    case "deflate":
      return zlib.inflateSync(buf);
    default:
      return buf;
  }
}

function hasCallOutput(body: unknown, callId: string): boolean {
  if (!isRecord(body) || !Array.isArray(body.input)) return false;
  return body.input.some((it) => isRecord(it) && it.type === "function_call_output" && it.call_id === callId);
}

async function startCheckResponses(expected: readonly string[]): Promise<CheckResponses> {
  const bodies: unknown[] = [];
  const callId = `call_odcheck_${randomUUID()}`;
  let called = false;
  let answered = false;
  const open = new Set<ServerResponse>();
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const path = (req.url ?? "/").split("?")[0]!;
      if (!(req.method === "POST" && path.endsWith("/responses"))) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `no route ${req.method} ${path}` } }));
        return;
      }
      let body: unknown = null;
      try {
        body = JSON.parse(decodeBody(Buffer.concat(chunks), req.headers["content-encoding"] as string | undefined).toString("utf8")) as unknown;
      } catch {
        body = null;
      }
      bodies.push(body);
      let item: Record<string, unknown>;
      if (called && hasCallOutput(body, callId)) {
        answered = true;
        item = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "OpenDots dotToolCheck done", annotations: [] }] };
      } else if (!called && evaluateRequestTools([body], expected).ok) {
        called = true;
        item = { type: "function_call", status: "completed", namespace: DOT_TOOL_NAMESPACE, name: DOT_CHECK_CALL_TOOL, arguments: "{}", call_id: callId };
      } else {
        item = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "OpenDots dotToolCheck done", annotations: [] }] };
      }
      const id = `resp_${bodies.length}`;
      const full: Record<string, unknown> = { ...item, id: `${id}_0` };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      open.add(res);
      res.on("close", () => open.delete(res));
      const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send("response.created", { response: { id, object: "response", status: "in_progress", output: [] } });
      send("response.output_item.added", { output_index: 0, item: full.type === "message" ? { ...full, content: [] } : full });
      send("response.output_item.done", { output_index: 0, item: full });
      send("response.completed", {
        response: {
          id,
          object: "response",
          status: "completed",
          output: [full],
          usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 },
        },
      });
      res.end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  const port = (http.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    bodies,
    callAnswered: () => answered,
    stop: () => stopHttp(http, open),
  };
}

function stopHttp(http: HttpServer, open: Set<ServerResponse>): Promise<void> {
  for (const r of open) r.destroy();
  return new Promise<void>((resolve) => {
    http.close(() => resolve());
    http.closeAllConnections();
  });
}

// ---------- 最小的 MCP 端点 ----------

interface CheckMcp {
  url: string;
  token: string;
  calls: string[];
  stop(): Promise<void>;
}

async function startCheckMcp(tools: ReturnType<typeof dotCheckTools>): Promise<CheckMcp> {
  const token = randomBytes(24).toString("base64url");
  const calls: string[] = [];
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: Server }>();
  const newServer = () => {
    const server = new Server({ name: "opendots-dot-check", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as { type: "object" } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      calls.push(req.params.name);
      return { content: [{ type: "text" as const, text: "ok" }] };
    });
    return server;
  };
  const open = new Set<ServerResponse>();
  const http = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" }, id: null }));
        return;
      }
      open.add(res);
      res.on("close", () => open.delete(res));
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
      const sid = req.headers["mcp-session-id"];
      if (typeof sid === "string") {
        const s = sessions.get(sid);
        if (!s) {
          res.writeHead(404).end();
          return;
        }
        await s.transport.handleRequest(req, res, body);
        return;
      }
      const server = newServer();
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, server });
        },
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  const port = (http.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    calls,
    async stop() {
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();
      await stopHttp(http, open);
    },
  };
}

// ---------- app-server ----------

interface CheckTimers {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

export interface CodexDotCheckOptions {
  processes: ProcessManager;
  codexBinary: string;
  /** 你的 CODEX_HOME（从这里复制 config.toml）。 */
  codexHome: string;
  /** app-server 的环境变量（codexBaseEnv），CODEX_HOME、TMPDIR 由这里换成临时的。 */
  baseEnv: Record<string, string>;
  platform: string;
  windowsSandbox: "mxc" | "elevated" | null;
  /** 建临时目录的父目录（平台自己的临时目录）。 */
  tmpRoot: string;
  version: string | null;
  /** Dot 实际要用的模型；null 让 Codex 用默认。 */
  model: string | null;
  /** 模型目录文件（第 3.3 节）。 */
  modelCatalogJson: string | null;
  toolTimeoutSec: number;
  now: () => string;
  /** 整个核对的上限，默认 120 秒；到了结束所有进程，记不过。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  timers?: CheckTimers;
  logger?: { warn(msg: string, extra?: unknown): void };
}

class CheckAborted extends Error {}

interface RunningServer {
  conn: JsonRpcConnection;
  child: ManagedChild;
  notes: InboundNotification[];
  waitNote(pred: (n: InboundNotification) => boolean): Promise<InboundNotification>;
}

function declineServerRequest(conn: JsonRpcConnection, r: InboundRequest): void {
  switch (r.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return conn.respond(r.id, { decision: "decline" });
    case "item/permissions/requestApproval":
      return conn.respond(r.id, { permissions: {}, scope: "turn" });
    case "execCommandApproval":
    case "applyPatchApproval":
      return conn.respond(r.id, { decision: { denied: { rejection: "OpenDots dotToolCheck" } } });
    case "mcpServer/elicitation/request":
      return conn.respond(r.id, { action: "decline", content: null, _meta: null });
    default:
      return conn.respondError(r.id, -32601, `OpenDots dotToolCheck 不支持 ${r.method}`);
  }
}

/** 跑一次 dotToolCheck。不会抛错：跑不成也返回 ok=false 的结果，message 写原因。 */
export async function runCodexDotToolCheck(o: CodexDotCheckOptions): Promise<DotToolCheck> {
  const timers = o.timers ?? { setTimeout, clearTimeout };
  const tools = dotCheckTools();
  const expected = tools.map((t) => t.name);
  const children: ManagedChild[] = [];
  const toStop: (() => Promise<void>)[] = [];
  let fingerprint = "";
  let facts: DotConfigFacts | null = null;
  let home: string | null = null;
  let stopped: "timeout" | "abort" | null = null;
  const result = (ok: boolean, visibleTools: string[], message: string | null, failure?: DotToolCheckFailure, extraTools?: string[]): DotToolCheck => ({
    version: o.version,
    // 没指定模型时记 Codex 配置里的默认模型（第一次 config/read 读到的），和 Dot 驱动解析出的模型对得上。
    model: o.model ?? facts?.model ?? null,
    configFingerprint: fingerprint,
    ok,
    visibleTools,
    message,
    // 不过时记是哪一种（网页按它写结论和下一步，D-308 的退路只放行 extra_tools）
    ...(failure ? { failure } : {}),
    ...(extraTools?.length ? { extraTools } : {}),
    checkedAt: o.now(),
  });
  const fail = (failure: DotToolCheckFailure, visibleTools: string[], message: string, extraTools?: string[]) => result(false, visibleTools, message, failure, extraTools);
  const killAll = async () => {
    await Promise.all(children.map((c) => o.processes.terminate(c.processId, "check_timeout").catch(() => {})));
  };
  const stopWith = (why: "timeout" | "abort") => {
    if (stopped) return;
    stopped = why;
    void killAll();
    for (const w of waiters.splice(0)) w(new CheckAborted(why));
  };
  const waiters: ((e: Error) => void)[] = [];
  const guard = <T>(p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (stopped) return reject(new CheckAborted(stopped));
      waiters.push(reject);
      p.then(resolve, reject).finally(() => {
        const i = waiters.indexOf(reject);
        if (i >= 0) waiters.splice(i, 1);
      });
    });
  const timeoutMs = o.timeoutMs ?? 120_000;
  const timer = timers.setTimeout(() => stopWith("timeout"), timeoutMs);
  const onAbort = () => stopWith("abort");
  if (o.signal?.aborted) stopWith("abort");
  o.signal?.addEventListener("abort", onAbort);

  const start = async (env: Record<string, string>, cwd: string, args: string[]): Promise<RunningServer> => {
    if (stopped) throw new CheckAborted(stopped);
    // 进程管理器起进程是异步的：中止、超时的时候还没交回来的，交回来以后照样记下、照样结束。
    // 不然 guard 先拒绝了，这个 app-server（标准输入一直开着）没人管，一直跑下去（平台关闭时在"结束所有进程"之后才交回来的也收不到）。
    const spawning = o.processes
      .spawn({ machine: { kind: "local" }, owner: { kind: "runtime", id: CODEX_RUNTIME_ID }, agentId: null, generation: 0, command: o.codexBinary, args, cwd, env })
      .then((c) => {
        children.push(c);
        if (stopped) void o.processes.terminate(c.processId, "check_timeout").catch(() => {});
        return c;
      });
    const child = await guard(spawning);
    const notes: InboundNotification[] = [];
    const noteWaiters: { pred: (n: InboundNotification) => boolean; resolve: (n: InboundNotification) => void }[] = [];
    let conn: JsonRpcConnection;
    conn = new JsonRpcConnection(child, {
      onNotification: (n) => {
        notes.push(n);
        for (const w of Array.from(noteWaiters)) {
          if (w.pred(n)) {
            noteWaiters.splice(noteWaiters.indexOf(w), 1);
            w.resolve(n);
          }
        }
      },
      onRequest: (r) => declineServerRequest(conn, r),
    });
    const waitNote = (pred: (n: InboundNotification) => boolean) =>
      guard(
        new Promise<InboundNotification>((resolve, reject) => {
          const hit = notes.find(pred);
          if (hit) return resolve(hit);
          noteWaiters.push({ pred, resolve });
          void conn.closed.then(() => reject(new RpcClosedError()));
        }),
      );
    await guard(conn.request("initialize", { clientInfo: { ...CLIENT_INFO }, capabilities: { experimentalApi: false, requestAttestation: false } }));
    conn.notify("initialized");
    return { conn, child, notes, waitNote };
  };
  const stop = async (s: RunningServer) => {
    try {
      s.child.closeStdin();
    } catch {
      // 已经关了
    }
    await o.processes.terminate(s.child.processId, "stop").catch(() => {});
  };

  try {
    if (stopped) throw new CheckAborted(stopped);
    const fake = await startCheckResponses(expected);
    toStop.push(() => fake.stop());
    const mcp = await startCheckMcp(tools);
    toStop.push(() => mcp.stop());
    home = await mkdtemp(join(o.tmpRoot, "codex-dot-check-"));
    await chmod(home, 0o700);
    const codexHome = join(home, "codex-home");
    const work = join(home, "work");
    const tmp = join(home, "tmp");
    for (const d of [codexHome, work, tmp]) await mkdir(d, { recursive: true, mode: 0o700 });
    // 只复制 config.toml 一个文件。
    try {
      await copyFile(join(o.codexHome, "config.toml"), join(codexHome, "config.toml"));
      await chmod(join(codexHome, "config.toml"), 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const env = withLocalNoProxy({ ...o.baseEnv, CODEX_HOME: codexHome, TMPDIR: tmp });
    const baseArgs = dotAppServerArgs(o.platform, o.windowsSandbox);

    // 第一次：不带提供方覆盖，算指纹。
    const a = await start(env, work, baseArgs);
    try {
      facts = readDotConfigFacts(await guard(a.conn.request("config/read", {})));
    } finally {
      await stop(a);
    }
    fingerprint = facts.fingerprint;

    // 第二次：提供方指到假服务。
    const b = await start({ ...env, OPENDOTS_DOT_CHECK_KEY: randomBytes(16).toString("hex") }, work, [...baseArgs, ...checkProviderOverrides(fake.baseUrl, facts.profile)]);
    try {
      const cfg = (await guard(b.conn.request("config/read", {}))).config as unknown as Record<string, unknown>;
      const providers = isRecord(cfg.model_providers) ? cfg.model_providers : {};
      const mine = providers[DOT_CHECK_PROVIDER];
      if (cfg.model_provider !== DOT_CHECK_PROVIDER || !isRecord(mine) || mine.base_url !== fake.baseUrl) {
        return fail("provider", [], `核对用的模型提供方没有生效（生效的是 ${String(cfg.model_provider)}），为了不把请求发到真的模型，没有跑核对`);
      }
      const params = buildDotThreadStartParams({
        cwd: work,
        developerInstructions: "OpenDots dotToolCheck",
        model: o.model,
        effort: null,
        mcp: { url: mcp.url, token: mcp.token },
        toolTimeoutSec: o.toolTimeoutSec,
        userMcpServers: facts.mcpServers.filter((n) => n !== DOT_MCP_SERVER_NAME),
        modelCatalogJson: o.modelCatalogJson,
        autoCompactTokenLimit: null,
        tmpDir: tmp,
      });
      const resp = await guard(b.conn.request("thread/start", params));
      if (resp.modelProvider !== undefined && resp.modelProvider !== DOT_CHECK_PROVIDER) {
        return fail("provider", [], `核对线程的模型提供方是 ${resp.modelProvider}，不是假服务，没有跑核对`);
      }
      const sb = checkSandbox(resp, DOT_SANDBOX_EXPECTATION);
      if (!sb.matches) return fail("sandbox", [], `核对线程的${sb.message}`);
      const threadId = resp.thread.id;
      const turn = await guard(b.conn.request("turn/start", { threadId, input: [{ type: "text", text: "OpenDots dotToolCheck", text_elements: [] }] }));
      const done = await b.waitNote((n) => n.method === "turn/completed" && isRecord(n.params) && isRecord(n.params.turn) && n.params.turn.id === turn.turn.id);
      const status = isRecord(done.params) && isRecord(done.params.turn) ? String(done.params.turn.status) : "?";
      const ev = evaluateRequestTools(fake.bodies, expected);
      if (fake.bodies.length === 0) return fail("not_run", [], "核对的这一轮 Codex 没有发出模型请求");
      if (!ev.ok) {
        const parts = [ev.extra.length ? `多出来的工具：${ev.extra.join("、")}` : "", ev.missing.length ? `缺少 Dot 的工具：${ev.missing.join("、")}` : ""].filter(Boolean);
        return ev.extra.length ? fail("extra_tools", ev.visibleTools, parts.join("；"), ev.extra) : fail("dot_tools", ev.visibleTools, parts.join("；"));
      }
      if (!mcp.calls.includes(DOT_CHECK_CALL_TOOL) || !fake.callAnswered()) {
        return fail("dot_tools", ev.visibleTools, `关掉自带工具以后，Dot 的 MCP 工具 ${DOT_CHECK_CALL_TOOL} 调不通`);
      }
      if (status !== "completed") return fail("not_run", ev.visibleTools, `核对的这一轮没有正常结束（${status}）`);
      return result(true, ev.visibleTools, null);
    } finally {
      await stop(b);
    }
  } catch (e) {
    if (stopped === "timeout" || (e instanceof CheckAborted && e.message === "timeout")) return fail("not_run", [], `核对超时（${timeoutMs} 毫秒）`);
    if (stopped === "abort") return fail("not_run", [], "核对被中止（平台在关闭）");
    const msg = e instanceof Error ? e.message || e.name : String(e);
    o.logger?.warn("dotToolCheck 没跑成", { error: msg });
    return fail("not_run", [], `核对没跑成：${msg}`);
  } finally {
    timers.clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    await killAll();
    for (const s of toStop.reverse()) await s().catch(() => {});
    if (home) await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}
