// SPDX-License-Identifier: GPL-3.0-or-later
import { taskSourceFingerprint, deliverySummaryFingerprint } from "@opendots/contracts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { managedBinding, decide } from "@opendots/core";
import { afterEach, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { createFaux, Gate, gated } from "../dot/testing/faux.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { ManagedRuntime } from "./runtime.ts";
import { ManagedContexts } from "./store.ts";

let db: Db | undefined;
afterEach(() => { db?.close(); db = undefined; });

const call = (name: string) => ({ ...fauxAssistantMessage(""), stopReason: "toolUse" as const,
  content: [{ type: "toolCall" as const, id: "call-" + name, name, arguments: {} }] });

function setup() {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db), projector = new Projector(db);
  const dot = fx.dot({ projectIds: ["p"] });
  const order = fx.workOrder({ status: "working", description: "仅修复本项目，禁止发布，禁止外发原报告", managed: {
    goalId: "g", goalTitle: "可核对的修复", revision: 1, agentId: "ag",
    scope: { kind: "project", projectId: "p", workspaceId: "ws" }, dependsOn: [], paused: false, history: [],
    criteria: [{ id: "c1", title: "失败回归", status: "failed" }, { id: "c2", title: "兼容检查", status: "pending" }],
  } });
  projector.upsert("dots", dot); projector.upsert("dotSessions", fx.dotSession());
  projector.upsert("projects", fx.project({ id: "p" }));
  projector.upsert("workspaces", fx.workspace({ id: "ws", projectId: "p", status: "ready" }));
  projector.upsert("workOrders", order);
  projector.upsert("agents", fx.agent({ id: "ag", dotId: dot.id, workOrderId: order.id, workspaceId: "ws", status: "completed" }));
  const turn = fx.agentTurn({ id: "failed-turn", agentId: "ag", workOrderId: order.id, status: "completed",
    checkpointCommit: "a".repeat(40), completedAt: "2026-11-15T00:00:00Z", checkRunId: "failed-check",
    report: { status: "done", summary: "raw-report-should-stay-at-source", changes: "private-changes", openIssues: "private-issues", decisionsNeeded: "" },
  });
  projector.upsert("agentTurns", turn);
  projector.upsert("checkRuns", fx.checkRun({ id: "failed-check", agentId: "ag", turnId: turn.id, workspaceId: "ws",
    status: "failed", headCommit: "a".repeat(40), completedAt: "2026-11-15T00:00:00Z", results: [{ commandConfigId: null,
      name: "private-check-name", commandLine: "private-command", outputTail: "private-output", outputFile: null,
      status: "failed", exitCode: 1, durationMs: 1 }],
  }));
  let n = 0, time = Date.parse("2026-11-15T00:01:00Z");
  const clock = { now: () => new Date(++time).toISOString(), nowMs: () => time };
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + ++n } });
  const contexts = new ManagedContexts(db, store, text => text);
  const { faux, streamSimple } = createFaux();
  const inputs: string[] = [], errors: string[] = [];
  const runtimeDeps = { contexts, clock, store, sink: bus, feed: bus,
    streamSimple: (model, context, options) => { inputs.push(JSON.stringify(context)); return streamSimple(model, context, options); },
    resolveModel: async () => ({ model: faux.getModel() }), enabled: () => true,
    onError: () => { errors.push("unexpected runtime failure"); },
  } satisfies ConstructorParameters<typeof ManagedRuntime>[0];
  const runtime = new ManagedRuntime(runtimeDeps);
  const address = { workOrderId: order.id, revision: 1 };
  const send = (text: string) => bus.submit({ commandId: "ask-" + ++n, actor: "user", issuedAt: clock.now(),
    body: { type: "dot.message.send", payload: { dotId: dot.id, managed: address, text } } });
  runtime.start();
  return { store, projector, dot, order, turn, contexts, runtime, faux, inputs, errors, clock, bus, address, send,
    restart: () => new ManagedRuntime(runtimeDeps), advance: (ms: number) => { time += ms; } };
}

