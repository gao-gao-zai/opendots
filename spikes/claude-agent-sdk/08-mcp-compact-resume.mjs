// SPDX-License-Identifier: MIT
// (h) HTTP MCP server with bearer header: approval by default, pre-approval via allowedTools;
// (f) '/compact' with instructions: compact_boundary and the request the fake API gets;
// (g) resume by session id in a new query without re-sending options;
// plus systemPrompt preset+append request shape for (j).
import fs from "node:fs";
import crypto from "node:crypto";
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";
import { startMcpHttp } from "./mcp-http.mjs";

const out = [];
const mcp = await startMcpHttp();
const mcpServers = { opendots: { type: "http", url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } } };
const sessionId = crypto.randomUUID();
const callsA = [];
const report = `[[tool:mcp__opendots__submit_report {"text":"r1"}]]`;

// ---------- A: default mode, MCP over HTTP, preset system prompt + append, pre-assigned session id
const A = await startSession("08-A", {
  options: {
    permissionMode: "default",
    model: "claude-sonnet-5-5",
    sessionId,
    mcpServers,
    mcpServersDelivery: "initialize",
    systemPrompt: { type: "preset", preset: "claude_code", append: "OPENDOTS-APPEND-MARKER: report with submit_report." },
    canUseTool: async (toolName, input, o) => { callsA.push({ toolName, input, suggestions: o.suggestions, mcpServer: o.mcpServer, decisionReason: o.decisionReason }); return { behavior: "allow", updatedInput: input }; },
  },
});
out.push("######## A");
A.input.push(userMsg(report));
let r = await A.waitResult(1, 60000).catch((e) => ({ err: String(e) }));
out.push(`submit_report: asked=${callsA.length > 0} -> ${String(r?.result ?? r?.err).slice(0, 300)}`);
out.push("mcp server status: " + JSON.stringify(await A.q.mcpServerStatus().catch((e) => String(e))).slice(0, 600));
A.input.push(userMsg("/compact focus on the report"));
r = await A.waitResult(2, 60000).catch((e) => ({ err: String(e) }));
A.input.push(userMsg("[[text:after compact]]"));
r = await A.waitResult(3, 60000).catch((e) => ({ err: String(e) }));
for (const m of A.msgs) if (m.type !== "stream_event") out.push(brief(m));
out.push("canUseTool calls: " + JSON.stringify(callsA).slice(0, 1200));
out.push("api requests:");
for (const [i, q] of A.api.requests.entries()) {
  const b = q.body ?? {};
  const sys = Array.isArray(b.system) ? b.system.map((x) => `${x.text.length}c${x.cache_control ? "[cc]" : ""}:${JSON.stringify(x.text.slice(0, 60))}`).join(" + ") : JSON.stringify(b.system ?? null).slice(0, 80);
  const msgs = (b.messages ?? []).map((m) => m.role[0] + (typeof m.content === "string" ? m.content.length : m.content.map((c) => c.type[0] + ((c.text ?? "").length || "")).join("/"))).join(" ");
  out.push(`  #${i} kind=${q.kind} tools=${b.tools?.length ?? 0}[${(b.tools ?? []).map((t) => t.name).filter((n) => n.startsWith("mcp")).join(",")}] system=${sys}`);
  out.push(`      msgs=${msgs}`);
  const last = b.messages?.at(-1);
  const lastText = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((c) => c.text ?? "").join(" | ");
  if (q.kind === "compact" || i === A.api.requests.length - 1) out.push(`      last(${last?.role})=${JSON.stringify(lastText.slice(0, 1600))}`);
}
const mains = A.api.requests.filter((q) => q.kind === "main");
out.push("preset system prompt total chars: " + JSON.stringify(mains[0]?.body?.system?.map((x) => x.text.length)));
out.push("append marker in system: " + JSON.stringify(mains[0]?.body?.system?.map((x) => x.text.includes("OPENDOTS-APPEND-MARKER"))));
fs.writeFileSync(A.run.dir + "/preset-request.json", JSON.stringify(mains[0]?.body, null, 1));
fs.writeFileSync(A.run.dir + "/compact-request.json", JSON.stringify(A.api.requests.find((q) => q.kind === "compact")?.body ?? null, null, 1));
await A.finish();
out.push("mcp http log: " + JSON.stringify(mcp.log.map((l) => `${l.method} auth=${l.authOk} ${l.rpc ?? ""}`)));
out.push("reports stored: " + JSON.stringify(mcp.reports));
out.push("transcript files: " + fs.readdirSync(A.run.dir + "/config/projects").map((d) => d + ":" + fs.readdirSync(A.run.dir + "/config/projects/" + d).join(",")).join(" "));

