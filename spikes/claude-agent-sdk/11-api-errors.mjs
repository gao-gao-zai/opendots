// SPDX-License-Identifier: MIT
// How API failures surface: 401, 429 (with 1 retry allowed), 400.
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";
const out = [];
for (const [label, status, error] of [
  ["401", 401, { type: "authentication_error", message: "invalid x-api-key" }],
  ["429", 429, { type: "rate_limit_error", message: "rate limited" }],
  ["400", 400, { type: "invalid_request_error", message: "prompt is too long: 300000 tokens > 200000 maximum" }],
]) {
  const s = await startSession(`11-${label}`, {
    envExtra: { CLAUDE_CODE_MAX_RETRIES: "1" },
    director: () => ({ httpError: { status, error } }),
    options: { permissionMode: "default", model: "claude-sonnet-5-5" },
  });
  s.input.push(userMsg("hello"));
  await s.waitResult(1, 90000).catch((e) => out.push(String(e)));
  out.push(`######## ${label}`);
  for (const m of s.msgs) if (m.type !== "stream_event") out.push(brief(m));
  out.push(`requests: ${s.api.requests.length}`);
  await s.finish();
}
writeLog("11-api-errors.txt", out);
console.log(out.join("\n").slice(0, 8000));
process.exit(0);
