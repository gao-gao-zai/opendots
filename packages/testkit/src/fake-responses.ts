// SPDX-License-Identifier: GPL-3.0-or-later
// 假 Responses 服务（m5-spec 12.1）：本机 127.0.0.1 上的 OpenAI Responses 接口的替身，记下 Codex 发来的每个请求（解压后的 JSON），
// 按脚本回 SSE 流（文字、函数调用、推理摘要、用量），也能回 HTTP 错误、response.failed、一直不回。不调任何真模型，不连外网。
// 从 0 核对的 packages/testkit/e2e/m5-checks/codex/fake-responses.ts 复制过来；读请求体的小工具加了 responses 前缀，
// 免得和 testkit 别的导出重名（index.ts 是 export *）。
//
// 两种用法：
//   const srv = new FakeResponses({ text: "好的" }); await srv.start(); srv.url …         （骨架的写法，每次回固定文字）
//   const srv = await FakeResponses.start((req) => responsesText("ok"));                  （0 核对的写法，按脚本回）
// Codex 的临时 config.toml（或 -c 覆盖）里用自定义 model_providers 指到 srv.baseUrl（wire_api = "responses"）。
// 对自定义提供方，Codex 0.169.0 用 responses-lite 的写法：请求体没有顶层 tools，工具在 input 第一项（type: "additional_tools"）
// 里按命名空间分组；调用要回 `{ type: "function_call", namespace, name }`（responsesRawTools 两种位置都收）。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as zlib from "node:zlib";

/** 收到的一个请求。 */
export interface FakeResponsesRequest {
  /** 从 1 数，所有路径一起数。 */
  n: number;
  method: string;
  path: string;
  /** 请求头（小写键；多值的用 ", " 连起来）。 */
  headers: Record<string, string>;
  /** 解析后的 JSON 请求体；不是 JSON 时为原文。 */
  body: unknown;
  /** 原始请求体字节数（解压后）。 */
  bytes: number;
  at: number;
}

export interface FakeResponsesUsage {
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
}

export type FakeResponsesReplyItem =
  | { type: "message"; text: string }
  | { type: "function_call"; name: string; arguments: string; callId?: string; namespace?: string }
  | { type: "reasoning"; summary: string }
  /** 原样放进 output_item.done 的条目。 */
  | { type: "raw"; item: Record<string, unknown> };

export type FakeResponsesReply =
  | {
      kind: "ok";
      items: FakeResponsesReplyItem[];
      usage?: Partial<FakeResponsesUsage>;
      /** 发 response.created 之后、条目之前等多久。 */
      delayMs?: number;
      /** 额外的响应头（比如 Codex 读额度用的 x-codex-primary-used-percent）。 */
      headers?: Record<string, string>;
    }
  | { kind: "http_error"; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: "failed"; code: string; message: string }
  /** 只发 response.created，然后不再发（直到连接被关）。 */
  | { kind: "hang" };

export type FakeResponsesScript = (req: FakeResponsesRequest, srv: FakeResponses) => FakeResponsesReply | Promise<FakeResponsesReply>;

export interface FakeResponsesOptions {
  /** 每次回的固定文字，默认 "ok"（没给 script 时用）。 */
  text?: string;
  /** 按请求回；给了就不看 text。 */
  script?: FakeResponsesScript;
}

/** 一段文字的回复。 */
export function responsesText(t: string, usage?: Partial<FakeResponsesUsage>): FakeResponsesReply {
  return { kind: "ok", items: [{ type: "message", text: t }], ...(usage ? { usage } : {}) };
}

/** 一个带命名空间的函数调用（responses-lite 调 MCP 工具的写法）。 */
export function responsesCall(namespace: string, name: string, args: Record<string, unknown> = {}, callId?: string): FakeResponsesReply {
  return { kind: "ok", items: [{ type: "function_call", namespace, name, arguments: JSON.stringify(args), ...(callId ? { callId } : {}) }] };
}

