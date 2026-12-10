// SPDX-License-Identifier: GPL-3.0-or-later
// 原生已完成决定只落审计；所有适配器事件均由内存 fixture 注入，不运行 CLI 或真实模型。
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, DriverRequest, type AgentEvent, type DriverRequest as DriverRequestValue } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { localDayRange, reviewCostInRange, unpricedReviews } from "../src/cost.ts";
import { addAcp, enableClaude } from "./m4-a-helpers.ts";
import { boot, setup } from "./regress/helpers.ts";

type NativeSource = NonNullable<DriverRequestValue["nativeReview"]>["source"];
type Decision = "allow_once" | "deny";
let sequence = 0;

function fixture(driver: "codex" | "claude" | "acp" = "codex", enabled = true) {
  const env = setup();
  const { s, rootWs } = env;
  s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  let runtimeId = CODEX_RUNTIME_ID;
  if (driver === "claude") { enableClaude(s); runtimeId = CLAUDE_RUNTIME_ID; }
  if (driver === "acp") runtimeId = addAcp(s, "第三方审核边界");
  s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { enabled, model: null, maxRequestsPerDay: 1, dailyCostUsd: 0.01 } } } });
  const { agentId } = s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, runtimeId, title: "原生审核测试", brief: "仅读取项目 README", preset: "full_access" } }).result as { agentId: string };
  boot(s, agentId);
  return { ...env, agentId };
}

function event(agentId: string, turnId: string | null, source: NativeSource, decision: Decision, id = `req:native:${++sequence}`): Extract<AgentEvent, { type: "request.updated" }> {
  return {
    type: "request.updated", turnId,
    request: {
      id, kind: "agent_approval", status: "resolved", nativeMethod: "native/tool_review",
      nativeParams: { tool: "read_file", path: "README.md", agentId }, title: "读取 README", body: "读取用户指定文档",
      hasFullText: true, isBlocking: false, options: [], itemNativeId: null, grantsNetwork: false,
      nativeReview: { source, decision, reason: decision === "allow_once" ? "仅访问用户指定的项目说明" : "工具目标超出用户授权范围" },
    },
  };
}

function pendingEvent(agentId: string, turnId: string | null, driver: "codex" | "claude" | "acp") {
  const ev = event(agentId, turnId, "platform", "deny");
  const { nativeReview: _completedReview, ...request } = ev.request;
  return {
    ...ev, request: {
      ...request, status: "pending" as const, isBlocking: true,
      nativeMethod: driver === "claude" ? "can_use_tool" : driver === "acp" ? "session/request_permission" : "item/commandExecution/requestApproval",
      nativeParams: driver === "acp" ? { options: [{ optionId: "allow-native", kind: "allow_once" }, { optionId: "deny-native", kind: "reject_once" }] } : { command: "cat README.md", toolName: "Read", input: { file_path: "README.md" } },
      options: driver === "claude" ? [{ id: "allow", label: "允许" }, { id: "deny", label: "拒绝" }]
        : driver === "acp" ? [{ id: "allow-native", label: "允许" }, { id: "deny-native", label: "拒绝" }]
          : [{ id: "accept", label: "允许" }, { id: "decline", label: "拒绝" }],
    },
  };
}

