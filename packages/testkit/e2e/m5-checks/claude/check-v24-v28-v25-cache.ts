// SPDX-License-Identifier: GPL-3.0-or-later
// V24、V28、V25（m5-spec 17.1、4.3、4.7）：
// - CLAUDE_CODE_PROMPT_CACHE_TTL 的值怎么写；请求里的 cache_control 是否带 ttl: "1h"；
// - FORCE_PROMPT_CACHING_5M、设置里的 promptCacheTtl、ENABLE_PROMPT_CACHING_1H 的优先级；
// - 压缩请求用的缓存时长（CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL 管不管它）；
// - 请求里的 context_management 有哪些编辑（各模型各看一次，带一次工具调用）。
import path from "node:path";
import { startFakeAnthropic, type FakeRequest } from "./fake-anthropic.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { dotOptions, loadSdk, makeRun, runCheck, Session, type Json } from "./harness.ts";

const TOKEN = "m5chk-dot-mcp-token";

function cacheShape(r: FakeRequest | undefined): Json {
  if (!r?.body) return { missing: true };
  const t = JSON.stringify(r.body);
  const all = [...t.matchAll(/"cache_control":(\{[^}]*\})/g)].map((m) => m[1]!);
  const sys = Array.isArray(r.body.system) ? (r.body.system as { cache_control?: unknown }[]).map((b) => JSON.stringify(b.cache_control ?? null)) : [];
  return {
    distinct: [...new Set(all)],
    count: all.length,
    system: sys,
    extendedTtlBeta: (r.headers["anthropic-beta"] ?? "").includes("extended-cache-ttl"),
  };
}

interface Case {
  label: string;
  cacheTtl?: string | null;
  env?: Record<string, string>;
  settings?: Json;
  compact?: boolean;
}

const CASES: Case[] = [
  { label: "nothing set", cacheTtl: null },
  { label: "TTL=1h", cacheTtl: "1h" },
  { label: "TTL=5m", cacheTtl: "5m" },
  { label: "TTL=3600", cacheTtl: "3600" },
  { label: "TTL=60m", cacheTtl: "60m" },
  { label: "TTL=1H", cacheTtl: "1H" },
  { label: "settings.promptCacheTtl=1h", cacheTtl: null, settings: { promptCacheTtl: "1h" } },
  { label: "ENABLE_PROMPT_CACHING_1H=1", cacheTtl: null, env: { ENABLE_PROMPT_CACHING_1H: "1" } },
  { label: "FORCE_PROMPT_CACHING_5M=1 + TTL=1h", cacheTtl: "1h", env: { FORCE_PROMPT_CACHING_5M: "1" } },
  { label: "TTL=5m + settings 1h", cacheTtl: "5m", settings: { promptCacheTtl: "1h" } },
  { label: "TTL=5m + ENABLE_PROMPT_CACHING_1H=1", cacheTtl: "5m", env: { ENABLE_PROMPT_CACHING_1H: "1" } },
  { label: "settings 5m + ENABLE_PROMPT_CACHING_1H=1", cacheTtl: null, settings: { promptCacheTtl: "5m" }, env: { ENABLE_PROMPT_CACHING_1H: "1" } },
  { label: "TTL=1h, compact", cacheTtl: "1h", compact: true },
  { label: "TTL=1h + SUBAGENT_TTL=1h, compact", cacheTtl: "1h", env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "1h" }, compact: true },
];

const MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-1"];

await runCheck("v24-v28-v25-cache", async () => {
  const sdk = await loadSdk();
  const out: Json = {};
  const api = await startFakeAnthropic();
  const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "dot_echo" }] });
  const mcpOpt = { url: mcp.url, token: TOKEN, tools: ["dot_echo"] };

  const ttl: Json[] = [];
  let i = 0;
  for (const c of CASES) {
    const run = makeRun(`v24-${i++}`);
    const opts = dotOptions({ run, apiUrl: api.url, mcp: mcpOpt, cacheTtl: c.cacheTtl, env: c.env });
    if (c.settings) opts.settings = { ...(opts.settings as Json), ...c.settings };
    const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
    const before = api.requests.length;
    const row: Json = { label: c.label };
    try {
      s.push(`Hi. [[text:ok]] V24-${i}`, { client_composed: true });
      const r = await s.waitResult(1, 60_000);
      row.result = r.subtype;
      if (c.compact) {
        s.push("/compact");
        await s.waitResult(2, 60_000);
      }
      const reqs = api.requests.slice(before).filter((x) => x.path === "/v1/messages");
      row.main = cacheShape(reqs.find((x) => x.kind === "main"));
      if (c.compact) row.compact = cacheShape(reqs.find((x) => x.kind === "compact"));
    } catch (e) {
      row.error = String(e).slice(0, 600);
    }
    await s.close();
    row.stderrTail = s.stderr.join("").slice(-300);
    ttl.push(row);
  }
  out.ttl = ttl;

  const cm: Json[] = [];
  for (const model of MODELS) {
    const run = makeRun(`v25-${model}`);
    const s = new Session(sdk, dotOptions({ run, apiUrl: api.url, mcp: mcpOpt, model }), path.join(run.dir, "messages.jsonl"));
    const before = api.requests.length;
    const row: Json = { model };
    try {
      s.push(`Call the tool. [[tool:mcp__opendots_dot__dot_echo {"text":"x"}]] V25`, { client_composed: true });
      await s.waitResult(1, 60_000);
      const reqs = api.requests.slice(before).filter((x) => x.path === "/v1/messages");
      row.requests = reqs.map((x) => ({
        kind: x.kind,
        model: x.body?.model,
        context_management: x.body?.context_management ?? null,
        thinking: x.body?.thinking ?? null,
        betaHasContextMgmt: (x.headers["anthropic-beta"] ?? "").includes("context-management"),
      }));
    } catch (e) {
      row.error = String(e).slice(0, 600);
    }
    await s.close();
    cm.push(row);
  }
  out.contextManagement = cm;
  await api.close();
  await mcp.close();
  return out;
});
