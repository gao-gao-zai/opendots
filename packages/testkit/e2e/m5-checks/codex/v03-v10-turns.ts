// SPDX-License-Identifier: GPL-3.0-or-later
// V3（插话落在 MCP 工具执行期间）、V4（一轮中自己压缩的事件顺序、压缩期间和刚结束能不能插话）、
// V9（不下发 model_auto_compact_token_limit 时的默认触发点；下发后按它触发）、V10（上下文超长时的 codexErrorInfo）。
import { RECOMMENDED_EXTRA, RECOMMENDED_TOOLS } from "./v01-tools.ts";
import { dotThreadParams, type DotParamsInput } from "./dot-params.ts";
import { DOT_CREDENTIAL, directedScript, openEnv, type CheckEnv } from "./env.ts";
import { inputOf, inputSummary, itemText, lastUserText, requestKind, text, type RecordedRequest, type Reply } from "./fake-responses.ts";
import { completedItemsOf, sleep, timeline } from "./util.ts";

/** V1 定下的全关写法（快速版：只列会影响工具的那几个，完整的见 v01 的结果）。 */
export const DOT_FEATURES_OFF: Record<string, boolean> = {
  apply_patch_freeform: false,
  code_mode: false,
  code_mode_only: false,
  code_mode_only_strict_3p_tools: false,
  default_mode_request_user_input: false,
  deferred_executor: false,
  executor_capability_discovery_v2: false,
  goals: false,
  js_repl: false,
  mcp_2026_07_28: false,
  memories: false,
  multi_agent: false,
  multi_agent_v2: false,
  non_prefixed_mcp_tool_names: false,
  request_permissions_tool: false,
  send_message_to_user_async: false,
  shell_tool: false,
  sleep_tool: false,
  token_budget: false,
  tool_search: false,
  unified_exec: false,
  view_image: false,
  web_search_request: false,
};

export function dotParams(env: CheckEnv, extra: Partial<DotParamsInput> = {}): Record<string, unknown> {
  return dotThreadParams({
    cwd: env.h.home,
    mcpUrl: env.mcp.url,
    credential: DOT_CREDENTIAL,
    model: "gpt-6-luna",
    features: DOT_FEATURES_OFF,
    tools: { ...RECOMMENDED_TOOLS },
    ...extra,
    extraConfig: { ...RECOMMENDED_EXTRA, ...(extra.extraConfig ?? {}) },
  });
}

function reqLine(r: RecordedRequest): string {
  return `#${r.n} kind=${requestKind(r) ?? "?"} last=${inputSummary(r.body).slice(-3).join(" | ")}`;
}

// ---------- V3 ----------

export async function checkV3(): Promise<unknown> {
  let slowStarted = 0;
  let slowEnded = 0;
  const env = await openEnv("v03-steer", {
    mcpTools: [
      {
        name: "slow",
        description: "A slow tool.",
        reply: async () => {
          slowStarted = Date.now();
          await sleep(4000);
          slowEnded = Date.now();
          return "SLOW-RESULT-42";
        },
      },
    ],
  });
  try {
    const st = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env));
    const threadId = st.thread.id;
    const from = env.s.notes.length;
    const r = await env.s.request<{ turn: { id: string } }>("turn/start", { threadId, input: [{ type: "text", text: "[[CALL mcp__opendots_dot/slow {}]]", text_elements: [] }] });
    while (!slowStarted) await sleep(50);
    await sleep(500);
    const steerAt = Date.now();
    const steer = await env.s.tryRequest("turn/steer", { threadId, expectedTurnId: r.turn.id, input: [{ type: "text", text: "STEER-DURING-TOOL", text_elements: [] }] });
    const done = await env.s.waitNote((n) => n.method === "turn/completed" && (n.params.turn as { id: string }).id === r.turn.id, 60_000, from);
    const notes = env.s.notes.slice(from);
    const mcpItem = completedItemsOf(notes).find((i) => i.type === "mcpToolCall");
    const reqs = env.fake.modelRequests;
    // 第一个同时带工具结果和插话的请求。
    const after = reqs.filter((q) => inputOf(q.body).some((i) => /_output$/.test(String(i.type)) && itemText(i).includes("SLOW-RESULT-42")));
    const firstAfter = after[0];
    return {
      steer,
      steerWhileToolRunning: steerAt < slowEnded || slowEnded === 0,
      toolMs: slowEnded - slowStarted,
      mcpCancelled: env.mcp.rpcMethods.includes("notifications/cancelled"),
      mcpRpc: env.mcp.rpcMethods,
      mcpItem: mcpItem ? { status: mcpItem.status, result: JSON.stringify(mcpItem.result).slice(0, 200), error: mcpItem.error ?? null } : null,
      turnStatus: (done.params.turn as { status: string }).status,
      requests: reqs.map(reqLine),
      firstRequestWithResult: firstAfter ? { n: firstAfter.n, inputTail: inputSummary(firstAfter.body).slice(-4), steerIncluded: lastUserText(firstAfter.body).includes("STEER-DURING-TOOL") || inputSummary(firstAfter.body).some((x) => x.includes("STEER-DURING-TOOL")) } : null,
      timeline: timeline(notes, notes[0]?.at ?? 0),
    };
  } finally {
    await env.close();
  }
}