it("失败追问经实际受管轮次取得匹配平台诊断，工具反馈不再送给模型或触发执行", async () => {
  const h = setup();
  try {
    const before = JSON.stringify(h.store.get("workOrders", h.order.id));
    h.faux.setResponses([call("goal_diagnose")]);
    expect((await h.send("请解释本单为什么仍未通过，区分事实与原因，不要执行")).status).toBe("accepted");
    await h.runtime.drain();
    expect(h.errors).toEqual([]);
    expect(h.inputs).toHaveLength(1);
    const view = h.contexts.read(h.dot.id, h.address);
    const reply = view.messages.find(m => m.kind === "reply")!;
    expect(reply.text).toContain("Agent 自述完成与关联平台检查冲突");
    expect(reply.text).toContain("本版关联轮次 failed-turn");
    expect(reply.text).toContain("关联平台检查 failed-check · failed");
    expect(reply.text).toContain("检查子项 1 · failed · 退出码 1");
    expect(reply.text).toContain("待核实 · 根因尚未定位");
    expect(reply.text).not.toMatch(/raw-report|private-changes|private-issues|private-command|private-output|private-check-name/);
    expect(JSON.stringify(h.store.get("workOrders", h.order.id))).toBe(before);
    expect(h.store.find("agents", {})).toHaveLength(1);
    expect(view.stepDrafts).toEqual([]);

    h.faux.setResponses([fauxAssistantMessage("需要先核对失败范围，尚未执行")]);
    expect((await h.send("还缺什么可区分原因的事实？")).status).toBe("accepted");
    await h.runtime.drain();
    expect(h.inputs).toHaveLength(2);
    const context = JSON.parse(h.inputs[1]!);
    const input = JSON.parse(context.messages.find((m: { role: string }) => m.role === "user").content[0].text);
    expect(input.diagnosis).toMatchObject({ signals: expect.arrayContaining(["failed", "conflict"]),
      check: "failed", checks: [{ number: 1, status: "failed", exitCode: 1 }] });
    expect(h.inputs[1]).not.toMatch(/failed-turn|failed-check|private-output|raw-report-should-stay-at-source/);
    expect(input.history.some((m: { text: string }) => m.text === reply.text || m.text.includes("关联平台检查 failed-check"))).toBe(false);
    expect(h.store.find("dotTurns", {}).every(t => t.modelRequests === 1)).toBe(true);
  } finally { await h.runtime.stop(); }
});

it("本人失败接续请求产生可信重验草案，普通同文回复不冒充工具；采用修订后原草案失效", async () => {
  const h = setup();
  try {
    h.faux.setResponses([call("goal_retest")]);
    expect((await h.send("请为失败项建议最小修正与重验步骤，保留原禁止事项")).status).toBe("accepted");
    await h.runtime.drain();
    expect(h.errors).toEqual([]);
    const drafts = h.contexts.read(h.dot.id, h.address).stepDrafts!;
    expect(drafts).toHaveLength(1);
    const draft = drafts[0]!.draft;
    expect(draft.sourceFingerprint).toBe(taskSourceFingerprint(h.store.get("workOrders", h.order.id)!, {
      workOrderId: h.order.id, turn: h.turn, run: h.store.get("checkRuns", "failed-check")!,
    }));
    expect(draft.proposal.steps[0]!.criteria).toEqual([1, 2]);
    expect(draft.proposal.steps.at(-1)!.kind).toBe("review");
    expect(h.store.get("workOrders", h.order.id)?.description).toBe(h.order.description);
    const turn = h.store.get("dotTurns", "managed:" + drafts[0]!.requestId)!;
    expect(turn.toolCalls).toBe(1); expect(turn.modelRequests).toBe(1); expect(turn.endedAt).toBeTruthy();
    expect(h.store.find("agents", {})).toHaveLength(1);

    h.faux.setResponses([fauxAssistantMessage(JSON.stringify(draft))]);
    expect((await h.send("仅复述草案，暂不执行")).status).toBe("accepted");
    await h.runtime.drain();
    expect(h.contexts.read(h.dot.id, h.address).stepDrafts).toHaveLength(1);
    const revised = await h.bus.submit({ commandId: "owner-apply-retest", actor: "user", issuedAt: h.clock.now(),
      body: { type: "work_order.control", payload: { workOrderId: h.order.id, revision: 1, action: "revise",
        description: h.order.description, criteria: h.order.managed!.criteria.map(c => c.title),
        steps: draft.proposal.steps.map(s => ({ title: s.title, kind: s.kind, dependsOn: s.dependsOn })),
      } } });
    expect(revised.status).toBe("accepted");
    await h.runtime.drain();
    expect(h.inputs).toHaveLength(2);
    expect(() => h.contexts.read(h.dot.id, h.address)).toThrow();
    expect(h.contexts.read(h.dot.id, { workOrderId: h.order.id, revision: 2 }).stepDrafts).toEqual([]);
    const current = h.store.get("workOrders", h.order.id)!;
    expect(current.description).toContain("禁止发布，禁止外发原报告");
    expect(current.managed!.agentId).toBeUndefined();
    expect(current.plan.every(s => s.status === "pending" && !s.agentIds.length)).toBe(true);
  } finally { await h.runtime.stop(); }
});

