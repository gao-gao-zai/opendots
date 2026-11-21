// SPDX-License-Identifier: MIT
// Does the CLI keep a path prefix in ANTHROPIC_BASE_URL (m4-spec 9.2 proxy: http://127.0.0.1:<port>/p/<entry>)?
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";
const s = await startSession("12-prefix", { baseUrlSuffix: "/p/rt-claude", options: { model: "claude-sonnet-5-5" } });
s.input.push(userMsg("[[text:prefix ok]]"));
await s.waitResult(1, 60000);
const out = s.msgs.filter((m) => m.type !== "stream_event").map(brief);
out.push("requests:", ...s.api.requests.map((r) => `${r.method} ${r.url} x-api-key=${r.headers["x-api-key"]} auth=${r.headers.authorization ?? "-"}`));
await s.finish();
writeLog("12-base-url-prefix.txt", out);
console.log(out.join("\n"));
process.exit(0);
