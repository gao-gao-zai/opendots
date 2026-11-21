// SPDX-License-Identifier: MIT
// (c) what each canUseTool answer does: deny, deny+interrupt, allow with updatedInput, allow with
// updatedPermissions (session rule, setMode). permissionMode=default.
import fs from "node:fs";
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";

const out = [];
const calls = [];
const answers = {
  deny: () => ({ behavior: "deny", message: "OpenDots: the user declined this command." }),
  denyInterrupt: () => ({ behavior: "deny", message: "OpenDots: declined and stop.", interrupt: true }),
  rewrite: (input) => ({ behavior: "allow", updatedInput: { ...input, command: "touch c-rewritten.txt" } }),
  sessionRule: (input) => ({ behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "touch d.txt" }], behavior: "allow", destination: "session" }] }),
  setMode: (input) => ({ behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] }),
  allow: (input) => ({ behavior: "allow", updatedInput: input }),
};
let policy = "allow";
const s = await startSession("03-decisions", {
  options: {
    permissionMode: "default",
    model: "claude-sonnet-5-5",
    canUseTool: async (toolName, input, o) => {
      calls.push({ policy, toolName, input });
      return answers[policy](input);
    },
  },
});
const cwd = s.run.dir + "/work";
const steps = [
  ["deny", `[[tool:Bash {"command":"touch a.txt","description":"t"}]]`],
  ["denyInterrupt", `[[tool:Bash {"command":"touch b.txt","description":"t"}]]`],
  ["rewrite", `[[tool:Bash {"command":"touch c.txt","description":"t"}]]`],
  ["sessionRule", `[[tool:Bash {"command":"touch d.txt","description":"t"}]]`],
  ["deny", `[[tool:Bash {"command":"touch d.txt","description":"same command again"}]]`],
  ["setMode", `[[tool:Write {"file_path":"${cwd}/w1.txt","content":"1"}]]`],
  ["deny", `[[tool:Write {"file_path":"${cwd}/w2.txt","content":"2"}]]`],
];
let n = 0;
for (const [p, prompt] of steps) {
  policy = p;
  const before = calls.length;
  s.input.push(userMsg(prompt));
  const r = await s.waitResult(++n, 60000).catch((e) => ({ err: String(e) }));
  out.push(`## policy=${p} asked=${calls.length > before} -> ${r?.err ?? brief(r)}`);
}
out.push("files in cwd: " + fs.readdirSync(cwd).join(","));
out.push("== messages");
for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
out.push("== what the model received after deny (last user message of request after first tool_use)");
for (const r of s.api.requests) {
  const last = r.body?.messages?.at(-1);
  if (last?.role === "user" && Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result")) out.push(JSON.stringify(last.content).slice(0, 700));
}
await s.finish();
writeLog("03-decisions.txt", out);
console.log(out.join("\n").slice(0, 9000));
process.exit(0);
