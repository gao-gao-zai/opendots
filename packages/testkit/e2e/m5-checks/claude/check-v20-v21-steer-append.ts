// SPDX-License-Identifier: GPL-3.0-or-later
// V20、V21（m5-spec 17.1）：
// - 带 client_composed 时，`next` 插话是否仍包成 "The user sent a new message while you were working" 的 system 消息（不带的也比一次）；
// - `shouldQuery: false` 的消息只写进记录、不发请求，下一条真正发请求的消息把它带上。
import fs from "node:fs";
import path from "node:path";
import { blocksOf, startFakeAnthropic, type FakeAnthropic, type Msg } from "./fake-anthropic.ts";
import { startFakeMcp, type FakeMcp } from "./fake-mcp.ts";
import { dotOptions, loadSdk, makeRun, runCheck, Session, sleep, writeJsonl, type Json } from "./harness.ts";

const TOKEN = "m5chk-dot-mcp-token";

function tail(msgs: Msg[] | undefined, n: number): Json[] {
  return (msgs ?? []).slice(-n).map((m) => ({ role: m.role, blocks: blocksOf(m).map((b) => ({ type: b.type, text: (b.text ?? (b.type === "tool_result" ? JSON.stringify(b.content) : "")).slice(0, 400) })) }));
}

async function waitMcpCall(mcp: FakeMcp, n: number, ms = 30_000): Promise<void> {
  const t0 = Date.now();
  while (mcp.calls.length < n) {
    if (Date.now() - t0 > ms) throw new Error("MCP call did not start");
    await sleep(50);
  }
}

async function steerCase(s: Session, api: FakeAnthropic, mcp: FakeMcp, label: string, composed: boolean, resultN: number): Promise<Json> {
  const callsBefore = mcp.calls.length;
  const reqsBefore = api.messages().length;
  const resultsBefore = s.results().length;
  s.push(`[[tool:mcp__opendots_dot__dot_slow {"text":"${label}"}]] ${label}`, { client_composed: true });
  await waitMcpCall(mcp, callsBefore + 1);
  const steerText = `STEER-${label}: please also check the inbox.`;
  s.push(steerText, { priority: "next", ...(composed ? { client_composed: true as const } : {}) });
  await s.waitResult(resultN);
  await sleep(1500);
  const reqs = api.messages().slice(reqsBefore);
  const withSteer = reqs.find((r) => JSON.stringify(r.body?.messages ?? []).includes(steerText));
  const call = mcp.calls[callsBefore]!;
  const steerMsg = (withSteer?.body?.messages ?? []).find((m) => JSON.stringify(m).includes(steerText));
  return {
    label,
    composed,
    requests: reqs.length,
    results: s.results().length - resultsBefore,
    mcpCallAborted: !!call.aborted,
    mcpCallMs: (call.endedAt ?? 0) - call.startedAt,
    steerRequestIndex: withSteer ? reqs.indexOf(withSteer) : null,
    steerMessage: steerMsg ? { role: steerMsg.role, text: blocksOf(steerMsg).map((b) => b.text ?? "").join("\n").slice(0, 600) } : null,
    steerRequestTail: tail(withSteer?.body?.messages, 3),
  };
}

await runCheck("v20-v21-steer-append", async () => {
  const sdk = await loadSdk();
  const run = makeRun("v20-v21");
  const api = await startFakeAnthropic();
  const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "dot_slow", delayMs: 4000 }, { name: "dot_echo" }] });
  const opts = dotOptions({ run, apiUrl: api.url, mcp: { url: mcp.url, token: TOKEN, tools: ["dot_slow", "dot_echo"] } });
  const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
  const out: Json = {};
  s.push("[[text:warm-up]]", { client_composed: true });
  await s.waitResult(1);
  out.steerComposed = await steerCase(s, api, mcp, "C", true, 2);
  out.steerPlain = await steerCase(s, api, mcp, "P", false, 3);

  // V21：shouldQuery: false
  const reqsBefore = api.messages().length;
  const msgsBefore = s.msgs.length;
  s.push("APPEND-ONLY-TEXT-1 (state board goes here)", { client_composed: true, shouldQuery: false, uuid: "00000000-0000-4000-8000-0000000000a1" });
  await sleep(4000);
  const afterAppend = { requests: api.messages().length - reqsBefore, sdkMessages: s.msgs.slice(msgsBefore).map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ""}`) };
  s.push("APPEND-ONLY-TEXT-2", { client_composed: true, shouldQuery: false });
  await sleep(2000);
  const resultsBefore = s.results().length;
  s.push("REAL-NEXT [[text:after-append]]", { client_composed: true });
  await s.waitResult(resultsBefore + 1);
  const reqs = api.messages().slice(reqsBefore);
  const real = reqs.find((r) => JSON.stringify(r.body?.messages ?? []).includes("REAL-NEXT"));
  await s.close();
  const projects = path.join(run.config, "projects");
  const transcripts = fs.existsSync(projects) ? (fs.readdirSync(projects, { recursive: true }) as string[]).filter((f) => String(f).endsWith(".jsonl")) : [];
  const transcriptText = transcripts.map((f) => fs.readFileSync(path.join(projects, f), "utf8")).join("\n");
  out.append = {
    afterFirstAppend: afterAppend,
    requestsUntilReal: reqs.indexOf(real!) + 1,
    realRequestTail: tail(real?.body?.messages, 4),
    appendInTranscript: transcriptText.includes("APPEND-ONLY-TEXT-1"),
    transcriptEntriesWithAppend: transcriptText
      .split("\n")
      .filter((l) => l.includes("APPEND-ONLY-TEXT"))
      .map((l) => {
        const j = JSON.parse(l) as Json;
        return { type: j.type, isMeta: j.isMeta, uuid: j.uuid, keys: Object.keys(j).sort().join(",") };
      }),
  };
  writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
  await api.close();
  await mcp.close();
  return out;
});