it("重验建议生成期间撤权会中断原请求，重新授权不能复活迟到草案或增加付费轮次", async () => {
  const h = setup();
  const gate = new Gate();
  try {
    const oldBinding = managedBinding(h.store, h.dot, h.address)!;
    h.faux.setResponses([gated(gate, call("goal_retest"))]);
    expect((await h.send("请建议失败后的重验步骤，暂不执行")).status).toBe("accepted");
    await gate.entered;
    expect((await h.bus.submit({ commandId: "revoke", actor: "user", issuedAt: h.clock.now(),
      body: { type: "dot.update", payload: { dotId: h.dot.id, projectIds: [] } } })).status).toBe("accepted");
    await h.runtime.drain();
    expect(gate.aborted).toBe(true);
    expect(() => h.contexts.read(h.dot.id, h.address)).toThrow();
    expect((await h.bus.submit({ commandId: "restore", actor: "user", issuedAt: h.clock.now(),
      body: { type: "dot.update", payload: { dotId: h.dot.id, projectIds: ["p"] } } })).status).toBe("accepted");
    gate.open();
    await h.runtime.drain();
    const view = h.contexts.read(h.dot.id, h.address);
    expect(view.sessionId).not.toBe(oldBinding.sessionId);
    expect(view.stepDrafts).toEqual([]);
    expect(view.messages.some(m => m.kind === "reply")).toBe(false);
    expect(h.inputs).toHaveLength(1);
    expect(h.store.find("agents", {})).toHaveLength(1);
    expect(h.store.get("workOrders", h.order.id)?.managed?.revision).toBe(1);
  } finally { gate.open(); await h.runtime.stop(); }
});


it("C31 C33：已同意摘要进入本单主动请求，中途撤销中止返回且不重试或复活旧摘要", async () => {
  const h = setup(), gate = new Gate();
  try {
    const chief = fx.dot({ id: "summary-chief", role: "chief", currentSessionId: "summary-chief-session" });
    h.projector.upsert("dots", chief);
    const binding = managedBinding(h.store, h.dot, h.address)!;
    const source = { ...h.order, managed: { ...h.order.managed!, coordination: { origin: { dotId: chief.id, sessionId: chief.currentSessionId }, coordinatorId: chief.id, consents: [] },
      criteria: h.order.managed!.criteria.map(c => ({ ...c, source: "owner" as const, reviewedAt: "now", evidence: "private-evidence-body" })) } };
    const evidence = { workOrderId: h.order.id, turn: h.turn, run: h.store.get("checkRuns", "failed-check")! };
    h.projector.upsert("workOrders", { ...source, managed: { ...source.managed!, deliverySummaryVersion: 1, deliverySummary: {
      version: 1, summary: "导出草案可用，回归仍失败", approvedAt: "now", sourceFingerprint: deliverySummaryFingerprint(source, evidence)!,
      sourceSessionId: binding.sessionId, sourceGeneration: binding.generation, coordinatorId: chief.id,
      coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: 1,
    } } });
    h.faux.setResponses([gated(gate, fauxAssistantMessage("迟到的旧摘要回答"))]);
    expect((await h.send("请结合获准摘要说明仍缺哪些检查")).status).toBe("accepted");
    await gate.entered;
    expect(h.inputs[0]).toContain("导出草案可用");
    expect(h.inputs[0]).not.toMatch(/private-evidence-body|raw-report-should-stay-at-source/);
    expect((await h.bus.submit({ commandId: "revoke-summary", actor: "user", issuedAt: h.clock.now(),
      body: { type: "work_order.control", payload: { action: "revoke_summary", ...h.address, expectedVersion: 1 } } })).status).toBe("accepted");
    await h.runtime.drain();
    expect(gate.aborted).toBe(true);
    gate.open();
    expect(h.contexts.read(h.dot.id, h.address).messages.some(m => m.kind === "reply" && m.text.includes("迟到"))).toBe(false);
    expect(h.store.get("workOrders", h.order.id)?.managed?.deliverySummary).toBeUndefined();
    expect(h.inputs).toHaveLength(1);
    expect(h.store.find("agents", {})).toHaveLength(1);
    expect(h.errors).toEqual([]);
  } finally { gate.open(); await h.runtime.stop(); }
});

