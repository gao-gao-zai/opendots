// SPDX-License-Identifier: GPL-3.0-or-later
import path from "node:path";
import { tmpdir } from "node:os";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BUILTIN_RUNTIME_ID, Settings, type AgentEvent, type CommandOutcome, type DriverRequest, type EventBody } from "@opendots/contracts";
import { approvalReviewRequestHash, decide } from "@opendots/core";
import { expect, it, vi } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { createFaux } from "../dot/testing/faux.ts";
import { createRedactor } from "../secrets/redact.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { ApprovalBinder, approvalFingerprint } from "./approvals.ts";
import type { ManagedToolHost } from "./host-manager.ts";
import { BuiltinSession } from "./session.ts";

const NOW = "2026-12-10T00:00:00.000Z";
const AGENT_ID = "ag-evidence";
const TURN_ID = "turn-evidence";
type EvidenceArguments = Parameters<typeof fauxToolCall>[1];

function makeEvidenceSession(tool: "write" | "edit" | "patch", args: EvidenceArguments, redactText?: (text: string) => string) {
  const { faux, streamSimple } = createFaux();
  const approvals = new ApprovalBinder();
  const issued: { id: string; args: Record<string, unknown> }[] = [];
  const callTool = vi.fn(async (actualTool: typeof tool, actualArgs: Record<string, unknown>, options: { approvalId: string }) => {
    approvals.consume({ approvalId: options.approvalId, agentId: AGENT_ID, generation: 1,
      tool: actualTool, preset: "workspace_write", sandboxed: false, arguments: actualArgs });
    return { path: String(actualArgs.path), bytes: 1 };
  });
  const host = {
    sandboxed: false, network: false, effectiveNetwork: true,
    sandboxStatus: { mode: "none", available: false, reason: "mock host" },
    treeGone: new Promise(() => {}), approvals, needsApproval: () => true,
    issueApproval(actualTool: typeof tool, actualArgs: Record<string, unknown>) {
      const bound = approvals.issue({ agentId: AGENT_ID, generation: 1, tool: actualTool,
        preset: "workspace_write", sandboxed: false, arguments: actualArgs });
      issued.push({ id: bound.approvalId, args: structuredClone(actualArgs) });
      return bound;
    },
    async checkTool() {}, callTool, async stop() {}, async cancelActive() { return { cancelled: false }; },
  } as unknown as ManagedToolHost;
  const session = new BuiltinSession({
    agentId: AGENT_ID, generation: 1, nativeThreadId: "builtin-evidence", preset: "workspace_write",
    root: path.join(tmpdir(), "mock-approval-evidence"), executionKind: "workspace", developerInstructions: "", stateDir: null, resume: false,
    host, model: faux.getModel(), maxModelRequests: 5, maxDurationMin: 1,
    sink: { async submit(command): Promise<CommandOutcome> { return { status: "accepted", commandId: command.commandId, sequence: 1, result: {}, duplicate: false }; } },
    clock: { now: () => NOW, nowMs: () => Date.parse(NOW) }, paths: { reportsDir: tmpdir() },
    redactText,
  }, streamSimple, []);
  let resolveRequest!: (request: DriverRequest) => void;
  let resolveTerminal!: (event: AgentEvent) => void;
  const requested = new Promise<DriverRequest>((resolve) => { resolveRequest = resolve; });
  const terminal = new Promise<AgentEvent>((resolve) => { resolveTerminal = resolve; });
  const events: AgentEvent[] = [];
  session.onEvent((event) => {
    events.push(event);
    if (event.type === "request.updated" && event.request.status === "pending") resolveRequest(event.request);
    if (event.type === "turn.terminal") resolveTerminal(event);
  });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  return { session, approvals, issued, callTool, requested, terminal, events };
}

