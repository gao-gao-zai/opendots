// SPDX-License-Identifier: MIT
// 假的 Anthropic Messages API（从 spikes/claude-agent-sdk/fake-api.mjs 移过来，m4-spec 12.3）：只绑 127.0.0.1，什么都不转发。
// 每个请求都记下来（不记密钥原文，只记是否等于预期的令牌）。回什么由"导演"函数决定；默认的导演认用户消息里的指令：
//   [[tool:Bash {"command":"echo hi"}]]   回一个 tool_use（工具结果回来后再回一段文字）
//   [[slow:3000]]                          先停这么多毫秒再回（连接断了就不等了）
//   [[text:hello]]                         原样回这段文字
//   [[error:400]]                          回这个 HTTP 错误
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
}

export interface MessagesBody {
  model?: string;
  stream?: boolean;
  system?: string | { text?: string }[];
  tools?: { name?: string }[];
  messages?: { role: string; content: string | Block[] }[];
}

export interface Plan {
  delayMs?: number;
  content: Block[];
  stop_reason?: string;
  httpError?: { status: number; error: { type: string; message: string } };
}

export interface FakeApiRequest {
  t: number;
  method: string;
  url: string;
  /** 去掉 `/p/<条目>`、`/opendots-probe` 之类前缀后的路径。 */
  path: string;
  /** 带的密钥等不等于预期的令牌；没给预期令牌时为 null。 */
  keyOk: boolean | null;
  hasKey: boolean;
  body: MessagesBody | null;
  kind: "main" | "compact" | "side" | "other";
  reply?: Plan;
}

export type Director = (body: MessagesBody, ctx: { requests: FakeApiRequest[] }) => Plan | Promise<Plan>;

export function lastUserMessage(body: MessagesBody | null): { role: string; content: string | Block[] } | null {
  const msgs = body?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]!.role === "user") return msgs[i]!;
  return null;
}

export function blocksOf(msg: { content: string | Block[] } | null): Block[] {
  if (!msg) return [];
  return typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content;
}

