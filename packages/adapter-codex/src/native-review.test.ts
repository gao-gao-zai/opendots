// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { AgentEvent, OpenSessionInput } from "@opendots/contracts";
import { buildThreadResumeParams, buildThreadStartParams, checkSandbox, expectedSandbox, sessionApprovalPolicy } from "./config.ts";
import { createCodexDriver } from "./driver.ts";
import { silentAdapterLogger } from "./logger.ts";
import type { NotificationParams, ThreadOpenResponse } from "./protocol.ts";
import { ReplayChild, createReplay } from "./replay/player.ts";
import { CodexSession } from "./session.ts";

const input: OpenSessionInput & { permissionProfile: string } = {
  agentId: "ag", generation: 3, cwd: "/w", preset: "workspace_write", network: true,
  model: null, reasoningEffort: null, env: {}, denyRead: ["/secrets"], developerInstructions: "",
  mcpServers: [], resume: null, permissionProfile: "opendots_test", nativeAutoReview: true,
};
const response = (over: Partial<ThreadOpenResponse> = {}): ThreadOpenResponse => ({
  thread: { id: "th" }, model: "test", approvalPolicy: sessionApprovalPolicy(input), approvalsReviewer: "auto_review",
  activePermissionProfile: { id: "opendots_test", extends: ":workspace" },
  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  ...over,
} as ThreadOpenResponse);

function harness(nativeAutoReview = true, preset: OpenSessionInput["preset"] = "workspace_write") {
  const outbound: Record<string, unknown>[] = [];
  const child = new ReplayChild("p", 1, (data) => outbound.push(JSON.parse(data)));
  const session = new CodexSession({ agentId: "ag", generation: 3, child, model: null, logger: silentAdapterLogger, nativeAutoReview, preset });
  session.attachThread(response(), expectedSandbox(input));
  const events: AgentEvent[] = [];
  session.onEvent((e) => events.push(e));
  const frame = (frame: unknown) => child.pushStdout(`${JSON.stringify(frame)}\n`);
  const start = async (turnId = "turn-platform", nativeTurnId = "nt") => {
    const pending = session.startTurn({ turnId, text: "mock turn" });
    frame({ id: outbound.at(-1)?.id, result: { turn: { id: nativeTurnId } } });
    await pending;
    outbound.length = 0;
  };
  const requests = () => events.filter((e): e is Extract<AgentEvent, { type: "request.updated" }> => e.type === "request.updated");
  return { child, session, events, outbound, frame, requests, start };
}

function review(status: NotificationParams<"item/autoApprovalReview/completed">["review"]["status"], rationale: string | null = "操作超出用户授权"):
NotificationParams<"item/autoApprovalReview/completed"> {
  return {
    threadId: "th", turnId: "nt", reviewId: "review-1", startedAtMs: 1, completedAtMs: 2,
    targetItemId: "item-1", decisionSource: "agent",
    review: { status, rationale, riskLevel: null, userAuthorization: null },
    action: { type: "mcpToolCall", server: "s", toolName: "delete", connectorId: null, connectorName: null, toolTitle: null },
  };
}

function mcpApprovalInput(over: Record<string, unknown> = {}) {
  return {
    threadId: "th", turnId: "nt", itemId: "call-1", isBlocking: true,
    questions: [{
      id: "mcp_tool_call_approval_call-1", header: "Tool approval", question: "Allow delete?", isOther: false, isSecret: false,
      options: [
        { label: "Allow", description: "Allow once" },
        { label: "Allow for this session", description: "Remember approval" },
        { label: "Cancel", description: "Reject this tool call" },
      ],
    }],
    ...over,
  };
}