const fullEvidenceCases: { tool: "write" | "edit" | "patch"; args: EvidenceArguments }[] = [
  { tool: "write" as const, args: { path: "README.md", content: "完整内容：\"quoted\"\\path\n第二行" } },
  { tool: "edit" as const, args: { path: "README.md", oldText: "原文\n第二行", newText: "替换文本：\"quoted\"\\path\n" } },
  { tool: "edit" as const, args: { path: "README.md", edits: [{ oldText: "原文", newText: "替换文本" }, { oldText: "另一行", newText: "另一处替换" }] } },
  { tool: "patch" as const, args: { patch: "*** Begin Patch\n*** Add File: nested/new.md\n+新文件\n*** End Patch" } },
];
it.each(fullEvidenceCases)("$tool 的完整审核实参与 binder 最终消费的参数一致", async ({ tool, args }) => {
  const { session, approvals, issued, callTool, requested, terminal } = makeEvidenceSession(tool, args);
  try {
    await session.startTurn({ turnId: TURN_ID, text: "修改 README" });
    const request = await requested;
    expect(request.hasFullText).toBe(true);
    expect(request.nativeParams).toMatchObject({ tool, arguments: args, argumentFingerprint: approvalFingerprint(tool, args) });
    expect(issued).toEqual([{ id: expect.any(String), args }]);
    expect(callTool).not.toHaveBeenCalled();
    await session.respond({ requestId: request.id, response: { kind: "decision", optionId: "allow_once" } });
    expect(await terminal).toMatchObject({ status: "completed" });
    expect(callTool).toHaveBeenCalledOnce();
    expect(callTool.mock.calls[0]?.slice(0, 2)).toEqual([tool, args]);
    expect(approvals.statusOf(issued[0]!.id)).toBe("consumed");
  } finally {
    await session.close();
  }
});

// 真实 SQLite CommandBus 会在 decide 算完排队哈希后再脱敏事件；不能只用 CoreSim 绕过这条链。
// 执行侧全部采用 faux 响应和假工具宿主，审核侧直接认领动作，不创建或调用模型。
it.each([
  { tool: "write" as const, secretInPath: false },
  { tool: "write" as const, secretInPath: true },
  { tool: "edit" as const, secretInPath: false },
  { tool: "edit" as const, secretInPath: true },
])("$tool 密钥路径=$secretInPath 的排队哈希经过真实总线脱敏入库后仍可认领", async ({ tool, secretInPath }) => {
  const secret = "sk-test-\"quoted\"\\path\nsecond-line";
  const redactor = createRedactor([{ name: "evidence-key", value: secret }]);
  const targetPath = secretInPath ? `${secret}/README.md` : "README.md";
  const args: EvidenceArguments = tool === "write"
    ? { path: targetPath, content: `正文 ${secret}` }
    : { path: targetPath, oldText: `原文 ${secret}`, newText: `替换 ${secret}` };
  const { session, approvals, issued, callTool, requested, terminal } = makeEvidenceSession(tool, args, redactor.text);
  const db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  let sequence = 0;
  const seed: EventBody[] = [
    { type: "settings.updated", payload: Settings.parse({ approvalReview: { enabled: true, model: { provider: "faux", modelId: "reviewer" } } }) },
    { type: "project.created", payload: fx.project() },
    { type: "workspace.updated", payload: fx.workspace() },
    { type: "agent.updated", payload: fx.agent({ id: AGENT_ID, dotId: null, accountId: "acc:builtin", driver: "builtin", runtimeId: BUILTIN_RUNTIME_ID,
      status: "running", generation: 1, sessionLoaded: true, currentTurnId: TURN_ID, nativeThreadId: "builtin-evidence", preset: "workspace_write",
      createdBy: "user", brief: "修改 README", briefSent: true, pendingIntent: null }) },
    { type: "agent_turn.updated", payload: fx.agentTurn({ id: TURN_ID, agentId: AGENT_ID, input: "修改 README" }) },
  ];
  db.tx(() => {
    for (const body of seed) projector.apply(appendEvent(db, { eventId: `evt:seed:${++sequence}`, body, commandId: null, occurredAt: NOW }));
  });
  const bus = new CommandBus({ db, store, decide, clock: { now: () => NOW, nowMs: () => Date.parse(NOW) },
    ids: { newId: (kind) => `${kind}:evidence:${++sequence}` }, redact: redactor.event });
  try {
    await session.startTurn({ turnId: TURN_ID, text: "修改 README" });
    const request = await requested;
    expect(request.nativeParams).toMatchObject({ tool, arguments: redactor.value(args), argumentFingerprint: approvalFingerprint(tool, args) });
    expect(request.title).not.toContain(secret);
    expect(request.body).not.toContain(secret);
    if (secretInPath) {
      expect(request.title).toContain("‹secret:evidence-key›");
      expect(request.body).toContain("‹secret:evidence-key›");
    }
    const ingested = await bus.submit({ commandId: "cmd:evidence:ingest", actor: "adapter", issuedAt: NOW,
      body: { type: "agent.event.ingest", payload: { agentId: AGENT_ID, generation: 1, seq: 1, at: NOW,
        event: { type: "request.updated", turnId: TURN_ID, request } } } });
    expect(ingested).toMatchObject({ status: "accepted" });
    const stored = store.get("requests", request.id)!;
    expect(stored.nativeParams).toEqual(request.nativeParams);
    expect(stored.title).toBe(request.title);
    expect(stored.body).toBe(request.body);
    expect(stored.autoReview).toMatchObject({ status: "queued", requestHash: approvalReviewRequestHash(store, stored) });
    const effects = store.effects({ type: ["approval.review"] });
    expect(effects).toHaveLength(1);
    const effect = effects[0]!;
    if (effect.body.type !== "approval.review") throw new Error("expected approval.review");
    expect(effect.body.payload.requestHash).toBe(stored.autoReview!.requestHash);
    const claimed = await bus.submit({ commandId: "cmd:evidence:claim", actor: "runtime", issuedAt: NOW,
      body: { type: "approval_review.claim", payload: effect.body.payload } });
    expect(claimed).toMatchObject({ status: "accepted", result: { claimed: true } });
    expect(store.get("requests", request.id)?.autoReview).toMatchObject({ status: "reviewing", requestHash: stored.autoReview!.requestHash });
    const persisted = JSON.stringify(store.eventsAfter(0, 100));
    expect(persisted).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(persisted).toContain("‹secret:evidence-key›");
    expect(callTool).not.toHaveBeenCalled();
    await session.respond({ requestId: request.id, response: { kind: "decision", optionId: "allow_once" } });
    expect(await terminal).toMatchObject({ status: "completed" });
    expect(issued).toEqual([{ id: expect.any(String), args }]);
    expect(callTool).toHaveBeenCalledOnce();
    expect(callTool.mock.calls[0]?.slice(0, 2)).toEqual([tool, args]);
    expect(approvals.statusOf(issued[0]!.id)).toBe("consumed");
  } finally {
    await session.close();
    await bus.idle();
    db.close();
  }
});