describe("原生审核已完成事件的审计边界", () => {
  it.each([["codex", "allow_once"], ["codex", "deny"], ["claude", "allow_once"], ["claude", "deny"]] as const)("%s 的 %s 直接记完成，不要求独立模型或产生独立费用", (driver, decision) => {
    const { s, agentId } = fixture(driver);
    const a = s.get("agents", agentId);
    const ev = event(agentId, a.currentTurnId, driver === "codex" ? "native_codex" : "native_claude", decision);
    s.ingest(agentId, ev);
    expect(s.get("requests", ev.request.id)).toMatchObject({
      status: "resolved", responseCapability: "not_resumable", isBlocking: false, answeredBy: "auto_review", generation: a.generation, turnId: a.currentTurnId,
      response: { decision, reason: ev.request.nativeReview!.reason }, answeredAt: s.now, resolvedAt: s.now,
      autoReview: { source: ev.request.nativeReview!.source, status: decision === "allow_once" ? "allowed" : "denied", model: null, startedAt: null, completedAt: s.now, reason: ev.request.nativeReview!.reason, usage: null },
    });
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.pending("agent.respond")).toHaveLength(0);
    expect(s.get("agents", agentId).status).toBe("running");
    const feedback = s.get("agents", agentId).outbox.filter((message) => message.from === "platform");
    expect(feedback).toHaveLength(driver === "codex" && decision === "deny" ? 1 : 0);
    if (feedback.length) expect(feedback[0]!.text).toContain(ev.request.nativeReview!.reason);
    const day = localDayRange(Date.parse(s.now));
    expect(reviewCostInRange(s.state, day)).toBe(0);
    expect(unpricedReviews(s.state, day)).toBe(0);
  });

  it("相同原生事件重放或篡改不改写已记录决定，不产生重复回复", () => {
    const { s, agentId } = fixture();
    const ev = event(agentId, s.get("agents", agentId).currentTurnId, "native_codex", "deny");
    s.ingest(agentId, ev);
    const recorded = s.get("requests", ev.request.id);
    const feedback = s.get("agents", agentId).outbox.filter((message) => message.from === "platform");
    expect(feedback).toHaveLength(1);
    s.advance(1000);
    s.ingest(agentId, ev);
    s.ingest(agentId, { ...ev, request: { ...ev.request, nativeReview: { source: "native_codex", decision: "allow_once", reason: "重放篡改" } } });
    expect(s.get("requests", ev.request.id)).toEqual(recorded);
    expect(s.get("agents", agentId).outbox.filter((message) => message.from === "platform")).toEqual(feedback);
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.pending("agent.respond")).toHaveLength(0);
  });

  it.each(["generation", "turn", "null-turn", "unknown-turn", "terminal-turn", "foreign-turn", "unloaded", "interrupt"] as const)("%s 已失效的原生事件不被追认为本轮授权", (change) => {
    const { s, agentId } = fixture();
    const before = s.get("agents", agentId);
    const ev = event(agentId, before.currentTurnId, "native_codex", "deny");
    if (change === "turn") ev.turnId = "atr:old-native-review";
    if (change === "null-turn") ev.turnId = null;
    if (change === "unknown-turn") {
      ev.turnId = "atr:unknown-native-review";
      s.state.applyEvent({ type: "agent.updated", payload: { ...before, currentTurnId: ev.turnId } });
    }
    if (change === "terminal-turn" || change === "foreign-turn") {
      const turn = s.get("agentTurns", before.currentTurnId!);
      s.state.applyEvent({ type: "agent_turn.updated", payload: { ...turn, ...(change === "terminal-turn" ? { status: "completed", completedAt: s.now } : { agentId: "ag:another-agent" }) } });
    }
    if (change === "unloaded" || change === "interrupt") s.state.applyEvent({ type: "agent.updated", payload: { ...before, ...(change === "unloaded" ? { sessionLoaded: false } : { interruptRequested: true }) } });
    if (change === "generation") s.run("adapter", { type: "agent.event.ingest", payload: { agentId, generation: before.generation - 1, seq: 9001, at: s.now, event: ev } });
    else s.ingest(agentId, ev);
    expect(s.state.get("requests", ev.request.id)).toBeNull();
    expect(s.pending("approval.review")).toHaveLength(0);
    expect(s.pending("agent.respond")).toHaveLength(0);
    expect(s.get("agents", agentId).outbox.filter((message) => message.from === "platform")).toHaveLength(0);
  });

  it("原生来源必须与当前驱动匹配，第三方不能冒用 Codex 来源", () => {
    for (const driver of ["codex", "acp"] as const) {
      const { s, agentId } = fixture(driver);
      const ev = event(agentId, s.get("agents", agentId).currentTurnId, driver === "codex" ? "native_claude" : "native_codex", "allow_once");
      s.ingest(agentId, ev);
      expect(s.state.get("requests", ev.request.id)).toBeNull();
      expect(s.pending("agent.respond")).toHaveLength(0);
      expect(s.pending("approval.review")).toHaveLength(0);
    }
  });

  it.each(["codex", "claude", "acp"] as const)("%s 平台已完成的确定拒绝不补发工具响应，Codex 单独补发理由", (driver) => {
    const { s, agentId } = fixture(driver);
    const ev = event(agentId, s.get("agents", agentId).currentTurnId, "platform", "deny");
    s.ingest(agentId, ev);
    expect(s.get("requests", ev.request.id)).toMatchObject({ status: "resolved", autoReview: { source: "platform", status: "denied", reason: ev.request.nativeReview!.reason, model: null, startedAt: null, usage: null } });
    expect(s.pending("agent.respond")).toHaveLength(0);
    expect(s.pending("approval.review")).toHaveLength(0);
    const feedback = s.get("agents", agentId).outbox.filter((message) => message.from === "platform");
    expect(feedback).toHaveLength(driver === "codex" ? 1 : 0);
    if (feedback.length) expect(feedback[0]!.text).toContain(ev.request.nativeReview!.reason);
  });

  it("平台来源不能伪造原生批准", () => {
    const { s, agentId } = fixture();
    const ev = event(agentId, s.get("agents", agentId).currentTurnId, "platform", "allow_once");
    s.ingest(agentId, ev);
    expect(s.state.get("requests", ev.request.id)).toBeNull();
    expect(s.pending("agent.respond")).toHaveLength(0);
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it("原生已完成记录不能覆盖用户已经答复的请求", () => {
    const { s, agentId } = fixture("codex", false);
    const pending = pendingEvent(agentId, s.get("agents", agentId).currentTurnId, "codex");
    s.ingest(agentId, pending);
    s.run("user", { type: "request.respond", payload: { requestId: pending.request.id, by: "user", optionId: "decline" } });
    const original = s.get("requests", pending.request.id);
    s.ingest(agentId, event(agentId, original.turnId, "native_codex", "allow_once", original.id));
    expect(s.get("requests", original.id)).toEqual(original);
    expect(s.pending("agent.respond")).toHaveLength(1);
    expect(s.pending("approval.review")).toHaveLength(0);
  });

  it("原生拒绝理由必须是非空具体文本，不能传入空值伪装已审核", () => {
    const { s, agentId } = fixture();
    const ev = event(agentId, s.get("agents", agentId).currentTurnId, "native_codex", "deny");
    for (const reason of ["", "  "]) expect(DriverRequest.safeParse({ ...ev.request, nativeReview: { ...ev.request.nativeReview, reason } }).success).toBe(false);
  });
});

describe("残余工具批准请求由平台拒绝，不回落独立模型或人工", () => {
  it.each(["codex", "claude", "acp"] as const)("%s 的 pending 请求即使配置独立模型也只走平台拒绝", (driver) => {
    const { s, agentId } = fixture(driver);
    s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { model: { provider: "faux", modelId: "must-not-call" } } } } });
    const ev = pendingEvent(agentId, s.get("agents", agentId).currentTurnId, driver);
    s.ingest(agentId, ev);
    const r = s.get("requests", ev.request.id);
    expect(r).toMatchObject({ status: "answered", answeredBy: "auto_review", autoReview: { source: "platform", status: "denied", model: null, startedAt: null, usage: null } });
    expect(r.autoReview!.reason.trim().length).toBeGreaterThan(0);
    expect(r.autoReview!.reason).toContain("不转人工");
    expect(r.response).toMatchObject({ optionId: driver === "claude" ? "deny" : driver === "acp" ? "deny-native" : "decline", reason: r.autoReview!.reason });
    expect(s.pending("agent.respond")).toHaveLength(1);
    expect(s.pending("approval.review")).toHaveLength(0);
  });
});
