// SPDX-License-Identifier: GPL-3.0-or-later
// 独立审核只产生绑定当前请求的单次决定；测试不调用 provider 或运行器。
import { BUILTIN_RUNTIME_ID, CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, Command, DOT_WORK_MIN_TOOLSET, ModelRef, builtinCapabilities, ids, type AgentPreset, type EffectRecord, type Settings } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { CoreSim } from "../src/testing.ts";
import { approvalReviewContext, approvalReviewPolicyHash, approvalReviewRequestHash } from "../src/approval-review.ts";
import { addAcp, enableClaude, probeResult } from "./m4-a-helpers.ts";
import { boot, setup } from "./regress/helpers.ts";

type ReviewConfig = Settings["approvalReview"];
type Decision = "allow_once" | "deny";
const MODEL = { provider: "faux", modelId: "reviewer-1" };
const AGENT_MODEL = { provider: "faux", modelId: "executor-1", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };
const usage = (costUsd: number | null = 0.01) => ({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd });
let sequence = 0;

function enable(s: CoreSim, patch: Partial<ReviewConfig> = {}) {
  s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { enabled: true, model: MODEL, ...patch } } } });
}

function toolRequest(s: CoreSim, agentId: string, extra: Record<string, unknown> = {}): string {
  const id = `req:review:${++sequence}`;
  const builtin = s.get("agents", agentId).driver === "builtin";
  s.ingest(agentId, {
    type: "request.updated", turnId: s.get("agents", agentId).currentTurnId,
    request: {
      id, kind: "agent_approval", status: "pending", nativeMethod: builtin ? "builtin/tool_approval" : "item/commandExecution/requestApproval",
      nativeParams: { tool: "read_file", path: "README.md", command: "cat README.md", cwd: "/tmp/demo" },
      title: "读取 README", body: "cat README.md", hasFullText: true, isBlocking: true,
      options: builtin ? [{ id: "allow_once", label: "允许一次" }, { id: "deny", label: "拒绝" }] : [{ id: "accept", label: "允许一次" }, { id: "acceptForSession", label: "本会话允许" }, { id: "decline", label: "拒绝" }],
      itemNativeId: null, grantsNetwork: false, ...extra,
    },
  });
  return id;
}

function enableBuiltin(s: CoreSim): string {
  s.run("user", { type: "runtime.update", payload: { runtimeId: BUILTIN_RUNTIME_ID, enabled: true, builtin: {
    model: AGENT_MODEL, maxModelRequests: 60, maxDurationMin: 30,
  } } });
  probeResult(s, BUILTIN_RUNTIME_ID, { state: "ready", capabilities: builtinCapabilities(), sandbox: { mode: "bwrap", available: true, reason: null } });
  return BUILTIN_RUNTIME_ID;
}

function toolFixture(config: Partial<ReviewConfig> | false = {}, runtime?: (s: CoreSim) => string, requestExtra: Record<string, unknown> = {}) {
  const env = setup();
  env.s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  const runtimeId = runtime ? runtime(env.s) : enableBuiltin(env.s);
  const preset = env.s.get("agentRuntimes", runtimeId).kind === "acp" ? "full_access" : "workspace_write";
  if (config !== false) enable(env.s, config);
  const { agentId } = env.s.run("user", {
    type: "agent.create", payload: { workspaceId: env.rootWs, title: "阅读文档", brief: "读取 README 并总结安装步骤", preset, runtimeId },
  }).result as { agentId: string };
  boot(env.s, agentId);
  const requestId = toolRequest(env.s, agentId, requestExtra);
  return { ...env, agentId, requestId };
}

function spawnFixture(config: Partial<ReviewConfig> | false = {}, userIntent = true, opts: { runtime?: (s: CoreSim) => string; preset?: AgentPreset; network?: boolean } = {}) {
  const env = setup();
  env.s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  const runtimeId = opts.runtime?.(env.s);
  env.s.run("user", { type: "dot.update", payload: { dotId: env.dotId, permissionCeiling: "full_access" } });
  if (userIntent) env.s.run("user", { type: "dot.message.send", payload: { dotId: env.dotId, text: "派一个 Agent 读取 README 并总结安装步骤" } });
  if (config !== false) enable(env.s, { reviewSpawns: true, ...config });
  const res = env.s.run("user", {
    type: "agent.spawn", payload: { dotId: env.dotId, workspaceId: env.rootWs, title: "阅读文档", brief: "读取 README 并总结安装步骤", preset: opts.preset ?? "full_access", ...(runtimeId ? { runtimeId } : {}), ...(opts.network === undefined ? {} : { network: opts.network }) },
  }).result as { agentId: string; approvalRequestId: string };
  expect(res.approvalRequestId).toBeTruthy();
  return { ...env, agentId: res.agentId, requestId: res.approvalRequestId };
}

function review(s: CoreSim, requestId: string): EffectRecord {
  return s.one("approval.review", (e) => (e.body.payload as { requestId?: string }).requestId === requestId);
}

function claimBody(s: CoreSim, requestId: string) {
  const audit = s.get("requests", requestId).autoReview!;
  return { type: "approval_review.claim", payload: { requestId, requestHash: audit.requestHash, policyHash: audit.policyHash } } as const;
}

function claim(s: CoreSim, requestId: string) {
  expect(s.run("runtime", claimBody(s, requestId)).result).toEqual({ claimed: true });
  expect(s.get("requests", requestId).autoReview).toMatchObject({ status: "reviewing", startedAt: s.now });
}

function complete(s: CoreSim, requestId: string, decision: Decision | "manual", costUsd: number | null = 0.01) {
  const effect = review(s, requestId);
  claim(s, requestId);
  // 通过执行器边界注入旧 manual，覆盖升级前已在运行的审核结果。
  s.state.setEffectStatus(effect.effectId, "running", s.now);
  s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "succeeded", result: { verdict: { decision, reason: `审核决定：${decision}` }, usage: usage(costUsd) } } });
  s.state.setEffectStatus(effect.effectId, "succeeded", s.now);
  return effect;
}

function responseEffects(s: CoreSim, requestId: string) {
  return [...s.state.effectRows.values()].filter((e) => e.body.type === "agent.respond" && e.body.payload.requestId === requestId);
}

function expectDenied(s: CoreSim, requestId: string, reason?: string) {
  const request = s.get("requests", requestId);
  expect(request).toMatchObject({ answeredBy: "auto_review", autoReview: { status: "denied", completedAt: s.now } });
  expect(request.autoReview!.reason.trim().length).toBeGreaterThan(0);
  if (request.kind === "spawn_approval") {
    expect(request).toMatchObject({ status: "resolved", response: { decision: "reject", note: request.autoReview!.reason }, resolvedAt: s.now });
    expect(s.get("agents", request.agentId!).status).toBe("stopped");
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === request.agentId)).toHaveLength(0);
    expect(responseEffects(s, requestId)).toHaveLength(0);
  } else {
    const optionId = s.get("agents", request.agentId!).driver === "builtin" ? "deny" : "decline";
    expect(request).toMatchObject({ status: "answered", response: { optionId, text: null, reason: request.autoReview!.reason } });
    expect(responseEffects(s, requestId)).toHaveLength(1);
    expect(responseEffects(s, requestId)[0]!.body.payload).toMatchObject({ response: { kind: "decision", optionId, reason: request.autoReview!.reason } });
  }
  if (reason) expect(request.autoReview!.reason).toContain(reason);
}

