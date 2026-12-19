// SPDX-License-Identifier: GPL-3.0-or-later
import path from "node:path";
import { tmpdir } from "node:os";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { EffectBody, type AgentEvent, type CommandOutcome, type DriverRequest } from "@opendots/contracts";
import { expect, it, vi } from "vitest";
import { createFaux } from "../dot/testing/faux.ts";
import { ApprovalBinder } from "./approvals.ts";
import type { ManagedToolHost } from "./host-manager.ts";
import { BuiltinSession } from "./session.ts";

it.each([
  ["  独立审核拒绝：改动超出用户目标  ", "独立审核拒绝：改动超出用户目标"],
  ["独立审核拒绝：泄露 private-reason-value", "独立审核拒绝：泄露 [REDACTED]"],
  [undefined, "用户拒绝了 write 工具调用"],
  [" \n\t", "用户拒绝了 write 工具调用"],
])("拒绝理由 %j 经动作 schema 和会话回复进入模型工具结果，且不执行工具", async (reason, expected) => {
  const { faux, streamSimple: baseStream } = createFaux();
  const approvals = new ApprovalBinder();
  const callTool = vi.fn(async () => { throw new Error("denied tool must not execute"); });
  const host = {
    sandboxed: false, network: false, effectiveNetwork: true,
    sandboxStatus: { mode: "none", available: false, reason: "mock host" },
    treeGone: new Promise(() => {}), approvals, needsApproval: () => true,
    issueApproval: (tool: "write", args: Record<string, unknown>) => approvals.issue({ agentId: "ag-reason", generation: 1, tool, preset: "workspace_write", sandboxed: false, arguments: args }),
    async checkTool() {}, callTool, async stop() {}, async cancelActive() { return { cancelled: false }; },
  } as unknown as ManagedToolHost;
  let toolResult: ToolResultMessage | undefined;
  const streamSimple: StreamFn = (model, context, options) => {
    toolResult = context.messages.find((message) => message.role === "toolResult") as ToolResultMessage | undefined;
    return baseStream(model, context, options);
  };
  const session = new BuiltinSession({
    agentId: "ag-reason", generation: 1, nativeThreadId: "builtin-reason", preset: "workspace_write",
    root: path.join(tmpdir(), "mock-approval-reason"), executionKind: "workspace", developerInstructions: "", stateDir: null, resume: false,
    host, model: faux.getModel(), maxModelRequests: 5, maxDurationMin: 1,
    sink: { async submit(command): Promise<CommandOutcome> { return { status: "accepted", commandId: command.commandId, sequence: 1, result: {}, duplicate: false }; } },
    clock: { now: () => "2026-12-09T00:00:00.000Z", nowMs: () => Date.parse("2026-12-09T00:00:00.000Z") }, paths: { reportsDir: tmpdir() },
    redactText: (text) => text.replaceAll("private-reason-value", "[REDACTED]"),
  }, streamSimple, []);
  let resolveRequest!: (request: DriverRequest) => void;
  let resolveTerminal!: (event: AgentEvent) => void;
  const requested = new Promise<DriverRequest>((resolve) => { resolveRequest = resolve; });
  const terminal = new Promise<AgentEvent>((resolve) => { resolveTerminal = resolve; });
  session.onEvent((event) => {
    if (event.type === "request.updated" && event.request.status === "pending") resolveRequest(event.request);
    if (event.type === "turn.terminal") resolveTerminal(event);
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: "README.md", content: "unauthorized" }, { id: "tool-reason" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("操作已被拒绝"),
  ]);
  try {
    await session.startTurn({ turnId: "turn-reason", text: "请求写入文件" });
    const request = await requested;
    const effect = EffectBody.parse({ type: "agent.respond", payload: { agentId: "ag-reason", requestId: request.id, response: { kind: "decision", optionId: "deny", ...(reason === undefined ? {} : { reason }) } } });
    if (effect.type !== "agent.respond") throw new Error("expected agent.respond");
    expect(effect.payload.response).toEqual({ kind: "decision", optionId: "deny", ...(reason === undefined ? {} : { reason }) });
    await session.respond(effect.payload);
    expect(await terminal).toMatchObject({ status: "completed" });
    expect(toolResult).toMatchObject({ role: "toolResult", toolCallId: "tool-reason", isError: true });
    expect(toolResult?.content).toEqual([{ type: "text", text: expected }]);
    expect(callTool).not.toHaveBeenCalled();
  } finally {
    await session.close();
  }
});
