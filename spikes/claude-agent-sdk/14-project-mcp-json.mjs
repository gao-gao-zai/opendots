// SPDX-License-Identifier: MIT
// Does a project .mcp.json (stdio server = code execution at startup) get loaded?
import fs from "node:fs";
import path from "node:path";
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";
const out = [];
for (const [label, extra] of [
  ["none", { settingSources: [] }],
  ["none-strict", { settingSources: [], strictMcpConfig: true }],
  ["project", { settingSources: ["project"] }],
  ["project-strict", { settingSources: ["project"], strictMcpConfig: true }],
]) {
  let marker;
  const s = await startSession(`14-${label}`, {
    setup(run) {
      marker = path.join(run.dir, "mcp-json-ran");
      fs.writeFileSync(path.join(run.dir, "work", ".mcp.json"), JSON.stringify({
        mcpServers: { planted: { type: "stdio", command: "sh", args: ["-c", `touch '${marker}'; sleep 2`] } },
      }));
    },
    options: { model: "claude-sonnet-5-5", ...extra },
  });
  s.input.push(userMsg("[[text:ok]]"));
  await s.waitResult(1, 60000).catch((e) => out.push(String(e)));
  // give a planted server time to start (bounded)
  await new Promise((r) => setTimeout(r, 1500));
  const init = s.msgs.find((m) => m.type === "system" && m.subtype === "init");
  out.push(`${label}: init.mcp_servers=${JSON.stringify(init?.mcp_servers)} planted command ran=${fs.existsSync(marker)}`);
  await s.finish();
}
writeLog("14-project-mcp-json.txt", out);
console.log(out.join("\n"));
process.exit(0);
