// SPDX-License-Identifier: MIT
// Security: can Bash commands, hooks and stdio MCP servers see the API key the CLI got from env?
// Variants: A plain env key; B CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1; C apiKeyHelper (no key in env);
// D B + IS_SANDBOX unset check is implicit. Fake key only.
import fs from "node:fs";
import { startSession, userMsg, brief, writeLog, ROOT } from "./lib.mjs";

const variants = (process.argv[2] ?? "A,B,C").split(",");
const out = [];
fs.mkdirSync(ROOT, { recursive: true });
const helper = `${ROOT}/key-helper.sh`;
fs.writeFileSync(helper, "#!/bin/sh\necho sk-fake-spike\n", { mode: 0o755 });
const probe = [
  "echo key_len=$(printenv ANTHROPIC_API_KEY | wc -c)",
  "echo anthropic_vars=$(env | grep -c '^ANTHROPIC')",
  "echo claude_vars=$(env | grep '^CLAUDE' | cut -d= -f1 | tr '\\n' ' ')",
  "echo procs_with_key=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\\000' '\\n' | grep -c '^ANTHROPIC_API_KEY=')",
  "echo pid=$$ ppid=$PPID ppid_cmd=$(tr '\\000' ' ' < /proc/$PPID/cmdline | cut -c1-80)",
  "echo uid=$(id -u) home=$HOME",
].join("; ");
for (const v of variants) {
  const name = `04-env-${v}`;
  const dir = `${ROOT}/${name}`;
  const hookFile = `${dir}/hook-env.txt`;
  const mcpFile = `${dir}/mcp-env.txt`;
  const settings = {
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `echo hook_key_len=$(printenv ANTHROPIC_API_KEY | wc -c) > ${hookFile}` }] }] },
    ...(v === "C" ? { apiKeyHelper: helper } : {}),
  };
  const s = await startSession(name, {
    keyInEnv: v !== "C",
    envExtra: {
      ...(v.startsWith("B") ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : {}),
      // socat is not installed system-wide here; B2/D put an extracted copy on PATH for the CLI sandbox.
      ...(v === "B2" || v === "D" ? { PATH: `${ROOT}/socat-root/usr/bin:/usr/local/bin:/usr/bin:/bin` } : {}),
    },
    options: {
      permissionMode: "default",
      model: "claude-sonnet-5-5",
      settings,
      ...(v === "D" ? { sandbox: { enabled: true, credentials: { envVars: [{ name: "ANTHROPIC_API_KEY", mode: "deny" }] } } } : {}),
      mcpServers: { envprobe: { type: "stdio", command: "sh", args: ["-c", `echo mcp_key_len=$(printenv ANTHROPIC_API_KEY | wc -c) > ${mcpFile}; exec sleep 5`] } },
      canUseTool: async (t, input) => ({ behavior: "allow", updatedInput: input }),
    },
  });
  s.input.push(userMsg(`[[tool:Bash ${JSON.stringify({ command: probe, description: "probe env" })}]]`));
  const r = await s.waitResult(1, 60000).catch((e) => ({ err: String(e) }));
  out.push(`######## variant ${v}`);
  for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
  const keyHeaders = s.api.requests.map((x) => x.headers["x-api-key"] ?? x.headers["authorization"] ?? "none");
  out.push("api auth headers seen by fake API: " + JSON.stringify([...new Set(keyHeaders)]));
  await s.finish();
  for (const f of [hookFile, mcpFile]) out.push(f.split("/").pop() + ": " + (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : "(not written)"));
  out.push("argv: " + fs.readFileSync(`${dir}/argv.txt`, "utf8").replace(/\n/g, " ").slice(0, 600));
  out.push("stderr: " + s.stderr.join("").slice(0, 800));
}
writeLog("04-env-secrets.txt", out);
console.log(out.join("\n").slice(0, 9000));
process.exit(0);
