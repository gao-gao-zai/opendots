// SPDX-License-Identifier: GPL-3.0-or-later
// V22（m5-spec 17.1、4.8）：SDK 模式下的压缩钩子。
// - SessionStart（matcher "compact"）钩子在手动（`/compact`）和自动压缩后是否都触发；
// - 它返回的 additionalContext 落在下一次请求的哪里；超过 1 万字时是全文、预览还是文件；
// - PreCompact 钩子收到什么，返回的 systemMessage 会不会进压缩请求；
// - compact_boundary、/compact 的 result 长什么样。
// 自动压缩靠假接口回一个很大的 input_tokens（990000，阈值 967000）来触发。
import path from "node:path";
import { blocksOf, classify, defaultDirector, startFakeAnthropic, type FakeRequest, type Msg } from "./fake-anthropic.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { dotOptions, loadSdk, makeRun, runCheck, Session, sleep, writeJsonl, type Json } from "./harness.ts";

const TOKEN = "m5chk-dot-mcp-token";
const BIG_CHARS = 12_000;

function flat(msgs: Msg[] | undefined): { role: string; type: string; chars: number; head: string; tail: string }[] {
  return (msgs ?? []).flatMap((m) =>
    blocksOf(m).map((b) => {
      const t = b.type === "text" ? (b.text ?? "") : b.type === "tool_result" ? JSON.stringify(b.content ?? "") : JSON.stringify(b.input ?? "");
      return { role: m.role, type: b.type, chars: t.length, head: t.slice(0, 300), tail: t.length > 300 ? t.slice(-200) : "" };
    }),
  );
}

function findMarker(r: FakeRequest | undefined, marker: string): Json | null {
  if (!r?.body) return null;
  const sys = JSON.stringify(r.body.system ?? "");
  if (sys.includes(marker)) return { where: "system" };
  const msgs = r.body.messages ?? [];
  for (let i = 0; i < msgs.length; i++) {
    const bs = blocksOf(msgs[i]);
    for (let j = 0; j < bs.length; j++) {
      const t = bs[j]!.text ?? JSON.stringify(bs[j]!.content ?? "");
      const k = t.indexOf(marker);
      if (k >= 0) return { where: "messages", messageIndex: i, of: msgs.length, role: msgs[i]!.role, blockIndex: j, blockChars: t.length, around: t.slice(Math.max(0, k - 200), k + 200) };
    }
  }
  return null;
}