function activeToken(s: CoreSim, scope: "read" | "operate" | "admin") {
  const { tokenId } = s.run("user", { type: "api_token.create", payload: { name: `审核测试${++sequence}`, scope, expiresAt: null } }).result as { tokenId: string };
  s.run("client", { type: "api_token.claim", payload: { tokenId, tokenHash: (++sequence).toString(16).padStart(64, "0") } }, ids.apiTokenClaim(tokenId));
  return tokenId;
}

describe("独立审核的启用与来源边界", () => {
  it("默认关闭；已有工具审批只在用户启用并配置模型后入队", () => {
    const { s, requestId } = toolFixture(false);
    expect(s.state.settings().approvalReview).toMatchObject({ enabled: false, reviewSpawns: false, model: null });
    expect(s.get("requests", requestId).autoReview).toBeUndefined();
    expect(s.pending("approval.review")).toHaveLength(0);
    enable(s);
    expect(s.get("requests", requestId).autoReview).toMatchObject({ status: "queued", startedAt: null, model: MODEL });
    expect(review(s, requestId).queueKey).toBe("approval-review");
  });

  it("总开关允许未配置独立模型；builtin 请求直接拒绝而不新增人工待处理", () => {
    const { s, requestId } = toolFixture(false);
    expect(s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { enabled: true, model: null } } } }).ok).toBe(true);
    expectDenied(s, requestId, "模型");
    expect(s.get("requests", requestId).autoReview).toMatchObject({ source: "independent", model: null, startedAt: null, usage: null });
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it("builtin 工具只选择独立审核模型，不复用执行任务模型", () => {
    const { s, agentId, requestId } = toolFixture();
    expect(s.get("agents", agentId)).toMatchObject({ driver: "builtin", runtimeId: BUILTIN_RUNTIME_ID, model: AGENT_MODEL.modelId });
    expect(s.get("requests", requestId).autoReview).toMatchObject({ source: "independent", status: "queued", model: MODEL });
    expect(review(s, requestId).body.payload).toMatchObject({ requestId });
    expect(responseEffects(s, requestId)).toHaveLength(0);
  });

  it("升级前已在运行的 Codex 独立审核迟到 allow 也只能拒绝，不重复付费或批准", () => {
    const { s, agentId, requestId } = toolFixture(false, () => CODEX_RUNTIME_ID);
    // 精确模拟旧版本持久化的 reviewing 审核；不通过新版本调度器创建旧行为。
    const settings = s.state.settings();
    s.state.applyEvent({ type: "settings.updated", payload: { ...settings, approvalReview: { ...settings.approvalReview, enabled: true, model: ModelRef.parse(MODEL) } } });
    const request = s.get("requests", requestId);
    const policyHash = approvalReviewPolicyHash(s.state.settings());
    const requestHash = approvalReviewRequestHash(s.state, request);
    s.state.applyEvent({ type: "request.updated", payload: { ...request, autoReview: {
      status: "reviewing", model: ModelRef.parse(MODEL), policyHash, requestHash, requestedAt: s.now, startedAt: s.now,
      completedAt: null, workOrderId: null, reason: "升级前的独立审核", usage: null,
    } } });
    const effect: EffectRecord = {
      effectId: `eff:legacy-review:${++sequence}`, commandId: "cmd:legacy-review", queueKey: "approval-review",
      body: { type: "approval.review", payload: { requestId, requestHash, policyHash } }, status: "running", attemptCount: 1,
      stopRequested: false, availableAt: s.now, lastError: null, createdAt: s.now, updatedAt: s.now, completedAt: null,
    };
    s.state.effectRows.set(effect.effectId, effect);
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "旧模型已批准" }, usage: usage(0.04) });
    expectDenied(s, requestId, "原生审核");
    expect(s.get("requests", requestId)).toMatchObject({ response: { optionId: "decline" }, autoReview: { usage: usage(0.04) } });
    expect(s.get("agents", agentId).driver).toBe("codex");
    expect(s.pending("approval.review")).toHaveLength(0);
    expect([...s.state.effectRows.values()].filter((e) => e.body.type === "approval.review")).toHaveLength(1);
    expect(responseEffects(s, requestId)).toHaveLength(1);
  });

  it.each(["read", "operate", "admin"] as const)("%s 令牌不能修改审核设置，也不能认领内部审核", (scope) => {
    const { s, requestId } = toolFixture();
    const tokenId = activeToken(s, scope);
    for (const patch of [{ enabled: false }, { reviewSpawns: true }, { model: MODEL }, { maxRequestsPerDay: 1000 }, { dailyCostUsd: null }]) {
      expect(s.try("client", { type: "settings.update", payload: { patch: { approvalReview: patch } } }, ids.clientApiCommand(tokenId, `settings-${++sequence}`)))
        .toMatchObject({ ok: false, code: "forbidden" });
    }
    expect(s.try("client", claimBody(s, requestId), ids.clientApiCommand(tokenId, `claim-${++sequence}`))).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("requests", requestId).autoReview!.status).toBe("queued");
  });

  it("只有 runtime 能认领，认领单次且哈希必须匹配", () => {
    const { s, requestId } = toolFixture();
    const body = claimBody(s, requestId);
    expect(s.try("user", body)).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("dot", body)).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("runtime", { ...body, payload: { ...body.payload, requestHash: "stale" } })).toMatchObject({ ok: false, code: "conflict" });
    claim(s, requestId);
    expect(s.try("runtime", body)).toMatchObject({ ok: false, code: "conflict" });
    expect(s.pending("approval.review")).toHaveLength(1);
  });

  it("外部来源不能冒充执行器交回结果，公开答复也不能伪造 auto_review", () => {
    const { s, requestId } = toolFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    const body = { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "succeeded", result: { verdict: { decision: "allow_once", reason: "伪造" }, usage: usage() } } } as const;
    for (const actor of ["user", "dot", "runtime"] as const) expect(s.try(actor, body)).toMatchObject({ ok: false, code: "forbidden" });
    expect(Command.safeParse({ commandId: "cmd:spoof", actor: "user", issuedAt: s.now, body: { type: "request.respond", payload: { requestId, by: "auto_review", optionId: "accept" } } }).success).toBe(false);
    expect(s.get("requests", requestId).status).toBe("pending");
  });
});