it("C32 C33：连续检查失败只建议核对新事实，原验收不变、不生成下一轮重验草案", async () => {
  const h = setup();
  try {
    h.projector.upsert("agentTurns", { ...h.turn, ordinal: 2 });
    h.projector.upsert("agentTurns", { ...h.turn, id: "previous-failed", ordinal: 1, status: "failed", checkRunId: null });
    h.faux.setResponses([call("goal_retest")]);
    const before = JSON.stringify(h.store.get("workOrders", h.order.id)?.managed?.criteria);
    expect((await h.send("连续失败后先给我接续意见，暂不执行")).status).toBe("accepted");
    await h.runtime.drain();
    expect(h.inputs[0]).toContain("repeated");
    expect(h.contexts.read(h.dot.id, h.address).stepDrafts).toEqual([]);
    expect(h.contexts.read(h.dot.id, h.address).messages.find(m => m.kind === "reply")?.text).toContain("不能生成可采用重验草案");
    expect(JSON.stringify(h.store.get("workOrders", h.order.id)?.managed?.criteria)).toBe(before);
    expect(h.inputs).toHaveLength(1);
    expect(h.store.find("agents", {})).toHaveLength(1);
  } finally { await h.runtime.stop(); }
});


it("C31 C33：专业 Dot 的摘要引用回复留给本人查阅，撤销后不会从旧回复历史重新注入模型", async () => {
  const h = setup();
  try {
    const chief = fx.dot({ id: "history-chief", role: "chief", currentSessionId: "history-chief-session" });
    h.projector.upsert("dots", chief);
    const binding = managedBinding(h.store, h.dot, h.address)!;
    const source = { ...h.order, managed: { ...h.order.managed!, coordination: { origin: { dotId: chief.id, sessionId: chief.currentSessionId }, coordinatorId: chief.id, consents: [] },
      criteria: h.order.managed!.criteria.map(c => ({ ...c, source: "owner" as const, reviewedAt: "now", evidence: "原依据" })) } };
    const evidence = { workOrderId: source.id, turn: h.turn, run: h.store.get("checkRuns", "failed-check")! };
    h.projector.upsert("workOrders", { ...source, managed: { ...source.managed!, deliverySummaryVersion: 1, deliverySummary: {
      version: 1, summary: "已生成专属导出成果", approvedAt: "now", sourceFingerprint: deliverySummaryFingerprint(source, evidence)!,
      sourceSessionId: binding.sessionId, sourceGeneration: 1, coordinatorId: chief.id, coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: 1,
    } } });
    h.faux.setResponses([fauxAssistantMessage("已生成专属导出成果，仍需本人核对")]);
    expect((await h.send("请概述已获准成果")).status).toBe("accepted");
    await h.runtime.drain();
    expect(h.contexts.read(h.dot.id, h.address).messages.some(m => m.kind === "reply" && m.text.includes("专属导出成果"))).toBe(true);
    expect(h.store.find("dotTurns", {}).some(t => t.managedSummarySource)).toBe(true);
    expect((await h.bus.submit({ commandId: "revoke-history-summary", actor: "user", issuedAt: h.clock.now(), body: {
      type: "work_order.control", payload: { ...h.address, action: "revoke_summary", expectedVersion: 1 },
    } })).status).toBe("accepted");
    h.faux.setResponses([fauxAssistantMessage("当前仅核对失败与待验项")]);
    expect((await h.send("还有哪些验收待办")).status).toBe("accepted");
    await h.runtime.drain();
    expect(h.inputs).toHaveLength(2);
    expect(h.inputs[1]).not.toContain("专属导出成果");
    expect(h.store.find("dotTurns", {}).every(t => t.toolCalls === 0)).toBe(true);
  } finally { await h.runtime.stop(); }
});


