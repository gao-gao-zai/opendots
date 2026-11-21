// SPDX-License-Identifier: MIT
// (a) init message, (j) first requests, (l) files + outbound connections. One plain text turn, then a second turn.
import fs from "node:fs";
import { execSync } from "node:child_process";
import { startSession, userMsg, brief, writeLog, apiSummary } from "./lib.mjs";

const s = await startSession("01-init", { options: { permissionMode: "default", model: "claude-sonnet-5-5" } });
s.input.push(userMsg("[[text:hello from fake model]] first turn"));
await s.waitResult(1, 60000);
s.input.push(userMsg("second turn please"));
await s.waitResult(2, 60000);
const init = s.msgs.find((m) => m.type === "system" && m.subtype === "init");
const out = [];
out.push("== messages"); for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
out.push("== stream_event types: " + [...new Set(s.msgs.filter((m) => m.type === "stream_event").map((m) => m.event.type))].join(","));
out.push("== init (full)"); out.push(JSON.stringify(init, null, 1));
out.push("== supportedModels"); try { out.push(JSON.stringify(await s.q.supportedModels()).slice(0, 1500)); } catch (e) { out.push("ERR " + e); }
out.push("== accountInfo"); try { out.push(JSON.stringify(await s.q.accountInfo())); } catch (e) { out.push("ERR " + e); }
out.push("== mcpServerStatus"); try { out.push(JSON.stringify(await s.q.mcpServerStatus())); } catch (e) { out.push("ERR " + e); }
out.push("== initializationResult keys"); try { const r = await s.q.initializationResult(); out.push(Object.keys(r).join(",")); out.push(JSON.stringify(r).slice(0, 2500)); } catch (e) { out.push("ERR " + e); }
out.push("== api requests"); out.push(...apiSummary(s.api));
await s.finish();
out.push("== argv"); out.push(fs.readFileSync(s.run.dir + "/argv.txt", "utf8"));
out.push("== files written under run dir"); out.push(execSync(`cd ${s.run.dir} && find home config tmp -type f | sort`).toString());
out.push("== connect() syscalls (non-unix)"); out.push(execSync(`grep -v 'AF_UNIX\\|AF_NETLINK' ${s.run.dir}/strace.txt | sed -E 's/^[0-9]+ +//' | sort | uniq -c | sort -rn | head -40 || true`).toString());
out.push("== stderr"); out.push(s.stderr.join("").slice(0, 3000));
writeLog("01-init.txt", out);
// keep full request bodies of the first main requests for (j)
const mains = s.api.requests.filter((r) => r.url.startsWith("/v1/messages") && r.body?.tools?.length);
fs.writeFileSync(s.run.dir + "/main-requests.json", JSON.stringify(mains.slice(0, 3), null, 1));
console.log(out.join("\n").slice(0, 12000));
process.exit(0);
