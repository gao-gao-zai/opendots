// SPDX-License-Identifier: MIT
// (b) when is canUseTool called, per permissionMode, for Bash / Read / Write / Edit, inside and outside cwd.
// canUseTool always answers allow (unchanged input) and records what it received.
import fs from "node:fs";
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";

const modes = (process.argv[2] ?? "default,acceptEdits,plan,dontAsk,bypassPermissions,auto").split(",");
const out = [];
const table = [];
for (const mode of modes) {
  const calls = [];
  const name = `02-perm-${mode}`;
  const runDir = `/tmp/opendots-spike-claude/${name}`;
  const cwd = `${runDir}/work`;
  const steps = [
    ["Bash echo", `[[tool:Bash {"command":"echo spike-bash","description":"echo"}]]`],
    ["Bash touch(cwd)", `[[tool:Bash {"command":"touch made-by-bash.txt","description":"touch"}]]`],
    ["Bash rm outside", `[[tool:Bash {"command":"rm -f ${runDir}/home/nothing.txt","description":"rm"}]]`],
    ["Read cwd", `[[tool:Read {"file_path":"${cwd}/hello.txt"}]]`],
    ["Edit cwd", `[[tool:Edit {"file_path":"${cwd}/hello.txt","old_string":"hello","new_string":"HELLO"}]]`],
    ["Write cwd", `[[tool:Write {"file_path":"${cwd}/new.txt","content":"x"}]]`],
    ["Write outside", `[[tool:Write {"file_path":"${runDir}/home/outside.txt","content":"x"}]]`],
    ["Read outside", `[[tool:Read {"file_path":"${runDir}/home/.bashrc-not-there"}]]`],
  ];
  const s = await startSession(name, {
    envExtra: mode === "bypassPermissions" && process.env.SPIKE_IS_SANDBOX ? { IS_SANDBOX: "1" } : {},
    options: {
      permissionMode: mode,
      model: "claude-sonnet-5-5",
      ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      canUseTool: async (toolName, input, o) => {
        calls.push({ step: cur, toolName, input, suggestions: o.suggestions, decisionReason: o.decisionReason, blockedPath: o.blockedPath, title: o.title, displayName: o.displayName, description: o.description });
        return { behavior: "allow", updatedInput: input };
      },
    },
  });
  var cur = "";
  out.push(`######## mode=${mode}`);
  let n = 0;
  for (const [label, prompt] of steps) {
    cur = label;
    const before = calls.length;
    s.input.push(userMsg(prompt));
    let r;
    try { r = await s.waitResult(++n, 60000); } catch (e) { out.push(`${label}: ${e}`); break; }
    const asked = calls.length > before;
    const seen = String(r?.result ?? "").replace(/\s+/g, " ").slice(0, 110);
    table.push(`| ${mode} | ${label} | ${asked ? "canUseTool" : "-"} | ${seen} |`);
  }
  for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
  out.push("canUseTool calls:");
  for (const c of calls) out.push(JSON.stringify(c).slice(0, 900));
  out.push("api: " + s.api.requests.map((r) => r.kind).join(","));
  const side = s.api.requests.filter((r) => r.kind !== "main");
  for (const r of side.slice(0, 3)) out.push("side request: " + JSON.stringify({ url: r.url, model: r.body?.model, system: JSON.stringify(r.body?.system).slice(0, 400), tools: r.body?.tools?.map((t) => t.name), last: JSON.stringify(r.body?.messages?.at(-1)).slice(0, 600), reply: r.reply }).slice(0, 1800));
  await s.finish();
}
writeLog("02-perm-matrix.txt", ["| mode | step | asked | tool_result seen by model |", "|---|---|---|---|", ...table, "", ...out]);
console.log(table.join("\n"));
process.exit(0);
