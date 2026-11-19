// SPDX-License-Identifier: GPL-3.0-or-later
// V17、V18（m5-spec 17.1）：tools: [] 去掉了哪些工具；init 和请求里的 tools；dontAsk 加全名 allowedTools 的放行和拒绝；
// oneshot.run 那套参数（persistSession: false、maxTurns: 1、不挂 MCP）的 init。
import fs from "node:fs";
import path from "node:path";
import { startFakeAnthropic } from "./fake-anthropic.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { bundledCli, baseEnv, dotOptions, loadSdk, makeRun, runCheck, Session, toolNames, writeJsonl, DOT_DISALLOWED_TOOLS, type Json, type SdkMsg } from "./harness.ts";

const TOKEN = "m5chk-dot-mcp-token";
const MCP_TOOLS = [{ name: "dot_echo" }, { name: "dot_unlisted" }];

function initSummary(m: SdkMsg | undefined): Json | null {
  if (!m) return null;
  return { tools: m.tools, permissionMode: m.permissionMode, mcp_servers: m.mcp_servers, slash_commands: m.slash_commands, skills: m.skills, agents: m.agents, claude_code_version: m.claude_code_version };
}

function toolResultsOf(s: Session, since: number): string[] {
  const out: string[] = [];
  for (const m of s.msgs.slice(since)) {
    if (m.type !== "user") continue;
    const c = (m.message as { content?: unknown })?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c as Json[]) {
      if (b.type !== "tool_result") continue;
      const t = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
      out.push(`${b.is_error ? "ERR" : "OK"}:${t.slice(0, 300)}`);
    }
  }
  return out;
}