function decode(buf: Buffer, enc: string | undefined): Buffer {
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

/** 粗估输入 token：请求体的字节数除以 4。 */
function estimateInput(bytes: number): number {
  return Math.max(1, Math.round(bytes / 4));
}

function flatHeaders(h: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

export class FakeResponses {
  /** 收到的请求，按先后。 */
  readonly requests: FakeResponsesRequest[] = [];
  readonly options: FakeResponsesOptions;
  script: FakeResponsesScript;
  /** 不是 /responses 的请求（比如 /models）怎么回；默认 404。 */
  otherHandler: ((req: FakeResponsesRequest) => { status: number; body: unknown } | null) | null = null;
  private http: Server | null = null;
  private portValue = 0;
  private respSeq = 0;
  private readonly waiters: { pred: (r: FakeResponsesRequest) => boolean; resolve: (r: FakeResponsesRequest) => void }[] = [];
  private readonly open = new Set<ServerResponse>();

  constructor(options: FakeResponsesOptions = {}) {
    this.options = options;
    this.script = options.script ?? (() => responsesText(options.text ?? "ok"));
  }

  /** 起一个按脚本回的服务（0 核对的写法）。 */
  static async start(script: FakeResponsesScript = () => responsesText("ok")): Promise<FakeResponses> {
    const s = new FakeResponses({ script });
    await s.start();
    return s;
  }

  /** 起服务（端口随便找一个，只听 127.0.0.1）。已经起了就什么也不做。 */
  async start(): Promise<void> {
    if (this.http) return;
    const http = createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(e) } }));
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    this.http = http;
    this.portValue = (http.address() as AddressInfo).port;
  }

  get port(): number {
    return this.portValue;
  }

  /** model_providers.<名字>.base_url（http://127.0.0.1:端口/v1）。start() 之后才有。 */
  get baseUrl(): string {
    if (!this.http) throw new Error("FakeResponses 还没有 start()");
    return `http://127.0.0.1:${this.portValue}/v1`;
  }

  /** 同 baseUrl（骨架的名字）。 */
  get url(): string {
    return this.baseUrl;
  }

  /** /responses 的请求（不含 /responses/compact）。 */
  get modelRequests(): FakeResponsesRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.path.endsWith("/responses"));
  }

  waitFor(pred: (r: FakeResponsesRequest) => boolean, timeoutMs = 30_000): Promise<FakeResponsesRequest> {
    const hit = this.requests.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("假 Responses 服务：等请求超时")), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (r) => {
          clearTimeout(t);
          resolve(r);
        },
      });
    });
  }

  async stop(): Promise<void> {
    for (const r of this.open) r.destroy();
    const http = this.http;
    this.http = null;
    if (http) {
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = decode(Buffer.concat(chunks), req.headers["content-encoding"] as string | undefined);
    const str = raw.toString("utf8");
    let body: unknown = str;
    try {
      body = str ? (JSON.parse(str) as unknown) : null;
    } catch {
      /* 原文 */
    }
    const path = (req.url ?? "/").split("?")[0]!;
    const rec: FakeResponsesRequest = { n: this.requests.length + 1, method: req.method ?? "", path, headers: flatHeaders(req.headers), body, bytes: raw.length, at: Date.now() };
    this.requests.push(rec);
    for (const w of Array.from(this.waiters)) {
      if (w.pred(rec)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(rec);
      }
    }
    if (req.method === "POST" && path.endsWith("/responses/compact")) {
      // 远端压缩（只有内置的 OpenAI 提供方会走）；自定义提供方走本地压缩。记下来，回一段固定的摘要。
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ output: [{ type: "message", role: "user", content: [{ type: "input_text", text: "COMPACTED-REMOTE" }] }] }));
      return;
    }
    if (!(req.method === "POST" && path.endsWith("/responses"))) {
      const other = this.otherHandler?.(rec) ?? null;
      res.writeHead(other?.status ?? 404, { "content-type": "application/json" });
      res.end(JSON.stringify(other?.body ?? { error: { message: `fake: no route ${req.method} ${path}` } }));
      return;
    }
    const reply = await this.script(rec, this);
    if (reply.kind === "http_error") {
      res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      res.end(JSON.stringify(reply.body));
      return;
    }
    const id = `resp_${++this.respSeq}`;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", ...(reply.kind === "ok" ? (reply.headers ?? {}) : {}) });
    this.open.add(res);
    res.on("close", () => this.open.delete(res));
    const send = (type: string, data: Record<string, unknown>) => {
      if (!res.writableEnded && !res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    };
    send("response.created", { response: { id, object: "response", status: "in_progress", output: [] } });
    if (reply.kind === "hang") return;
    if (reply.kind === "failed") {
      send("response.failed", { response: { id, object: "response", status: "failed", error: { code: reply.code, message: reply.message } } });
      res.end();
      return;
    }
    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
    const outputs: Record<string, unknown>[] = [];
    reply.items.forEach((it, i) => {
      const item = toItem(it, `${id}_${i}`);
      send("response.output_item.added", { output_index: i, item: it.type === "message" ? { ...item, content: [] } : item });
      if (it.type === "message") {
        send("response.output_text.delta", { output_index: i, item_id: item.id, content_index: 0, delta: it.text });
      }
      send("response.output_item.done", { output_index: i, item });
      outputs.push(item);
    });
    const u = reply.usage ?? {};
    const input = u.input_tokens ?? estimateInput(rec.bytes);
    const output = u.output_tokens ?? 5;
    send("response.completed", {
      response: {
        id,
        object: "response",
        status: "completed",
        output: outputs,
        usage: {
          input_tokens: input,
          input_tokens_details: { cached_tokens: u.cached_tokens ?? 0 },
          output_tokens: output,
          output_tokens_details: { reasoning_tokens: u.reasoning_tokens ?? 0 },
          total_tokens: input + output,
        },
      },
    });
    res.end();
  }
}

function toItem(it: FakeResponsesReplyItem, itemId: string): Record<string, unknown> {
  switch (it.type) {
    case "message":
      return { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text: it.text, annotations: [] }] };
    case "function_call":
      return {
        type: "function_call",
        id: itemId,
        status: "completed",
        name: it.name,
        arguments: it.arguments,
        call_id: it.callId ?? `call_${itemId}`,
        ...(it.namespace ? { namespace: it.namespace } : {}),
      };
    case "reasoning":
      return { type: "reasoning", id: itemId, summary: [{ type: "summary_text", text: it.summary }] };
    case "raw":
      return { id: itemId, ...it.item };
  }
}

