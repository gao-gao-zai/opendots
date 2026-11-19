// SPDX-License-Identifier: GPL-3.0-or-later
// V26、V27（m5-spec 17.1、2.11、4.7、4.10）：
// - 各轮之间、关掉再恢复、杀掉再恢复前后，system 和 tools 是否一字不差（计费头除外），messages 是否只在后面追加；
// - Dot 模式下 CLI 自己加进请求的内容有多少字（换算成 baseOverheadTokens 的估算）；
// - 杀掉 CLI 时正好有 MCP 工具在跑：记录里留下什么，恢复后下一次请求是否合法（tool_use 和 tool_result 成对）。
// CLI 用一个包装脚本启动，脚本把自己的 PID 记下来再 exec 真的 CLI，这样能精确地只杀它。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { blocksOf, startFakeAnthropic, type FakeRequest, type Msg } from "./fake-anthropic.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { bundledCli, dotOptions, DOT_SYSTEM_PROMPT, loadSdk, makeRun, runCheck, Session, sleep, writeJsonl, type Json } from "./harness.ts";

const TOKEN = "m5chk-dot-mcp-token";

/** 和 server/src/dot/stream.ts 的 estimateTextTokens 一样：ASCII 3 个字符一个 token，其他字符一个一个。 */
function est(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3) + other;
}

function strip(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v ?? null, (k, x) => (k === "cache_control" ? undefined : x)));
}

function sysNoBilling(r: FakeRequest): string {
  const s = Array.isArray(r.body?.system) ? (r.body!.system as { text?: string }[]) : [];
  return JSON.stringify(strip(s.filter((b) => !(b.text ?? "").startsWith("x-anthropic-billing-header"))));
}

function billing(r: FakeRequest): string {
  const s = Array.isArray(r.body?.system) ? (r.body!.system as { text?: string }[]) : [];
  return s.find((b) => (b.text ?? "").startsWith("x-anthropic-billing-header"))?.text ?? "";
}

/** b 的 messages 是不是以 a 的 messages 开头（去掉 cache_control 比）；不是的话第一处不同在哪。 */
function prefixCheck(a: FakeRequest, b: FakeRequest): Json {
  const am = (strip(a.body?.messages) as Msg[]) ?? [];
  const bm = (strip(b.body?.messages) as Msg[]) ?? [];
  for (let i = 0; i < am.length; i++) {
    const x = JSON.stringify(am[i]);
    const y = JSON.stringify(bm[i] ?? null);
    if (x !== y) {
      // 最后一条可能在 b 里被追加了块
      const ab = blocksOf(am[i]).map((z) => JSON.stringify(z));
      const bb = blocksOf(bm[i]).map((z) => JSON.stringify(z));
      const blocksPrefix = i === am.length - 1 && am[i]!.role === bm[i]?.role && ab.every((z, j) => z === bb[j]);
      return { isPrefix: blocksPrefix, firstDiffMessage: i, of: am.length, lastMessageExtended: blocksPrefix, a: x.slice(0, 300), b: y.slice(0, 300) };
    }
  }
  return { isPrefix: true, aLen: am.length, bLen: bm.length };
}

function pairing(r: FakeRequest | undefined): Json {
  const msgs = r?.body?.messages ?? [];
  const problems: string[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const uses = blocksOf(msgs[i]).filter((b) => b.type === "tool_use");
    if (!uses.length) continue;
    const next = msgs[i + 1];
    const results = next && next.role === "user" ? blocksOf(next).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id) : [];
    for (const u of uses) if (!results.includes(u.id)) problems.push(`tool_use ${u.id} (${u.name}) at message ${i} has no tool_result in message ${i + 1}`);
  }
  return { ok: problems.length === 0, problems };
}

