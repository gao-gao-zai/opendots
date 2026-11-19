// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5"0 核对"（m5-spec 12.3、17.1）用的假 Anthropic Messages API。只绑 127.0.0.1，什么都不转发。
// 照 packages/claude-runner/test/real-sdk/fake-api.ts（MIT，本仓库自己写的）的思路重写，多了：
// 记下完整的请求头（密钥只记长度）和请求体、可编排的用量、带响应头的错误、count_tokens 计数。
// 回什么由"导演"函数决定；默认的导演认最后一条用户消息里的指令：
//   [[tool:<名字> {"k":"v"}]]   回一个 tool_use（工具结果回来后再回一段文字）
//   [[slow:3000]]                先停这么多毫秒再回（连接断了就不等了）
//   [[text:hello]]               原样回这段文字
//   [[error:429]]                回这个 HTTP 错误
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
  tool_use_id?: string;
  cache_control?: unknown;
}

export interface Msg {
  role: string;
  content: string | Block[];
}

export interface MessagesBody {
  model?: string;
  stream?: boolean;
  system?: string | Block[];
  tools?: { name?: string; [k: string]: unknown }[];
  messages?: Msg[];
  context_management?: unknown;
  [k: string]: unknown;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

export interface Plan {
  delayMs?: number;
  content: Block[];
  stop_reason?: string;
  usage?: Partial<Usage>;
  httpError?: { status: number; error: { type: string; message: string }; headers?: Record<string, string> };
}

export type ReqKind = "main" | "compact" | "side" | "other" | "count_tokens" | "unknown";

export interface FakeRequest {
  n: number;
  t: number;
  method: string;
  url: string;
  /** 去掉 `/p/<条目>` 一类前缀后的路径。 */
  path: string;
  headers: Record<string, string>;
  body: MessagesBody | null;
  kind: ReqKind;
  reply?: Plan;
  clientClosed?: boolean;
}

export type Director = (body: MessagesBody, ctx: { requests: FakeRequest[]; rec: FakeRequest }) => Plan | Promise<Plan>;

export function blocksOf(msg: Msg | null | undefined): Block[] {
  if (!msg) return [];
  return typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content;
}

export function textOf(msg: Msg | null | undefined): string {
  return blocksOf(msg)
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

export function lastUserMessage(body: MessagesBody | null): Msg | null {
  const msgs = body?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]!.role === "user") return msgs[i]!;
  return null;
}

export function systemText(body: MessagesBody | null): string {
  const s = body?.system;
  if (!s) return "";
  return typeof s === "string" ? s : s.map((b) => b.text ?? "").join("\n");
}

/** 分出主循环的请求和压缩、旁路请求。 */
export function classify(body: MessagesBody | null): ReqKind {
  if (!body) return "unknown";
  const last = textOf(lastUserMessage(body));
  if (/<summary>|detailed summary of the conversation|CRITICAL: Respond with TEXT ONLY/i.test(last)) return "compact";
  if (!body.tools?.length && /summar/i.test(last) && /conversation/i.test(last)) return "compact";
  if (!body.tools?.length) return "side";
  return "main";
}

export function directives(text: string): { kind: string; arg: string }[] {
  const out: { kind: string; arg: string }[] = [];
  const re = /\[\[(\w+):([\s\S]*?)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ kind: m[1]!, arg: m[2]!.trim() });
  return out;
}