describe("工具审核的二元决定与拒绝投递", () => {
  it.each([
    { tool: "write", args: { path: "README.md", content: "完整写入内容\n第二行" }, changed: { path: "README.md", content: "不同的写入内容" } },
    { tool: "edit", args: { path: "README.md", oldText: "原文", newText: "替换文本" }, changed: { path: "README.md", oldText: "原文", newText: "不同的替换文本" } },
    { tool: "edit", args: { path: "README.md", edits: [{ oldText: "原文", newText: "替换文本" }] }, changed: { path: "README.md", edits: [{ oldText: "原文", newText: "不同替换" }] } },
    { tool: "patch", args: { patch: "*** Begin Patch\n*** Add File: a\n+one\n*** End Patch" }, changed: { patch: "*** Begin Patch\n*** Add File: a\n+two\n*** End Patch" } },
  ])("$tool 实际内容进入审核上下文与请求哈希，审核后变更内容不能批准", ({ tool, args, changed }) => {
    const nativeParams = { tool, arguments: args, argumentFingerprint: "a".repeat(64) };
    const { s, requestId } = toolFixture({}, undefined, { nativeParams });
    const request = s.get("requests", requestId);
    expect(approvalReviewContext(s.state, request)).toMatchObject({ request: { params: nativeParams } });
    const originalHash = approvalReviewRequestHash(s.state, request);
    expect(request.autoReview!.requestHash).toBe(originalHash);
    const effect = review(s, requestId);
    claim(s, requestId);
    s.state.applyEvent({ type: "request.updated", payload: { ...s.get("requests", requestId), nativeParams: { ...nativeParams, arguments: changed } } });
    expect(approvalReviewRequestHash(s.state, s.get("requests", requestId))).not.toBe(originalHash);
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "旧内容符合用户目标" }, usage: usage() });
    expectDenied(s, requestId, "请求或设置已变化");
  });

  it.each([
    { tool: "write" },
    { tool: "write", arguments: { path: "README.md" }, argumentFingerprint: "a".repeat(64) },
    { tool: "write", arguments: { path: "README.md", content: "text" } },
    { tool: "write", arguments: { path: "README.md", content: "text" }, argumentFingerprint: "invalid" },
    { tool: "edit", arguments: { path: "README.md", oldText: "原文" }, argumentFingerprint: "a".repeat(64) },
    { tool: "edit", arguments: { path: "README.md", oldText: "", newText: "replacement" }, argumentFingerprint: "a".repeat(64) },
    { tool: "edit", arguments: null, argumentFingerprint: "a".repeat(64) },
    { tool: "edit", arguments: { path: "README.md", edits: [] }, argumentFingerprint: "a".repeat(64) },
    { tool: "edit", arguments: { path: "README.md", edits: [{ oldText: "old" }] }, argumentFingerprint: "a".repeat(64) },
    { tool: "edit", arguments: { path: "README.md", edits: [{ oldText: "old", newText: "new" }], oldText: "old", newText: "new" }, argumentFingerprint: "a".repeat(64) },
    { tool: "patch", arguments: { patch: "content" } },
    { tool: "patch", arguments: { patch: "" }, argumentFingerprint: "a".repeat(64) },
  ])("写入或编辑缺少完整执行证据时直接拒绝：%j", (nativeParams) => {
    const { s, requestId } = toolFixture({}, undefined, { nativeParams });
    expectDenied(s, requestId, "完整写入或编辑参数");
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it.each(["write", "edit", "patch"])("%s 内容超出审核上下文上限时拒绝，不截断后交模型批准", (tool) => {
    const text = "x".repeat(96001);
    const args = tool === "patch" ? { patch: text } : tool === "write" ? { path: "README.md", content: text } : { path: "README.md", oldText: "original", newText: text };
    const { s, requestId } = toolFixture({}, undefined, { nativeParams: { tool, arguments: args, argumentFingerprint: "a".repeat(64) } });
    expectDenied(s, requestId, "上下文过大");
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.get("requests", requestId).nativeParams).toMatchObject({ arguments: args });
  });

  it.each([
    { tool: "write", arguments: { path: "README.md", content: "" }, argumentFingerprint: "a".repeat(64) },
    { tool: "edit", arguments: { path: "README.md", oldText: "原文", newText: "" }, argumentFingerprint: "a".repeat(64) },
  ])("完整证据中的清空写入或删除文本仍可进入审核：%j", (nativeParams) => {
    const { s, requestId } = toolFixture({}, undefined, { nativeParams });
    expect(s.get("requests", requestId).autoReview).toMatchObject({ status: "queued" });
    expect(s.pending("approval.review")).toHaveLength(1);
  });

  it.each([
    ["allow_once", "allowed", "allow_once"], ["deny", "denied", "deny"],
  ] as const)("%s 只回复白名单内的单次选项并保留实际审批来源", (decision, auditStatus, optionId) => {
    const { s, requestId } = toolFixture();
    complete(s, requestId, decision);
    expect(s.get("requests", requestId)).toMatchObject({ status: "answered", answeredBy: "auto_review", response: { optionId, text: null }, autoReview: { status: auditStatus, usage: usage(), completedAt: s.now } });
    expect(responseEffects(s, requestId)).toHaveLength(1);
    expect(responseEffects(s, requestId)[0]!.body.payload).toMatchObject({ response: { kind: "decision", optionId } });
  });

  it.each(["succeeded", "failed"] as const)("拒绝投递 %s 后保留自动拒绝审计且不恢复人工待处理", (outcome) => {
    const { s, agentId, requestId } = toolFixture();
    complete(s, requestId, "deny");
    expectDenied(s, requestId);
    const response = responseEffects(s, requestId)[0]!;
    if (outcome === "succeeded") s.succeed(response);
    else s.fail(response, "原生会话已断开");
    expect(s.get("requests", requestId)).toMatchObject({
      status: outcome === "succeeded" ? "resolved" : "expired", answeredBy: "auto_review",
      response: { optionId: "deny" }, autoReview: { status: "denied", usage: usage() }, resolvedAt: s.now,
    });
    if (outcome === "failed") expect(s.get("requests", requestId)).toMatchObject({ responseCapability: "not_resumable", notResumableReason: expect.stringContaining("回复没有送到") });
    const feedback = s.get("agents", agentId).outbox.filter((m) => m.from === "platform");
    // builtin 拒绝结果原生携带理由，无需再发平台插话。
    expect(feedback).toHaveLength(0);
    expect(s.pending("agent.steer")).toHaveLength(0);
    expect(responseEffects(s, requestId)).toHaveLength(1);
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it.each(["generation", "currentTurnId"] as const)("拒绝投递期间 %s 变化时不把理由发往新会话", (field) => {
    const { s, agentId, requestId } = toolFixture(false, () => CODEX_RUNTIME_ID);
    enable(s);
    const reason = s.get("requests", requestId).autoReview!.reason;
    const response = responseEffects(s, requestId)[0]!;
    const a = s.get("agents", agentId);
    s.state.applyEvent({ type: "agent.updated", payload: { ...a, ...(field === "generation" ? { generation: a.generation + 1 } : { currentTurnId: null }) } });
    s.succeed(response);
    expect(s.get("requests", requestId)).toMatchObject({ answeredBy: "auto_review", autoReview: { status: "denied", reason } });
    expect(s.get("agents", agentId).outbox.filter((m) => m.from === "platform")).toHaveLength(0);
    expect(s.pending("agent.steer")).toHaveLength(0);
  });

  it.each([
    ["codex", "succeeded"], ["acp", "succeeded"], ["codex", "failed"], ["acp", "failed"],
  ] as const)("%s 原生 resolved 先于拒绝动作 %s：成功仅反馈一次理由，失败保留已成功状态", (driver, outcome) => {
    const acpRequest = {
      nativeMethod: "session/request_permission",
      nativeParams: { toolCall: { title: "读取 README", rawInput: { command: "cat README.md" } }, options: [
        { optionId: "native-allow", name: "允许", kind: "allow_once" },
        { optionId: "native-deny", name: "拒绝", kind: "reject_once" },
      ] },
      options: [{ id: "native-allow", label: "允许" }, { id: "native-deny", label: "拒绝" }],
    };
    const { s, agentId, requestId } = toolFixture(false, driver === "acp" ? (sim) => addAcp(sim, "ACP回复顺序") : () => CODEX_RUNTIME_ID, driver === "acp" ? acpRequest : {});
    expect(s.get("agents", agentId).driver).toBe(driver);
    enable(s);
    expect(s.pending("approval.review")).toHaveLength(0);
    const denied = s.get("requests", requestId);
    expect(denied).toMatchObject({ status: "answered", answeredBy: "auto_review", autoReview: { status: "denied" } });
    const reason = denied.autoReview!.reason;
    expect(reason.trim().length).toBeGreaterThan(0);
    const response = responseEffects(s, requestId)[0]!;
    expect(response.body.payload).toMatchObject({ response: { reason } });
    // respond() 在返回前同步发出适配器事件；必须经过 ingest，而不是直接改读模型。
    s.ingest(agentId, {
      type: "request.updated", turnId: denied.turnId,
      request: {
        id: requestId, kind: "agent_approval", status: "resolved", nativeMethod: denied.nativeMethod, nativeParams: denied.nativeParams,
        title: denied.title, body: denied.body, hasFullText: denied.hasFullText, isBlocking: denied.isBlocking,
        options: denied.options, itemNativeId: null, grantsNetwork: false,
      },
    });
    const resolved = s.get("requests", requestId);
    expect(resolved.status).toBe("resolved");
    expect(s.get("agents", agentId).outbox.filter((m) => m.from === "platform")).toHaveLength(0);
    if (outcome === "succeeded") s.succeed(response);
    else s.fail(response, "已发出 resolved 后原生调用返回异常");
    expect(s.get("requests", requestId)).toEqual(resolved);
    const feedback = s.get("agents", agentId).outbox.filter((m) => m.from === "platform");
    if (outcome === "succeeded") {
      expect(feedback).toHaveLength(1);
      expect(feedback[0]).toMatchObject({ mode: "steer", text: expect.stringContaining(reason) });
    } else expect(feedback).toHaveLength(0);
    // 执行器重交使用同一个幂等命令编号；已反馈的理由不能重复追加。
    s.run("executor", { type: "effect.result", payload: { effectId: response.effectId, effectType: "agent.respond", outcome, result: outcome === "succeeded" ? {} : null, ...(outcome === "failed" ? { error: "已发出 resolved 后原生调用返回异常" } : {}) } }, `cmd:eff:${response.effectId}`);
    expect(s.get("agents", agentId).outbox.filter((m) => m.from === "platform")).toEqual(feedback);
    s.run("executor", { type: "effect.result", payload: { effectId: response.effectId, effectType: "agent.respond", outcome, result: outcome === "succeeded" ? {} : null, ...(outcome === "failed" ? { error: "重复结果" } : {}) } }, `cmd:replay:${response.effectId}`);
    expect(s.get("agents", agentId).outbox.filter((m) => m.from === "platform")).toEqual(feedback);
    expect(responseEffects(s, requestId)).toHaveLength(1);
  });

  it("旧 manual、失败和不合法输出都实际拒绝工具请求", () => {
    for (const outcome of ["manual", "failed", "invalid"] as const) {
      const { s, requestId } = toolFixture();
      const effect = review(s, requestId);
      claim(s, requestId);
      if (outcome === "failed") s.fail(effect, "审核超时");
      else if (outcome === "invalid") s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "succeeded", result: { verdict: { decision: "allow_session", reason: "全放行" }, usage: usage() } } });
      else s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "succeeded", result: { verdict: { decision: "manual", reason: "旧版本无法判断" }, usage: usage() } } });
      expectDenied(s, requestId);
    }
  });

  it("未成功认领的结果不能直接批准", () => {
    const { s, requestId } = toolFixture();
    s.succeed<"approval.review">(review(s, requestId), { verdict: { decision: "allow_once", reason: "跳过认领" }, usage: usage() });
    expectDenied(s, requestId, "认领");
  });

  it("取消时带回的费用仍入审计，取消前的批准不会执行", () => {
    const { s, requestId } = toolFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "cancelled", error: "审核已超时", result: { verdict: { decision: "allow_once", reason: "迟到" }, usage: usage(0.05) } } });
    expectDenied(s, requestId);
    expect(s.get("requests", requestId).autoReview!.usage).toEqual(usage(0.05));
  });

  it("人工先答复，迟到审核保留人工决定且不会再发一次工具答复", () => {
    const { s, requestId } = toolFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "deny" } });
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "迟到批准" }, usage: usage() });
    expect(s.get("requests", requestId)).toMatchObject({ status: "answered", answeredBy: "user", response: { optionId: "deny" }, autoReview: { status: "stale", usage: usage() } });
    expect(responseEffects(s, requestId)).toHaveLength(1);
  });

  it("重复结果、重复调度不会重复答复或重新审核", () => {
    const { s, requestId } = toolFixture();
    const effect = complete(s, requestId, "allow_once");
    const replay = s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "succeeded", result: { verdict: { decision: "deny", reason: "重放篡改" }, usage: usage(99) } } });
    expect(replay.effects.filter((e) => ["agent.respond", "approval.review"].includes(e.body.type))).toHaveLength(0);
    expect(s.get("requests", requestId)).toMatchObject({ response: { optionId: "allow_once" }, autoReview: { status: "allowed", usage: usage() } });
    expect(responseEffects(s, requestId)).toHaveLength(1);
    expect([...s.state.effectRows.values()].filter((e) => e.body.type === "approval.review")).toHaveLength(1);
  });

  it.each([
    { nativeParams: { command: "cat README.md", permissions: { write: ["/etc"] } } },
    { nativeParams: { command: "cat README.md", proposedExecpolicyAmendment: ["bash"] } },
    { nativeParams: { command: "cat README.md", suggestions: [{ type: "addRules", behavior: "allow" }] } },
    { grantsNetwork: true },
    { options: [{ id: "allow_session", label: "本会话都允许" }, { id: "deny", label: "拒绝" }] },
    { hasFullText: false },
  ])("权限扩张、会话级或未经核对的协议不能进入自动批准：%j", (extra) => {
    const { s, agentId } = toolFixture(false);
    const requestId = toolRequest(s, agentId, extra);
    enable(s);
    expectDenied(s, requestId);
    expect(s.pending("approval.review", (e) => (e.body.payload as { requestId?: string }).requestId === requestId)).toHaveLength(0);
  });

  it.each([true, false])("ACP 只按 reject_once 的真实 optionId 拒绝，完整文本=%s", (hasFullText) => {
    const { s, agentId } = toolFixture(false, (sim) => addAcp(sim, "ACP拒绝审核"));
    const requestId = toolRequest(s, agentId, {
      nativeMethod: "session/request_permission", hasFullText,
      nativeParams: { toolCall: { title: "执行命令", rawInput: { command: "cat README.md" } }, options: [
        { optionId: "native-deny-42", name: "拒绝", kind: "reject_once" },
        { optionId: "native-allow-42", name: "允许", kind: "allow_once" },
      ] },
      options: [{ id: "native-deny-42", label: "拒绝" }, { id: "native-allow-42", label: "允许" }],
    });
    enable(s);
    expect(s.get("requests", requestId)).toMatchObject({ status: "answered", answeredBy: "auto_review", response: { optionId: "native-deny-42" }, autoReview: { status: "denied" } });
    const reason = s.get("requests", requestId).autoReview!.reason;
    expect(reason.trim().length).toBeGreaterThan(0);
    expect(s.get("requests", requestId).response).toMatchObject({ reason });
    expect(responseEffects(s, requestId)).toHaveLength(1);
    expect(responseEffects(s, requestId)[0]!.body.payload).toMatchObject({ response: { kind: "decision", optionId: "native-deny-42", reason } });
    expect(s.pending("approval.review", (e) => (e.body.payload as { requestId: string }).requestId === requestId)).toHaveLength(0);
  });

  it.each([
    { nativeMethod: "unknown/approval" },
    { nativeMethod: "session/request_permission", nativeParams: { options: [{ optionId: "decline", kind: "allow_once" }] } },
    { nativeMethod: "session/request_permission", nativeParams: { options: [{ optionId: "not-offered", kind: "reject_once" }] } },
  ])("没有经核对的拒绝映射时不猜选项而停止 Agent：%j", (extra) => {
    const { s, agentId } = toolFixture(false);
    const requestId = toolRequest(s, agentId, extra);
    enable(s);
    expect(s.get("requests", requestId)).toMatchObject({ status: "expired", responseCapability: "not_resumable", response: null, autoReview: { status: "denied", completedAt: s.now } });
    expect(s.get("agents", agentId).status).toBe("stopping");
    expect(responseEffects(s, requestId)).toHaveLength(0);
    expect(s.pending("approval.review", (e) => (e.body.payload as { requestId: string }).requestId === requestId)).toHaveLength(0);
    expect(s.pending("process.terminate", (e) => (e.body.payload as { ownerId: string }).ownerId === agentId)).toHaveLength(1);
  });
});