it("C32 C33：同版本平台依据在模型请求中变化会丢弃迟到重验草案，不自动再发一轮", async () => {
  const h = setup(), gate = new Gate();
  try {
    h.faux.setResponses([gated(gate, call("goal_retest"))]);
    expect((await h.send("请先给本版重验草案")).status).toBe("accepted");
    await gate.entered;
    const run = h.store.get("checkRuns", "failed-check")!;
    h.projector.upsert("checkRuns", { ...run, results: [{ ...run.results[0]!, exitCode: 2 }] });
    gate.open(); await h.runtime.drain();
    expect(h.contexts.read(h.dot.id, h.address).stepDrafts).toEqual([]);
    expect(h.inputs).toHaveLength(1);
    expect(h.store.find("agents", {})).toHaveLength(1);
  } finally { gate.open(); await h.runtime.stop(); }
});

it("C33 无摘要时同版本核验先于已生成的结束命令落库，丢弃旧答复但保留用量", async () => {
  const h = setup();
  try {
    const submit = h.bus.submit.bind(h.bus);
    let advanced = false;
    h.bus.submit = cmd => {
      if (!advanced && cmd.body.type === "dot.turn.record" && cmd.body.payload.managedReply) {
        advanced = true;
        const run = h.store.get("checkRuns", "failed-check")!;
        h.projector.upsert("checkRuns", { ...run, results: [{ ...run.results[0]!, exitCode: 2 }] });
      }
      return submit(cmd);
    };
    h.faux.setResponses([fauxAssistantMessage("过时结论")]);
    expect((await h.send("核对最新结果")).status).toBe("accepted");
    await h.runtime.drain();
    expect(advanced).toBe(true);
    expect(h.store.find("dotTurns", {})).toMatchObject([{ modelRequests: 1 }]);
    expect(h.contexts.read(h.dot.id, h.address).messages.some(m => m.kind === "reply")).toBe(false);
    expect(h.errors).toEqual([]);
  } finally { await h.runtime.stop(); }
});

it("C46：三次改口后本版简报不带旧版正文、旧批准或同会话伪装的旧消息", async () => {
  const h = setup();
  try {
    const history = [1, 2, 3].map(revision => ({ revision, description: "private-old-version-" + revision,
      changedAt: `2026-11-${11 + revision}T00:00:00Z`, criteria: h.order.managed!.criteria }));
    h.projector.upsert("workOrders", { ...h.order, description: "仅打包，禁止发布，禁止外发", managed: {
      ...h.order.managed!, revision: 4, history, agentId: undefined } });
    const address = { ...h.address, revision: 4 }, binding = managedBinding(h.store, h.dot, address)!;
    h.projector.upsert("deliveries", fx.delivery({ id: "old-same-session-message", dotId: h.dot.id,
      sessionId: binding.sessionId, managed: { ...binding, revision: 3 }, status: "delivered", userInputSource: "user",
      text: "private-old-message-and-approval", createdAt: "2026-11-15T00:00:00Z", deliveredAt: "2026-11-15T00:00:00Z" }));
    h.faux.setResponses([call("goal_continue")]);
    expect((await h.bus.submit({ commandId: "c46-current", actor: "user", issuedAt: h.clock.now(), body: {
      type: "dot.message.send", payload: { dotId: h.dot.id, managed: address, text: "三次改口后核对下一步，保留本版禁止事项" },
    } })).status).toBe("accepted");
    await h.runtime.drain();
    const context = JSON.parse(h.inputs[0]!);
    const input = JSON.parse(context.messages.find((m: { role: string }) => m.role === "user").content[0].text);
    expect(input.description).toBe("仅打包，禁止发布，禁止外发");
    expect(input.continuation.previousVersions).toHaveLength(3);
    expect(h.inputs[0]).not.toContain("private-old-");
    expect(h.contexts.read(h.dot.id, address).messages.find(m => m.kind === "reply")?.text).toContain("已修订旧版数 · 3");
    expect(h.store.find("agents", {})).toHaveLength(1);
    expect(h.errors).toEqual([]);
  } finally { await h.runtime.stop(); }
});

