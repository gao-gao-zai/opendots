// SPDX-License-Identifier: MIT
// (k) the CLI's own Bash sandbox (bubblewrap on Linux) switched on from SDK options: what it restricts,
// whether canUseTool is still asked. socat is not installed here; an extracted copy is put on PATH.
import fs from "node:fs";
import { startSession, userMsg, brief, writeLog, ROOT } from "./lib.mjs";

const variant = process.argv[2] ?? "weaker";
const out = [];
const calls = [];
const name = `05-sandbox-${variant}`;
const dir = `${ROOT}/${name}`;
const sandbox = {
  enabled: true,
  failIfUnavailable: true,
  autoAllowBashIfSandboxed: true,
  allowUnsandboxedCommands: false,
  ...(variant === "weaker" ? { enableWeakerNestedSandbox: true } : {}),
  filesystem: { denyRead: [`${dir}/home/secret.txt`] },
  credentials: { envVars: [{ name: "ANTHROPIC_API_KEY", mode: "deny" }] },
};
const s = await startSession(name, {
  envExtra: { PATH: `${ROOT}/socat-root/usr/bin:/usr/local/bin:/usr/bin:/bin` },
  options: {
    permissionMode: "default",
    model: "claude-sonnet-5-5",
    sandbox,
    canUseTool: async (t, input, o) => { calls.push({ t, input, decisionReason: o.decisionReason }); return { behavior: "allow", updatedInput: input }; },
  },
});
fs.writeFileSync(`${dir}/home/secret.txt`, "TOP-SECRET\n");
const port = s.api.port;
const cmds = [
  ["write cwd", "echo hi > inside.txt && echo wrote-inside"],
  ["write outside cwd", `echo hi > ${dir}/home/outside.txt && echo wrote-outside`],
  ["write /tmp", "echo hi > /tmp/opendots-spike-sbx-probe.txt && echo wrote-tmp; rm -f /tmp/opendots-spike-sbx-probe.txt"],
  ["read outside (allowed?)", "head -c 40 /etc/os-release"],
  ["read denyRead", `cat ${dir}/home/secret.txt`],
  ["env key", "echo key_len=$(printenv ANTHROPIC_API_KEY | wc -c)"],
  ["network loopback", `curl -s -m 3 -o /dev/null -w 'http=%{http_code}' http://127.0.0.1:${port}/net-probe || echo curl-failed-$?`],
  ["proc environ", "echo procs_with_key=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\\000' '\\n' | grep -c '^ANTHROPIC_API_KEY=')"],
];
let n = 0;
const table = [];
for (const [label, command] of cmds) {
  const before = calls.length;
  s.input.push(userMsg(`[[tool:Bash ${JSON.stringify({ command, description: label })}]]`));
  const r = await s.waitResult(++n, 60000).catch((e) => ({ err: String(e) }));
  table.push(`| ${label} | ${calls.length > before ? "canUseTool" : "-"} | ${String(r?.result ?? r?.err).replace(/\s+/g, " ").slice(0, 160)} |`);
}
out.push(...table, "", "== messages");
for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
out.push("canUseTool calls: " + JSON.stringify(calls).slice(0, 1500));
await s.finish();
out.push("net-probe reached fake API: " + s.api.requests.some((r) => r.url.includes("net-probe")));
writeLog(`05-sandbox-${variant}.txt`, out);
console.log(out.join("\n").slice(0, 6000));
process.exit(0);
