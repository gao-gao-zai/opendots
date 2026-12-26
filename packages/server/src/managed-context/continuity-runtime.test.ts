// SPDX-License-Identifier: GPL-3.0-or-later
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
  const runtime = new ManagedRuntime({ contexts, clock, store, sink: bus, feed: bus,
    streamSimple: (model, context, options) => { inputs.push(JSON.stringify(context)); return streamSimple(model, context, options); },
    resolveModel: async () => ({ model: faux.getModel() }), enabled: () => true,
    onError: () => { errors.push("unexpected runtime failure"); },
  });
  const address = { workOrderId: order.id, revision: 1 };
  const send = (text: string) => bus.submit({ commandId: "ask-" + ++n, actor: "user", issuedAt: clock.now(),
    body: { type: "dot.message.send", payload: { dotId: dot.id, managed: address, text } } });
  runtime.start();
  return { store, projector, dot, order, turn, contexts, runtime, faux, inputs, errors, clock, bus, address, send };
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