describe("审核上下文发生变化", () => {
  const changes: [string, (s: CoreSim, agentId: string, requestId: string) => void][] = [
    ["新的用户消息", (s, agentId) => { s.run("user", { type: "agent.message.send", payload: { agentId, text: "停止当前方案，先只检查风险", from: "user", mode: "queue" } }); }],
    ["任务简报变化", (s, agentId) => { const a = s.get("agents", agentId); s.state.applyEvent({ type: "agent.updated", payload: { ...a, brief: "新的任务范围" } }); }],
    ["工具参数变化", (s, _agentId, requestId) => { const r = s.get("requests", requestId); s.state.applyEvent({ type: "request.updated", payload: { ...r, nativeParams: { command: "rm README.md", cwd: "/tmp/demo" } } }); }],
    ["审核配置变化", (s) => { s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { timeoutSec: 60 } } } }); }],
    ["明确关闭审核", (s) => { s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { enabled: false } } } }); }],
    ["运行条目停用", (s, agentId) => { s.run("user", { type: "runtime.update", payload: { runtimeId: s.get("agents", agentId).runtimeId, enabled: false } }); }],
  ];
  it.each(changes)("%s 使已认领的旧结果失效", (_name, change) => {
    const { s, agentId, requestId } = toolFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    change(s, agentId, requestId);
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "旧的批准" }, usage: usage() });
    expectDenied(s, requestId);
  });

  it.each([
    ["用户中断", (s: CoreSim, agentId: string) => { s.run("user", { type: "agent.interrupt", payload: { agentId } }); }],
    ["代次变化", (s: CoreSim, agentId: string) => { const a = s.get("agents", agentId); s.state.applyEvent({ type: "agent.updated", payload: { ...a, generation: a.generation + 1 } }); }],
    ["轮次变化", (s: CoreSim, agentId: string) => { const a = s.get("agents", agentId); s.state.applyEvent({ type: "agent.updated", payload: { ...a, currentTurnId: null } }); }],
    ["会话不再加载", (s: CoreSim, agentId: string) => { const a = s.get("agents", agentId); s.state.applyEvent({ type: "agent.updated", payload: { ...a, sessionLoaded: false } }); }],
    ["请求失去 live", (s: CoreSim, _agentId: string, requestId: string) => { const r = s.get("requests", requestId); s.state.applyEvent({ type: "request.updated", payload: { ...r, responseCapability: "not_resumable" } }); }],
  ] as const)("%s 后只将审核标记 stale，不向失效会话投递", (_name, change) => {
    const { s, agentId, requestId } = toolFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    change(s, agentId, requestId);
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "旧会话的批准" }, usage: usage(0.04) });
    expect(s.get("requests", requestId).autoReview).toMatchObject({ status: "stale", usage: usage(0.04), completedAt: s.now });
    expect(responseEffects(s, requestId)).toHaveLength(0);
  });

  it("认领前已有新消息时拒绝启动审核，且后续命令不会重新入队", () => {
    const { s, agentId, requestId } = toolFixture();
    s.run("user", { type: "agent.message.send", payload: { agentId, text: "先不要执行", from: "user" } });
    expect(s.run("runtime", claimBody(s, requestId)).result).toEqual({ claimed: false });
    expectDenied(s, requestId);
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 10 } } });
    expect([...s.state.effectRows.values()].filter((e) => e.body.type === "approval.review")).toHaveLength(1);
  });

  it.each(["model", "maxModelRequests"] as const)("builtin 运行条目的 %s 配置变化使旧审核失效", (field) => {
    const { s, agentId, requestId } = toolFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    const runtimeId = s.get("agents", agentId).runtimeId;
    const before = s.get("agentRuntimes", runtimeId);
    s.run("user", { type: "runtime.update", payload: { runtimeId, builtin: {
      ...before.builtin!, ...(field === "model" ? { model: { ...AGENT_MODEL, modelId: "executor-2" } } : { maxModelRequests: 30 }),
    } } });
    // 恢复同一份探测状态，确保失效来自 builtin 配置本身，而非附带的 probing 状态。
    s.run("runtime", { type: "runtime.probe_result", payload: { runtimeId, status: before.status } });
    expect(s.get("agentRuntimes", runtimeId).status).toEqual(before.status);
    expect(s.get("agentRuntimes", runtimeId).updatedAt).toBe(before.updatedAt);
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "旧配置下的批准" }, usage: usage() });
    expectDenied(s, requestId, "变化");
  });
});

