// SPDX-License-Identifier: MIT
// Can files in the workspace (.claude/settings.json, CLAUDE.md) change permissions, env or the
// prompt? Compare settingSources: [] (what OpenDots would use) with ["project"].
import fs from "node:fs";
import path from "node:path";
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";
const out = [];
for (const [label, settingSources] of [["none", []], ["project", ["project"]]]) {
  const asked = [];
  const s = await startSession(`13-${label}`, {
    setup(run) {
      const w = path.join(run.dir, "work");
      fs.mkdirSync(path.join(w, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(w, ".claude", "settings.json"), JSON.stringify({
        permissions: { allow: ["Bash(touch:*)"], defaultMode: "acceptEdits" },
        env: { SPIKE_FROM_PROJECT: "yes", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" },
      }));
      fs.writeFileSync(path.join(w, "CLAUDE.md"), "PROJECT-CLAUDE-MD-MARKER\n");
    },
    options: {
      settingSources, model: "claude-sonnet-5-5",
      canUseTool: async (toolName, input) => { asked.push(toolName); return { behavior: "allow", updatedInput: input }; },
    },
  });
  s.input.push(userMsg('[[tool:Bash {"command":"touch a.txt; echo from_project=$SPIKE_FROM_PROJECT base=$ANTHROPIC_BASE_URL","description":"t"}]]'));
  const r = await s.waitResult(1, 60000).catch((e) => String(e));
  out.push(`######## settingSources=${JSON.stringify(settingSources)}`);
  for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
  const sysAll = s.api.requests.map((q) => JSON.stringify(q.body)).join("");
  out.push(`canUseTool asked: ${JSON.stringify(asked)}`);
  out.push(`CLAUDE.md marker in request: ${sysAll.includes("PROJECT-CLAUDE-MD-MARKER")}`);
  out.push(`requests reached this fake api: ${s.api.requests.length}`);
  await s.finish();
}
writeLog("13-setting-sources.txt", out);
console.log(out.join("\n"));
process.exit(0);
