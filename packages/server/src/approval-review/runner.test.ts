// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { BUILTIN_RUNTIME_ID, Delivery, Request, Settings, builtinCapabilities, type Command, type CommandOutcome, type EffectOf, type EffectRecord, type EventBody, type StoredEvent } from "@opendots/contracts";
import { approvalReviewPolicyHash, approvalReviewRequestHash } from "@opendots/core";
import { CoreSim } from "@opendots/core/testing";
import type { ReadStore } from "../types.ts";
import { createApprovalReviewHandler } from "./runner.ts";
import { createRedactor } from "../secrets/redact.ts";

const NOW = "2026-12-08T08:00:00.000Z";
const SECRET = "sk-test-only-private-value";
const ALLOW = JSON.stringify({ decision: "allow_once", reason: "只读取用户指定的项目文件" });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** 只用内存状态和手动完成的流；没有注册或调用任何真实模型供应商。 */
function harness(opts: { response?: AssistantMessage; hold?: boolean; knownPrice?: boolean; configuredFreePrice?: boolean; dailyCostUsd?: number; platformDailyUsd?: number } = {}) {
  const sim = new CoreSim(NOW);
  sim.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  sim.run("user", { type: "runtime.update", payload: { runtimeId: BUILTIN_RUNTIME_ID, enabled: true, builtin: {
    model: { provider: "faux", modelId: "executor-model", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null }, maxModelRequests: 60, maxDurationMin: 30,
  } } });
  sim.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: BUILTIN_RUNTIME_ID, status: { state: "ready", capabilities: builtinCapabilities(), sandbox: { mode: "bwrap", available: true, reason: null } } } });
  const { workspaceId } = sim.run("user", { type: "project.create", payload: { name: "review", rootPath: "/tmp/approval-review", isGitRepo: true } }).result as { workspaceId: string };
  const { agentId } = sim.run("user", { type: "agent.create", payload: { workspaceId, runtimeId: BUILTIN_RUNTIME_ID, title: "读取项目说明", brief: `用户要求读取 README；凭据 ${SECRET} 不能发给审核 API`, preset: "read_only" } }).result as { agentId: string };
  const agent = sim.get("agents", agentId);
  sim.state.applyEvent({ type: "agent.updated", payload: { ...agent, status: "waiting", sessionLoaded: true, currentTurnId: "turn-review", generation: 1 } });
  const model = fauxProvider({ models: [{ id: "review-model", cost: { input: opts.knownPrice ? 1 : 0, output: opts.knownPrice ? 2 : 0, cacheRead: 0, cacheWrite: 0 } }] }).getModel("review-model")!;
  const settings = Settings.parse({
    approvalReview: { enabled: true, model: { provider: model.provider, modelId: model.id }, timeoutSec: 5, dailyCostUsd: opts.dailyCostUsd ?? null },
    budget: { totalDailyUsd: opts.platformDailyUsd ?? null },
    providers: opts.configuredFreePrice ? [{ provider: model.provider, label: "明确免费", price: { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 } }] : [],
  });
  sim.state.applyEvent({ type: "settings.updated", payload: settings });
  const request = Request.parse({
    id: "req-review", kind: "agent_approval", status: "pending", responseCapability: "live", agentId, dotId: null,
    turnId: "turn-review", generation: 1, nativeMethod: "builtin/tool_approval", nativeParams: { tool: "read", path: "README.md", note: SECRET },
    title: "读取 README", body: `请批准读取项目说明 ${SECRET}`, hasFullText: true, isBlocking: true,
    options: [{ id: "allow_once", label: "仅本次允许" }, { id: "deny", label: "拒绝" }],
    data: null, response: null, answeredBy: null, notResumableReason: null, reminders: 0, createdAt: NOW, answeredAt: null, resolvedAt: null,
  });
  request.autoReview = {
    status: "queued", source: "independent", model: settings.approvalReview.model!, policyHash: approvalReviewPolicyHash(settings), requestHash: approvalReviewRequestHash(sim.state, request),
    requestedAt: NOW, startedAt: null, completedAt: null, workOrderId: null, reason: "等待独立审核", usage: null,
  };
  sim.state.applyEvent({ type: "request.updated", payload: request });
  const effect: EffectRecord & { body: EffectOf<"approval.review"> } = {
    effectId: "eff-review", commandId: "cmd:review", queueKey: "approval-review:req-review", body: { type: "approval.review", payload: { requestId: request.id, requestHash: request.autoReview.requestHash, policyHash: request.autoReview.policyHash } },
    status: "running", attemptCount: 1, stopRequested: false, availableAt: NOW, lastError: null, createdAt: NOW, updatedAt: NOW, completedAt: null,
  };
  const store: ReadStore = Object.assign(sim.state, {
    receipt: () => null, eventsAfter: () => [], dotMessages: () => [], items: () => [],
    searchMemories: () => ({ hits: [], method: "scan" as const }),
  });
  const listeners = new Set<(event: StoredEvent) => void>();
  const unsubscribe = vi.fn();
  const feed = { subscribe(listener: (event: StoredEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener); unsubscribe(); }; } };
  const submit = vi.fn(async (cmd: Command): Promise<CommandOutcome> => {
    const result = sim.try(cmd.actor, cmd.body, cmd.commandId);
    return result.ok
      ? { status: "accepted", commandId: cmd.commandId, sequence: sim.state.lastSequence(), result: result.result, duplicate: false }
      : { status: "rejected", commandId: cmd.commandId, code: result.code, message: result.message, duplicate: false };
  });
  const stream = createAssistantMessageEventStream();
  if (!opts.hold) stream.end(opts.response ?? fauxAssistantMessage(ALLOW));
  const entered = deferred<void>();
  const streamSimple = vi.fn<StreamFn>((_model, _context, _options) => { entered.resolve(); return stream; });
  const resolveModel = vi.fn(async () => ({ model, apiKey: "test-api-key" }));
  const redact = vi.fn((text: string) => text.replaceAll(SECRET, "[REDACTED]"));
  const controller = new AbortController();
  const handler = createApprovalReviewHandler({ store, sink: { submit }, feed, clock: { now: () => sim.now, nowMs: () => Date.parse(sim.now) }, resolveModel, streamSimple, redact });
  const emit = (body: EventBody) => {
    sim.state.applyEvent(body);
    const event: StoredEvent = { sequence: sim.state.lastSequence(), eventId: "evt-review", commandId: null, occurredAt: sim.now, streamKind: "system", streamId: "review", streamVersion: 1, body };
    for (const listener of listeners) listener(event);
  };
  return {
    sim, request, effect, model, submit, streamSimple, resolveModel, stream, entered: entered.promise, controller, unsubscribe, listeners, redact,
    run: () => handler(effect, { attempt: 1, signal: controller.signal }),
    emit,
    patchRequest: (patch: Partial<Request>) => emit({ type: "request.updated", payload: { ...sim.state.get("requests", request.id)!, ...patch } }),
    patchSettings: (patch: Partial<Settings["approvalReview"]>) => emit({ type: "settings.updated", payload: { ...sim.state.settings(), approvalReview: { ...sim.state.settings().approvalReview, ...patch } } }),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("独立审批运行器", () => {
  it("builtin 审核解析持久化的独立审核模型，不调用任务执行模型", async () => {
    const h = harness();
    expect(h.sim.get("agents", h.request.agentId!)).toMatchObject({ driver: "builtin", runtimeId: BUILTIN_RUNTIME_ID, model: "executor-model" });
    expect((await h.run()).verdict.decision).toBe("allow_once");
    expect(h.resolveModel).toHaveBeenCalledOnce();
    expect(h.resolveModel).toHaveBeenCalledWith(h.request.autoReview!.model);
    expect(h.streamSimple.mock.calls[0]![0]).toBe(h.model);
    expect(h.model.id).toBe("review-model");
  });

  it("旧 Codex 请求即使遗留独立审核动作也拒绝认领，不调用模型", async () => {
    const h = harness();
    const agent = h.sim.get("agents", h.request.agentId!);
    h.emit({ type: "agent.updated", payload: { ...agent, driver: "codex", runtimeId: "rt:codex" } });
    h.patchRequest({ nativeMethod: "item/commandExecution/requestApproval", options: [{ id: "accept", label: "允许" }, { id: "decline", label: "拒绝" }] });
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("原生审核");
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
    expect(h.sim.get("requests", h.request.id)).toMatchObject({ autoReview: { status: "denied" } });
  });

  it.each(["native_codex", "native_claude", "platform"] as const)("%s 记录即使认领回执伪称成功，也不能进入独立模型调用", async (source) => {
    const h = harness();
    h.patchRequest({ autoReview: { ...h.request.autoReview!, source, model: null, status: "reviewing" } });
    h.submit.mockResolvedValue({ status: "accepted", commandId: "claim", sequence: 1, result: { claimed: true }, duplicate: false });
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it("默认未启用时只尝试一次持久认领，不解析模型也不调用 API", async () => {
    const h = harness();
    h.patchSettings({ enabled: false, model: null });
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit.mock.calls[0]![0]).toMatchObject({ actor: "runtime", body: { type: "approval_review.claim", payload: h.effect.body.payload } });
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it("认领被拒绝不重试，也不触碰模型", async () => {
    const h = harness();
    h.submit.mockResolvedValue({ status: "rejected", commandId: "claim", code: "conflict", message: "已认领", duplicate: false });
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it("认领异常拒绝，绝不重试或调用模型", async () => {
    const h = harness();
    h.submit.mockRejectedValue(new Error(`持久队列不可用 ${SECRET}`));
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).not.toContain(SECRET);
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it("认领回执成功但请求未进入 reviewing 时不调用模型", async () => {
    const h = harness();
    h.submit.mockResolvedValue({ status: "accepted", commandId: "claim", sequence: 1, result: { claimed: true }, duplicate: false });
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it("同一审核动作再次执行会被持久认领拒绝，模型只调用一次", async () => {
    const h = harness();
    expect((await h.run()).verdict.decision).toBe("allow_once");
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.submit).toHaveBeenCalledTimes(2);
    expect(h.streamSimple).toHaveBeenCalledOnce();
  });

  it.each(["allow_once", "deny"] as const)("严格 JSON 的 %s 结论原样返回，成功后清理订阅并停止流", async (decision) => {
    const h = harness({ response: fauxAssistantMessage(JSON.stringify({ decision, reason: "结论依据" })) });
    expect(await h.run()).toMatchObject({ verdict: { decision, reason: "结论依据" } });
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.resolveModel).toHaveBeenCalledOnce();
    expect(h.streamSimple).toHaveBeenCalledOnce();
    expect(h.sim.state.get("requests", h.request.id)?.autoReview?.status).toBe("reviewing");
    expect(h.listeners.size).toBe(0);
    expect(h.unsubscribe).toHaveBeenCalledOnce();
    expect(h.streamSimple.mock.calls[0]![2]?.signal?.aborted).toBe(true);
  });

  it("提示词仅接受二元决定，证据不足和无法判断时明确拒绝", async () => {
    const h = harness();
    await h.run();
    const context = h.streamSimple.mock.calls[0]![1];
    const prompt = JSON.stringify(context.messages[0]);
    expect(prompt).toContain("allow_once");
    expect(prompt).toContain("deny");
    expect(prompt).not.toContain("manual");
    expect(prompt).toContain("不能确定则deny");
    expect(prompt).toContain("缺少可信用户目标、作用范围或操作影响证据时选deny");
  });

  it("旧模型返回 manual 时归一为拒绝，保留脱敏依据并移除交人工建议", async () => {
    const response = fauxAssistantMessage(JSON.stringify({ decision: "manual", reason: `目标不明确 ${SECRET}，请转人工处理` }));
    response.usage.input = 1000;
    const h = harness({ response, knownPrice: true });
    const result = await h.run();
    expect(result.verdict).toEqual({ decision: "deny", reason: "审核模型未明确批准：目标不明确 [REDACTED]，拒绝自动批准" });
    expect(result.usage?.input).toBe(1000);
    expect(result.usage?.costUsd).toBeCloseTo(0.001);
    expect(h.streamSimple).toHaveBeenCalledOnce();
  });

  it("外发输入先脱敏，normalizeContext 后没有工具，输出理由再次脱敏", async () => {
    const h = harness({ response: fauxAssistantMessage(JSON.stringify({ decision: "deny", reason: `发现凭据 ${SECRET}` })) });
    const result = await h.run();
    const [, context, options] = h.streamSimple.mock.calls[0]!;
    expect(JSON.stringify(context)).not.toContain(SECRET);
    expect(JSON.stringify(context)).toContain("[REDACTED]");
    expect(context.messages[0]).toMatchObject({ role: "system" });
    expect(context.messages).toHaveLength(2);
    expect(context.messages[1]).toMatchObject({ role: "user" });
    expect(JSON.stringify(context)).not.toContain("toolsAdded");
    expect(options).toMatchObject({ apiKey: "test-api-key", cacheRetention: "none", maxTokens: 1500, sessionId: "approval-review:eff-review" });
    expect(result.verdict).toEqual({ decision: "deny", reason: "发现凭据 [REDACTED]" });
  });

  it.each(['test-quote-"-secret', 'test-path-\\-secret', "test-line-\n-secret"])("历史消息后来登记的密钥在 JSON 转义前脱敏：%j", async (secret) => {
    const h = harness();
    // This delivery predates vault registration, so ingress could not redact it.
    h.sim.state.applyEvent({ type: "delivery.updated", payload: Delivery.parse({
      id: "delivery-before-secret", dotId: "dot-historical", sessionId: null, status: "delivered",
      kind: "user_message", source: "user", userInputSource: "user", attrs: {}, text: `历史凭据 ${secret}`,
      agentId: h.request.agentId, droppedReason: null, createdAt: NOW, deliveredAt: NOW,
    }) });
    const redactor = createRedactor([{ name: "later-registered", value: secret }]);
    h.redact.mockImplementation((text) => redactor.text(text).replaceAll(SECRET, "[REDACTED]"));
    const request = h.sim.get("requests", h.request.id);
    request.autoReview!.requestHash = approvalReviewRequestHash(h.sim.state, request);
    h.effect.body.payload.requestHash = request.autoReview!.requestHash;
    h.sim.state.applyEvent({ type: "request.updated", payload: request });
    expect((await h.run()).verdict.decision).toBe("allow_once");
    const message = h.streamSimple.mock.calls[0]![1].messages[1]!;
    expect(message.role).toBe("user");
    const text = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
    const sent = JSON.parse(text);
    expect(sent.userIntent).toContainEqual(expect.objectContaining({ id: "delivery-before-secret", text: "历史凭据 ‹secret:later-registered›" }));
    expect(sent.userDeliveryRevision[0].text).toBe("历史凭据 ‹secret:later-registered›");
    expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(h.sim.get("deliveries", "delivery-before-secret").text).toContain(secret);
  });

  it("任意请求字段名中的带转义密钥也在发送前脱敏", async () => {
    const h = harness();
    const secret = 'field-"-\\-secret';
    const redactor = createRedactor([{ name: "field-name", value: secret }]);
    h.redact.mockImplementation((text) => redactor.text(text).replaceAll(SECRET, "[REDACTED]"));
    const request = h.sim.get("requests", h.request.id);
    request.nativeParams = { tool: "read", [secret]: [secret] };
    request.autoReview!.requestHash = approvalReviewRequestHash(h.sim.state, request);
    h.effect.body.payload.requestHash = request.autoReview!.requestHash;
    h.sim.state.applyEvent({ type: "request.updated", payload: request });
    expect((await h.run()).verdict.decision).toBe("allow_once");
    const context = JSON.stringify(h.streamSimple.mock.calls[0]![1]);
    expect(context).toContain("‹secret:field-name›");
    expect(context).not.toContain(JSON.stringify(JSON.stringify(secret).slice(1, -1)).slice(1, -1));
  });

  it("脱敏造成字段名冲突时拒绝，不覆盖操作证据或调用审核 API", async () => {
    const h = harness();
    h.redact.mockImplementation((text) => text.replaceAll(SECRET, "[REDACTED]"));
    const request = h.sim.get("requests", h.request.id);
    request.nativeParams = { tool: "read", [SECRET]: "first", "[REDACTED]": "second" };
    request.autoReview!.requestHash = approvalReviewRequestHash(h.sim.state, request);
    h.effect.body.payload.requestHash = request.autoReview!.requestHash;
    h.sim.state.applyEvent({ type: "request.updated", payload: request });
    expect((await h.run()).verdict).toMatchObject({ decision: "deny", reason: expect.stringContaining("字段名冲突") });
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it.each([
    ["损坏 JSON", "{broken"],
    ["Markdown 包装", `\`\`\`json\n${ALLOW}\n\`\`\``],
    ["额外字段", JSON.stringify({ decision: "allow_once", reason: "同意", optionId: "acceptForSession" })],
    ["旧 manual 的额外字段", JSON.stringify({ decision: "manual", reason: "不确定", optionId: "accept" })],
    ["扩大授权枚举", JSON.stringify({ decision: "allow_session", reason: "同意" })],
    ["缺少理由", JSON.stringify({ decision: "allow_once" })],
    ["空白理由", JSON.stringify({ decision: "allow_once", reason: "  " })],
    ["超长理由", JSON.stringify({ decision: "allow_once", reason: "长".repeat(2001) })],
  ])("%s 结果拒绝，不进行第二次模型请求", async (_name, text) => {
    const h = harness({ response: fauxAssistantMessage(text!) });
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.streamSimple).toHaveBeenCalledOnce();
    expect(h.submit).toHaveBeenCalledTimes(1);
  });

  it.each(["stop", "toolUse"] as const)("即使文本允许，包含工具调用也拒绝（stopReason=%s）", async (stopReason) => {
    const h = harness({ response: fauxAssistantMessage([fauxText(ALLOW), fauxToolCall("run_command", { command: "ignored" })], { stopReason }) });
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.submit).toHaveBeenCalledTimes(1);
  });

  it.each(["length", "error", "aborted"] as const)("非正常结束 %s 拒绝", async (stopReason) => {
    const h = harness({ response: fauxAssistantMessage(ALLOW, { stopReason }) });
    expect((await h.run()).verdict.decision).toBe("deny");
  });

  it.each(["resolve", "stream", "result"] as const)("模型 %s 异常脱敏后拒绝，不重试", async (stage) => {
    const h = harness();
    const error = new Error(`模拟网络失败 ${SECRET}`);
    if (stage === "resolve") h.resolveModel.mockRejectedValue(error);
    if (stage === "stream") h.streamSimple.mockImplementation(() => { throw error; });
    if (stage === "result") vi.spyOn(h.stream, "result").mockRejectedValue(error);
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).not.toContain(SECRET);
    expect(result.verdict.reason).toContain("[REDACTED]");
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.streamSimple.mock.calls.length).toBeLessThanOrEqual(1);
    expect(h.listeners.size).toBe(0);
  });

  it("超时主动中止不响应取消信号的模型流并拒绝", async () => {
    vi.useFakeTimers();
    const h = harness({ hold: true });
    const pending = h.run();
    await h.entered;
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("超时");
    expect(result.verdict.reason).not.toContain("人工");
    expect(result.usage).toBeNull();
    expect(h.streamSimple.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    expect(h.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("模型解析挂起也受同一超时约束，超时后不发 API 请求", async () => {
    vi.useFakeTimers();
    const h = harness();
    const resolving = deferred<void>();
    h.resolveModel.mockImplementation(() => { resolving.resolve(); return new Promise(() => {}); });
    const pending = h.run();
    await resolving.promise;
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).verdict.decision).toBe("deny");
    expect(h.streamSimple).not.toHaveBeenCalled();
    expect(h.listeners.size).toBe(0);
  });

  it("人工抢先回答会中止审核，晚到的允许结果不能覆盖人工结果", async () => {
    const h = harness({ hold: true });
    const pending = h.run();
    await h.entered;
    h.patchRequest({ status: "answered", answeredBy: "user", response: { optionId: "deny" } });
    h.stream.end(fauxAssistantMessage(ALLOW));
    expect((await pending).verdict.decision).toBe("deny");
    expect(h.streamSimple.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    expect(h.sim.state.get("requests", h.request.id)).toMatchObject({ status: "answered", answeredBy: "user", response: { optionId: "deny" } });
    expect(h.submit).toHaveBeenCalledTimes(1);
  });

  it.each(["disabled", "policy", "request"] as const)("审核中 %s 变化中止模型，晚到结果拒绝", async (change) => {
    const h = harness({ hold: true });
    const pending = h.run();
    await h.entered;
    if (change === "disabled") h.patchSettings({ enabled: false });
    if (change === "policy") h.patchSettings({ maxRequestsPerDay: 99 });
    if (change === "request") h.patchRequest({ nativeParams: { tool: "write", arguments: { path: "README.md", content: "changed content" }, argumentFingerprint: "a".repeat(64) } });
    h.stream.end(fauxAssistantMessage(ALLOW));
    expect((await pending).verdict.decision).toBe("deny");
    expect(h.streamSimple.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    expect(h.listeners.size).toBe(0);
  });

  it("返回允许前重新核对请求 hash，即使状态变化没有触发订阅通知也拒绝", async () => {
    const h = harness({ hold: true });
    const pending = h.run();
    await h.entered;
    h.sim.state.applyEvent({ type: "request.updated", payload: {
      ...h.sim.state.get("requests", h.request.id)!, nativeParams: { tool: "write", arguments: { path: "README.md", content: "changed content" }, argumentFingerprint: "a".repeat(64) },
    } });
    h.stream.end(fauxAssistantMessage(ALLOW));
    const result = await pending;
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("变化");
    expect(h.streamSimple).toHaveBeenCalledOnce();
    expect(h.listeners.size).toBe(0);
  });

  it("执行器取消会中止审核，取消后不返回允许结果", async () => {
    const h = harness({ hold: true });
    const pending = h.run();
    await h.entered;
    h.controller.abort();
    expect((await pending).verdict.decision).toBe("deny");
    expect(h.streamSimple.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    expect(h.listeners.size).toBe(0);
  });

  it("进入运行器前已取消时不调用模型", async () => {
    const h = harness();
    h.controller.abort();
    expect((await h.run()).verdict.decision).toBe("deny");
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it.each([true, false])("记录 token 用量，并区分已知单价与未知单价（known=%s）", async (knownPrice) => {
    const response = fauxAssistantMessage(ALLOW);
    response.usage = { input: 1000, output: 200, cacheRead: 30, cacheWrite: 40, totalTokens: 1270, cost: { input: 0.001, output: 0.0004, cacheRead: 0, cacheWrite: 0, total: 0.0014 } };
    const h = harness({ response, knownPrice });
    const result = await h.run();
    expect(result.verdict.decision).toBe("allow_once");
    expect(result.usage).toEqual({ input: 1000, output: 200, cacheRead: 30, cacheWrite: 40, costUsd: knownPrice ? 0.0014 : null });
  });

  it("显式免费单价记录零费用，与未知单价区分", async () => {
    const h = harness({ configuredFreePrice: true });
    expect((await h.run()).usage?.costUsd).toBe(0);
  });

  it("设置金额限制但审核模型单价未知时拒绝，不发 API 请求", async () => {
    const h = harness();
    // 保持认领时 policyHash 一致，模拟在该策略下新排队的审核。
    h.patchSettings({ dailyCostUsd: 1 });
    const policyHash = approvalReviewPolicyHash(h.sim.state.settings());
    h.patchRequest({ autoReview: { ...h.sim.state.get("requests", h.request.id)!.autoReview!, policyHash } });
    h.effect.body.payload.policyHash = policyHash;
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("单价未知");
    expect(result.verdict.reason).not.toContain("人工");
    expect(result.usage?.costUsd).toBe(0);
    expect(h.resolveModel).toHaveBeenCalledOnce();
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it("设有金额上限但模型缺少实际用量时拒绝，即使模型明确允许", async () => {
    const response = { ...fauxAssistantMessage(ALLOW), usage: undefined } as unknown as AssistantMessage;
    const h = harness({ response, knownPrice: true, dailyCostUsd: 1 });
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("费用未知");
    expect(result.verdict.reason).not.toContain("人工");
    expect(result.usage).toBeNull();
    expect(h.streamSimple).toHaveBeenCalledOnce();
  });

  it("审核日费用预算耗尽时拒绝，说明预算原因且不调用模型", async () => {
    const h = harness({ knownPrice: true, dailyCostUsd: 1 });
    h.emit({ type: "request.updated", payload: {
      ...h.request, id: "req-history", status: "answered", answeredBy: "auto_review",
      autoReview: { ...h.request.autoReview!, status: "denied", startedAt: NOW, completedAt: NOW, usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1 } },
    } });
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("费用已达");
    expect(result.verdict.reason).not.toContain("人工");
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
  });

  it("平台日费用上限耗尽时拒绝，认领后也不解析或调用模型", async () => {
    const h = harness({ knownPrice: true, platformDailyUsd: 0.01 });
    h.emit({ type: "request.updated", payload: {
      ...h.request, id: "req-history", status: "answered", answeredBy: "auto_review",
      autoReview: { ...h.request.autoReview!, status: "denied", startedAt: NOW, completedAt: NOW, usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.02 } },
    } });
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("费用上限");
    expect(result.verdict.reason).not.toContain("人工");
    expect(h.submit).toHaveBeenCalledOnce();
    expect(h.resolveModel).not.toHaveBeenCalled();
    expect(h.streamSimple).not.toHaveBeenCalled();
    expect(h.listeners.size).toBe(0);
  });

  it.each([true, false])("等待模型解析期间平台预算耗尽，不启动付费流（feed通知=%s）", async (publish) => {
    const h = harness({ knownPrice: true, platformDailyUsd: 0.01 });
    const resolving = deferred<void>();
    const resolved = deferred<Awaited<ReturnType<typeof h.resolveModel>>>();
    h.resolveModel.mockImplementation(() => { resolving.resolve(); return resolved.promise; });
    const pending = h.run();
    await resolving.promise;
    const body: EventBody = { type: "request.updated", payload: {
      ...h.request, id: "req-parallel-cost", status: "answered", answeredBy: "auto_review",
      autoReview: { ...h.request.autoReview!, status: "denied", startedAt: NOW, completedAt: NOW, usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.02 } },
    } };
    if (publish) h.emit(body);
    else h.sim.state.applyEvent(body);
    resolved.resolve({ model: h.model, apiKey: "test-api-key" });
    const result = await pending;
    expect(result.verdict.decision).toBe("deny");
    expect(result.verdict.reason).toContain("费用上限");
    expect(result.usage?.costUsd).toBe(0);
    expect(h.resolveModel).toHaveBeenCalledOnce();
    expect(h.streamSimple).not.toHaveBeenCalled();
    expect(h.listeners.size).toBe(0);
  });

  it("坏 JSON 仍保留已产生的 token 和费用", async () => {
    const response = fauxAssistantMessage("坏 JSON");
    response.usage.input = 1000;
    response.usage.output = 100;
    const h = harness({ response, knownPrice: true });
    const result = await h.run();
    expect(result.verdict.decision).toBe("deny");
    expect(result.usage).toMatchObject({ input: 1000, output: 100 });
    expect(result.usage?.costUsd).toBeCloseTo(0.0012);
  });
});