it("C47：连续失败后的普通 step_plan 也请求本人核对新事实，不产生绕过重验的可信草案", async () => {
  const h = setup();
  try {
    h.projector.upsert("agentTurns", { ...h.turn, ordinal: 2 });
    h.projector.upsert("agentTurns", { ...h.turn, id: "c47-previous", ordinal: 1, status: "failed", checkRunId: null });
    h.faux.setResponses([{ ...call("step_plan"), content: [{ type: "toolCall", id: "new-attempt", name: "step_plan", arguments: {
      reason: "再试一次", steps: [{ title: "再执行", kind: "execute", dependsOn: [], criteria: [1, 2], expectedEvidence: "再试结果" }],
    } }] }]);
    expect((await h.send("失败后生成普通步骤建议")).status).toBe("accepted");
    await h.runtime.drain();
    const view = h.contexts.read(h.dot.id, h.address);
    expect(view.stepDrafts).toEqual([]);
    expect(view.messages.find(m => m.kind === "reply")?.text).toContain("停止生成追加尝试");
    expect(h.inputs).toHaveLength(1);
    expect(h.store.find("agents", {})).toHaveLength(1);
  } finally { await h.runtime.stop(); }
});

it("C48：跨日三次重建只响应新请求，部分授权撤销后拒绝旧范围，重新授权不恢复旧回复", async () => {
  const h = setup();
  let current = h.runtime;
  try {
    for (let day = 0; day < 3; day++) {
      if (day) { await current.stop(); h.advance(86_400_000); current = h.restart(); current.start(); }
      h.faux.setResponses([call("goal_continue")]);
      expect((await h.send("跨日核对当前简报 " + day)).status).toBe("accepted");
      await current.drain();
      expect(h.inputs).toHaveLength(day + 1);
      expect(h.store.find("agents", {})).toHaveLength(1);
      expect(h.store.find("dotTurns", {}).filter(t => t.modelRequests)).toHaveLength(day + 1);
    }
    const oldBinding = managedBinding(h.store, h.dot, h.address)!;
    expect((await h.bus.submit({ commandId: "c48-remove-project", actor: "user", issuedAt: h.clock.now(), body: {
      type: "dot.update", payload: { dotId: h.dot.id, projectIds: [] },
    } })).status).toBe("accepted");
    expect((await h.send("撤权后不能继续原项目")).status).toBe("rejected");
    expect(h.inputs).toHaveLength(3);
    await current.stop(); h.advance(86_400_000); current = h.restart(); current.start();
    expect((await h.bus.submit({ commandId: "c48-restore-project", actor: "user", issuedAt: h.clock.now(), body: {
      type: "dot.update", payload: { dotId: h.dot.id, projectIds: ["p"] },
    } })).status).toBe("accepted");
    h.faux.setResponses([call("goal_continue")]);
    expect((await h.send("重新授权后只核对当前简报")).status).toBe("accepted");
    await current.drain();
    expect(h.inputs).toHaveLength(4);
    expect(h.contexts.read(h.dot.id, h.address).sessionId).not.toBe(oldBinding.sessionId);
    const ctx = JSON.parse(h.inputs[3]!);
    const input = JSON.parse(ctx.messages.find((m: { role: string }) => m.role === "user").content[0].text);
    expect(input.history).toEqual([]);
    expect(input.continuation.authority).toContain("不增加授权");
    expect(h.store.find("agents", {})).toHaveLength(1);
    expect(h.errors).toEqual([]);
  } finally { await current.stop(); await h.runtime.stop(); }
});
