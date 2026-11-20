// SPDX-License-Identifier: GPL-3.0-or-later
// GET /api/v1/dots/:id/brain（m5-spec 2.16、11.1）：外部大脑的状态加如实标注。运行时的状态由假的 externalDots 给。
import { CODEX_RUNTIME_ID, READ_ROUTES, type DotToolCheck, type ExternalBrain } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import type { BrainUserInstructions } from "../dot/brain-hooks.ts";
import type { ExternalBrainView, ExternalDots } from "../dot/external.ts";
import { fx } from "../store/fixtures.ts";
import { USER_INSTRUCTIONS_RULE, brainLabels, costSourceLabel, inReadOnlyFallback, type DotBrainResponse } from "./dot-brain.ts";
import { routeAccess } from "./auth.ts";
import { buildOpenApiDocument } from "./openapi.ts";
import { makeHarness } from "./test-helpers.ts";

const CODEX: ExternalBrain = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: "gpt-5.5", effort: null, contextWindow: null, readOnlyCommandsAck: false };
const CHECK: DotToolCheck = { version: "0.169.0", model: "gpt-5.5", configFingerprint: "sha256:x", ok: true, visibleTools: ["capabilities"], message: null, checkedAt: "2026-11-19T00:00:00.000Z" };

function view(o: Partial<ExternalBrainView> = {}): ExternalBrainView {
  return {
    dotId: "dot_c",
    brain: CODEX,
    process: "running",
    sessionId: "dss_c",
    nativeThreadId: "thr_1",
    brainGeneration: 3,
    version: "0.169.0",
    costSource: "unmetered",
    selfCheck: { ok: true, message: null, visibleTools: ["capabilities"] },
    contextWindow: 258_400,
    autoCompactLimit: 232_560,
    usage: { tokens: 40_000, quality: "exact", at: "2026-11-19T01:00:00.000Z" },
    baseOverheadTokens: 14_000,
    readOnlyFallback: false,
    turnActive: false,
    lastError: null,
    retrying: null,
    ...o,
  };
}

async function harness(
  v: ExternalBrainView | null,
  o: { brain?: ExternalBrain; check?: DotToolCheck; userInstructions?: BrainUserInstructions | null; session?: { brain: ExternalBrain; autoCompactLimit: number | null } } = {},
) {
  const asked: string[] = [];
  const externalDots = {
    brainStatus: (id: string) => {
      asked.push(id);
      return v;
    },
    brainUserInstructions: async (kind: string) => {
      asked.push(`ui:${kind}`);
      return o.userInstructions ?? null;
    },
  } as unknown as ExternalDots;
  const h = await makeHarness({ externalDots });
  h.store.append({ type: "runtime.updated", payload: fx.agentRuntime({ id: CODEX_RUNTIME_ID, kind: "codex", name: "Codex", source: "builtin", launch: null, status: { state: "ready", version: "0.169.0", dotToolCheck: o.check ?? CHECK } }) });
  h.store.append({ type: "dot.created", payload: fx.dot({ id: "dot_c", model: null, brain: o.brain ?? CODEX, currentSessionId: "dss_c" }) });
  const sess = o.session ?? { brain: CODEX, autoCompactLimit: 232_560 };
  h.store.append({ type: "dot_session.started", payload: fx.dotSession({ id: "dss_c", dotId: "dot_c", contextWindow: 258_400, ...sess }) });
  h.store.append({ type: "dot.created", payload: fx.dot({ id: "dot_api" }) });
  return { h, asked };
}