export function textOf(msg: { content: string | Block[] } | null): string {
  return blocksOf(msg)
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

/** 整个请求里所有用户消息的文字（看历史用）。 */
export function allUserText(body: MessagesBody | null): string {
  return (body?.messages ?? [])
    .filter((m) => m.role === "user")
    .map((m) => textOf(m))
    .join("\n");
}

export function systemText(body: MessagesBody | null): string {
  const s = body?.system;
  if (!s) return "";
  return typeof s === "string" ? s : s.map((b) => b.text ?? "").join("\n");
}

/** 分出哪个是主循环的请求。 */
export function classify(body: MessagesBody | null): FakeApiRequest["kind"] {
  const sys = systemText(body);
  const last = textOf(lastUserMessage(body));
  if (!body?.tools?.length && /summar/i.test(last) && /conversation/i.test(last)) return "compact";
  if (/<summary>|detailed summary of the conversation/i.test(last)) return "compact";
  if (!body?.tools?.length) return "side";
  if (/Claude Code|Claude Agent SDK/.test(sys)) return "main";
  return "other";
}

function directives(text: string): { kind: string; arg: string }[] {
  const out: { kind: string; arg: string }[] = [];
  const re = /\[\[(\w+):([\s\S]*?)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ kind: m[1]!, arg: m[2]!.trim() });
  return out;
}

let msgCounter = 0;
let toolCounter = 0;

export const defaultDirector: Director = (body) => {
  const kind = classify(body);
  if (kind === "compact") {
    return { content: [{ type: "text", text: "<analysis>fake analysis</analysis>\n<summary>FAKE-COMPACT-SUMMARY: the user ran tests.</summary>" }] };
  }
  if (kind === "side") return { content: [{ type: "text", text: "fake-side-reply" }] };
  const blocks = blocksOf(lastUserMessage(body));
  const toolResults = blocks.filter((b) => b.type === "tool_result");
  // 只认最后一条用户消息里最后一段不是 system-reminder 的文字：CLI 会把没得到回复的上一条（出错、被中断）并进来。
  const freshText =
    blocks
      .filter((b) => b.type === "text" && !/^\s*<system-reminder>/.test(b.text ?? ""))
      .map((b) => b.text ?? "")
      .at(-1) ?? "";
  const ds = directives(freshText);
  const delayMs = Number(ds.find((d) => d.kind === "slow")?.arg ?? 0);
  const err = ds.find((d) => d.kind === "error");
  if (err) {
    return { content: [], httpError: { status: Number(err.arg), error: { type: "invalid_request_error", message: `fake api: error ${err.arg}` } } };
  }
  const tools = ds.filter((d) => d.kind === "tool");
  if (tools.length) {
    return {
      delayMs,
      content: tools.map((d) => {
        const sp = d.arg.indexOf(" ");
        const name = sp < 0 ? d.arg : d.arg.slice(0, sp);
        const input: unknown = sp < 0 ? {} : JSON.parse(d.arg.slice(sp + 1));
        return { type: "tool_use", id: `toolu_fake_${++toolCounter}`, name, input };
      }),
      stop_reason: "tool_use",
    };
  }
  const t = ds.find((d) => d.kind === "text");
  if (t) return { delayMs, content: [{ type: "text", text: t.arg }] };
  if (toolResults.length) {
    const summary = toolResults
      .map((r) => {
        const c = typeof r.content === "string" ? r.content : ((r.content as Block[] | undefined) ?? []).map((x) => x.text ?? "").join("");
        return `${r.is_error ? "ERR" : "OK"}:${c.slice(0, 300)}`;
      })
      .join(" | ");
    return { delayMs, content: [{ type: "text", text: `FAKE-AFTER-TOOL ${summary}${freshText ? ` +TEXT:${freshText.slice(0, 200)}` : ""}` }] };
  }
  return { delayMs, content: [{ type: "text", text: `FAKE-REPLY to: ${freshText.slice(0, 120)}` }] };
};

function sse(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export interface FakeApi {
  port: number;
  url: string;
  requests: FakeApiRequest[];
  /** 等一个满足条件的请求（已经到了的也算）。 */
  waitFor(pred: (r: FakeApiRequest) => boolean): Promise<FakeApiRequest>;
  close(): Promise<void>;
}

export async function startFakeApi(opts: { director?: Director; port?: number; apiKey?: string } = {}): Promise<FakeApi> {
  const director = opts.director ?? defaultDirector;
  const requests: FakeApiRequest[] = [];
  const waiters: { pred: (r: FakeApiRequest) => boolean; resolve: (r: FakeApiRequest) => void }[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: MessagesBody | null = null;
      try {
        body = raw ? (JSON.parse(raw) as MessagesBody) : null;
      } catch {
        body = null;
      }
      const key = req.headers["x-api-key"] ?? null;
      const url = req.url ?? "/";
      const p = url.split("?")[0]!.replace(/^.*?(?=\/v1\/)/, "");
      const rec: FakeApiRequest = {
        t: Date.now(),
        method: req.method ?? "",
        url,
        path: p,
        keyOk: opts.apiKey === undefined ? null : key === opts.apiKey,
        hasKey: key !== null || req.headers.authorization !== undefined,
        body,
        kind: classify(body),
      };
      requests.push(rec);
      for (const w of Array.from(waiters)) {
        if (!w.pred(rec)) continue;
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(rec);
      }
      if (req.method === "POST" && p === "/v1/messages/count_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1234 }));
        return;
      }
      if (!(req.method === "POST" && p === "/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake api: not found" } }));
        return;
      }
      const plan = await director(body ?? {}, { requests });
      rec.reply = plan;
      if (plan.httpError) {
        res.writeHead(plan.httpError.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: plan.httpError.error }));
        return;
      }
      if (plan.delayMs) {
        // 模拟模型慢；客户端断开（中断）就不等了。
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, plan.delayMs);
          timer.unref();
          res.on("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        if (res.destroyed || res.writableEnded) return;
      }
      const id = `msg_fake_${++msgCounter}`;
      const model = body?.model ?? "fake-model";
      const usage = { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 50, cache_read_input_tokens: 200 };
      const stopReason = plan.stop_reason ?? "end_turn";
      if (!body?.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, type: "message", role: "assistant", model, content: plan.content, stop_reason: stopReason, stop_sequence: null, usage: { ...usage, output_tokens: 20 } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      sse(res, "message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } });
      plan.content.forEach((b, index) => {
        if (b.type === "text") {
          sse(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
          sse(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
        } else if (b.type === "tool_use") {
          sse(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
          sse(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
        }
        sse(res, "content_block_stop", { type: "content_block_stop", index });
      });
      sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } });
      sse(res, "message_stop", { type: "message_stop" });
      res.end();
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    waitFor(pred) {
      const hit = requests.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** 一个最小的 MCP 服务（Streamable HTTP，只回 JSON，要 Bearer 令牌），只有 submit_report 一个工具。不依赖 MCP 的包。 */
export interface FakeMcp {
  url: string;
  calls: { name: string; arguments: unknown }[];
  methods: string[];
  unauthorized: number;
  close(): Promise<void>;
}

export async function startFakeMcp(token: string): Promise<FakeMcp> {
  const calls: FakeMcp["calls"] = [];
  const methods: string[] = [];
  let unauthorized = 0;
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        unauthorized++;
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      methods.push(String(msg.method));
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      let result: unknown;
      switch (msg.method) {
        case "initialize":
          result = { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "opendots-test", version: "0.0.0" } };
          break;
        case "tools/list":
          result = {
            tools: [
              {
                name: "submit_report",
                description: "Submit the final report of this task to OpenDots.",
                inputSchema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
              },
            ],
          };
          break;
        case "tools/call":
          calls.push({ name: String(msg.params?.name), arguments: msg.params?.arguments });
          result = { content: [{ type: "text", text: "汇报已收到" }] };
          break;
        default:
          result = {};
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    methods,
    get unauthorized() {
      return unauthorized;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
