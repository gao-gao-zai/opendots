// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentTurn, Delivery, Dot } from "@opendots/contracts";
import { decide, Draft } from "@opendots/core";
import { runModelPatrol } from "../../../core/src/patrol.ts";
import { CommandBus } from "../bus/command-bus.ts";
import { silentLogger } from "../executor/logger.ts";
import { fx } from "./fixtures.ts";
import { listFixture } from "./list-testing.ts";

const fixtures: ReturnType<typeof listFixture>[] = [], directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach(f => f.close());
  directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
});
const now = "2026-11-15T00:00:00.000Z", old = "2026-11-14T00:00:00.000Z";
const clock = { now: () => now, nowMs: () => Date.parse(now) };
const key = (i: number) => String(i).padStart(5, "0");
function setup(file = ":memory:") {
  const f = listFixture({ orders: 0, file }); fixtures.push(f); return f;
}
function draft(f: ReturnType<typeof setup>) {
  let serial = 0;
  return new Draft(f.store, { now, newId: kind => kind + "_" + ++serial });
}

/** Independent reference for this fixture: the original full -> compact ->
 * clip algorithm, retaining the entire strings so all three branches can be
 * compared byte for byte, including clip's original-length suffix. */
function summaryReference(dot: Dot, agents: readonly Agent[], turns: ReadonlyMap<string, AgentTurn>, held: readonly Delivery[]) {
  const short = (text: string, max: number) => {
    const clean = text.replace(/\s+/g, " ").trim();
    return clean.length <= max ? clean : clean.slice(0, max) + "…";
  };
  const lines = agents.map(a => {
    const turn = a.currentTurnId ? turns.get(a.currentTurnId) : undefined;
    const total = turn?.toolCalls ?? 0;
    const since = Math.max(0, a.patrolMark && turn && a.patrolMark.turnId === turn.id ? total - a.patrolMark.toolCalls : total);
    const messages = held.filter(item => item.agentId === a.id);
    const folded = messages.reduce((sum, item) => sum + Number(item.attrs.folded_before ?? 0), 0);
    const parts = ["这次连续运行 24 小时（不含等审批的时间）", `自上次巡检调用工具 ${since} 次（这一轮共 ${total} 次）`];
    if (messages.length) parts.push(`新的中间消息 ${messages.length} 条，随本批送达（更早的 ${folded} 条已折叠）`);
    if (Number(a.id.slice(-5)) % 3 === 0) parts.push("最后一次动静在 1 分钟前");
    return {
      full: `- ${a.id}「${short(a.title, 60)}」[running] 没有任务单：${parts.join("；")}。`,
      compact: `- ${a.id}「${short(a.title, 30)}」[running]：运行 24 小时，工具 ${since} 次，中间消息 ${messages.length} 条`,
    };
  });
  const header = `模型巡检（第 ${(dot.patrol?.seq ?? 0) + 1} 次，距上次 24 小时）。手下运行中的 Agent：`;
  const tail = [
    "在等你的（不算运行中）：wait「等回答」等审批 10 分钟。",
    "没有问题就直接结束这一轮。发现有 Agent 在兜圈子，可以用 agent_send 纠正、agent_stop 停掉，或者用 plan_update 改计划。",
  ];
  let text = [header, ...lines.map(line => line.full), ...tail].join("\n");
  if (text.length > 4000) {
    text = [header, ...lines.map(line => line.compact), ...tail].join("\n");
    if (text.length > 4000) text = `${text.slice(0, 4000)}\n…（已截断，共 ${text.length} 字）`;
  }
  return text;
}