describe("原生审核配置和平台权限上限", () => {
  it("开启时 start/resume 都使用 auto_review，保持文件权限配置", () => {
    const start = buildThreadStartParams(input);
    expect(start.approvalsReviewer).toBe("auto_review");
    expect(start.approvalPolicy).toEqual({ granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true } });
    expect(start.config?.permissions).toEqual({ opendots_test: { extends: ":workspace", filesystem: { "/secrets": "deny" }, network: { enabled: true } } });
    expect(buildThreadResumeParams(input, "old")).toEqual({ ...start, threadId: "old", excludeTurns: true });
    expect(checkSandbox(response(), expectedSandbox(input)).matches).toBe(true);
  });

  it.each(["ask", "read_only", "workspace_write"] as const)("断网 %s 必须 never，granular 无法阻止 managed-network 审核", (preset) => {
    for (const executionKind of ["host", "workspace"] as const) {
      expect(sessionApprovalPolicy({ ...input, preset, network: false, executionKind })).toBe("never");
    }
  });

  it("full_access 允许原生审核命令，关闭开关保持原策略", () => {
    expect(sessionApprovalPolicy({ ...input, preset: "full_access" })).toMatchObject({ granular: { sandbox_approval: true, rules: true, request_permissions: false } });
    expect(buildThreadStartParams({ ...input, nativeAutoReview: false }).approvalsReviewer).toBe("user");
    expect(sessionApprovalPolicy({ ...input, nativeAutoReview: false })).toBe("on-request");
  });

  it("服务端忽略 auto_review 时拒绝打开且不开始模型轮次", async () => {
    const { player, processManager } = createReplay([
      { type: "expect_outbound", partial: true, frame: { id: "$id:init", method: "initialize", params: { capabilities: { experimentalApi: true } } } },
      { type: "emit_inbound", frame: { id: "$id:init", result: { userAgent: "codex/0.169.0" } } },
      { type: "expect_outbound", frame: { method: "initialized" } },
      { type: "expect_outbound", partial: true, frame: { id: "$id:start", method: "thread/start", params: { approvalsReviewer: "auto_review" } } },
      { type: "emit_inbound", frame: { id: "$id:start", result: response({ approvalsReviewer: "user" }) } },
    ]);
    const driver = createCodexDriver({ machine: { kind: "local" }, processManager, codexBinary: "fake", codexHome: null, platform: "linux", windowsSandbox: null, baseEnv: {}, permissionProfileName: () => "opendots_test" });
    await expect(driver.openSession(input)).rejects.toThrow("审批人是 user，预期 auto_review");
    expect(player.child?.stdinClosed).toBe(true);
    player.assertComplete();
  });
});

describe("原生审核通知", () => {
  it.each(["approved", "denied", "timedOut", "aborted", "inProgress"] as const)("%s 只有 approved 才允许，理由原样回传且无需平台再回复", async (status) => {
    const h = harness();
    await h.start();
    h.frame({ method: "item/autoApprovalReview/completed", params: review(status) });
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]?.request).toMatchObject({ status: "resolved", itemNativeId: "item-1", nativeReview: { source: "native_codex", decision: status === "approved" ? "allow_once" : "deny", reason: "操作超出用户授权" } });
    expect(h.outbound).toEqual([]);
  });

  it("缺少理由明确标记，重复通知只审计一次，其他线程通知忽略", async () => {
    const h = harness();
    await h.start();
    const p = review("timedOut", "  ");
    h.frame({ method: "item/autoApprovalReview/completed", params: { ...p, threadId: "foreign" } });
    h.frame({ method: "item/autoApprovalReview/completed", params: p });
    h.frame({ method: "item/autoApprovalReview/completed", params: p });
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]?.request.nativeReview?.reason).toBe("Codex 原生审核未批准（timedOut），未提供详细理由。");
  });

  it("长理由满足共享事件长度限制，完整原生详情仍在 nativeParams", async () => {
    const h = harness();
    await h.start();
    const rationale = "拒".repeat(2100);
    h.frame({ method: "item/autoApprovalReview/completed", params: review("denied", rationale) });
    expect(h.requests()[0]?.request.nativeReview?.reason).toHaveLength(2000);
    expect(h.requests()[0]?.request.nativeParams).toMatchObject({ review: { rationale } });
  });

  it("通知关联平台轮次，network 审核带联网标记", async () => {
    const h = harness();
    const pending = h.session.startTurn({ turnId: "turn-platform", text: "hi" });
    h.frame({ id: h.outbound[0]?.id, result: { turn: { id: "nt" } } });
    await pending;
    h.frame({ method: "item/autoApprovalReview/completed", params: { ...review("denied"), targetItemId: null, action: { type: "networkAccess", target: "https://host", host: "host", protocol: "https", port: 443 } } });
    expect(h.requests()[0]).toMatchObject({ turnId: "turn-platform", request: { grantsNetwork: true, itemNativeId: null } });
  });

  it("严格审核与 warning 只记录说明，不生成待人工请求", async () => {
    const h = harness();
    await h.start();
    h.frame({ method: "autoApprovalReview/strictReviewRequired", params: { threadId: "th", turnId: "nt", startedAtMs: 1 } });
    h.frame({ method: "guardianWarning", params: { threadId: "th", message: "原生审核不可用" } });
    expect(h.requests()).toEqual([]);
    expect(h.events.filter((e) => e.type === "item.updated")).toHaveLength(2);
  });

  it("关闭开关时不处理原生审核通知", async () => {
    const h = harness(false);
    await h.start();
    h.frame({ method: "item/autoApprovalReview/completed", params: review("approved") });
    expect(h.requests()).toEqual([]);
  });

  it("未知轮次的冷恢复重放不补审计，也不占用合法事件的去重编号", async () => {
    const h = harness();
    h.frame({ method: "item/autoApprovalReview/completed", params: review("approved") });
    expect(h.requests()).toEqual([]);
    await h.start();
    h.frame({ method: "item/autoApprovalReview/completed", params: { ...review("approved"), turnId: "unknown-old-turn" } });
    expect(h.requests()).toEqual([]);
    h.frame({ method: "item/autoApprovalReview/completed", params: review("denied") });
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]).toMatchObject({ turnId: "turn-platform", request: { nativeReview: { decision: "deny" } } });
  });

  it("已结束的已知轮次审核不挂到新轮次，不补发严格审核提示", async () => {
    const h = harness();
    await h.start("old-platform", "nt");
    h.frame({ method: "turn/completed", params: { threadId: "th", turn: { id: "nt", status: "completed", items: [], error: null } } });
    await h.start("current-platform", "current-native");
    h.frame({ method: "item/autoApprovalReview/completed", params: review("denied") });
    h.frame({ method: "autoApprovalReview/strictReviewRequired", params: { threadId: "th", turnId: "nt", startedAtMs: 1 } });
    expect(h.requests()).toEqual([]);
    expect(h.events.filter((e) => e.type === "item.updated")).toEqual([]);
    h.frame({ method: "item/autoApprovalReview/completed", params: { ...review("approved"), turnId: "current-native" } });
    expect(h.requests()[0]).toMatchObject({ turnId: "current-platform" });
  });
});