// ---------- V4 + V9 第二部分 ----------

export async function checkV4(): Promise<unknown> {
  const LIMIT = 20_000;
  let compactionDelay = 3000;
  const compactionReqs: number[] = [];
  const script = directedScript();
  const env = await openEnv("v04-compact", {
    script: async (req, srv): Promise<Reply> => {
      const kind = requestKind(req);
      if (kind && kind !== "turn") {
        compactionReqs.push(req.n);
        await sleep(compactionDelay);
        return text("SUMMARY-V4-COMPACTED", { input_tokens: 3000, output_tokens: 50 });
      }
      const r = await script(req, srv);
      // 第一轮的工具调用回一个很大的用量，让下一次采样前触发压缩。
      if (r.kind === "ok" && r.items.some((i) => i.type === "function_call")) return { ...r, usage: { input_tokens: 30_000, output_tokens: 20 } };
      return r;
    },
  });
  try {
    const st = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env, { extraConfig: { model_auto_compact_token_limit: LIMIT } }));
    const threadId = st.thread.id;
    const from = env.s.notes.length;
    const r = await env.s.request<{ turn: { id: string } }>("turn/start", { threadId, input: [{ type: "text", text: '[[CALL mcp__opendots_dot/echo {"msg":"v4"}]]', text_elements: [] }] });
    const started = await env.s.waitNote((n) => n.method === "item/started" && (n.params.item as { type: string }).type === "contextCompaction", 30_000, from).catch(() => null);
    const steerDuring = started ? await env.s.tryRequest("turn/steer", { threadId, expectedTurnId: r.turn.id, input: [{ type: "text", text: "STEER-DURING-COMPACT", text_elements: [] }] }) : null;
    const completed = started ? await env.s.waitNote((n) => n.method === "item/completed" && (n.params.item as { type: string }).type === "contextCompaction", 30_000, from).catch(() => null) : null;
    const steerAfter = completed ? await env.s.tryRequest("turn/steer", { threadId, expectedTurnId: r.turn.id, input: [{ type: "text", text: "STEER-AFTER-COMPACT", text_elements: [] }] }) : null;
    const done = await env.s.waitNote((n) => n.method === "turn/completed" && (n.params.turn as { id: string }).id === r.turn.id, 60_000, from);
    const notes = env.s.notes.slice(from);
    const reqs = env.fake.modelRequests;
    const compactReq = reqs.find((q) => compactionReqs.includes(q.n));
    // 第二个场景：轮次之间（轮次开始前）触发。
    compactionDelay = 100;
    const st2 = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env, { extraConfig: { model_auto_compact_token_limit: LIMIT } }));
    const n0 = env.fake.requests.length;
    const nn = env.s.notes.length;
    env.fake.script = async (req) => {
      const kind = requestKind(req);
      if (kind && kind !== "turn") {
        compactionReqs.push(req.n);
        return text("SUMMARY-V4B", { input_tokens: 3000, output_tokens: 50 });
      }
      return text("ok", { input_tokens: 30_000, output_tokens: 5 });
    };
    await env.s.runTurn(st2.thread.id, "first");
    const afterFirst = env.fake.requests.slice(n0).map((q) => requestKind(q));
    await env.s.runTurn(st2.thread.id, "second");
    const afterSecond = env.fake.requests.slice(n0).map((q) => requestKind(q));
    return {
      limit: LIMIT,
      midTurn: {
        compactionStarted: !!started,
        steerDuring,
        steerAfter,
        turnStatus: (done.params.turn as { status: string }).status,
        requests: reqs.map(reqLine),
        compactionRequest: compactReq
          ? { n: compactReq.n, kind: requestKind(compactReq), headers: Object.keys(compactReq.headers), lastUser: lastUserText(compactReq.body).slice(0, 600), inputTail: inputSummary(compactReq.body).slice(-3), hasTools: JSON.stringify(compactReq.body).includes("additional_tools") }
          : null,
        timeline: timeline(notes, notes[0]?.at ?? 0),
      },
      betweenTurns: { requestKindsAfterFirstTurn: afterFirst, requestKindsAfterSecondTurn: afterSecond, timeline: timeline(env.s.notes.slice(nn), env.s.notes[nn]?.at ?? 0) },
    };
  } finally {
    await env.close();
  }
}

// ---------- V9：默认触发点 ----------

