// SPDX-License-Identifier: MIT
// Shared harness for the spike experiments. Every experiment runs the REAL Claude Code CLI (the
// binary bundled with @anthropic-ai/claude-agent-sdk) against the fake API on 127.0.0.1 with an
// environment built from scratch. Run experiments through ./run.sh, which also puts the whole
// process in a fresh network namespace (only loopback), so nothing can leave the machine.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { startFakeApi, defaultDirector } from "./fake-api.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = "/tmp/opendots-spike-claude";
export const CLAUDE_BIN = path.join(here, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude");
export const LOG_DIR = path.join(here, "logs");

export const FAKE_KEY = "sk-fake-spike";

/** Async queue usable as the streaming `prompt` of query(). */
export function inputQueue() {
  const items = [];
  let wake = null;
  let closed = false;
  return {
    push(msg) {
      items.push(msg);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift();
        if (closed) return;
        await new Promise((r) => (wake = r));
        wake = null;
      }
    },
  };
}

export function userMsg(text, extra = {}) {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, ...extra };
}

/** Build a per-run sandbox dir and the child env from scratch (nothing inherited). */
export function makeRun(name, { envExtra = {}, keyInEnv = true, reuse = false } = {}) {
  const dir = path.join(ROOT, name);
  if (!reuse) fs.rmSync(dir, { recursive: true, force: true });
  for (const d of ["home", "config", "work", "tmp"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  if (!reuse) fs.writeFileSync(path.join(dir, "work", "hello.txt"), "hello from the spike workspace\n");
  const wrapper = path.join(dir, "claude-wrapper.sh");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/argv.txt'\nexec strace -f -qq -e trace=connect -o '${dir}/strace.txt' '${CLAUDE_BIN}' "$@"\n`,
    { mode: 0o755 },
  );
  const env = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: path.join(dir, "home"),
    CLAUDE_CONFIG_DIR: path.join(dir, "config"),
    TMPDIR: path.join(dir, "tmp"),
    LANG: "C.UTF-8",
    SHELL: "/bin/bash",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_AGENT_SDK_CLIENT_APP: "opendots-spike/0",
    ...(keyInEnv ? { ANTHROPIC_API_KEY: FAKE_KEY } : {}),
    ...envExtra,
  };
  return { dir, wrapper, env };
}

/**
 * Start a query and collect messages. Returns helpers to wait for messages.
 * opts are merged into the SDK Options; env / executable path / cwd are filled in.
 */
export async function startSession(name, { director = defaultDirector, options = {}, envExtra, keyInEnv, prompt, reuse, baseUrlSuffix = "", setup } = {}) {
  const run = makeRun(name, { envExtra, keyInEnv, reuse });
  if (setup) setup(run);
  const api = await startFakeApi({ director, logFile: path.join(run.dir, reuse ? "api-2.jsonl" : "api.jsonl") });
  run.env.ANTHROPIC_BASE_URL = api.url + baseUrlSuffix;
  const input = prompt ?? inputQueue();
  const t0 = Date.now();
  const msgs = [];
  const waiters = [];
  const stderr = [];
  const logFile = path.join(run.dir, reuse ? "messages-2.jsonl" : "messages.jsonl");
  const q = query({
    prompt: input,
    options: {
      cwd: path.join(run.dir, "work"),
      env: run.env,
      pathToClaudeCodeExecutable: run.wrapper,
      settingSources: [],
      stderr: (d) => stderr.push(d),
      ...options,
      ...(options.env ? { env: { ...run.env, ...options.env } } : {}),
    },
  });
  let done = false;
  let error = null;
  const pump = (async () => {
    try {
      for await (const m of q) {
        const rec = { dt: Date.now() - t0, ...m };
        msgs.push(rec);
        fs.appendFileSync(logFile, JSON.stringify(rec) + "\n");
        for (const w of [...waiters]) if (w.pred(rec)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(rec); }
      }
    } catch (e) {
      error = e;
      fs.appendFileSync(logFile, JSON.stringify({ dt: Date.now() - t0, pumpError: String(e?.stack ?? e) }) + "\n");
    } finally {
      done = true;
      for (const w of waiters.splice(0)) w.resolve(null);
    }
  })();
  function waitFor(pred, ms = 30000, label = "message") {
    const found = msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      if (done) return resolve(null);
      const w = { pred, resolve: (v) => { clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        reject(new Error(`timeout waiting for ${label} after ${ms}ms`));
      }, ms);
      waiters.push(w);
    });
  }
  /** wait for the Nth result message (1-based) */
  const waitResult = (n = 1, ms = 30000) => waitFor(() => msgs.filter((m) => m.type === "result").length >= n, ms, `result #${n}`).then(() => msgs.filter((m) => m.type === "result")[n - 1]);
  async function finish() {
    if (input.close) input.close();
    try { q.close(); } catch {}
    await Promise.race([pump, new Promise((r) => setTimeout(r, 10000))]);
    await api.close();
    fs.writeFileSync(path.join(run.dir, "stderr.txt"), stderr.join(""));
  }
  return { run, api, q, input, msgs, waitFor, waitResult, finish, t0, stderr, get error() { return error; } };
}

