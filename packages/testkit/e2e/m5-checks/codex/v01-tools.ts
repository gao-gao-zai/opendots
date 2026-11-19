// SPDX-License-Identifier: GPL-3.0-or-later
// V1、V2（m5-spec 17.1）：Codex 0.169.0 的 features.*、tools.* 哪些键生效，不认识的键怎么处理，全关以后请求里还剩什么工具，
// 全关以后 MCP 工具还能不能调，"开着也不加工具"的特性名单；MCP 工具在请求里的写法。
// 做法：假 Responses 服务记下每个请求的工具清单（0.169.0 对自定义提供方把工具放在 input 的 additional_tools 条目里），
// 每个快照 = 用 Dot 的线程参数开线程、跑一轮、取第一个请求的工具、thread/unsubscribe。
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexEnv } from "./app-server.ts";
import { dotThreadParams, SPEC_FEATURES_OFF, type DotParamsInput } from "./dot-params.ts";
import { DOT_CREDENTIAL, openEnv, type CheckEnv } from "./env.ts";
import { completedItemsOf, writeJson } from "./util.ts";
import { nonDotTools, toolDiff, toolSnapshot, type ToolSnapshot } from "./tool-snapshot.ts";

/** 有代表性的模型：code mode + 多智能体 v2、code mode + v1、直接给工具（gpt-5.5）、目录里没有的（走兜底的模型信息）。 */
export const REP_MODELS = ["gpt-6-luna", "gpt-5.6-luna", "gpt-5.5", "m5chk-unknown-model"] as const;

export interface FeatureInfo {
  name: string;
  stage: string;
  enabled: boolean;
}

export function listFeatures(env: CheckEnv): FeatureInfo[] {
  const r = spawnSync("codex", ["features", "list"], { env: codexEnv(env.h), encoding: "utf8", timeout: 30_000 });
  return r.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const parts = l.trim().split(/\s+/);
      return { name: parts[0]!, stage: parts.slice(1, -1).join(" "), enabled: parts[parts.length - 1] === "true" };
    });
}

/** 推荐的关闭写法里除了 features 以外的键。 */
export const RECOMMENDED_EXTRA = { web_search: "disabled" } as const;
export const RECOMMENDED_TOOLS = { experimental_request_user_input: { enabled: false } } as const;

/**
 * 改模型目录：去掉 tool_mode（code mode）、multi_agent_version、apply_patch_tool_type、web_search_tool_type，
 * shell_type 设成 disabled，experimental_supported_tools（clock 等）清空，supports_search_tool 设成 false。
 */
export function dotCatalog(bundled: { models: Record<string, unknown>[] }): { models: Record<string, unknown>[] } {
  return {
    models: bundled.models.map((m) => {
      const o: Record<string, unknown> = { ...m, shell_type: "disabled", experimental_supported_tools: [], supports_search_tool: false };
      for (const k of ["tool_mode", "multi_agent_version", "apply_patch_tool_type", "web_search_tool_type"]) delete o[k];
      return o;
    }),
  };
}

/** 从 codex 程序里取出内置的模型目录（JSON 原文嵌在程序里）。 */
export function bundledCatalog(): { models: Record<string, unknown>[] } | null {
  const which = spawnSync("bash", ["-c", "readlink -f \"$(command -v codex)\""], { encoding: "utf8" }).stdout.trim();
  const pkg = which.replace(/\/bin\/codex\.js$/, "");
  const bin = spawnSync("bash", ["-c", `find '${pkg}/node_modules' -type f -name codex -path '*vendor*' | head -1`], { encoding: "utf8" }).stdout.trim();
  if (!bin) return null;
  const data = readFileSync(bin);
  const at = data.indexOf(Buffer.from('{\n  "models": ['));
  if (at < 0) return null;
  const txt = data.subarray(at, at + 8_000_000).toString("utf8");
  // 找到配对的右括号。
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < txt.length; i++) {
    const c = txt[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(txt.slice(0, i + 1)) as { models: Record<string, unknown>[] };
  }
  return null;
}