describe("派活审核仍在平台权限边界内", () => {
  const restrictedRuntimes: readonly [string, (s: CoreSim) => string, readonly AgentPreset[]][] = [
    ["builtin", enableBuiltin, ["read_only", "workspace_write", "ask"]],
    ["claude", (s) => { enableClaude(s); return CLAUDE_RUNTIME_ID; }, ["read_only", "workspace_write", "ask"]],
    ["codex", () => CODEX_RUNTIME_ID, ["read_only", "workspace_write"]],
    ["acp", (s) => addAcp(s, "受限派活", { levels: { read_only: {}, workspace_write: {}, ask: {} } }), ["read_only", "workspace_write", "ask"]],
  ];
  const restrictedSpawns = restrictedRuntimes.flatMap(([driver, runtime, presets]) => presets.map((preset) => ({ driver, runtime, preset })));

  it.each(restrictedSpawns)("$driver/$preset 的有效派活批准不被当成原生工具回复拒绝", ({ driver, runtime, preset }) => {
    const { s, agentId, requestId } = spawnFixture({}, true, { runtime, preset, network: true });
    const effect = complete(s, requestId, "allow_once");
    expect(s.get("requests", requestId)).toMatchObject({ status: "resolved", answeredBy: "auto_review", response: { decision: "approve", note: "审核决定：allow_once" }, autoReview: { status: "allowed" } });
    expect(s.get("agents", agentId)).toMatchObject({ driver, preset, network: true, spawnApprovalRequestId: null });
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === agentId)).toHaveLength(1);
    expect(responseEffects(s, requestId)).toHaveLength(0);
    s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "succeeded", result: { verdict: { decision: "allow_once", reason: "重放批准" }, usage: usage() } } });
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === agentId)).toHaveLength(1);
  });

  it.each(restrictedRuntimes)("%s 派活批准仍受审核期间降低的权限上限约束", (_driver, runtime) => {
    const { s, dotId, requestId } = spawnFixture({}, true, { runtime, preset: "workspace_write", network: true });
    const effect = review(s, requestId);
    claim(s, requestId);
    s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "read_only" } });
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "旧权限下可派活" }, usage: usage() });
    expectDenied(s, requestId);
    expect(s.pending("agent.start")).toHaveLength(0);
  });

  it("开启派活审核也不会审核其他平台批准请求", () => {
    const { s, projectId } = setup();
    enable(s, { reviewSpawns: true });
    const { requestId } = s.run("user", { type: "command_config.propose", payload: { projectId, kind: "check", name: "项目测试", commandLine: "pnpm test" } }).result as { requestId: string };
    expect(s.get("requests", requestId)).toMatchObject({ kind: "command_config_approval", status: "pending", answeredBy: null });
    expect(s.get("requests", requestId).autoReview).toBeUndefined();
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it("派活开关默认关闭；独立启用后才审核既有待批派活", () => {
    const { s, requestId } = spawnFixture({ reviewSpawns: false });
    expect(s.get("requests", requestId).autoReview).toBeUndefined();
    expect(s.pending("approval.review")).toHaveLength(0);
    enable(s, { reviewSpawns: true });
    expect(s.get("requests", requestId).autoReview!.status).toBe("queued");
    expect(review(s, requestId)).toBeTruthy();
  });

  it("开启派活审核但未配置独立模型时拒绝派活，不调用原生工具审核替代", () => {
    const { s, requestId } = spawnFixture({ model: null });
    expectDenied(s, requestId, "模型");
    expect(s.get("requests", requestId).autoReview).toMatchObject({ source: "independent", model: null, startedAt: null, usage: null });
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.pending("agent.respond")).toHaveLength(0);
  });

  it.each(["allow_once", "deny", "manual"] as const)("派活 %s：仅明确 allow_once 放行，其余拒绝并停止", (decision) => {
    const { s, agentId, requestId } = spawnFixture();
    complete(s, requestId, decision);
    const r = s.get("requests", requestId);
    if (decision === "manual") {
      expectDenied(s, requestId);
      expect(s.pending("agent.start")).toHaveLength(0);
    } else {
      expect(r).toMatchObject({ status: "resolved", answeredBy: "auto_review", response: { decision: decision === "allow_once" ? "approve" : "reject" }, autoReview: { status: decision === "allow_once" ? "allowed" : "denied" } });
      expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === agentId)).toHaveLength(decision === "allow_once" ? 1 : 0);
      if (decision === "deny") expect(s.get("agents", agentId).status).toBe("stopped");
    }
  });

  it("无可验证用户目标的 Dot 派活不能让模型自行授权", () => {
    const { s, requestId } = spawnFixture({}, false);
    expectDenied(s, requestId, "用户目标");
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it.each(["operate", "admin"] as const)("%s 令牌发给 Dot 的消息不能成为审核所需的可信用户目标", (scope) => {
    const { s, dotId, requestId } = spawnFixture(false, false);
    const tokenId = activeToken(s, scope);
    expect(s.run("client", { type: "dot.message.send", payload: { dotId, text: "派一个 Agent 读取 README 并总结安装步骤" } }, ids.clientApiCommand(tokenId, `user-intent-${++sequence}`)).ok).toBe(true);
    const delivery = s.state.find("deliveries", { dotId, kind: "user_message" }).at(-1)!;
    expect(delivery.userInputSource).toBe("client");
    enable(s, { reviewSpawns: true });
    expectDenied(s, requestId, "用户目标");
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it("旧投递没有来源证明时不被回溯提升为可信用户目标", () => {
    const { s, dotId, requestId } = spawnFixture(false, false);
    s.run("user", { type: "dot.message.send", payload: { dotId, text: "派一个 Agent 读取 README 并总结安装步骤" } });
    const delivery = s.state.find("deliveries", { dotId, kind: "user_message" }).at(-1)!;
    const { userInputSource: _legacyProvenance, ...legacyDelivery } = delivery;
    expect(_legacyProvenance).toBe("user");
    s.state.applyEvent({ type: "delivery.updated", payload: legacyDelivery });
    expect(s.get("deliveries", delivery.id).userInputSource).toBeUndefined();
    enable(s, { reviewSpawns: true });
    expectDenied(s, requestId, "用户目标");
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it("无沙箱风险确认即使开启派活审核也拒绝派活", () => {
    const { s, requestId } = spawnFixture(false);
    const r = s.get("requests", requestId);
    s.state.applyEvent({ type: "request.updated", payload: { ...r, data: { ...(r.data as Record<string, unknown>), noSandboxRisk: "服务器没有可用的系统沙箱" } } });
    enable(s, { reviewSpawns: true });
    expectDenied(s, requestId, "无沙箱");
    expect(s.pending("agent.start")).toHaveLength(0);
  });

  it("审核期间降低 Dot 权限上限，旧批准无法启动 Agent", () => {
    const { s, dotId, requestId } = spawnFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "read_only" } });
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "旧权限下可派活" }, usage: usage() });
    expectDenied(s, requestId);
    expect(s.pending("agent.start")).toHaveLength(0);
  });

  it.each(["enabled", "reviewSpawns"] as const)("明确关闭 %s 时，已认领的派活审核旧批准仍必须拒绝", (field) => {
    const { s, requestId } = spawnFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { [field]: false } } } });
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "关闭之前的批准" }, usage: usage() });
    expectDenied(s, requestId);
    expect(s.get("requests", requestId).autoReview!.usage).toEqual(usage());
  });

  it("派活审核的成功结果重放不会重复启动，也不能改写审批来源", () => {
    const { s, agentId, requestId } = spawnFixture();
    const effect = complete(s, requestId, "allow_once");
    s.run("executor", { type: "effect.result", payload: { effectId: effect.effectId, effectType: "approval.review", outcome: "succeeded", result: { verdict: { decision: "allow_once", reason: "重放" }, usage: usage() } } });
    expect(s.pending("agent.start", (e) => (e.body.payload as { agentId: string }).agentId === agentId)).toHaveLength(1);
    expect(s.get("requests", requestId)).toMatchObject({ status: "resolved", answeredBy: "auto_review", autoReview: { status: "allowed", reason: "审核决定：allow_once" } });
  });

  it("人工先拒绝派活后，迟到的自动批准不能重新派出", () => {
    const { s, requestId } = spawnFixture();
    const effect = review(s, requestId);
    claim(s, requestId);
    s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "reject" } });
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "迟到" }, usage: usage() });
    expect(s.get("requests", requestId)).toMatchObject({ status: "resolved", answeredBy: "user", response: { decision: "reject" }, autoReview: { status: "stale" } });
    expect(s.pending("agent.start")).toHaveLength(0);
  });
});