// ---------- B: resume the same session id in a new query, re-sending NOTHING else
const callsB = [];
const B = await startSession("08-A", {
  reuse: true,
  options: {
    resume: sessionId,
    model: "claude-sonnet-5-5",
    canUseTool: async (toolName, input) => { callsB.push({ toolName }); return { behavior: "allow", updatedInput: input }; },
  },
});
out.push("######## B (resume, no permissionMode / mcpServers / systemPrompt re-sent)");
B.input.push(userMsg(`[[tool:mcp__opendots__submit_report {"text":"r2"}]]`));
r = await B.waitResult(1, 60000).catch((e) => ({ err: String(e) }));
B.input.push(userMsg(`[[tool:Bash {"command":"touch resumed.txt","description":"t"}]]`));
await B.waitResult(2, 60000).catch((e) => ({ err: String(e) }));
for (const m of B.msgs) if (m.type !== "stream_event") out.push(brief(m));
out.push("canUseTool calls: " + JSON.stringify(callsB));
const b0 = B.api.requests.find((q) => q.kind === "main")?.body;
out.push(`resumed first request: msgs=${b0?.messages?.length} roles=${b0?.messages?.map((m) => m.role[0]).join("")} system has append marker=${JSON.stringify(b0?.system?.map((x) => x.text.includes("OPENDOTS-APPEND-MARKER")))} sys lens=${JSON.stringify(b0?.system?.map((x) => x.text.length))}`);
out.push("  first msg text: " + JSON.stringify((Array.isArray(b0?.messages?.[0]?.content) ? b0.messages[0].content.map((c) => c.text ?? c.type).join(" | ") : b0?.messages?.[0]?.content ?? "").slice(0, 600)));
await B.finish();

// ---------- C: allowedTools pre-approves the MCP tool; dontAsk + allowedTools for AskUserQuestion
for (const mode of ["default", "dontAsk"]) {
  const callsC = [];
  const C = await startSession(`08-C-${mode}`, {
    options: {
      permissionMode: mode,
      model: "claude-sonnet-5-5",
      mcpServers,
      mcpServersDelivery: "initialize",
      allowedTools: ["mcp__opendots__submit_report", "AskUserQuestion"],
      canUseTool: async (toolName, input) => { callsC.push({ toolName }); return toolName === "AskUserQuestion" ? { behavior: "allow", updatedInput: { ...input, answers: { "Pick one?": "A" } } } : { behavior: "allow", updatedInput: input }; },
    },
  });
  out.push(`######## C mode=${mode} allowedTools=[mcp__opendots__submit_report, AskUserQuestion]`);
  C.input.push(userMsg(`[[tool:mcp__opendots__submit_report {"text":"r3"}]]`));
  await C.waitResult(1, 60000).catch((e) => out.push(String(e)));
  C.input.push(userMsg(`[[tool:AskUserQuestion {"questions":[{"question":"Pick one?","header":"Pick","multiSelect":false,"options":[{"label":"A","description":"a"},{"label":"B","description":"b"}]}]}]]`));
  await C.waitResult(2, 60000).catch((e) => out.push(String(e)));
  for (const m of C.msgs) if (m.type === "result" || m.type === "system" && m.subtype === "init") out.push(brief(m));
  out.push("canUseTool calls: " + JSON.stringify(callsC));
  await C.finish();
}
await mcp.close();
writeLog("08-mcp-compact-resume.txt", out);
console.log(out.join("\n").slice(0, 16000));
process.exit(0);