// ---------- 读请求体的小工具 ----------

export interface ResponsesToolSummary {
  /** 工具的类型（function、custom、namespace、web_search、local_shell…）。 */
  type: string;
  name: string;
  /** namespace 类型里套着的工具名。 */
  children?: string[];
}

/** 请求的 input 数组。 */
export function responsesInput(body: unknown): Record<string, unknown>[] {
  const input = (body as { input?: unknown } | null)?.input;
  return Array.isArray(input) ? (input as Record<string, unknown>[]) : [];
}

/**
 * 请求里的全部工具定义：顶层 `tools`，加上 input 里 `type: "additional_tools"` 的条目上的（responses-lite）。两种位置都收。
 */
export function responsesRawTools(body: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const top = (body as { tools?: unknown[] } | null)?.tools;
  if (Array.isArray(top)) out.push(...(top as Record<string, unknown>[]));
  for (const it of responsesInput(body)) if (it.type === "additional_tools" && Array.isArray(it.tools)) out.push(...(it.tools as Record<string, unknown>[]));
  return out;
}

/** 请求体里工具的概况。 */
export function responsesToolsOf(body: unknown): ResponsesToolSummary[] {
  return responsesRawTools(body).map((o) => {
    const type = String(o.type ?? "?");
    const name = String(o.name ?? (o as { function?: { name?: string } }).function?.name ?? type);
    const kids = Array.isArray(o.tools) ? (o.tools as Record<string, unknown>[]).map((k) => `${String(k.type ?? "?")}:${String(k.name ?? "?")}`) : undefined;
    return kids ? { type, name, children: kids } : { type, name };
  });
}

/** 工具清单的扁平写法：命名空间里的写成 "<命名空间>/<类型>:<名字>"，顶层的写成 "<类型>:<名字>"。 */
export function responsesFlatToolNames(body: unknown): string[] {
  const out: string[] = [];
  for (const t of responsesToolsOf(body)) {
    if (t.children) for (const c of t.children) out.push(`${t.name}/${c}`);
    else out.push(`${t.type}:${t.name}`);
  }
  return out.sort();
}

/**
 * code mode 的 `exec` 工具（custom 类型）的说明里列出的嵌套工具（"### `名字`" 标题）：模型能在 exec 的脚本里用 `tools.<名字>` 调它们，
 * 等于也是给了模型的工具。没有 exec 时为空。
 */
export function responsesCodeModeNested(body: unknown): string[] {
  const names = new Set<string>();
  const visit = (tools: Record<string, unknown>[]) => {
    for (const t of tools) {
      if (Array.isArray(t.tools)) visit(t.tools as Record<string, unknown>[]);
      if (t.type === "custom" && t.name === "exec" && typeof t.description === "string") {
        for (const m of t.description.matchAll(/^### `([^`]+)`/gm)) names.add(m[1]!);
      }
    }
  };
  visit(responsesRawTools(body));
  return [...names].sort();
}

/** 一个输入项里的全部文字。 */
export function responsesItemText(item: Record<string, unknown>): string {
  const parts = (v: unknown): string => (Array.isArray(v) ? v.map((p) => String((p as { text?: unknown }).text ?? "")).join("") : typeof v === "string" ? v : "");
  if (item.content !== undefined) return parts(item.content);
  if (item.output !== undefined) return parts(item.output);
  if (typeof item.arguments === "string") return item.arguments;
  if (typeof item.input === "string") return item.input;
  return "";
}

/** 最后一个 role=user 的消息的文字。 */
export function responsesLastUserText(body: unknown): string {
  const items = responsesInput(body).filter((i) => i.type === "message" && i.role === "user");
  const last = items[items.length - 1];
  return last ? responsesItemText(last) : "";
}

/** 最后一个输入项。 */
export function responsesLastInput(body: unknown): Record<string, unknown> | undefined {
  const items = responsesInput(body);
  return items[items.length - 1];
}

/** 请求头 x-codex-turn-metadata 里的 request_kind（turn、compaction…）；没有为 null。 */
export function responsesRequestKind(r: FakeResponsesRequest): string | null {
  const raw = r.headers["x-codex-turn-metadata"];
  if (typeof raw !== "string") return null;
  try {
    const v = (JSON.parse(raw) as { request_kind?: unknown }).request_kind;
    return v === undefined || v === null ? null : String(v);
  } catch {
    return null;
  }
}

/** 输入项的简短写法（给报告用）：类型/角色 + 前 80 个字。 */
export function responsesInputSummary(body: unknown): string[] {
  return responsesInput(body).map(
    (i) =>
      `${String(i.type)}${i.role ? `/${String(i.role)}` : ""}${i.name ? `(${String(i.namespace ?? "")}${i.namespace ? "/" : ""}${String(i.name)})` : ""}: ${responsesItemText(i).replace(/\s+/g, " ").slice(0, 80)}`,
  );
}