await runCheck("v17-v18-tools", async () => {
  const sdk = await loadSdk();
  const out: Json = {};

  // 1. 基线：不传 tools、不设 canUseTool、不挂 MCP。
  {
    const run = makeRun("v17-baseline");
    const api = await startFakeAnthropic();
    const s = new Session(sdk, { cwd: run.work, env: baseEnv(run, api.url), pathToClaudeCodeExecutable: bundledCli(), settingSources: [], model: "claude-sonnet-5-5" }, path.join(run.dir, "messages.jsonl"));
    s.push("[[text:baseline ok]]");
    await s.waitResult(1);
    await s.close();
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
    out.baseline = { init: initSummary(s.inits()[0]), requestTools: toolNames(api.messages()[0]?.body) };
    await api.close();
  }

  // 2. Dot 模式（m5-spec 4.3）：MCP 有两个工具，allowedTools 只写了 dot_echo。
  {
    const run = makeRun("v17-dot");
    const api = await startFakeAnthropic();
    const mcp = await startFakeMcp({ token: TOKEN, tools: MCP_TOOLS });
    const opts = dotOptions({ run, apiUrl: api.url, mcp: { url: mcp.url, token: TOKEN, tools: ["dot_echo"] } });
    const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
    const probes: Json[] = [];
    const steps: [string, string][] = [
      ["text", "[[text:dot ok]]"],
      ["allowed_mcp", '[[tool:mcp__opendots_dot__dot_echo {"text":"hi"}]]'],
      ["unlisted_mcp", '[[tool:mcp__opendots_dot__dot_unlisted {"text":"hi"}]]'],
      ["bash", '[[tool:Bash {"command":"echo should-not-run > /tmp/m5chk-claude-run/v17-dot/work/ran.txt"}]]'],
      ["read", `[[tool:Read {"file_path":"${run.work}/x.txt"}]]`],
      ["toolsearch", '[[tool:ToolSearch {"query":"select:Bash"}]]'],
      ["ask", '[[tool:AskUserQuestion {"questions":[{"question":"Q?","header":"h","options":[{"label":"a","description":"a"},{"label":"b","description":"b"}],"multiSelect":false}]}]]'],
      ["task", '[[tool:Task {"description":"d","prompt":"p","subagent_type":"general-purpose"}]]'],
    ];
    let n = 0;
    for (const [label, text] of steps) {
      const since = s.msgs.length;
      const callsBefore = mcp.calls.length;
      s.push(text, { client_composed: true });
      const r = await s.waitResult(++n);
      probes.push({ label, result: r.subtype, is_error: r.is_error, toolResults: toolResultsOf(s, since), mcpCalls: mcp.calls.slice(callsBefore).map((c) => c.name), denials: r.permission_denials });
    }
    await s.close();
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
    const main = api.messages().filter((r) => r.kind === "main");
    out.dot = {
      options: { tools: opts.tools, permissionMode: opts.permissionMode, allowedTools: opts.allowedTools, disallowedTools: DOT_DISALLOWED_TOOLS },
      firstInit: initSummary(s.inits()[0]),
      initCount: s.inits().length,
      everyInitToolsSameAsFirst: s.inits().every((m) => JSON.stringify(m.tools) === JSON.stringify(s.inits()[0]?.tools)),
      requestToolsSets: [...new Set(main.map((r) => JSON.stringify(toolNames(r.body))))],
      probes,
      bashRan: fs.existsSync(path.join(run.work, "ran.txt")),
    };
    await api.close();
    await mcp.close();
  }

  // 3. 只有 tools: []（不传 disallowedTools、不设两个环境变量），dontAsk，挂 MCP；再加一个设了 canUseTool 的。
  for (const withCanUseTool of [false, true]) {
    const run = makeRun(`v17-tools-empty-only${withCanUseTool ? "-cut" : ""}`);
    const api = await startFakeAnthropic();
    const mcp = await startFakeMcp({ token: TOKEN, tools: MCP_TOOLS });
    const opts: Json = {
      cwd: run.work,
      env: baseEnv(run, api.url),
      pathToClaudeCodeExecutable: bundledCli(),
      settingSources: [],
      strictMcpConfig: true,
      tools: [],
      permissionMode: withCanUseTool ? "default" : "dontAsk",
      mcpServers: { opendots_dot: { type: "http", url: mcp.url, headers: { Authorization: `Bearer ${TOKEN}` }, alwaysLoad: true } },
      mcpServersDelivery: "initialize",
      systemPrompt: "offline check",
      model: "claude-sonnet-5-5",
    };
    if (withCanUseTool) opts.canUseTool = async () => ({ behavior: "deny", message: "denied by m5chk" });
    const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
    s.push("[[text:ok]]", { client_composed: true });
    await s.waitResult(1);
    await s.close();
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
    out[withCanUseTool ? "toolsEmptyOnlyWithCanUseTool" : "toolsEmptyOnly"] = { init: initSummary(s.inits()[0]), requestTools: toolNames(api.messages()[0]?.body) };
    await api.close();
    await mcp.close();
  }

  // 4. oneshot.run（m5-spec 4.2）：persistSession: false、maxTurns: 1、不挂 MCP，其余和 Dot 模式一样。
  {
    const run = makeRun("v17-oneshot");
    const api = await startFakeAnthropic();
    const opts = dotOptions({ run, apiUrl: api.url, mcp: null, extra: { persistSession: false, maxTurns: 1 } });
    const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
    s.push("Summarize: [[text:oneshot summary]]", { client_composed: true });
    const r = await s.waitResult(1);
    await s.close();
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
    const projects = path.join(run.config, "projects");
    const sessionFiles = fs.existsSync(projects) ? fs.readdirSync(projects, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")) : [];
    out.oneshot = {
      init: initSummary(s.inits()[0]),
      requestTools: api.messages().map((m) => toolNames(m.body)),
      requestCount: api.messages().length,
      result: { subtype: r.subtype, is_error: r.is_error, result: r.result, num_turns: r.num_turns },
      sessionFilesWritten: sessionFiles,
    };
    await api.close();
  }
  return out;
});
