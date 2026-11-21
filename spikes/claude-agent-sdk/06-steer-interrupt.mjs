// SPDX-License-Identifier: MIT
// (d) a second user message while a Bash tool is running, with priority next / now / later / none;
// (e) interrupt() while a tool runs and while the model is streaming. bypassPermissions so nothing asks
// (IS_SANDBOX=1 because this machine runs the spike as root).
import fs from "node:fs";
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";

const variants = (process.argv[2] ?? "next,now,later,none,interrupt-tool,interrupt-stream").split(",");
const out = [];
for (const v of variants) {
  const s = await startSession(`06-${v}`, {
    envExtra: { IS_SANDBOX: "1" },
    options: { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, model: "claude-sonnet-5-5" },
  });
  const cwd = s.run.dir + "/work";
  const t = () => Date.now() - s.t0;
  const marks = [];
  if (v === "interrupt-stream") {
    s.input.push(userMsg("[[slow:4000]] [[text:slow streamed answer]]"));
    await s.waitFor((m) => m.type === "system" && m.subtype === "init", 30000);
    await new Promise((r) => setTimeout(r, 1500));
    marks.push(`${t()}ms interrupt() called`);
    const rec = await s.q.interrupt();
    marks.push(`${t()}ms interrupt() resolved ${JSON.stringify(rec)}`);
  } else {
    s.input.push(userMsg(`[[tool:Bash {"command":"sleep 4; touch after-sleep.txt; echo slept","description":"slow"}]]`));
    await s.waitFor((m) => m.type === "assistant" && m.message.content.some((b) => b.type === "tool_use"), 30000);
    await new Promise((r) => setTimeout(r, 1000));
    if (v.startsWith("interrupt")) {
      marks.push(`${t()}ms interrupt() called`);
      const rec = await s.q.interrupt();
      marks.push(`${t()}ms interrupt() resolved ${JSON.stringify(rec)}`);
    } else {
      const extra = v === "none" ? {} : { priority: v };
      marks.push(`${t()}ms pushed steer priority=${v}`);
      s.input.push(userMsg(`STEER-${v.toUpperCase()} please also say banana`, { uuid: "11111111-1111-4111-8111-11111111111" + "1".repeat(1), ...extra }));
    }
  }
  await s.waitResult(1, 40000).catch((e) => marks.push(String(e)));
  // give a possible second result (queued message turned into its own turn) a moment
  await s.waitResult(2, 8000).catch(() => marks.push("(no second result within 8s)"));
  // after an interrupt, does the session still take a new turn?
  if (v.startsWith("interrupt")) {
    s.input.push(userMsg("[[text:alive after interrupt]]"));
    const n = s.msgs.filter((m) => m.type === "result").length + 1;
    await s.waitResult(n, 30000).catch((e) => marks.push(String(e)));
  }
  await new Promise((r) => setTimeout(r, v.startsWith("interrupt") ? 5000 : 0));
  out.push(`######## ${v}`);
  out.push(...marks);
  for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
  out.push("api requests:");
  for (const r of s.api.requests) {
    const last = r.body?.messages?.at(-1);
    const c = Array.isArray(last?.content) ? last.content.map((b) => b.type + (b.text ? ":" + JSON.stringify(b.text.slice(0, 70)) : b.type === "tool_result" ? ":" + JSON.stringify(String(typeof b.content === "string" ? b.content : JSON.stringify(b.content)).slice(0, 70)) : "")).join(" + ") : JSON.stringify(String(last?.content).slice(0, 80));
    out.push(`  ${r.t - s.t0}ms kind=${r.kind} msgs=${r.body?.messages?.length} last(${last?.role})=${c}${r.clientClosed ? ` clientClosedAt=${r.clientClosed - s.t0}ms` : ""}`);
  }
  out.push("after-sleep.txt exists (command not killed): " + fs.existsSync(cwd + "/after-sleep.txt"));
  await s.finish();
}
writeLog("06-steer-interrupt.txt", out);
console.log(out.join("\n").slice(0, 14000));
process.exit(0);