const unsafeRedactionCases: { reason: string; values: { name: string; value: string }[]; args: EvidenceArguments }[] = [
  { reason: "字段名碰撞", values: [{ name: "field", value: "private-field-key" }],
    args: { path: "README.md", content: "正文", "private-field-key": "first", "‹secret:field›": "second" } },
  { reason: "占位符再次命中密钥值", values: [{ name: "field", value: "secret" }], args: { path: "README.md", content: "正文 secret" } },
  { reason: "密钥名命中另一密钥值", values: [{ name: "private-name", value: "private-value" }, { name: "other", value: "private-name" }],
    args: { path: "README.md", content: "正文 private-value" } },
  { reason: "原始 Binder 指纹命中密钥", values: [{ name: "fingerprint", value: approvalFingerprint("write", { path: "README.md", content: "正文" }) }],
    args: { path: "README.md", content: "正文" } },
];
it.each(unsafeRedactionCases)("参数脱敏后$reason 时不签发 Binder、不发审批且拒绝执行", async ({ values, args }) => {
  const redactor = createRedactor(values);
  const { session, issued, callTool, terminal, events } = makeEvidenceSession("write", args, redactor.text);
  try {
    await session.startTurn({ turnId: TURN_ID, text: "修改 README" });
    expect(await terminal).toMatchObject({ status: "completed" });
    expect(issued).toEqual([]);
    expect(callTool).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "request.updated")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "item.updated", item: expect.objectContaining({
      status: "declined", text: "无法安全提供本次审核参数，拒绝执行",
    }) }));
  } finally {
    await session.close();
  }
});