/** Compact one-line view of an SDK message for logs. */
export function brief(m) {
  if (!m) return "null";
  const t = m.type + (m.subtype ? `/${m.subtype}` : "");
  if (m.type === "assistant") {
    const c = m.message.content.map((b) => (b.type === "text" ? `text:${JSON.stringify(b.text.slice(0, 120))}` : b.type === "tool_use" ? `tool_use:${b.name}:${JSON.stringify(b.input).slice(0, 120)}` : b.type)).join(",");
    return `${m.dt}ms ${t} [${c}]${m.error ? " error=" + m.error : ""}`;
  }
  if (m.type === "user") {
    const content = typeof m.message.content === "string" ? [{ type: "text", text: m.message.content }] : m.message.content;
    const c = content.map((b) => (b.type === "tool_result" ? `tool_result${b.is_error ? "(err)" : ""}:${JSON.stringify(typeof b.content === "string" ? b.content : b.content).slice(0, 160)}` : b.type === "text" ? `text:${JSON.stringify(b.text.slice(0, 100))}` : b.type)).join(",");
    return `${m.dt}ms ${t}${m.isReplay ? "(replay)" : ""}${m.isSynthetic ? "(synthetic)" : ""}${m.priority ? " prio=" + m.priority : ""} [${c}]`;
  }
  if (m.type === "result") return `${m.dt}ms ${t} is_error=${m.is_error} stop=${m.stop_reason} terminal=${m.terminal_reason} turns=${m.num_turns} cost=${m.total_cost_usd} result=${JSON.stringify(String(m.result ?? m.errors ?? "").slice(0, 160))} denials=${JSON.stringify(m.permission_denials ?? [])}`;
  if (m.type === "stream_event") return `${m.dt}ms ${t} ${m.event.type}${m.event.delta?.type ? "/" + m.event.delta.type : ""}`;
  if (m.type === "system" && m.subtype === "init") return `${m.dt}ms ${t} model=${m.model} perm=${m.permissionMode} ver=${m.claude_code_version} apiKeySource=${m.apiKeySource} tools=${m.tools.length} mcp=${JSON.stringify(m.mcp_servers)}`;
  const { dt, type, subtype, uuid, session_id, ...rest } = m;
  return `${dt}ms ${t} ${JSON.stringify(rest).slice(0, 300)}`;
}

export function writeLog(name, lines) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const text = (Array.isArray(lines) ? lines.join("\n") : lines) + "\n";
  fs.writeFileSync(path.join(LOG_DIR, name), redact(text));
}

export function redact(s) {
  return s.replace(/sk-ant-[A-Za-z0-9_-]+/g, "<redacted-real-looking-key>");
}

/** Summarise the requests the fake API received (main loop only unless all=true). */
export function apiSummary(api) {
  return api.requests.map((r, i) => {
    const b = r.body ?? {};
    const last = (b.messages ?? []).at(-1);
    const lastTxt = last ? (typeof last.content === "string" ? last.content : last.content.map((x) => x.type + (x.text ? ":" + x.text.slice(0, 80) : x.type === "tool_result" ? ":" + JSON.stringify(x.content).slice(0, 80) : "")).join(" | ")) : "";
    return `#${i} ${r.method} ${r.url} kind=${r.kind} model=${b.model ?? "-"} tools=${b.tools?.length ?? 0} msgs=${b.messages?.length ?? 0} stream=${!!b.stream} last=${JSON.stringify(lastTxt.slice(0, 200))}`;
  });
}