describe("原生审核意外回落直接拒绝", () => {
  it("MCP 工具审批立即拒绝并带平台拒绝理由，没有 pending 请求", async () => {
    const h = harness();
    await h.start();
    h.frame({ id: 9, method: "mcpServer/elicitation/request", params: { threadId: "th", turnId: "nt", serverName: "s", message: "delete?", mode: "form", requestedSchema: {}, _meta: { codex_approval_kind: "mcp_tool_call" } } });
    expect(h.outbound).toEqual([{ id: 9, result: { action: "decline", content: null, _meta: null } }]);
    expect(h.requests()[0]?.request).toMatchObject({ status: "resolved", nativeReview: { source: "platform", decision: "deny" } });
    expect(h.requests()[0]?.request.nativeReview?.reason).toContain("未提供详细理由");
  });

  it("沙箱扩张保持拒绝并审计真实边界理由", async () => {
    const h = harness();
    await h.start();
    h.frame({ id: 10, method: "item/commandExecution/requestApproval", params: { threadId: "th", turnId: "nt", itemId: "i", command: "rm /outside", kind: "command" } });
    expect(h.outbound).toEqual([{ id: 10, result: { decision: "decline" } }]);
    expect(h.requests()[0]?.request).toMatchObject({ status: "resolved", nativeReview: { source: "platform", decision: "deny" } });
    expect(h.requests()[0]?.request.nativeReview?.reason).toContain("不能在当前会话中放宽");
  });

  it("旧协议拒绝结果能携带理由", async () => {
    const h = harness(true, "full_access");
    await h.start();
    h.frame({ id: 11, method: "execCommandApproval", params: { conversationId: "th", callId: "i", command: ["ls"], cwd: "/w", parsedCmd: [] } });
    expect(h.outbound[0]).toMatchObject({ id: 11, result: { decision: { denied: { rejection: h.requests()[0]?.request.nativeReview?.reason } } } });
  });

  it("MCP 审批提问仅返回官方 Cancel，不能进入人工或会话批准路径", async () => {
    const h = harness();
    await h.start();
    h.frame({ id: 30, method: "item/tool/requestUserInput", params: mcpApprovalInput() });
    expect(h.outbound).toEqual([{ id: 30, result: { answers: { "mcp_tool_call_approval_call-1": { answers: ["Cancel"] } } } }]);
    expect(h.requests()).toHaveLength(1);
    const request = h.requests()[0]!.request;
    expect(request).toMatchObject({ kind: "agent_approval", status: "resolved", isBlocking: false, nativeReview: { source: "platform", decision: "deny" } });
    expect(request.nativeReview?.reason).toContain("未获得原生自动审核批准");
    for (const optionId of ["opt:0", "opt:1"]) {
      await expect(h.session.respond({ requestId: request.id, response: { kind: "decision", optionId } })).rejects.toThrow();
    }
    expect(h.outbound).toHaveLength(1);
  });

  it.each([
    { name: "缺少 Cancel", options: [{ label: "Allow" }, { label: "Allow for this session" }] },
    { name: "非官方取消标签", options: [{ label: "cancel" }] },
    { name: "没有选项", options: null },
    { name: "选项格式未知", options: { Cancel: true } },
    { name: "重复 Cancel", options: [{ label: "Cancel" }, { label: "Cancel" }] },
  ])("MCP 审批提问$name时失败关闭并审计拒绝理由", async ({ options }) => {
    const h = harness();
    await h.start();
    const question = mcpApprovalInput().questions[0]!;
    h.frame({ id: 31, method: "item/tool/requestUserInput", params: mcpApprovalInput({ questions: [{ ...question, options }] }) });
    expect(h.outbound).toEqual([{ id: 31, error: { code: -32603, message: expect.stringContaining("已返回错误关闭请求") } }]);
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]?.request).toMatchObject({ kind: "agent_approval", status: "resolved", nativeReview: { source: "platform", decision: "deny", reason: expect.stringContaining("唯一 Cancel") } });
    h.frame({ id: 31, method: "item/tool/requestUserInput", params: mcpApprovalInput({ questions: [{ ...question, options }] }) });
    expect(h.outbound).toHaveLength(2);
    expect(h.requests()).toHaveLength(1);
    expect(h.events.filter((e) => e.type === "item.updated")).toHaveLength(1);
  });

  it.each([
    { name: "重复问题", questions: [mcpApprovalInput().questions[0], mcpApprovalInput().questions[0]] },
    { name: "夹带普通问题", questions: [mcpApprovalInput().questions[0], { id: "q", question: "目标？", options: null }] },
    { name: "缺少调用编号", questions: [{ ...mcpApprovalInput().questions[0], id: "mcp_tool_call_approval_" }] },
    { name: "缺少编号分隔符", questions: [{ ...mcpApprovalInput().questions[0], id: "mcp_tool_call_approval" }] },
    { name: "问题列表格式未知", questions: mcpApprovalInput().questions[0] },
  ])("MCP 审批提问$name时不能当作普通提问", async ({ questions }) => {
    const h = harness();
    await h.start();
    h.frame({ id: 32, method: "item/tool/requestUserInput", params: mcpApprovalInput({ questions }) });
    expect(h.outbound[0]).toMatchObject({ id: 32, error: { code: -32603 } });
    expect(h.requests()).toHaveLength(1);
    expect(h.requests()[0]?.request).toMatchObject({ kind: "agent_approval", status: "resolved", nativeReview: { decision: "deny", reason: expect.any(String) } });
  });

  it("普通用户提问仍然等待回答，包括有 Cancel 选项的普通问题", async () => {
    const h = harness();
    await h.start();
    h.frame({ id: 12, method: "item/tool/requestUserInput", params: { threadId: "th", turnId: "nt", itemId: "i", questions: [{ id: "q", header: "", question: "目标？", options: null }], isBlocking: true } });
    expect(h.requests()[0]?.request).toMatchObject({ kind: "agent_question", status: "pending" });
    expect(h.outbound).toEqual([]);
    await h.session.respond({ requestId: h.requests()[0]!.request.id, response: { kind: "answer", text: "project" } });
    expect(h.outbound).toEqual([{ id: 12, result: { answers: { q: { answers: ["project"] } } } }]);
    h.outbound.length = 0;
    h.frame({ id: 13, method: "item/tool/requestUserInput", params: { ...mcpApprovalInput(), questions: [{ ...mcpApprovalInput().questions[0], id: "ordinary-question" }] } });
    expect(h.requests().at(-1)?.request).toMatchObject({ kind: "agent_question", status: "pending" });
    expect(h.outbound).toEqual([]);
  });

  it("关闭原生自动审核时保留 MCP 审批提问原有行为", async () => {
    const h = harness(false);
    await h.start();
    h.frame({ id: 33, method: "item/tool/requestUserInput", params: mcpApprovalInput() });
    expect(h.requests()[0]?.request).toMatchObject({ kind: "agent_question", status: "pending" });
    expect(h.outbound).toEqual([]);
  });

  it("MCP 审批提问冷恢复拒绝不占去重编号，当前轮次重复请求只审计一次", async () => {
    const h = harness();
    const frame = { id: 34, method: "item/tool/requestUserInput", params: mcpApprovalInput() };
    h.frame(frame);
    expect(h.requests()).toEqual([]);
    expect(h.events.filter((e) => e.type === "item.updated")).toEqual([]);
    await h.start();
    h.frame(frame);
    h.frame(frame);
    expect(h.outbound).toHaveLength(2);
    expect(h.outbound.every((r) => "result" in r)).toBe(true);
    expect(h.requests()).toHaveLength(1);
    expect(h.events.filter((e) => e.type === "item.updated")).toHaveLength(1);
    expect(h.requests()[0]).toMatchObject({ turnId: "turn-platform", request: { nativeReview: { decision: "deny" } } });
  });

  it("MCP 审批提问旧轮次、未知轮次、空轮次和其他线程均拒绝，不污染当前审计", async () => {
    for (const target of [
      { threadId: "th", turnId: "nt" }, { threadId: "th", turnId: "unknown" },
      { threadId: "th", turnId: null }, { threadId: "th", turnId: undefined },
      { threadId: "foreign", turnId: "current-native" },
    ]) {
      const h = harness();
      await h.start("old-platform", "nt");
      h.frame({ method: "turn/completed", params: { threadId: "th", turn: { id: "nt", status: "completed", items: [], error: null } } });
      await h.start("current-platform", "current-native");
      h.frame({ id: 35, method: "item/tool/requestUserInput", params: mcpApprovalInput(target) });
      expect(h.outbound).toEqual([{ id: 35, result: { answers: { "mcp_tool_call_approval_call-1": { answers: ["Cancel"] } } } }]);
      expect(h.requests()).toEqual([]);
      expect(h.events.filter((e) => e.type === "item.updated")).toEqual([]);
      h.frame({ id: 35, method: "item/tool/requestUserInput", params: mcpApprovalInput({ turnId: "current-native" }) });
      expect(h.requests()).toHaveLength(1);
      expect(h.requests()[0]).toMatchObject({ turnId: "current-platform", request: { nativeReview: { decision: "deny" } } });
    }
  });

  it.each(["command", "mcp"] as const)("%s 旧轮次、未知轮次、空轮次和其他线程回落仍立即拒绝，但不发当前轮次审计/理由", async (kind) => {
    for (const target of [
      { threadId: "th", turnId: "nt" },
      { threadId: "th", turnId: "unknown" },
      { threadId: "th", turnId: null },
      { threadId: "th" },
      { threadId: "foreign", turnId: "current-native" },
    ]) {
      const h = harness();
      await h.start("old-platform", "nt");
      h.frame({ method: "turn/completed", params: { threadId: "th", turn: { id: "nt", status: "completed", items: [], error: null } } });
      await h.start("current-platform", "current-native");
      const method = kind === "command" ? "item/commandExecution/requestApproval" : "mcpServer/elicitation/request";
      const params = kind === "command"
        ? { ...target, itemId: "i", command: "write outside", kind: "command" }
        : { ...target, serverName: "s", message: "delete?", mode: "form", requestedSchema: {}, _meta: { codex_approval_kind: "mcp_tool_call" } };
      h.frame({ id: 20, method, params });
      expect(h.outbound).toEqual([{ id: 20, result: kind === "command" ? { decision: "decline" } : { action: "decline", content: null, _meta: null } }]);
      expect(h.requests()).toEqual([]);
      expect(h.events.filter((e) => e.type === "item.updated")).toEqual([]);
    }
  });

  it("旧协议其他线程的请求不能借用当前轮次审计", async () => {
    const h = harness(true, "full_access");
    await h.start();
    h.frame({ id: 21, method: "execCommandApproval", params: { conversationId: "foreign", callId: "i", command: ["ls"], cwd: "/w", parsedCmd: [] } });
    expect(h.outbound[0]).toMatchObject({ id: 21, result: { decision: { denied: { rejection: expect.any(String) } } } });
    expect(h.requests()).toEqual([]);
  });
});
