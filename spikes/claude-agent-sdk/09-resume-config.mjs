// SPDX-License-Identifier: MIT
// (g) what a resume keeps: permission mode, system prompt append (snapshot), session id; forkSession.
import crypto from "node:crypto";
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";

const out = [];
const sessionId = crypto.randomUUID();
const sysOf = (s) => s.api.requests.find((q) => q.kind === "main")?.body?.system?.map((x) => (x.text.includes("MARK-ONE") ? "ONE" : x.text.includes("MARK-TWO") ? "TWO" : "-")).join(",");
const A = await startSession("09-resume", { options: { sessionId, permissionMode: "acceptEdits", model: "claude-sonnet-5-5", systemPrompt: { type: "preset", preset: "claude_code", append: "MARK-ONE" } } });
A.input.push(userMsg("[[text:a1]]"));
await A.waitResult(1, 60000);
await A.q.setPermissionMode("plan");
A.input.push(userMsg("[[text:a2]]"));
await A.waitResult(2, 60000);
out.push("A: " + A.msgs.filter((m) => m.subtype === "init" || m.type === "result" || m.subtype === "status").map(brief).join("\n   "));
out.push("A system markers: " + sysOf(A));
await A.finish();
for (const [label, extra] of [
  ["B resume, no permissionMode, append MARK-TWO", { systemPrompt: { type: "preset", preset: "claude_code", append: "MARK-TWO" } }],
  ["C resume, permissionMode dontAsk", { permissionMode: "dontAsk" }],
  ["D resume + forkSession", { forkSession: true }],
]) {
  const s = await startSession("09-resume", { reuse: true, options: { resume: sessionId, model: "claude-sonnet-5-5", ...extra } });
  s.input.push(userMsg("[[text:resumed]]"));
  await s.waitResult(1, 60000).catch((e) => out.push(String(e)));
  const init = s.msgs.find((m) => m.subtype === "init");
  const req = s.api.requests.find((q) => q.kind === "main")?.body;
  out.push(`${label}: init.permissionMode=${init?.permissionMode} session_id ${init?.session_id === sessionId ? "same" : "NEW " + init?.session_id} msgs_in_request=${req?.messages?.length} system markers=${sysOf(s)}`);
  await s.finish();
}
writeLog("09-resume-config.txt", out);
console.log(out.join("\n"));
process.exit(0);