export async function checkV9(): Promise<unknown> {
  const env = await openEnv("v09-default-limit");
  try {
    const out: Record<string, unknown> = {};
    const cfg = await env.s.request<{ config: Record<string, unknown> }>("config/read", {});
    out.configRead = { model_auto_compact_token_limit: cfg.config.model_auto_compact_token_limit, model_post_turn_compact_threshold_percent: cfg.config.model_post_turn_compact_threshold_percent ?? null };
    let window = 0;
    const fractions = [0.5, 0.7, 0.8, 0.85, 0.88, 0.89, 0.9, 0.91, 0.92, 0.95, 0.99];
    for (const model of ["gpt-6-luna", "gpt-5.5", "m5chk-unknown-model"]) {
      const rows: Record<string, unknown>[] = [];
      for (const f of fractions) {
        let kinds: (string | null)[] = [];
        const st = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env, { model }));
        const n0 = env.fake.requests.length;
        const nn = env.s.notes.length;
        let used = 0;
        env.fake.script = (req) => {
          const kind = requestKind(req);
          if (kind && kind !== "turn") return text("SUMMARY-V9", { input_tokens: 1000, output_tokens: 10 });
          return text("ok", { input_tokens: used, output_tokens: 5 });
        };
        // 先跑一轮拿到窗口。
        if (!window || model !== "gpt-6-luna") {
          used = 1000;
          await env.s.runTurn(st.thread.id, "probe window");
          const u = env.s.notes.slice(nn).filter((n) => n.method === "thread/tokenUsage/updated").pop();
          window = Number((u?.params.tokenUsage as { modelContextWindow?: number } | undefined)?.modelContextWindow ?? 0);
        }
        used = Math.round(window * f);
        await env.s.runTurn(st.thread.id, "big");
        await env.s.runTurn(st.thread.id, "next");
        kinds = env.fake.requests.slice(n0).map((q) => requestKind(q));
        const compacted = env.s.notes.slice(nn).some((n) => n.method === "item/started" && (n.params.item as { type: string }).type === "contextCompaction");
        rows.push({ fraction: f, inputTokens: used, window, requestKinds: kinds, compacted });
        await env.s.tryRequest("thread/unsubscribe", { threadId: st.thread.id });
      }
      out[model] = rows;
    }
    // 细找：窗口 272000（目录里的 context_window）的 90% 是 244800；用量通知报的 modelContextWindow 是 258400（272000 的 95%）。
    const exact: Record<string, unknown>[] = [];
    for (const input of [244_700, 244_790, 244_795, 244_800, 244_900]) {
      const st = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env, { model: "gpt-6-luna" }));
      const n0 = env.fake.requests.length;
      env.fake.script = (req) => {
        const kind = requestKind(req);
        if (kind && kind !== "turn") return text("SUMMARY-V9", { input_tokens: 1000, output_tokens: 10 });
        return text("ok", { input_tokens: input, output_tokens: 5 });
      };
      await env.s.runTurn(st.thread.id, "big");
      await env.s.runTurn(st.thread.id, "next");
      exact.push({ inputTokens: input, outputTokens: 5, requestKinds: env.fake.requests.slice(n0).map((q) => requestKind(q)) });
      await env.s.tryRequest("thread/unsubscribe", { threadId: st.thread.id });
    }
    out.exact = exact;
    return out;
  } finally {
    await env.close();
  }
}

// ---------- V10 ----------

export async function checkV10(): Promise<unknown> {
  const env = await openEnv("v10-context-error");
  try {
    const out: Record<string, unknown> = {};
    const cases: [string, Reply][] = [
      ["response.failed context_length_exceeded", { kind: "failed", code: "context_length_exceeded", message: "Your input exceeds the context window of this model. Please adjust your input and try again." }],
      ["HTTP 400 context_length_exceeded", { kind: "http_error", status: 400, body: { error: { type: "invalid_request_error", code: "context_length_exceeded", message: "Your input exceeds the context window of this model.", param: "input" } } }],
      ["HTTP 429 insufficient_quota", { kind: "http_error", status: 429, body: { error: { type: "insufficient_quota", code: "insufficient_quota", message: "You exceeded your current quota." } } }],
      ["response.failed usage_limit_reached", { kind: "failed", code: "usage_limit_reached", message: "The usage limit has been reached" }],
    ];
    for (const [label, reply] of cases) {
      env.fake.script = (req) => (requestKind(req) && requestKind(req) !== "turn" ? text("SUMMARY") : reply);
      const st = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env));
      const nn = env.s.notes.length;
      const n0 = env.fake.requests.length;
      const t = await env.s.runTurn(st.thread.id, "hello");
      const errs = env.s.notes.slice(nn).filter((n) => n.method === "error").map((n) => n.params);
      out[label] = { status: t.status, turnError: t.turn.error ?? null, errorNotifications: errs, requests: env.fake.requests.slice(n0).length };
    }
    return out;
  } finally {
    await env.close();
  }
}