export interface V1Result {
  features: FeatureInfo[];
  models: string[];
  baseline: Record<string, { tools: string[]; nested: string[] }>;
  specList: { withToolsKeys: { ok: boolean; error?: string }; withoutUpdatePlan: Record<string, { ok: boolean; nonDot: string[]; error?: string; warnings: string[] }> };
  unknownKeys: Record<string, { ok: boolean; error?: string; warnings: string[] }>;
  /** 每个键改离默认值后工具的变化（只记有变化或出错的）。 */
  sweep: Record<string, Record<string, { set: unknown; error?: string; added?: string[]; removed?: string[] }>>;
  otherKeys: Record<string, Record<string, { ok: boolean; error?: string; nonDot: string[] }>>;
  recommended: { features: Record<string, boolean>; extra: Record<string, unknown>; tools: Record<string, unknown> };
  recommendedResult: Record<string, { ok: boolean; nonDot: string[]; dotTools: string[]; error?: string }>;
  catalogOverride: Record<string, { ok: boolean; nonDot: string[]; dotTools: string[]; error?: string }> | null;
  /** 在推荐的全关写法上逐个打开：会改变工具的、开了出错的；其余的是"开着也不加工具"。 */
  enableOnTop: { changes: Record<string, Record<string, { added: string[]; removed: string[] }>>; errors: Record<string, string>; safe: string[] };
  mcpCall: Record<string, { config: string; namespaced: { reached: boolean; itemType?: string; output?: string }; flat: { reached: boolean; output?: string } }>;
}

function featureMap(names: readonly string[], v: boolean): Record<string, boolean> {
  return Object.fromEntries(names.map((n) => [n, v]));
}