describe("S16 model patrol bounded summary and evidence reads", () => {
  it.each([1, 30, 160])("%i Agents retain the original full/compact/clipped text and complete marker events", count => {
    const f = setup(), agents: Agent[] = [], turns = new Map<string, AgentTurn>(), held: Delivery[] = [];
    const dot = fx.dot({ id: "dot_1", patrol: { seq: 4, lastAt: old } });
    f.db.tx(() => {
      f.projector.upsert("dots", dot);
      for (let i = 0; i < count; i++) {
        const id = "a_" + key(i), turnId = "t_" + key(i);
        const agent = fx.agent({ id, dotId: dot.id, status: "running", currentTurnId: turnId, updatedAt: old,
          runningSince: i % 2 ? old : null, title: "  很长的标题\n" + "文本".repeat(45),
          patrolMark: i % 3 === 0 ? { turnId, toolCalls: 2 } : i % 3 === 1 ? { turnId: "previous", toolCalls: 7 } : null });
        agents.push(agent); f.projector.upsert("agents", agent);
        if (i % 7 !== 6) {
          const turn = fx.agentTurn({ id: turnId, agentId: id, startedAt: old, toolCalls: 2 });
          turns.set(turn.id, turn); f.projector.upsert("agentTurns", turn);
        }
        if (i % 4 === 0) for (let n = 0; n < 2; n++) {
          const message = fx.delivery({ id: "held_" + key(i) + "_" + n, dotId: dot.id, kind: "interim",
            source: "agent", status: "held", agentId: id, attrs: { folded_before: String(n + 1) } });
          held.push(message); f.projector.upsert("deliveries", message);
        }
      }
      f.projector.upsert("agents", fx.agent({ id: "wait", dotId: dot.id, status: "waiting", title: "等回答", updatedAt: old }));
      f.projector.upsert("requests", fx.request({ id: "nonblocking", agentId: "wait", kind: "agent_question", isBlocking: false, createdAt: old }));
      f.projector.upsert("requests", fx.request({ id: "blocking", agentId: "wait", kind: "agent_approval", isBlocking: true,
        createdAt: "2026-11-14T23:50:00.000Z" }));
    });
    const expected = summaryReference(dot, agents, turns, held);
    if (count === 1) expect(expected).toContain("这次连续运行");
    if (count === 30) {
      expect(expected).toContain("：运行 24 小时，工具");
      expect(expected).not.toContain("已截断");
    }
    if (count === 160) expect(expected).toMatch(/\n…（已截断，共 \d+ 字）$/u);
    const get = vi.spyOn(f.store, "get"), find = vi.spyOn(f.store, "find");
    const d = draft(f);
    runModelPatrol(d, dot, agents, Object.fromEntries(agents.map((a, i) => [a.id, i % 3 === 0 ? "2026-11-14T23:59:00.000Z" : "invalid"])));
    const out = d.output();
    expect(out.events.find(event => event.type === "delivery.updated")).toMatchObject({ payload: { text: expected, attrs: { patrol: "4" } } });
    expect(get.mock.calls.filter(([collection]) => collection === "agentTurns")).toEqual([]);
    const turnReads = find.mock.calls.filter(([collection]) => collection === "agentTurns");
    expect(turnReads).toHaveLength(Math.ceil(count / 128));
    expect(turnReads.every(([, where]) => "id" in where && Array.isArray(where.id) && where.id.length <= 128)).toBe(true);
    const markerEvents = out.events.filter(event => event.type === "agent.updated");
    const changed = agents.filter(a => {
      const turn = a.currentTurnId ? turns.get(a.currentTurnId) : undefined;
      return turn ? a.patrolMark?.turnId !== turn.id || a.patrolMark.toolCalls !== turn.toolCalls : !!a.patrolMark;
    });
    expect(markerEvents).toEqual(changed.map(a => ({ type: "agent.updated", payload: { ...a,
      patrolMark: turns.has(a.currentTurnId!) ? { turnId: a.currentTurnId, toolCalls: 2 } : null } })));
    expect(out.events.map(event => event.type)).toEqual(["dot.updated", ...changed.map(() => "agent.updated"), "delivery.updated"]);
  });

  it("batch merges retain cross-Dot assignment, strict per-order dates and event order; frozen/inactive orders are excluded", () => {
    const f = setup();
    f.db.tx(() => {
      for (let i = 259; i >= 0; i--) {
        const id = "order_" + key(i), agentId = "agent_" + key(i);
        f.projector.upsert("workOrders", fx.workOrder({ id, dotId: "dot_1", status: "working", createdAt: old,
          stall: { count: 0, level: 0, lastCheckedAt: i === 129 ? now : null, lastErrorSignature: null } }));
        f.projector.upsert("agents", fx.agent({ id: agentId, dotId: i % 2 ? "dot_2" : "dot_1", workOrderId: id,
          status: "running", runningSince: old, updatedAt: old }));
        f.projector.upsert("merges", fx.merge({ id: "merge_" + key(i), workOrderId: id, status: "merged", updatedAt: i % 2 ? now : old }));
        // Another order's merge must not count toward this one. Older and
        // unmerged records remain outside the original progress condition.
        f.projector.upsert("merges", fx.merge({ id: "unmerged_" + key(i), workOrderId: id, status: "failed", updatedAt: now }));
      }
      f.projector.upsert("workOrders", fx.workOrder({ id: "inactive", dotId: "dot_1", status: "working", createdAt: old }));
      f.projector.upsert("workOrders", fx.workOrder({ id: "frozen", dotId: "dot_1", status: "working", createdAt: old }));
      f.projector.upsert("agents", fx.agent({ id: "frozen_agent", dotId: "dot_1", workOrderId: "frozen", status: "waiting" }));
      f.projector.upsert("agentTurns", fx.agentTurn({ id: "frozen_turn", agentId: "frozen_agent", status: "completed", startedAt: old, completedAt: now }));
      for (const id of ["inactive", "frozen"]) f.projector.upsert("merges", fx.merge({ id: id + "_merge", workOrderId: id, status: "merged", updatedAt: now }));
    });
    const agents = f.store.find("agents", { dotId: "dot_1", status: "running" }, { orderBy: "createdAt" });
    const find = vi.spyOn(f.store, "find"), d = draft(f);
    runModelPatrol(d, f.store.get("dots", "dot_1")!, agents, {});
    const mergeReads = find.mock.calls.filter(([collection]) => collection === "merges");
    expect(mergeReads).toHaveLength(3);
    expect(mergeReads.every(([, where]) => "workOrderId" in where && Array.isArray(where.workOrderId) &&
      where.workOrderId.length <= 128 && !where.workOrderId.includes("inactive") && !where.workOrderId.includes("frozen"))).toBe(true);
    const orders = d.output().events.filter(event => event.type === "work_order.updated");
    expect(orders.map(event => event.payload.id)).toEqual(Array.from({ length: 260 }, (_, i) => "order_" + key(i)));
    for (const [i, event] of orders.entries()) expect(event.payload.stall).toEqual({
      count: i % 2 && i !== 129 ? 0 : 1, level: 0, lastCheckedAt: now, lastErrorSignature: null,
    });
    expect(d.get("workOrders", "inactive")!.stall.lastCheckedAt).toBeNull();
    expect(d.get("workOrders", "frozen")!.stall.lastCheckedAt).toBeNull();
  });

  it("managed orders and workflows remain filtered at both the running and waiting summary boundaries", () => {
    const f = setup(), managed = { goalId: "goal", goalTitle: "private", revision: 1,
      scope: { kind: "materials" as const }, criteria: [], dependsOn: [], paused: false, history: [] };
    f.projector.upsert("workOrders", fx.workOrder({ id: "managed_order", dotId: "dot_1", status: "working", managed }));
    f.projector.upsert("workflows", fx.workflow({ id: "managed_workflow", managedRevision: 1 }));
    const rows = [
      fx.agent({ id: "visible", dotId: "dot_1", status: "running", runningSince: old }),
      fx.agent({ id: "hidden_running", dotId: "dot_1", status: "running", workOrderId: "managed_order" }),
      fx.agent({ id: "hidden_workflow", dotId: "dot_1", status: "running", workflowId: "managed_workflow" }),
      fx.agent({ id: "hidden_waiting", dotId: "dot_1", status: "waiting", workOrderId: "managed_order" }),
    ];
    for (const row of rows) f.projector.upsert("agents", row);
    const d = draft(f);
    runModelPatrol(d, f.store.get("dots", "dot_1")!, rows.filter(row => row.status === "running"), {});
    const output = d.output();
    const delivery = output.events.find(event => event.type === "delivery.updated");
    expect(delivery).toMatchObject({ payload: { text: expect.stringContaining("visible") } });
    expect(JSON.stringify(output)).not.toContain("hidden_");
    expect(output.events.some(event => event.type === "work_order.updated")).toBe(false);
  });

  it("a later batch failure rolls back all earlier marks and stall updates; the same command can retry under WAL FULL", async () => {
    const directory = mkdtempSync(join(tmpdir(), "opendots-s16-patrol-")); directories.push(directory);
    const f = setup(join(directory, "patrol.sqlite"));
    f.db.tx(() => {
      for (let i = 0; i < 130; i++) {
        const id = "order_" + key(i), agentId = "agent_" + key(i), turnId = "turn_" + key(i);
        f.projector.upsert("workOrders", fx.workOrder({ id, dotId: "dot_1", status: "working", createdAt: old }));
        f.projector.upsert("agents", fx.agent({ id: agentId, dotId: "dot_1", workOrderId: id, status: "running",
          runningSince: old, currentTurnId: turnId, updatedAt: old }));
        f.projector.upsert("agentTurns", fx.agentTurn({ id: turnId, agentId, startedAt: old, toolCalls: 3 }));
      }
    });
    expect(f.db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    expect(f.db.get<{ synchronous: number }>("PRAGMA synchronous")?.synchronous).toBe(2);
    let serial = 0, reads = 0;
    const bus = new CommandBus({ db: f.db, store: f.store, decide, clock,
      ids: { newId: kind => kind + "_" + ++serial }, logger: silentLogger });
    const find = f.store.find.bind(f.store);
    const failing = vi.spyOn(f.store, "find").mockImplementation((collection, where, options) => {
      if (collection === "merges" && ++reads === 2) throw new Error("synthetic second-page read failure");
      return find(collection, where, options);
    });
    const command = { commandId: "patrol_retry", actor: "watchdog" as const, issuedAt: now,
      body: { type: "watchdog.fire" as const, payload: { rule: "model_patrol" as const, objectId: "dot_1", version: 0, repeat: null } } };
    expect(await bus.submit(command)).toMatchObject({ status: "rejected", code: "internal" });
    expect(f.store.receipt(command.commandId)).toBeNull();
    expect(f.store.get("dots", "dot_1")!.patrol.seq).toBe(0);
    expect(f.store.find("workOrders", {}).every(order => order.stall.lastCheckedAt === null)).toBe(true);
    expect(f.store.find("agents", {}).every(agent => agent.patrolMark === null)).toBe(true);
    failing.mockRestore();
    expect(await bus.submit(command)).toMatchObject({ status: "accepted", duplicate: false });
    expect(await bus.submit(command)).toMatchObject({ status: "accepted", duplicate: true });
    expect(f.store.get("dots", "dot_1")!.patrol.seq).toBe(1);
    expect(f.store.find("workOrders", {}).every(order => order.stall.count === 1)).toBe(true);
    expect(f.store.find("agents", {}).every(agent => agent.patrolMark?.toolCalls === 3 && agent.updatedAt === old)).toBe(true);
    await bus.idle();
  });
});
