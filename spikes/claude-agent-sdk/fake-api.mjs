// SPDX-License-Identifier: MIT
// Fake Anthropic Messages API for the spike. Binds 127.0.0.1 only, never forwards anything.
// Every request is recorded (headers minus credentials, full body). Responses are produced by a
// "director" function the experiment supplies; the default director understands directives that
// the experiment writes into the user prompt:
//   [[tool:Bash {"command":"echo hi"}]]   -> respond with a tool_use block (then text after the result)
//   [[slow:3000]]                          -> stall that many ms before streaming the response
//   [[text:hello]]                         -> respond with exactly this text
import http from "node:http";
import fs from "node:fs";

let msgCounter = 0;
let toolCounter = 0;

export function lastUserMessage(body) {
  const msgs = body?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "user") return msgs[i];
  return null;
}

export function blocksOf(msg) {
  if (!msg) return [];
  return typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content;
}

export function textOf(msg) {
  return blocksOf(msg)
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

export function systemText(body) {
  const s = body?.system;
  if (!s) return "";
  return typeof s === "string" ? s : s.map((b) => b.text ?? "").join("\n");
}

/** Classify a request so logs say which one is the main agent loop. */
export function classify(body) {
  const sys = systemText(body);
  const last = textOf(lastUserMessage(body));
  if (!body?.tools?.length && /summar/i.test(last) && /conversation/i.test(last)) return "compact";
  if (/<summary>|detailed summary of the conversation/i.test(last)) return "compact";
  if (!body?.tools?.length) return "side";
  if (/Claude Code|Claude Agent SDK/.test(sys)) return "main";
  return "other";
}

function directives(text) {
  const out = [];
  const re = /\[\[(\w+):([\s\S]*?)\]\]/g;
  let m;
  while ((m = re.exec(text))) out.push({ kind: m[1], arg: m[2].trim() });
  return out;
}

/** Default director: returns { delayMs, content:[...], stop_reason } */
export function defaultDirector(body, ctx) {
  const kind = classify(body);
  if (kind === "compact") {
    return {
      content: [
        {
          type: "text",
          text: "<analysis>fake analysis</analysis>\n<summary>FAKE-COMPACT-SUMMARY: the user ran spike experiments.</summary>",
        },
      ],
    };
  }
  if (kind === "side") return { content: [{ type: "text", text: "fake-side-reply" }] };
  const last = lastUserMessage(body);
  const blocks = blocksOf(last);
  const toolResults = blocks.filter((b) => b.type === "tool_result");
  // Only directives in non-reminder text of the LAST user message count.
  const freshText = blocks
    .filter((b) => b.type === "text" && !/^\s*<system-reminder>/.test(b.text))
    .map((b) => b.text)
    .join("\n");
  const ds = directives(freshText);
  const delay = ds.find((d) => d.kind === "slow");
  const delayMs = delay ? Number(delay.arg) : 0;
  const tools = ds.filter((d) => d.kind === "tool");
  if (tools.length) {
    return {
      delayMs,
      content: tools.map((d) => {
        const sp = d.arg.indexOf(" ");
        const name = sp < 0 ? d.arg : d.arg.slice(0, sp);
        const input = sp < 0 ? {} : JSON.parse(d.arg.slice(sp + 1));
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
        const c = typeof r.content === "string" ? r.content : (r.content ?? []).map((x) => x.text ?? "").join("");
        return `${r.is_error ? "ERR" : "OK"}:${c.slice(0, 300)}`;
      })
      .join(" | ");
    const extra = freshText ? ` +TEXT:${freshText.slice(0, 200)}` : "";
    return { delayMs, content: [{ type: "text", text: `FAKE-AFTER-TOOL ${summary}${extra}` }] };
  }
  return { delayMs, content: [{ type: "text", text: `FAKE-REPLY to: ${freshText.slice(0, 120)}` }] };
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function startFakeApi({ director = defaultDirector, logFile } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = { unparsable: raw.slice(0, 500) };
    }
    const headers = { ...req.headers };
    for (const k of ["x-api-key", "authorization"]) if (headers[k]) headers[k] = `<redacted len=${headers[k].length}>`;
    const rec = { t: Date.now(), method: req.method, url: req.url, headers, body, kind: classify(body) };
    requests.push(rec);
    if (logFile) fs.appendFileSync(logFile, JSON.stringify(rec) + "\n");

    // A base URL with a path (the m4-spec proxy uses /p/<entry>) is accepted: strip /p/<name>.
    const path = req.url.split("?")[0].replace(/^\/p\/[^/]+/, "");
    if (req.method === "POST" && path === "/v1/messages/count_tokens") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1234 }));
    }
    if (!(req.method === "POST" && path === "/v1/messages")) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake api: not found" } }));
    }
    const plan = await director(body, { requests, rec });
    rec.reply = plan;
    if (plan.httpError) {
      res.writeHead(plan.httpError.status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: plan.httpError.error }));
    }
    if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
    const id = `msg_fake_${++msgCounter}`;
    const model = body?.model ?? "fake-model";
    const usage = { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 50, cache_read_input_tokens: 200 };
    const stop_reason = plan.stop_reason ?? "end_turn";
    if (!body?.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({ id, type: "message", role: "assistant", model, content: plan.content, stop_reason, stop_sequence: null, usage: { ...usage, output_tokens: 20 } }),
      );
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    if (res.socket) res.socket.on("close", () => (rec.clientClosed = Date.now()));
    sse(res, "message_start", {
      type: "message_start",
      message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage },
    });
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
    sse(res, "message_delta", { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } });
    sse(res, "message_stop", { type: "message_stop" });
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