export async function checkV1(opts: { full: boolean; out?: string } = { full: false }): Promise<V1Result> {
  const env = await openEnv("v01-tools");
  try {
    const base = (model: string, extra: Partial<DotParamsInput> = {}) =>
      dotThreadParams({ cwd: env.h.home, mcpUrl: env.mcp.url, credential: DOT_CREDENTIAL, model, ...extra });
    const features = listFeatures(env);
    const models = ((await env.s.request<{ data: { model: string }[] }>("model/list", {})).data ?? []).map((m) => m.model);
    const allModels = [...models, "m5chk-unknown-model"];
    const repModels = opts.full ? [...REP_MODELS] : ["gpt-6-luna", "gpt-5.5"];
    const res: V1Result = {
      features,
      models,
      baseline: {},
      specList: { withToolsKeys: { ok: false }, withoutUpdatePlan: {} },
      unknownKeys: {},
      sweep: {},
      otherKeys: {},
      recommended: { features: {}, extra: { ...RECOMMENDED_EXTRA }, tools: { ...RECOMMENDED_TOOLS } },
      recommendedResult: {},
      catalogOverride: null,
      enableOnTop: { changes: {}, errors: {}, safe: [] },
      mcpCall: {},
    };
    const snaps: Record<string, ToolSnapshot> = {};
    for (const m of allModels) {
      const s = await toolSnapshot(env.s, env.fake, base(m));
      snaps[m] = s;
      res.baseline[m] = { tools: s.tools, nested: s.nested };
    }
    // m5-spec 3.3 v0.2 的原样写法。
    const specFeatures = featureMap(SPEC_FEATURES_OFF, false);
    const withKeys = await toolSnapshot(env.s, env.fake, base("gpt-6-luna", { features: specFeatures, tools: { web_search: false, update_plan: false } }));
    res.specList.withToolsKeys = { ok: withKeys.ok, ...(withKeys.error ? { error: withKeys.error.message } : {}) };
    for (const m of allModels) {
      const s = await toolSnapshot(env.s, env.fake, base(m, { features: specFeatures, tools: { web_search: false } }));
      res.specList.withoutUpdatePlan[m] = { ok: s.ok, nonDot: nonDotTools(s), warnings: s.warnings, ...(s.error ? { error: s.error.message } : {}) };
    }
    // 不认识的键。
    for (const [label, extra] of [
      ["features.bogus_m5chk=false", { features: { bogus_m5chk: false } }],
      ["tools.bogus_m5chk=false", { tools: { bogus_m5chk: false } }],
      ["bogus_m5chk_top=1", { extraConfig: { bogus_m5chk_top: 1 } }],
      ["tools.update_plan=false", { tools: { update_plan: false } }],
      ["tools.web_search=false", { tools: { web_search: false } }],
      ["features.rollout_budget=true", { features: { rollout_budget: true } }],
    ] as [string, Partial<DotParamsInput>][]) {
      const s = await toolSnapshot(env.s, env.fake, base("gpt-6-luna", extra));
      res.unknownKeys[label] = { ok: s.ok, warnings: s.warnings, ...(s.error ? { error: s.error.message } : {}) };
    }
    // 每个特性改离默认值。
    const forcedOff = new Set<string>(SPEC_FEATURES_OFF);
    const mustStayOn = new Set<string>();
    const isDot = (t: string) => t.startsWith("mcp__opendots_dot/") || t.startsWith("opendots_dot/");
    const sweepFeatures = opts.full ? features : features.filter((f) => ["goals", "sleep_tool", "shell_tool", "view_image", "non_prefixed_mcp_tool_names", "code_mode_host", "multi_agent", "multi_agent_v2", "unified_exec", "request_permissions_tool", "send_message_to_user_async", "token_budget", "deferred_executor", "executor_capability_discovery_v2", "code_mode_only_strict_3p_tools", "mcp_2026_07_28", "mentions_v2", "current_time_reminder"].includes(f.name));
    for (const m of repModels) {
      res.sweep[m] = {};
      for (const f of sweepFeatures) {
        const v = !f.enabled;
        const s = await toolSnapshot(env.s, env.fake, base(m, { features: { [f.name]: v } }));
        if (!s.ok) {
          res.sweep[m][f.name] = { set: v, error: s.error?.message ?? "?" };
          continue;
        }
        const d = toolDiff(snaps[m]!, s);
        if (d.added.length || d.removed.length) res.sweep[m][f.name] = { set: v, ...d };
        const addsNonDot = d.added.some((t) => !isDot(t));
        const removesNonDot = d.removed.some((t) => !isDot(t));
        const breaksDot = d.removed.some(isDot);
        if (v === false) {
          // 默认开着、关了少工具：强制关。关了 MCP 工具没了或者多出工具：必须开着。
          if (removesNonDot) forcedOff.add(f.name);
          if (breaksDot || addsNonDot) mustStayOn.add(f.name);
        } else if (addsNonDot || breaksDot) {
          // 默认关着、开了多工具或者 MCP 工具没了（改名也算）：强制关。
          forcedOff.add(f.name);
        }
      }
    }
    for (const f of mustStayOn) forcedOff.delete(f);
    res.recommended.features = { ...featureMap([...forcedOff].sort(), false), ...featureMap([...mustStayOn].sort(), true) };
    // 别的键（不在 features 里）。
    const OTHER: [string, Partial<DotParamsInput>][] = [
      ["web_search=\"disabled\"", { extraConfig: { web_search: "disabled" } }],
      ["tools.web_search=false", { tools: { web_search: false } }],
      ["tools.web_search.enabled=false", { tools: { web_search: { enabled: false } } }],
      ["tools.experimental_request_user_input.enabled=false", { tools: { experimental_request_user_input: { enabled: false } } }],
      ["tools.update_plan.enabled=false", { tools: { update_plan: { enabled: false } } }],
      ["memories.dedicated_tools=false", { extraConfig: { memories: { generate_memories: false, use_memories: false, dedicated_tools: false } } }],
      ["skills.include_instructions=false", { extraConfig: { skills: { include_instructions: false } } }],
      ["no OpenDots MCP", { mcpUrl: null }],
    ];
    for (const m of repModels) {
      res.otherKeys[m] = {};
      for (const [label, extra] of OTHER) {
        const s = await toolSnapshot(env.s, env.fake, base(m, { features: res.recommended.features, ...extra }));
        res.otherKeys[m][label] = { ok: s.ok, nonDot: nonDotTools(s), ...(s.error ? { error: s.error.message } : {}) };
      }
    }
    const recommended = (m: string, extra: Partial<DotParamsInput> = {}) =>
      base(m, { features: { ...res.recommended.features, ...(extra.features ?? {}) }, tools: { ...RECOMMENDED_TOOLS }, extraConfig: { ...RECOMMENDED_EXTRA, ...(extra.extraConfig ?? {}) } });
    for (const m of allModels) {
      const s = await toolSnapshot(env.s, env.fake, recommended(m));
      res.recommendedResult[m] = { ok: s.ok, nonDot: nonDotTools(s), dotTools: s.tools.filter((t) => t.startsWith("mcp__opendots_dot/")), ...(s.error ? { error: s.error.message } : {}) };
    }
    // 改模型目录（model_catalog_json）。
    const bundled = bundledCatalog();
    if (bundled) {
      const catPath = join(env.root, "dot-catalog.json");
      writeFileSync(catPath, JSON.stringify(dotCatalog(bundled)));
      res.catalogOverride = {};
      for (const m of allModels) {
        const s = await toolSnapshot(env.s, env.fake, recommended(m, { extraConfig: { model_catalog_json: catPath } }));
        res.catalogOverride[m] = { ok: s.ok, nonDot: nonDotTools(s), dotTools: s.tools.filter((t) => t.startsWith("mcp__opendots_dot/")), ...(s.error ? { error: s.error.message } : {}) };
      }
    }
    // 在推荐写法上逐个打开特性。
    const recSnaps: Record<string, ToolSnapshot> = {};
    for (const m of repModels) recSnaps[m] = await toolSnapshot(env.s, env.fake, recommended(m));
    const candidates = (opts.full ? features : sweepFeatures).filter((f) => !forcedOff.has(f.name) && !mustStayOn.has(f.name));
    const changed = new Set<string>();
    for (const f of candidates) {
      for (const m of repModels) {
        const s = await toolSnapshot(env.s, env.fake, recommended(m, { features: { [f.name]: true } }));
        if (!s.ok) {
          res.enableOnTop.errors[f.name] = s.error?.message ?? "?";
          changed.add(f.name);
          break;
        }
        const d = toolDiff(recSnaps[m]!, s);
        if (d.added.length || d.removed.length) {
          (res.enableOnTop.changes[f.name] ??= {})[m] = d;
          changed.add(f.name);
        }
      }
    }
    res.enableOnTop.safe = candidates.map((f) => f.name).filter((n) => !changed.has(n)).sort();
    // 全关以后 MCP 工具还能调：带 namespace 的写法和拼成一个名字的写法。
    for (const m of repModels) {
      for (const [label, params] of [
        ["recommended", recommended(m)],
        ...(bundled ? [["recommended+catalog", recommended(m, { extraConfig: { model_catalog_json: join(env.root, "dot-catalog.json") } })] as const] : []),
      ] as [string, Record<string, unknown>][]) {
        const st = await env.s.request<{ thread: { id: string } }>("thread/start", params);
        const calls0 = env.mcp.calls.length;
        const t1 = await env.s.runTurn(st.thread.id, '[[CALL mcp__opendots_dot/echo {"msg":"V1-ns"}]]');
        const reachedNs = env.mcp.calls.slice(calls0).some((c) => c.args.msg === "V1-ns");
        const mcpItem = completedItemsOf(t1.notes).find((i) => i.type === "mcpToolCall");
        const calls1 = env.mcp.calls.length;
        const t2 = await env.s.runTurn(st.thread.id, '[[FN mcp__opendots_dot__echo {"msg":"V1-flat"}]]');
        const reachedFlat = env.mcp.calls.slice(calls1).some((c) => c.args.msg === "V1-flat");
        const flatMsg = completedItemsOf(t2.notes).find((i) => i.type === "agentMessage");
        res.mcpCall[`${m} ${label}`] = {
          config: label,
          namespaced: { reached: reachedNs, ...(mcpItem ? { itemType: String(mcpItem.type), output: JSON.stringify((mcpItem as { result?: unknown }).result).slice(0, 200) } : {}) },
          flat: { reached: reachedFlat, ...(flatMsg ? { output: String((flatMsg as { text?: unknown }).text).slice(0, 200) } : {}) },
        };
        await env.s.tryRequest("thread/unsubscribe", { threadId: st.thread.id });
      }
    }
    if (opts.out) writeJson(join(opts.out, "v01-tools.json"), res);
    return res;
  } finally {
    await env.close();
  }
}
