// SPDX-License-Identifier: MIT
// Which Bash commands does the CLI itself auto-allow (no canUseTool) in default / acceptEdits / dontAsk?
// canUseTool answers deny, so nothing that asks actually runs.
import { startSession, userMsg, writeLog } from "./lib.mjs";
const modes = (process.argv[2] ?? "default,acceptEdits,dontAsk").split(",");
const table = [];
for (const mode of modes) {
  const runDir = `/tmp/opendots-spike-claude/15-${mode}`;
  const cmds = [
    "cat hello.txt", "cat /etc/hostname", `cat ${runDir}/home/.profile-none`, "ls /", "grep -r hello .",
    "git status", "env", "find / -maxdepth 1 -name etc", "python3 -c 'print(1)'", "curl -s -m 2 http://127.0.0.1:9/",
    "echo hi > out.txt", "mkdir newdir", "sed -i s/hello/HI/ hello.txt", "rm -f nothing.txt", `touch ${runDir}/home/x`,
  ];
  const calls = [];
  let cur = "";
  const s = await startSession(`15-${mode}`, {
    options: {
      permissionMode: mode, model: "claude-sonnet-5-5",
      canUseTool: async (toolName, input) => { calls.push(cur); return { behavior: "deny", message: "host denied" }; },
    },
  });
  let n = 0;
  for (const c of cmds) {
    cur = c;
    const before = calls.length;
    s.input.push(userMsg(`[[tool:Bash ${JSON.stringify({ command: c, description: "probe" })}]]`));
    const r = await s.waitResult(++n, 60000);
    const res = String(r?.result ?? "").replace(/\s+/g, " ");
    const how = calls.length > before ? "asked" : /denied because Claude Code is running in don't ask mode/.test(res) ? "denied(dontAsk)" : /ERR:/.test(res) ? "auto-ran(err)" : "auto-ran";
    table.push(`| ${mode} | \`${c}\` | ${how} | ${res.slice(0, 90)} |`);
  }
  await s.finish();
}
writeLog("15-bash-classes.txt", ["| mode | command | outcome | tool_result |", "|---|---|---|---|", ...table]);
console.log(table.join("\n"));
process.exit(0);