/** 最后一条用户消息里最后一段带指令、又不是 system-reminder 的文字。 */
export function freshDirectiveText(body: MessagesBody | null): string {
  const blocks = blocksOf(lastUserMessage(body)).filter((b) => b.type === "text" && !/^\s*<system-reminder>/.test(b.text ?? ""));
  const withDirective = blocks.filter((b) => /\[\[\w+:/.test(b.text ?? ""));
  return (withDirective.at(-1) ?? blocks.at(-1))?.text ?? "";
}

let toolCounter = 0;

export const COMPACT_SUMMARY = "FAKE-COMPACT-SUMMARY: the user ran offline checks.";

export const defaultDirector: Director = (body) => {
  const kind = classify(body);
  if (kind === "compact") return { content: [{ type: "text", text: `<analysis>fake analysis</analysis>\n<summary>${COMPACT_SUMMARY}</summary>` }] };
  const toolResults = blocksOf(lastUserMessage(body)).filter((b) => b.type === "tool_result");
  const fresh = freshDirectiveText(body);
  const ds = directives(fresh);
  // 没有工具的请求（oneshot.run、旁路请求）：带指令就照指令回，不带就回固定文字。
  if (kind === "side" && !ds.length) return { content: [{ type: "text", text: "fake-side-reply" }] };
  const delayMs = Number(ds.find((d) => d.kind === "slow")?.arg ?? 0);
  const err = ds.find((d) => d.kind === "error");
  if (err && !toolResults.length) {
    return { content: [], httpError: { status: Number(err.arg), error: { type: "invalid_request_error", message: `fake api: error ${err.arg}` } } };
  }
  const tools = ds.filter((d) => d.kind === "tool");
  if (tools.length && !toolResults.length) {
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
  if (toolResults.length) {
    const summary = toolResults
      .map((r) => {
        const c = typeof r.content === "string" ? r.content : ((r.content as Block[] | undefined) ?? []).map((x) => x.text ?? "").join("");
        return `${r.is_error ? "ERR" : "OK"}:${c.slice(0, 300)}`;
      })
      .join(" | ");
    return { content: [{ type: "text", text: `FAKE-AFTER-TOOL ${summary}` }] };
  }
  const t = ds.find((d) => d.kind === "text");
  if (t) return { delayMs, content: [{ type: "text", text: t.arg }] };
  return { delayMs, content: [{ type: "text", text: `FAKE-REPLY to: ${fresh.slice(0, 120)}` }] };
};

function sse(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export interface FakeAnthropic {
  port: number;
  url: string;
  requests: FakeRequest[];
  /** 只算 POST /v1/messages。 */
  messages(): FakeRequest[];
  waitFor(pred: (r: FakeRequest) => boolean, ms?: number): Promise<FakeRequest>;
  setDirector(d: Director): void;
  close(): Promise<void>;
}

const DEFAULT_USAGE: Usage = { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 50, cache_read_input_tokens: 200 };

export async function startFakeAnthropic(opts: { director?: Director } = {}): Promise<FakeAnthropic> {
  let director = opts.director ?? defaultDirector;
  const requests: FakeRequest[] = [];
  const waiters: { pred: (r: FakeRequest) => boolean; resolve: (r: FakeRequest) => void }[] = [];
  let msgCounter = 0;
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
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const s = Array.isArray(v) ? v.join(", ") : String(v ?? "");
        headers[k] = k === "x-api-key" || k === "authorization" ? `<redacted len=${s.length}>` : s;
      }
      const url = req.url ?? "/";
      const p = url.split("?")[0]!.replace(/^.*?(?=\/v1\/)/, "");
      const isCount = p === "/v1/messages/count_tokens";
      const rec: FakeRequest = { n: requests.length, t: Date.now(), method: req.method ?? "", url, path: p, headers, body, kind: isCount ? "count_tokens" : classify(body) };
      requests.push(rec);
      for (const w of [...waiters]) {
        if (!w.pred(rec)) continue;
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(rec);
      }
      if (req.method === "POST" && isCount) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1234 }));
        return;
      }
      if (!(req.method === "POST" && p === "/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake api: not found" } }));
        return;
      }
      const plan = await director(body ?? {}, { requests, rec });
      rec.reply = plan;
      res.on("close", () => {
        if (!res.writableEnded) rec.clientClosed = true;
      });
      if (plan.httpError) {
        res.writeHead(plan.httpError.status, { "content-type": "application/json", "request-id": `req_fake_${rec.n}`, ...(plan.httpError.headers ?? {}) });
        res.end(JSON.stringify({ type: "error", error: plan.httpError.error }));
        return;
      }
      if (plan.delayMs) {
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
      const usage: Usage = { ...DEFAULT_USAGE, ...(plan.usage ?? {}) };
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
      sse(res, "message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens || 20 } });
      sse(res, "message_stop", { type: "message_stop" });
      res.end();
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    messages: () => requests.filter((r) => r.path === "/v1/messages"),
    waitFor(pred, ms = 60_000) {
      const hit = requests.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve: (r: FakeRequest) => {
            clearTimeout(timer);
            resolve(r);
          },
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error(`fake api: no matching request after ${ms}ms`));
        }, ms);
        waiters.push(w);
      });
    },
    setDirector(d) {
      director = d;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