describe("GET /dots/:id/brain", () => {
  it("给出进程、会话编号、代数、读数和质量、自检、条目的核对结论、上限和如实标注", async () => {
    const { h, asked } = await harness(view());
    const res = await h.request("GET", "/api/v1/dots/dot_c/brain");
    expect(res.status).toBe(200);
    const body = (await res.json()) as DotBrainResponse;
    expect(asked).toEqual(["dot_c", "ui:codex"]);
    expect(body).toMatchObject({
      dotId: "dot_c",
      process: "running",
      sessionId: "dss_c",
      nativeThreadId: "thr_1",
      brainGeneration: 3,
      usage: { tokens: 40_000, quality: "exact" },
      selfCheck: { ok: true },
      runtime: { id: CODEX_RUNTIME_ID, state: "ready", version: "0.169.0" },
      dotToolCheck: { ok: true, version: "0.169.0" },
      limits: { limit: 232_560, trigger: 150_000 },
      costLabel: costSourceLabel("unmetered"),
    });
    expect(body.labels.map((l) => l.rule)).toContain("不执行命令、不改文件、不读源码");
    const tools = body.labels.find((l) => l.rule === "不执行命令、不改文件、不读源码")!;
    expect(tools.guarantee).toBe("best_effort");
    expect(tools.text).toContain("Codex 0.169.0 在本机按你的配置模拟核对过");
    // 看得见的条目打断暂停；不出条目的按采样边界推断，会多报也会漏报（m5-spec 2.16）。
    expect(tools.text).toContain("运行中出现自带工具的条目或审批请求就打断暂停（事后的）");
    expect(tools.text).toContain("只能按采样边界间接推断");
    expect(tools.text).toContain("会多报（模型调了不存在的工具也报）也会漏报");
  });

  it("只改了窗口覆盖（不接替，会话快照还是旧的）：上限马上按 Dot 现在的覆盖算（m5-spec 2.11）", async () => {
    const small: ExternalBrain = { ...CODEX, contextWindow: 100_000 };
    const { h } = await harness(view({ brain: small }), { brain: small });
    expect(h.store.get("dotSessions", "dss_c")!.brain).toMatchObject({ contextWindow: null });
    const body = (await (await h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    const u = h.store.settings().usage;
    expect(body.limits).toEqual({ limit: 100_000, trigger: Math.min(u.warnAbsoluteTokens, Math.floor(100_000 * u.warnFraction)), hard: Math.floor(100_000 * u.hardFraction) });
  });

  it("一轮进行中调大了覆盖（10 万 → 20 万，进程还是按旧覆盖开的）：上限照会话记的（新覆盖换算的阈值）算，和运行时判断压缩用的一样（审查 F2）", async () => {
    const big: ExternalBrain = { ...CODEX, contextWindow: 200_000 };
    const { h } = await harness(view({ brain: big, autoCompactLimit: 90_000 }), { brain: big, session: { brain: big, autoCompactLimit: 180_000 } });
    const body = (await (await h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    // 进程的阈值照实写旧的；触发点、硬线按下一轮开始前重开以后的。
    expect(body.autoCompactLimit).toBe(90_000);
    expect(body.limits).toEqual({ limit: 180_000, trigger: 144_000, hard: 171_000 });
  });

  it("没起过进程：版本取条目的；读数是估计的照写", async () => {
    const { h } = await harness(view({ process: "stopped", version: null, usage: { tokens: 20_000, quality: "estimate", at: "2026-11-19T01:00:00.000Z" }, selfCheck: null }));
    const body = (await (await h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    expect(body).toMatchObject({ process: "stopped", version: "0.169.0", usage: { quality: "estimate" }, selfCheck: null });
  });

  it("路由登记在 contracts 的 READ_ROUTES：令牌只读档能读，OpenAPI 里有它和返回的结构", () => {
    expect(READ_ROUTES).toContain("/dots/:id/brain");
    expect(routeAccess("GET", "/api/v1/dots/dot_c/brain")).toBe("read");
    expect(routeAccess("POST", "/api/v1/dots/dot_c/brain")).toBe("web");
    const doc = buildOpenApiDocument() as { paths: Record<string, Record<string, { parameters: { name: string }[]; responses: Record<string, { content?: Record<string, { schema: { properties?: Record<string, unknown>; required?: string[] } }> }> }>>; components: { schemas: Record<string, unknown> } };
    const op = doc.paths["/dots/{id}/brain"]?.get;
    expect(op?.parameters.map((p) => p.name)).toEqual(["id"]);
    const schema = op?.responses["200"]?.content?.["application/json"]?.schema;
    // 结构和 DotBrainResponse 的字段一一对上（多了少了这里就不过）。
    const sample: Record<keyof DotBrainResponse, true> = {
      dotId: true, brain: true, process: true, sessionId: true, nativeThreadId: true, brainGeneration: true, version: true, costSource: true, selfCheck: true,
      contextWindow: true, autoCompactLimit: true, usage: true, baseOverheadTokens: true, readOnlyFallback: true, turnActive: true, lastError: true,
      retrying: true, runtime: true, dotToolCheck: true, limits: true, costLabel: true, userInstructions: true, labels: true,
    };
    expect(Object.keys(schema?.properties ?? {}).sort()).toEqual(Object.keys(sample).sort());
    expect([...(schema?.required ?? [])].sort()).toEqual(Object.keys(sample).sort());
    expect(schema?.properties?.brain).toEqual({ $ref: "#/components/schemas/ExternalBrain" });
    expect(doc.components.schemas).toHaveProperty("ExternalBrain");
    expect(doc.components.schemas).toHaveProperty("DotToolCheck");
  });

  it("API 大脑的、不存在的、没接上外部大脑的 404；要先配对", async () => {
    const { h } = await harness(null);
    expect((await h.request("GET", "/api/v1/dots/dot_api/brain")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/dots/dot_nope/brain")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/dots/dot_c/brain")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/dots/dot_c/brain", { cookie: null })).status).toBe(401);
  });

  it("如实标注：Codex 核对不过写出原因；没核对过照写；Claude 的工具锁定是平台强制、@路径不展开", () => {
    const bad = brainLabels("codex", { ...CHECK, ok: false, message: "多出来的工具：exec" }, "0.169.0");
    expect(bad.find((l) => l.rule.startsWith("不执行命令"))!.text).toContain("Codex 0.169.0 的自带工具关不干净：多出来的工具：exec");
    expect(brainLabels("codex", null, null).find((l) => l.rule.startsWith("不执行命令"))!.text).toContain("还没有核对过");
    // 带种类的：多出来的写工具名，没跑成的写"没核对成"（网页审查 F-04）
    const extra = brainLabels("codex", { ...CHECK, ok: false, message: "多出来的工具：exec", failure: "extra_tools", extraTools: ["exec"] }, "0.169.0");
    expect(extra.find((l) => l.rule.startsWith("不执行命令"))!.text).toContain("Codex 0.169.0 的自带工具关不干净：exec。");
    const timeout = brainLabels("codex", { ...CHECK, ok: false, message: "核对超时（120000 毫秒）", failure: "not_run" }, "0.169.0");
    expect(timeout.find((l) => l.rule.startsWith("不执行命令"))!.text).toContain("Codex 0.169.0 的自带工具没核对成：核对超时（120000 毫秒）。");
    const claude = brainLabels("claude", null, null);
    expect(claude.find((l) => l.rule.startsWith("不执行命令"))!.guarantee).toBe("platform");
    expect(claude.find((l) => l.rule.startsWith("@路径"))).toMatchObject({ guarantee: "platform" });
    expect(brainLabels("codex", CHECK, null).find((l) => l.rule.startsWith("@路径"))).toMatchObject({ guarantee: "not_applicable" });
    expect(costSourceLabel("unknown_auth")).toContain("登录方式不明，花费没有计入");
    expect(costSourceLabel(null)).toBeNull();
  });

  it("D-308 的退路模式：那一行写\"不执行命令只靠提示词\"；没勾选、核对通过、Claude 照原样", async () => {
    const BAD = { ...CHECK, ok: false, message: "多出来的工具：exec" };
    const ACK: ExternalBrain = { ...CODEX, readOnlyCommandsAck: true };
    const row = (labels: { rule: string; text: string }[]) => labels.find((l) => l.rule.startsWith("不执行命令"))!.text;
    // 勾了、核对没过：没起进程也按退路模式写（一开就是退路模式）。
    const a = await harness(view({ brain: ACK, process: "stopped" }), { brain: ACK, check: BAD });
    const body = (await (await a.h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    expect(row(body.labels)).toMatch(/^不执行命令只靠提示词/);
    expect(row(body.labels)).toContain("只记录、不暂停");
    // 正在跑的会话是退路模式（运行时报的）。
    const live = await harness(view({ readOnlyFallback: true }));
    expect(row(((await (await live.h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse).labels)).toMatch(/^不执行命令只靠提示词/);
    // 勾了、核对没跑成：退路不放行，照原样写"尽力而为"。
    const nr = await harness(view({ brain: ACK, process: "stopped" }), { brain: ACK, check: { ...BAD, failure: "not_run" } });
    expect(row(((await (await nr.h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse).labels)).toMatch(/^尽力而为/);
    // 没勾选：核对不过也照原样写"尽力而为"。
    const b = await harness(view({ process: "stopped" }), { check: BAD });
    expect(row(((await (await b.h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse).labels)).toMatch(/^尽力而为/);
    // 判断：勾了而且核对过、没通过；核对通过、没核对过的不算。
    expect(inReadOnlyFallback(ACK, BAD, false)).toBe(true);
    expect(inReadOnlyFallback(ACK, CHECK, false)).toBe(false);
    expect(inReadOnlyFallback(ACK, null, false)).toBe(false);
    expect(inReadOnlyFallback(CODEX, BAD, false)).toBe(false);
    expect(inReadOnlyFallback({ ...ACK, kind: "claude" }, BAD, false)).toBe(false);
    expect(row(brainLabels("claude", null, null, true))).not.toContain("只靠提示词");
  });
  it("用户级 AGENTS.md（D-314）：Codex 有生效的文件时给出路径，多一行如实标注；没有就不加；Claude 不查", async () => {
    const UI: BrainUserInstructions = { path: "/home/u/.codex/AGENTS.md", file: "AGENTS.md" };
    const a = await harness(view(), { userInstructions: UI });
    const body = (await (await a.h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    expect(body.userInstructions).toEqual(UI);
    const row = body.labels.find((l) => l.rule === USER_INSTRUCTIONS_RULE)!;
    expect(row.guarantee).toBe("best_effort");
    expect(row.text).toContain("/home/u/.codex/AGENTS.md 由 Codex 带进 Dot 的上下文");
    expect(row.text).toContain("每一轮重新读");
    // 排在"只认来源为你的指令"后面。
    const rules = body.labels.map((l) => l.rule);
    expect(rules.indexOf(USER_INSTRUCTIONS_RULE)).toBe(rules.indexOf('只认来源为"你"的指令') + 1);

    const none = await harness(view());
    const b = (await (await none.h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    expect(b.userInstructions).toBeNull();
    expect(b.labels.map((l) => l.rule)).not.toContain(USER_INSTRUCTIONS_RULE);

    const CLAUDE: ExternalBrain = { ...CODEX, kind: "claude", runtimeId: "rt:claude" };
    const c = await harness(view({ brain: CLAUDE }), { brain: CLAUDE, userInstructions: UI });
    const cb = (await (await c.h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    expect(cb.userInstructions).toBeNull();
    expect(c.asked).not.toContain("ui:codex");
    expect(brainLabels("claude", null, null, false, UI).map((l) => l.rule)).not.toContain(USER_INSTRUCTIONS_RULE);
  });

  it("GET /runtimes/:id/user-instructions：Codex 条目现查；别的条目 null；不存在的 404；令牌只读档能读", async () => {
    const UI: BrainUserInstructions = { path: "/home/u/.codex/AGENTS.override.md", file: "AGENTS.override.md" };
    const { h, asked } = await harness(view(), { userInstructions: UI });
    const res = await h.request("GET", `/api/v1/runtimes/${CODEX_RUNTIME_ID}/user-instructions`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ runtimeId: CODEX_RUNTIME_ID, userInstructions: UI });
    expect(asked).toEqual(["ui:codex"]);
    h.store.append({ type: "runtime.updated", payload: fx.agentRuntime({ id: "rt_acp", kind: "acp", name: "别的", status: { state: "ready" } }) });
    expect(await (await h.request("GET", "/api/v1/runtimes/rt_acp/user-instructions")).json()).toEqual({ runtimeId: "rt_acp", userInstructions: null });
    expect((await h.request("GET", "/api/v1/runtimes/rt_nope/user-instructions")).status).toBe(404);
    expect(routeAccess("GET", "/api/v1/runtimes/rt_x/user-instructions")).toBe("read");
    const doc = buildOpenApiDocument() as { paths: Record<string, Record<string, unknown>> };
    expect(doc.paths["/runtimes/{id}/user-instructions"]?.get).toBeDefined();
  });
});
