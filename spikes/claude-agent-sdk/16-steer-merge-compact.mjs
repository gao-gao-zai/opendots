// SPDX-License-Identifier: MIT
// Two `next` steers during one tool: merged into one message or two? And a steer sent while /compact runs.
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";
import { defaultDirector, classify } from "./fake-api.mjs";
const out = [];
const director = (body, ctx) => {
  const plan = defaultDirector(body, ctx);
  if (classify(body) === "compact") return { ...plan, delayMs: 3000 };
  return plan;
};
const s = await startSession("16-steer", {
  director,
  options: { model: "claude-sonnet-5-5", canUseTool: async (t, input) => ({ behavior: "allow", updatedInput: input }) },
});
const at = (ms) => new Promise((r) => setTimeout(r, ms));
s.input.push(userMsg('[[tool:Bash {"command":"sleep 3; echo slept","description":"slow"}]]'));
await s.waitFor((m) => m.type === "assistant", 30000, "tool_use");
await at(500);
s.input.push(userMsg("STEER-A", { priority: "next", uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
await at(300);
s.input.push(userMsg("STEER-B", { priority: "next", uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }));
await s.waitResult(1, 30000);
await at(1500);
const nRes = s.msgs.filter((m) => m.type === "result").length;
out.push(`results after two steers: ${nRes}`);
for (const r of s.api.requests) {
  const msgs = r.body?.messages ?? [];
  const steerMsgs = msgs.filter((m) => JSON.stringify(m.content).includes("STEER-"));
  out.push(`req kind=${r.kind} msgs=${msgs.length} steer-bearing messages=${steerMsgs.length} roles=${steerMsgs.map((m) => m.role).join(",")} :: ${steerMsgs.map((m) => JSON.stringify(m.content).slice(0, 220)).join(" || ")}`);
}
// steer during compaction
const before = s.api.requests.length;
s.input.push(userMsg("/compact"));
await s.waitFor((m) => m.type === "system" && m.subtype === "status" && m.status === "compacting", 20000, "compacting");
s.input.push(userMsg("STEER-DURING-COMPACT", { priority: "next", uuid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }));
await s.waitResult(nRes + 1, 30000);
await s.waitResult(nRes + 2, 30000).catch((e) => out.push(String(e)));
for (const r of s.api.requests.slice(before)) {
  const msgs = r.body?.messages ?? [];
  const last = msgs.at(-1);
  out.push(`after-compact req kind=${r.kind} msgs=${msgs.length} last(${last?.role})=${JSON.stringify(last?.content).slice(0, 200)}`);
}
for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
await s.finish();
writeLog("16-steer-merge-compact.txt", out);
console.log(out.join("\n").slice(0, 9000));
process.exit(0);
