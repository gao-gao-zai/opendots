// SPDX-License-Identifier: MIT
// Capture the raw SDK <-> CLI stdio (stream-json + control_request/control_response) to judge how
// much a fake CLI would have to implement. One approval, one steer, one interrupt.
import fs from "node:fs";
import { startSession, userMsg, writeLog, ROOT, CLAUDE_BIN } from "./lib.mjs";

const dir = `${ROOT}/10-wire-tee`;
fs.mkdirSync(dir, { recursive: true });
const wrapper = `${dir}/tee-wrapper.sh`;
fs.writeFileSync(wrapper, `#!/bin/sh\ntee '${dir}/stdin.jsonl' | '${CLAUDE_BIN}' "$@" | tee '${dir}/stdout.jsonl'\n`, { mode: 0o755 });
const s = await startSession("10-wire", {
  options: {
    permissionMode: "default",
    model: "claude-sonnet-5-5",
    pathToClaudeCodeExecutable: wrapper,
    canUseTool: async (t, input) => ({ behavior: "allow", updatedInput: input }),
  },
});
s.input.push(userMsg(`[[tool:Bash {"command":"sleep 2; touch x.txt","description":"t"}]]`));
await s.waitFor((m) => m.type === "assistant", 30000);
s.input.push(userMsg("steer while running", { priority: "next" }));
await s.waitResult(1, 60000);
s.input.push(userMsg(`[[tool:Bash {"command":"sleep 5","description":"t"}]]`));
await s.waitFor((m) => m.type === "user" && m.message.content?.[0]?.type === "tool_result" || m.type === "system" && m.subtype === "task_started", 30000).catch(() => {});
await s.q.interrupt();
await s.waitResult(2, 30000).catch(() => {});
await s.finish();
const summarize = (file) => {
  const counts = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    let j; try { j = JSON.parse(line); } catch { counts["<non-json>"] = (counts["<non-json>"] ?? 0) + 1; continue; }
    const k = j.type === "control_request" ? `control_request/${j.request?.subtype}` : j.type === "control_response" ? `control_response/${j.response?.subtype}` : j.type + (j.subtype ? "/" + j.subtype : "");
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
};
const out = ["SDK -> CLI (stdin):", JSON.stringify(summarize(`${dir}/stdin.jsonl`), null, 1), "CLI -> SDK (stdout):", JSON.stringify(summarize(`${dir}/stdout.jsonl`), null, 1)];
const lines = fs.readFileSync(`${dir}/stdin.jsonl`, "utf8").split("\n").filter(Boolean);
out.push("first SDK->CLI line (initialize):", lines[0].slice(0, 1500));
const cut = fs.readFileSync(`${dir}/stdout.jsonl`, "utf8").split("\n").filter((l) => l.includes('"can_use_tool"'))[0];
out.push("CLI->SDK can_use_tool request:", (cut ?? "").slice(0, 1500));
out.push("SDK->CLI answer:", (lines.find((l) => l.includes('"behavior"')) ?? "").slice(0, 800));
out.push("SDK->CLI interrupt:", (lines.find((l) => l.includes('"interrupt"')) ?? "").slice(0, 400));
writeLog("10-wire.txt", out);
console.log(out.join("\n"));
process.exit(0);