describe("审核次数、金额与持久化生命周期", () => {
  it("并行费用达到平台上限后，已认领审核的迟到允许也必须拒绝", () => {
    const { s, requestId } = toolFixture();
    s.run("user", { type: "settings.update", payload: { patch: { budget: { totalDailyUsd: 0.01 } } } });
    const effect = review(s, requestId);
    claim(s, requestId);
    const request = s.get("requests", requestId);
    s.state.applyEvent({ type: "request.updated", payload: { ...request, id: `req:parallel-cost:${++sequence}`, status: "resolved",
      autoReview: { ...request.autoReview!, status: "denied", completedAt: s.now, usage: usage(0.02) } } });
    s.succeed<"approval.review">(effect, { verdict: { decision: "allow_once", reason: "预算耗尽前的旧批准" }, usage: usage() });
    expectDenied(s, requestId, "费用上限");
  });

  it.each(["tool", "spawn"] as const)("启用对应审核时，旧 pending manual 的 %s 卡片直接拒绝且保留历史审计", (kind) => {
    const { s, requestId } = kind === "tool" ? toolFixture() : spawnFixture();
    const effect = review(s, requestId);
    s.state.setEffectStatus(effect.effectId, "succeeded", s.now);
    const r = s.get("requests", requestId);
    const legacy = { ...r.autoReview!, status: "manual" as const, reason: "旧版审核缺少证据", startedAt: s.now, usage: usage(0.03), completedAt: s.now };
    s.state.applyEvent({ type: "request.updated", payload: { ...r, autoReview: legacy } });
    s.advance(1000);
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 10 } } });
    expectDenied(s, requestId, legacy.reason);
    expect(s.get("requests", requestId).autoReview).toMatchObject({ startedAt: legacy.startedAt, usage: legacy.usage, reason: expect.stringContaining(legacy.reason) });
    expect([...s.state.effectRows.values()].filter((e) => e.body.type === "approval.review")).toHaveLength(1);
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it.each(["tool-disabled", "spawn-disabled", "spawn-scope-disabled"] as const)("%s 时保留旧 pending manual 卡片，不擅自启用拒绝动作", (scope) => {
    const { s, requestId } = scope === "tool-disabled" ? toolFixture() : spawnFixture();
    const effect = review(s, requestId);
    s.state.setEffectStatus(effect.effectId, "succeeded", s.now);
    const r = s.get("requests", requestId);
    const legacy = { ...r.autoReview!, status: "manual" as const, reason: "旧版人工回退", startedAt: s.now, usage: usage(0.03), completedAt: s.now };
    s.state.applyEvent({ type: "request.updated", payload: { ...r, autoReview: legacy } });
    s.run("user", { type: "settings.update", payload: { patch: { approvalReview: scope === "spawn-scope-disabled" ? { reviewSpawns: false } : { enabled: false } } } });
    expect(s.get("requests", requestId)).toMatchObject({ status: "pending", answeredBy: null, autoReview: legacy });
    expect(responseEffects(s, requestId)).toHaveLength(0);
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it.each(["tool", "spawn"] as const)("已由用户处理的历史 %s manual 审计不被升级逻辑重写", (kind) => {
    const { s, requestId } = kind === "tool" ? toolFixture() : spawnFixture();
    s.state.setEffectStatus(review(s, requestId).effectId, "succeeded", s.now);
    s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: kind === "tool" ? "deny" : "reject" } });
    const r = s.get("requests", requestId);
    s.state.applyEvent({ type: "request.updated", payload: { ...r, autoReview: { ...r.autoReview!, status: "manual", reason: "旧版历史审核", completedAt: s.now } } });
    const before = s.get("requests", requestId);
    const responseCount = responseEffects(s, requestId).length;
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 10 } } });
    expect(s.get("requests", requestId)).toEqual(before);
    expect(responseEffects(s, requestId)).toHaveLength(responseCount);
  });

  it.each([["缺少用量", null], ["费用未知", usage(null)]] as const)("启用金额上限时本次%s都实际拒绝", (_label, reviewUsage) => {
    for (const decision of ["allow_once", "deny"] as const) {
      const { s, requestId } = toolFixture({ dailyCostUsd: 1 });
      const effect = review(s, requestId);
      claim(s, requestId);
      s.succeed<"approval.review">(effect, { verdict: { decision, reason: "模型已决定" }, usage: reviewUsage });
      expectDenied(s, requestId, "本次审核费用未知");
      expect(s.get("requests", requestId).autoReview!.usage).toEqual(reviewUsage);
    }
  });

  it("关联任务单的费用预算已耗尽时不认领审核，也不消费调用次数", () => {
    const { s, dotId, agentId, requestId } = toolFixture(false);
    const oldSessionId = s.get("dots", dotId).currentSessionId;
    s.run("user", { type: "dot.session.start_new", payload: { dotId } });
    const rotate = s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === dotId);
    s.run("runtime", {
      type: "dot.session.rotated",
      payload: { dotId, oldSessionId, newSession: { nonce: "review-budget", systemPrompt: "sys", tools: [], toolsetVersion: DOT_WORK_MIN_TOOLSET } },
    });
    s.succeed(rotate);
    s.run("user", { type: "dot.update", payload: { dotId, permissionCeiling: "full_access" } });
    const { workOrderId } = s.run("dot", { type: "work_order.open", payload: { dotId, title: "总结文档", description: "阅读 README", budgetUsd: 1 } }).result as { workOrderId: string };
    s.run("user", { type: "agent.handover", payload: { agentId, dotId, workOrderId } });
    enable(s, { dailyCostUsd: null });
    expect(s.get("requests", requestId).autoReview).toMatchObject({ status: "queued", workOrderId, startedAt: null });
    const turn = s.get("agentTurns", s.get("agents", agentId).currentTurnId!);
    // 已完成的历史轮次入账，不改变当前轮次、用户意图或待审参数。
    s.state.applyEvent({ type: "agent_turn.updated", payload: {
      ...turn, id: `atr:review:history:${++sequence}`, ordinal: 0, dotId, workOrderId, status: "completed", completedAt: s.now,
      spend: { seq: 1, requests: 1, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "agent-a", costUsd: 1.1, source: "proxy_estimate", priceRef: null, complete: true },
    } });
    expect(s.run("runtime", claimBody(s, requestId)).result).toEqual({ claimed: false });
    expectDenied(s, requestId, "任务单费用预算");
    expect(s.get("requests", requestId).autoReview!.startedAt).toBeNull();
  });

  it("按已认领次数计数，达到今日上限不再调用，次日恢复", () => {
    const { s, agentId, requestId } = toolFixture({ maxRequestsPerDay: 1, dailyCostUsd: null });
    complete(s, requestId, "deny");
    const blocked = toolRequest(s, agentId);
    expectDenied(s, blocked, "次数");
    expect(s.pending("approval.review")).toHaveLength(0);
    s.advance(24 * 60 * 60 * 1000);
    const nextDay = toolRequest(s, agentId);
    expect(s.get("requests", nextDay).autoReview!.status).toBe("queued");
    expect(review(s, nextDay)).toBeTruthy();
  });

  it("达到金额软上限后拒绝，已记录费用不被新审核冲掉", () => {
    const { s, agentId, requestId } = toolFixture({ dailyCostUsd: 1 });
    complete(s, requestId, "deny", 1.2);
    const blocked = toolRequest(s, agentId);
    expectDenied(s, blocked, "费用");
    expect(s.get("requests", requestId).autoReview!.usage!.costUsd).toBe(1.2);
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it.each(["unknown", "failed"] as const)("今日存在%s历史费用时无法核对金额上限，拒绝新请求", (how) => {
    const { s, agentId, requestId } = toolFixture({ dailyCostUsd: 1 });
    if (how === "unknown") complete(s, requestId, "deny", null);
    else { const effect = review(s, requestId); claim(s, requestId); s.fail(effect, "连接中断，费用未知"); }
    const blocked = toolRequest(s, agentId);
    expectDenied(s, blocked, "费用未知");
    expect(s.pending("approval.review")).toHaveLength(0);
    s.advance(24 * 60 * 60 * 1000);
    const nextDay = toolRequest(s, agentId);
    expect(s.get("requests", nextDay).autoReview!.status).toBe("queued");
  });

  it("未设金额上限时未知费用不阻塞后续审核，但次数仍计入", () => {
    const { s, agentId, requestId } = toolFixture({ dailyCostUsd: null, maxRequestsPerDay: 2 });
    complete(s, requestId, "deny", null);
    const second = toolRequest(s, agentId);
    expect(s.get("requests", second).autoReview!.status).toBe("queued");
    complete(s, second, "deny", null);
    expectDenied(s, toolRequest(s, agentId), "次数");
  });

  it("排队尚未认领不消耗请求次数；并发认领前会再次核对上限", () => {
    const { s, agentId, requestId } = toolFixture({ dailyCostUsd: null, maxRequestsPerDay: 1 });
    const second = toolRequest(s, agentId);
    expect(s.get("requests", second).autoReview!.status).toBe("queued");
    claim(s, requestId);
    expect(s.run("runtime", claimBody(s, second)).result).toEqual({ claimed: false });
    expectDenied(s, second, "次数");
  });

  it.each(["queued", "reviewing"] as const)("重启将%s派活审核拒绝，保留认领记录且不重放", (status) => {
    const { s, requestId } = spawnFixture();
    const effect = review(s, requestId);
    if (status === "reviewing") {
      claim(s, requestId); s.state.setEffectStatus(effect.effectId, "running", s.now);
      const r = s.get("requests", requestId);
      s.state.applyEvent({ type: "request.updated", payload: { ...r, autoReview: { ...r.autoReview!, usage: usage(0.03) } } });
    }
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expectDenied(s, requestId, "重启");
    expect(s.get("requests", requestId).autoReview!.startedAt).toBe(status === "reviewing" ? s.now : null);
    expect(s.get("requests", requestId).autoReview!.usage).toEqual(status === "reviewing" ? usage(0.03) : null);
    expect(s.state.effectRows.get(effect.effectId)!.status).toBe("cancelled");
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.pending("agent.start")).toHaveLength(0);
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 10 } } });
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.try("runtime", claimBody(s, requestId))).toMatchObject({ ok: false, code: "conflict" });
  });

  it.each(["queued", "reviewing"] as const)("重启将%s live 工具审核标记 stale 并使审批过期，保留费用和认领", (status) => {
    const { s, requestId } = toolFixture();
    const effect = review(s, requestId);
    if (status === "reviewing") {
      claim(s, requestId);
      s.state.setEffectStatus(effect.effectId, "running", s.now);
      const r = s.get("requests", requestId);
      s.state.applyEvent({ type: "request.updated", payload: { ...r, autoReview: { ...r.autoReview!, usage: usage(0.03) } } });
    }
    const audit = s.get("requests", requestId).autoReview!;
    s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
    expect(s.get("requests", requestId)).toMatchObject({
      status: "expired", responseCapability: "not_resumable", answeredBy: null,
      autoReview: { status: "stale", requestHash: audit.requestHash, policyHash: audit.policyHash, startedAt: audit.startedAt, usage: audit.usage, completedAt: s.now },
    });
    expect(s.state.effectRows.get(effect.effectId)!.status).toBe("cancelled");
    expect(responseEffects(s, requestId)).toHaveLength(0);
    expect(s.pending("approval.review")).toHaveLength(0);
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 10 } } });
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.try("runtime", claimBody(s, requestId))).toMatchObject({ ok: false, code: "conflict" });
  });
});