await runCheck("v26-v27-resume", async () => {
  const sdk = await loadSdk();
  const run = makeRun("v26");
  const pidFile = path.join(run.dir, "cli.pids");
  const wrapper = path.join(run.dir, "claude-wrapper.sh");
  fs.writeFileSync(wrapper, `#!/bin/sh\necho $$ >> '${pidFile}'\nexec '${bundledCli()}' "$@"\n`, { mode: 0o755 });
  const api = await startFakeAnthropic();
  const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "dot_echo" }, { name: "dot_slow", delayMs: 8000 }] });
  const mcpOpt = { url: mcp.url, token: TOKEN, tools: ["dot_echo", "dot_slow"] };
  const sessionId = randomUUID();
  const base = (resume?: string) => {
    const o = dotOptions({ run, apiUrl: api.url, mcp: mcpOpt, sessionId: resume ? undefined : sessionId, resume });
    o.pathToClaudeCodeExecutable = wrapper;
    return o;
  };
  const out: Json = { sessionId };
  const marks: Record<string, number> = {};

  // A：三轮（文字、调工具、文字），正常关掉
  const a = new Session(sdk, base(), path.join(run.dir, "messages-a.jsonl"));
  a.push("Turn one. [[text:a1]] A1TAG", { client_composed: true });
  await a.waitResult(1);
  a.push('Turn two. [[tool:mcp__opendots_dot__dot_echo {"text":"x"}]] A2TAG', { client_composed: true });
  await a.waitResult(2);
  a.push("Turn three. [[text:a3]] A3TAG", { client_composed: true });
  await a.waitResult(3);
  await a.close();
  marks.afterA = api.messages().length;

  // B：恢复，一轮文字；再一轮调慢工具，工具跑到一半杀掉 CLI
  const b = new Session(sdk, base(sessionId), path.join(run.dir, "messages-b.jsonl"));
  b.push("Turn four after resume. [[text:b4]] B4TAG", { client_composed: true });
  await b.waitResult(1);
  marks.afterB4 = api.messages().length;
  const callsBefore = mcp.calls.length;
  b.push('Turn five, slow tool. [[tool:mcp__opendots_dot__dot_slow {"text":"slow"}]] B5TAG', { client_composed: true });
  const t0 = Date.now();
  while (mcp.calls.length <= callsBefore && Date.now() - t0 < 30_000) await sleep(50);
  await sleep(500);
  const pids = fs.readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  const pid = pids.at(-1)!;
  process.kill(pid, "SIGKILL");
  const killedAt = Date.now();
  while (!b.done && Date.now() - killedAt < 15_000) await sleep(100);
  await sleep(1000);
  const slowCall = mcp.calls[callsBefore];
  out.kill = {
    pid,
    allPids: pids,
    sdkMessagesAfterKill: b.msgs.filter((m) => m.dt >= killedAt - b.t0).map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ""}`),
    pumpError: String(b.error ?? "").slice(0, 300),
    mcpCall: slowCall ? { aborted: !!slowCall.aborted, ranMs: (slowCall.endedAt ?? Date.now()) - slowCall.startedAt } : null,
  };
  await b.close();
  marks.afterB = api.messages().length;

  // 记录文件在杀掉之后的样子
  const projects = path.join(run.config, "projects");
  const files = (fs.readdirSync(projects, { recursive: true }) as string[]).filter((f) => String(f).endsWith(`${sessionId}.jsonl`));
  const transcript = files.length ? fs.readFileSync(path.join(projects, files[0]!), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Json) : [];
  out.transcriptAfterKill = {
    file: files[0] ?? null,
    entries: transcript.length,
    tail: transcript.slice(-6).map((e) => {
      const m = e.message as Msg | undefined;
      return { type: e.type, role: m?.role, blocks: m ? blocksOf(m).map((x) => `${x.type}${x.name ? `:${x.name}` : ""}${x.tool_use_id ? `:${x.tool_use_id}` : ""}${x.id ? `:${x.id}` : ""}`) : undefined };
    }),
  };

  // C：杀掉之后恢复，发一句话
  const c = new Session(sdk, base(sessionId), path.join(run.dir, "messages-c.jsonl"));
  c.push("Turn six after kill. [[text:c6]] C6TAG", { client_composed: true });
  const rc = await c.waitResult(1, 90_000);
  const firstTypes = c.msgs.slice(0, c.msgs.indexOf(rc) + 1).map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ""}`);
  await c.close();
  const main = api.messages().filter((r) => r.kind === "main");
  const c6 = main.find((r) => JSON.stringify(r.body?.messages ?? []).includes("C6TAG"));
  const slowUse = c6?.body?.messages?.flatMap((m) => blocksOf(m)).find((x) => x.type === "tool_use" && x.name === "mcp__opendots_dot__dot_slow");
  const slowResult = c6?.body?.messages?.flatMap((m) => blocksOf(m)).find((x) => x.type === "tool_result" && x.tool_use_id === slowUse?.id);
  out.afterKillResume = {
    result: { subtype: rc.subtype, is_error: rc.is_error, text: String(rc.result ?? "").slice(0, 200) },
    sdkMessagesUntilResult: firstTypes,
    pairing: pairing(c6),
    slowToolUseInRequest: !!slowUse,
    slowToolResult: slowResult ? JSON.stringify(slowResult.content).slice(0, 300) : null,
    lastMessages: (c6?.body?.messages ?? []).slice(-4).map((m) => ({ role: m.role, blocks: blocksOf(m).map((x) => `${x.type}:${(x.text ?? JSON.stringify(x.content ?? x.input ?? "")).slice(0, 160)}`) })),
  };

  // V26：system、tools、messages 前缀
  const sys0 = sysNoBilling(main[0]!);
  const tools0 = JSON.stringify(strip(main[0]!.body?.tools));
  out.v26 = {
    mainRequests: main.length,
    systemIdentical: main.map((r) => sysNoBilling(r) === sys0),
    toolsIdentical: main.map((r) => JSON.stringify(strip(r.body?.tools)) === tools0),
    billingHeaders: [...new Set(main.map(billing))],
    prefix: main.slice(1).map((r, i) => ({ from: i, to: i + 1, ...prefixCheck(main[i]!, r) })),
    environmentMessages: [...new Set(main.map((r) => JSON.stringify((r.body?.messages ?? []).filter((m) => m.role === "system").map((m) => blocksOf(m).map((x) => (x.text ?? "").length)))))],
  };

  // baseOverheadTokens：第一条请求里 CLI 自己加的内容
  const r0 = main[0]!;
  const sysBlocks = ((r0.body?.system ?? []) as { text?: string }[]).map((x) => x.text ?? "");
  const cliSystem = sysBlocks.filter((t) => t !== DOT_SYSTEM_PROMPT);
  const sysMsgs = (r0.body?.messages ?? []).filter((m) => m.role === "system").flatMap((m) => blocksOf(m).map((x) => x.text ?? ""));
  const toolsJson = JSON.stringify(r0.body?.tools ?? []);
  const mcpToolsJson = JSON.stringify(mcp.listedTools);
  const otherFields = { ...(r0.body ?? {}) } as Json;
  for (const k of ["system", "messages", "tools"]) delete otherFields[k];
  out.overhead = {
    cliSystemBlocks: cliSystem.map((t) => ({ chars: t.length, est: est(t), head: t.slice(0, 80) })),
    environmentMessage: sysMsgs.map((t) => ({ chars: t.length, est: est(t) })),
    toolsInRequest: { count: r0.body?.tools?.length ?? 0, chars: toolsJson.length, est: est(toolsJson) },
    toolsFromMcpServer: { chars: mcpToolsJson.length, est: est(mcpToolsJson) },
    cliTextEst: cliSystem.reduce((n, t) => n + est(t), 0) + sysMsgs.reduce((n, t) => n + est(t), 0),
    otherBodyFields: Object.keys(otherFields).sort(),
  };
  writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
  await api.close();
  await mcp.close();
  return out;
});
