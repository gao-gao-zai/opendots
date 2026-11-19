// SPDX-License-Identifier: GPL-3.0-or-later
// V29（m5-spec 17.1、2.12、2.14、4.11）：假接口回 429、529、额度错误时 CLI 推什么事件、重试几次；
// 代理到花费上限时回的专用错误（400、invalid_request_error、消息前缀 opendots_budget_cap:、x-should-retry: false）
// CLI 是否不重试，result 里能不能认出前缀。每种情况开一个新会话。
import path from "node:path";
import { defaultDirector, startFakeAnthropic, textOf, lastUserMessage, type Plan } from "./fake-anthropic.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { dotOptions, loadSdk, makeRun, runCheck, Session, writeJsonl, type Json } from "./harness.ts";

const TOKEN = "m5chk-dot-mcp-token";

interface ErrCase {
  id: string;
  status: number;
  type: string;
  message: string;
  headers?: Record<string, string>;
  /** 前几次回错，之后正常；Infinity 表示一直回错。 */
  failTimes: number;
  /** 再发一轮，看第一轮里被去掉的 beta 是否一直不带。 */
  secondTurn?: boolean;
}

const FAST = { "retry-after-ms": "5", "retry-after": "0" };

const CASES: ErrCase[] = [
  { id: "429x2", status: 429, type: "rate_limit_error", message: "fake: rate limited", headers: FAST, failTimes: 2 },
  { id: "529x2", status: 529, type: "overloaded_error", message: "fake: overloaded", headers: FAST, failTimes: 2 },
  { id: "429-always", status: 429, type: "rate_limit_error", message: "fake: rate limited", headers: FAST, failTimes: Infinity },
  { id: "529-always", status: 529, type: "overloaded_error", message: "fake: overloaded", headers: FAST, failTimes: Infinity },
  { id: "400-credit", status: 400, type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.", failTimes: Infinity },
  { id: "budget-400", status: 400, type: "invalid_request_error", message: "opendots_budget_cap: this Dot reached its spending cap for today.", headers: { "x-should-retry": "false" }, failTimes: Infinity },
  { id: "budget-429-noretry", status: 429, type: "rate_limit_error", message: "opendots_budget_cap: this Dot reached its spending cap for today.", headers: { "x-should-retry": "false" }, failTimes: Infinity },
  { id: "budget-409-noretry", status: 409, type: "invalid_request_error", message: "opendots_budget_cap: this Dot reached its spending cap for today.", headers: { "x-should-retry": "false" }, failTimes: Infinity },
  { id: "budget-402", status: 402, type: "billing_error", message: "opendots_budget_cap: this Dot reached its spending cap for today.", headers: { "x-should-retry": "false" }, failTimes: Infinity },
  { id: "400-once-sticky", status: 400, type: "invalid_request_error", message: "opendots_budget_cap: this Dot reached its spending cap for today.", headers: { "x-should-retry": "false" }, failTimes: 1, secondTurn: true },
];

await runCheck("v29-errors", async () => {
  const sdk = await loadSdk();
  const api = await startFakeAnthropic();
  const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "dot_echo" }] });
  const attempts: Record<string, number[]> = {};
  let current: ErrCase | null = null;
  api.setDirector((body, ctx) => {
    const tag = textOf(lastUserMessage(body));
    const c = current;
    if (c && tag.includes(`V29-${c.id}`) && ctx.rec.kind === "main") {
      (attempts[c.id] ??= []).push(Date.now());
      if (attempts[c.id]!.length <= c.failTimes) {
        const plan: Plan = { content: [], httpError: { status: c.status, error: { type: c.type, message: c.message }, headers: c.headers } };
        return plan;
      }
    }
    return defaultDirector(body, ctx);
  });
  const rows: Json[] = [];
  // M5CHK_V29_ONLY=id1,id2 只跑这几种
  const only = process.env.M5CHK_V29_ONLY?.split(",");
  for (const c of CASES.filter((x) => !only || only.includes(x.id))) {
    current = c;
    const reqsBefore = api.requests.length;
    const run = makeRun(`v29-${c.id}`);
    const s = new Session(sdk, dotOptions({ run, apiUrl: api.url, mcp: { url: mcp.url, token: TOKEN, tools: ["dot_echo"] } }), path.join(run.dir, "messages.jsonl"));
    const t0 = Date.now();
    const row: Json = { id: c.id, status: c.status, headers: c.headers ?? {} };
    try {
      s.push(`Hello. [[text:ok-after-retry]] V29-${c.id}`, { client_composed: true });
      const r = await s.waitResult(1, 240_000);
      if (c.secondTurn) {
        s.push(`Second turn. [[text:ok2]] V29-${c.id}-2`, { client_composed: true });
        await s.waitResult(2, 120_000);
      }
      const ts = attempts[c.id] ?? [];
      row.attempts = ts.length;
      row.gapsMs = ts.slice(1).map((t, i) => t - ts[i]!);
      row.elapsedMs = Date.now() - t0;
      row.retryEvents = s.msgs.filter((m) => m.subtype === "api_retry").map((m) => ({ attempt: m.attempt, max_retries: m.max_retries, retry_delay_ms: m.retry_delay_ms, error_status: m.error_status, error: m.error }));
      row.rateLimitEvents = s.msgs.filter((m) => m.type === "rate_limit_event").map((m) => JSON.stringify(m).slice(0, 300));
      row.assistantErrors = s.msgs
        .filter((m) => m.type === "assistant" && m.error)
        .map((m) => ({ error: m.error, text: JSON.stringify((m.message as Json | undefined)?.content ?? "").slice(0, 300) }));
      row.result = {
        subtype: r.subtype,
        is_error: r.is_error,
        result: String(r.result ?? "").slice(0, 400),
        errors: r.errors,
        terminal_reason: r.terminal_reason,
        stop_reason: r.stop_reason,
        num_turns: r.num_turns,
        api_error_status: r.api_error_status,
      };
      row.otherTypes = [...new Set(s.msgs.map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ""}`))];
      row.betasPerRequest = api.requests.slice(reqsBefore).filter((x) => x.path === "/v1/messages").map((x) => `${x.headers["anthropic-beta"] ?? ""} | thinking=${JSON.stringify(x.body?.thinking)}`);
    } catch (e) {
      row.error = String(e).slice(0, 500);
      row.attempts = (attempts[c.id] ?? []).length;
    }
    await s.close();
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests.slice(reqsBefore));
    rows.push(row);
  }
  await api.close();
  await mcp.close();
  return { cases: rows };
});