await runCheck("v22-hooks", async () => {
  const sdk = await loadSdk();
  const run = makeRun("v22");
  const api = await startFakeAnthropic();
  // 想要的话让某一次回复报一个很大的用量
  let bigUsageNext = false;
  api.setDirector(async (body, ctx) => {
    const plan = await defaultDirector(body, ctx);
    if (bigUsageNext && classify(body) !== "compact" && !plan.httpError) {
      bigUsageNext = false;
      return { ...plan, usage: { input_tokens: 990_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    }
    return plan;
  });
  const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "dot_echo" }] });
  const hookCalls: Json[] = [];
  let reseedText = "RESEED-MANUAL-1: state board v1.";
  const hooks = {
    SessionStart: [
      {
        hooks: [
          async (input: Json) => {
            hookCalls.push({ hook: "SessionStart(any)", source: input.source, keys: Object.keys(input).sort() });
            return {};
          },
        ],
      },
      {
        matcher: "compact",
        hooks: [
          async (input: Json) => {
            hookCalls.push({ hook: "SessionStart(compact)", source: input.source, returnedChars: reseedText.length });
            return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: reseedText } };
          },
        ],
      },
    ],
    PreCompact: [
      {
        hooks: [
          async (input: Json) => {
            hookCalls.push({ hook: "PreCompact", trigger: input.trigger, custom_instructions: input.custom_instructions, keys: Object.keys(input).sort() });
            return input.trigger === "auto" ? { systemMessage: "PRECOMPACT-SYSMSG-AUTO: keep open tasks and unanswered questions." } : {};
          },
        ],
      },
    ],
    PostCompact: [
      {
        hooks: [
          async (input: Json) => {
            hookCalls.push({ hook: "PostCompact", trigger: input.trigger, summaryHead: String(input.compact_summary ?? "").slice(0, 120) });
            return {};
          },
        ],
      },
    ],
  };
  const opts = dotOptions({ run, apiUrl: api.url, mcp: { url: mcp.url, token: TOKEN, tools: ["dot_echo"] }, hooks });
  const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
  const out: Json = {};
  let nResult = 0;

  s.push("Turn one. [[text:t1-reply]] T1TAG", { client_composed: true });
  await s.waitResult(++nResult);

  // 1) 手动压缩：/compact 不带 client_composed
  {
    const since = s.msgs.length;
    const reqsBefore = api.requests.length;
    const hooksBefore = hookCalls.length;
    s.push("/compact MANUAL-FOCUS-INSTRUCTIONS: keep the inbox items.");
    const r = await s.waitResult(++nResult, 120_000);
    await sleep(500);
    const reqs = api.requests.slice(reqsBefore);
    const compactReq = reqs.find((x) => x.kind === "compact");
    s.push("After manual compact. [[text:t2-reply]] T2TAG", { client_composed: true });
    await s.waitResult(++nResult);
    const next = api.messages().find((x) => JSON.stringify(x.body?.messages ?? []).includes("T2TAG"));
    out.manual = {
      result: { subtype: r.subtype, is_error: r.is_error, num_turns: r.num_turns, result: String(r.result ?? "").slice(0, 300), compact_result: r.compact_result, keys: Object.keys(r).sort() },
      sdkMessages: s.msgs.slice(since).map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ""}`),
      compactBoundary: s.msgs.slice(since).find((m) => m.subtype === "compact_boundary") ?? null,
      hookCalls: hookCalls.slice(hooksBefore),
      requestKinds: reqs.map((x) => `${x.path}:${x.kind}`),
      compactRequest: compactReq
        ? {
            tools: (compactReq.body?.tools ?? []).map((t) => t.name),
            system: JSON.stringify(compactReq.body?.system ?? "").slice(0, 400),
            lastUser: flat(compactReq.body?.messages).slice(-3),
            hasManualInstructions: JSON.stringify(compactReq.body).includes("MANUAL-FOCUS-INSTRUCTIONS"),
            additionalInstructionsAround: (() => {
              const t = JSON.stringify(compactReq.body);
              const k = t.indexOf("Additional Instructions");
              return k >= 0 ? t.slice(k - 50, k + 250) : null;
            })(),
          }
        : null,
      nextRequest: { messages: flat(next?.body?.messages), reseed: findMarker(next, "RESEED-MANUAL-1") },
    };
  }

  // 2) 自动压缩：下一次回复报 990000 的输入用量，再发一条
  {
    reseedText = `RESEED-AUTO-BIG-HEAD ${"x".repeat(BIG_CHARS)} RESEED-AUTO-BIG-TAIL`;
    bigUsageNext = true;
    s.push("Turn with big usage. [[text:t3-reply]] T3TAG", { client_composed: true });
    await s.waitResult(++nResult);
    const usageAfter = (await s.q.getContextUsage({ detail: "summary" })) as Json;
    const since = s.msgs.length;
    const reqsBefore = api.requests.length;
    const hooksBefore = hookCalls.length;
    s.push("Turn after big usage. [[text:t4-reply]] T4TAG", { client_composed: true });
    const r = await s.waitResult(++nResult, 120_000);
    await sleep(500);
    const reqs = api.requests.slice(reqsBefore);
    const compactReq = reqs.find((x) => x.kind === "compact");
    const next = api.messages().find((x) => JSON.stringify(x.body?.messages ?? []).includes("T4TAG") && x.kind !== "compact");
    out.auto = {
      contextUsageBefore: { totalTokens: usageAfter.totalTokens, autoCompactThreshold: usageAfter.autoCompactThreshold },
      result: { subtype: r.subtype, is_error: r.is_error, num_turns: r.num_turns, result: String(r.result ?? "").slice(0, 200) },
      sdkMessages: s.msgs.slice(since).map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ""}`),
      compactBoundary: s.msgs.slice(since).find((m) => m.subtype === "compact_boundary") ?? null,
      hookCalls: hookCalls.slice(hooksBefore),
      requestKinds: reqs.map((x) => `${x.path}:${x.kind}`),
      compactRequest: compactReq
        ? {
            lastUser: flat(compactReq.body?.messages).slice(-2),
            hasPreCompactSysMsg: JSON.stringify(compactReq.body).includes("PRECOMPACT-SYSMSG-AUTO"),
            preCompactAround: (() => {
              const t = JSON.stringify(compactReq.body);
              const k = t.indexOf("PRECOMPACT-SYSMSG-AUTO");
              return k >= 0 ? t.slice(k - 300, k + 120) : null;
            })(),
          }
        : null,
      nextRequest: {
        messages: flat(next?.body?.messages),
        head: findMarker(next, "RESEED-AUTO-BIG-HEAD"),
        tail: findMarker(next, "RESEED-AUTO-BIG-TAIL"),
        mentionsFile: /persisted|saved to|\.txt|tool-results|hook-output/i.test(JSON.stringify(next?.body?.messages ?? [])),
      },
    };
  }

  // 3) 再来一次手动压缩，钩子回超过 1 万字（看手动时的处理是否一样）
  {
    reseedText = `RESEED-MANUAL-BIG-HEAD ${"y".repeat(BIG_CHARS)} RESEED-MANUAL-BIG-TAIL`;
    const hooksBefore = hookCalls.length;
    s.push("/compact");
    await s.waitResult(++nResult, 120_000);
    s.push("After second manual compact. [[text:t5-reply]] T5TAG", { client_composed: true });
    await s.waitResult(++nResult);
    const next = api.messages().find((x) => JSON.stringify(x.body?.messages ?? []).includes("T5TAG"));
    out.manualBig = {
      hookCalls: hookCalls.slice(hooksBefore),
      nextRequest: { messages: flat(next?.body?.messages), head: findMarker(next, "RESEED-MANUAL-BIG-HEAD"), tail: findMarker(next, "RESEED-MANUAL-BIG-TAIL") },
    };
  }
  await s.close();
  out.allHookCalls = hookCalls;
  writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
  await api.close();
  await mcp.close();
  return out;
});
