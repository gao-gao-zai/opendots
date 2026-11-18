// SPDX-License-Identifier: GPL-3.0-or-later
// V23、V30（m5-spec 17.1）：
// - getContextUsage({detail: "summary"}) 发不发请求（数 /v1/messages 和 count_tokens），返回哪些字段；full 发不发；
// - 各模型默认的自动压缩阈值（不设 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE、CLAUDE_CODE_AUTO_COMPACT_WINDOW）。
import path from "node:path";
import { startFakeAnthropic } from "./fake-anthropic.ts";
import { dotOptions, loadSdk, makeRun, runCheck, Session, writeJsonl, type Json } from "./harness.ts";

function pick(u: Json | null | undefined): Json | null {
  if (!u) return null;
  const keep = ["maxTokens", "rawMaxTokens", "autoCompactThreshold", "isAutoCompactEnabled", "totalTokens", "percentage", "model"];
  const o: Json = {};
  for (const k of keep) if (k in u) o[k] = u[k];
  return o;
}

await runCheck("v23-v30-context-usage", async () => {
  const sdk = await loadSdk();
  const out: Json = {};
  // V23
  {
    const run = makeRun("v23");
    const api = await startFakeAnthropic();
    const s = new Session(sdk, dotOptions({ run, apiUrl: api.url, mcp: null }), path.join(run.dir, "messages.jsonl"));
    const c0 = api.requests.length;
    const beforeTurn = (await s.q.getContextUsage({ detail: "summary" })) as Json;
    const c1 = api.requests.length;
    s.push("[[text:hello]]", { client_composed: true });
    await s.waitResult(1);
    const c2 = api.requests.length;
    const afterTurn = (await s.q.getContextUsage({ detail: "summary" })) as Json;
    const c3 = api.requests.length;
    const full = (await s.q.getContextUsage({ detail: "full" })) as Json;
    const c4 = api.requests.length;
    await s.close();
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
    out.v23 = {
      requestsBySummaryBeforeTurn: c1 - c0,
      requestsBySummaryAfterTurn: c3 - c2,
      requestsByFull: c4 - c3,
      fullRequestPaths: api.requests.slice(c3, c4).map((r) => r.path),
      summaryKeys: Object.keys(afterTurn).sort(),
      fullKeys: Object.keys(full).sort(),
      beforeTurn: pick(beforeTurn),
      afterTurn: pick(afterTurn),
      afterTurnRaw: JSON.stringify(afterTurn).slice(0, 3000),
    };
    await api.close();
  }
  // V30
  {
    const run = makeRun("v30");
    const api = await startFakeAnthropic();
    const s0 = new Session(sdk, dotOptions({ run, apiUrl: api.url, mcp: null }), path.join(run.dir, "messages-models.jsonl"));
    const models = (await s0.q.supportedModels()) as Json[];
    await s0.close();
    const names = [...new Set<string>([...models.map((m) => String(m.value)), "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-1", "claude-sonnet-5-5[1m]", "claude-fable-5-5"])];
    const perModel: Json[] = [];
    for (const model of names) {
      const s = new Session(sdk, dotOptions({ run, apiUrl: api.url, mcp: null, model }), path.join(run.dir, `messages-${model.replace(/[^\w.-]/g, "_")}.jsonl`));
      const before = api.requests.length;
      try {
        const u = (await s.q.getContextUsage({ detail: "summary" })) as Json;
        const p = pick(u) ?? {};
        perModel.push({ requested: model, resolved: p.model, ...p, requests: api.requests.length - before });
      } catch (e) {
        perModel.push({ requested: model, error: String(e) });
      }
      await s.close();
    }
    // 设了 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE 时（只用来对照阈值怎么算，Dot 不设它）
    const sOverride = new Session(sdk, dotOptions({ run, apiUrl: api.url, mcp: null, env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" } }), path.join(run.dir, "messages-override.jsonl"));
    const uOverride = (await sOverride.q.getContextUsage({ detail: "summary" })) as Json;
    await sOverride.close();
    out.v30 = { supportedModels: models.map((m) => ({ value: m.value, displayName: m.displayName })), perModel, withPctOverride50: pick(uOverride) };
    await api.close();
  }
  return out;
});
