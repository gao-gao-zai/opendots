// SPDX-License-Identifier: GPL-3.0-or-later
import { workOrderCost } from "@opendots/core";
import type { AgentSpend, WorkOrder } from "@opendots/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { fx } from "../store/fixtures.ts";
import { listFixture } from "../store/list-testing.ts";
import { executionState, orderSource } from "./order-summary.ts";
import { listSummary } from "./list-summary.ts";

const fixtures: ReturnType<typeof listFixture>[] = [];
afterEach(() => { vi.restoreAllMocks(); fixtures.splice(0).forEach(f => f.close()); });
function setup(orders = 96) { const f = listFixture({ orders, bodyBytes: 64 }); fixtures.push(f); return f; }
type Snapshot = { orders: ({ id: string; spent: number; source: string } & ReturnType<typeof executionState>)[] };
const spend = (costUsd: number | null): AgentSpend => ({ seq: 1, requests: 1, inputTokens: 1, outputTokens: 1,
  cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, model: "faux", costUsd,
  source: "token_estimate", priceRef: "offline", complete: true });

it("chunks authorized empty histories without per-order sums or turn reads", async () => {
  const f = setup(900);
  const device = f.pair(["dot_1", "dot_2", "dot_4", "dot_5", "dot_7"]);
  const sum = vi.spyOn(f.store, "sum");
  const find = vi.spyOn(f.store, "find");
  const all = vi.spyOn(f.db, "all");
  const snapshot = await (await device.snapshot()).json() as Snapshot;
  expect(snapshot.orders.length).toBeGreaterThan(256);
  expect(snapshot.orders.every(w => w.spent === 0 && w.costPending === false && w.reviewPending === false)).toBe(true);
  expect(sum).not.toHaveBeenCalled();
  expect(find.mock.calls.filter(([collection]) => collection === "agentTurns")).toEqual([]);
  const probes = all.mock.calls.filter(([sql]) => sql.includes("FROM json_each(?) ids") ||
    sql.includes("remote_order_sources WHERE work_order_id IN"));
  expect(probes).toHaveLength(Math.ceil(snapshot.orders.length / 256) * 5);
  const visible = new Set(snapshot.orders.map(w => w.id));
  for (const [, ids] of probes) {
    const chunk = JSON.parse(String(ids)) as string[];
    expect(chunk.length).toBeLessThanOrEqual(256);
    expect(chunk.every(id => visible.has(id))).toBe(true);
  }
});

it("retains original mixed costs, orphan turns, current agents and process recovery flags", async () => {
  const f = setup();
  const device = f.pair(["dot_1", "dot_2", "dot_4", "dot_5"]);
  const mixed = f.store.get("workOrders", "wo_000001")!;
  const orphan = f.store.get("workOrders", "wo_000002")!;
  const missing = f.store.get("workOrders", "wo_000004")!;
  const process = f.store.get("workOrders", "wo_000005")!;
  f.projector.upsert("workOrders", { ...mixed, managed: { ...mixed.managed!, agentId: "ag_mixed" } });
  f.projector.upsert("agents", fx.agent({ id: "ag_mixed", dotId: mixed.dotId, workOrderId: mixed.id, status: "running" }));
  f.projector.upsert("agentTurns", fx.agentTurn({ id: "turn_mixed", agentId: "ag_mixed", dotId: mixed.dotId,
    workOrderId: mixed.id, spend: spend(0.2), finishLost: true }));
  f.projector.upsert("infoTasks", fx.infoTask({ id: "info_mixed", dotId: mixed.dotId, workOrderId: mixed.id,
    usage: { ...fx.infoTask().usage, costUsd: 0.3 } }));
  f.projector.upsert("requests", fx.request({ id: "review_mixed", dotId: mixed.dotId, autoReview: {
    status: "manual", model: fx.dot().model!, policyHash: "policy", requestHash: "request",
    requestedAt: mixed.createdAt, startedAt: mixed.createdAt, completedAt: mixed.createdAt,
    workOrderId: mixed.id, reason: "offline",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.4 },
  } }));
  // No current agent, but an older turn still contributes cost and pending accounting.
  f.projector.upsert("agentTurns", fx.agentTurn({ id: "turn_orphan", agentId: "ag_removed", dotId: orphan.dotId,
    workOrderId: orphan.id, status: "completed", completedAt: orphan.updatedAt, spend: spend(null) }));
  f.projector.upsert("workOrders", { ...missing, managed: { ...missing.managed!, agentId: "ag_missing" } });
  f.projector.upsert("workOrders", { ...process, managed: { ...process.managed!, agentId: "ag_process" } });
  f.projector.upsert("agents", fx.agent({ id: "ag_process", dotId: process.dotId, workOrderId: process.id, status: "idle" }));
  f.projector.upsert("processes", fx.process({ id: "process_abandoned", ownerId: "ag_process", agentId: "ag_process", abandoned: true }));
  const snapshot = await (await device.snapshot()).json() as Snapshot;
  for (const base of [mixed, orphan, missing, process]) {
    const w = f.store.get("workOrders", base.id)!;
    expect(snapshot.orders.find(row => row.id === w.id)).toMatchObject({
      spent: workOrderCost(f.store, w.id), ...executionState(f.store, w, "local"),
    });
  }
  expect(snapshot.orders.find(w => w.id === mixed.id)?.spent).toBeCloseTo(0.9);
  expect(snapshot.orders.find(w => w.id === orphan.id)).toMatchObject({ agent: null, costPending: true });
  expect(snapshot.orders.find(w => w.id === missing.id)).toMatchObject({ needsCheck: true });
  expect(snapshot.orders.find(w => w.id === process.id)).toMatchObject({ needsCheck: true });
});

it("refreshes fee presence and sources on every snapshot and rejects revoked targets", async () => {
  const f = setup();
  const device = f.pair(["dot_1", "dot_2"]);
  const first = await (await device.snapshot()).json() as Snapshot;
  const id = "wo_000001";
  expect(first.orders.find(w => w.id === id)?.spent).toBe(0);
  f.projector.upsert("infoTasks", fx.infoTask({ id: "later_info", dotId: "dot_1", workOrderId: id,
    usage: { ...fx.infoTask().usage, costUsd: 0.6 } }));
  f.db.run("INSERT INTO remote_order_sources VALUES(?,?)", id, "unrecognized");
  for (const [label, operation, outcome] of [["旧", "create", "accepted"], ["新", "create", "accepted"],
    ["失败", "create", "rejected"], ["无关", "ask", "accepted"]] as const)
    f.db.run("INSERT INTO console_audit(instance,device,label,operation,at,target,outcome,command,machine) VALUES('i','device12345',?,?,1,?,?,'','')",
      label, operation, id, outcome);
  const second = await (await device.snapshot()).json() as Snapshot;
  expect(second.orders.find(w => w.id === id)).toMatchObject({ spent: 0.6, source: "新 · device12" });
  f.db.run("DELETE FROM console_audit WHERE target=?", id);
  const third = await (await device.snapshot()).json() as Snapshot;
  expect(third.orders.find(w => w.id === id)?.source).toBe(orderSource(f.db, id));
  expect(third.orders.find(w => w.id === id)?.source).toBe("主控或未记录的入口");
  const dot = f.store.get("dots", "dot_1")!;
  f.projector.upsert("dots", { ...dot, archivedAt: dot.createdAt });
  const revoked = await (await device.snapshot()).json() as Snapshot;
  expect(revoked.orders.some(w => w.id === id)).toBe(false);
  f.access.revoke(device.id);
  expect((await device.snapshot()).status).toBe(401);
});

it("probes fee-only rows independently and ignores reviews that never started", () => {
  const f = setup();
  const ids = ["wo_000001", "wo_000002", "wo_000004"];
  f.projector.upsert("infoTasks", fx.infoTask({ id: "only_info", workOrderId: ids[0] }));
  const review = fx.request({ id: "only_review", autoReview: {
    status: "manual", model: fx.dot().model!, policyHash: "policy", requestHash: "request",
    requestedAt: fx.dot().createdAt, startedAt: fx.dot().createdAt, completedAt: null,
    workOrderId: ids[1]!, reason: "offline", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: null },
  } });
  f.projector.upsert("requests", review);
  f.projector.upsert("requests", { ...review, id: "not_started", autoReview: { ...review.autoReview!,
    workOrderId: ids[2]!, startedAt: null, usage: { ...review.autoReview!.usage!, costUsd: 0.8 } } });
  const summary = listSummary(f.db, ids);
  expect(ids.map(id => summary.hasCost(id))).toEqual([true, true, false]);
  expect(ids.map(id => summary.hasTurns(id))).toEqual([false, false, false]);
  for (const id of ids) {
    const w = f.store.get("workOrders", id) as WorkOrder;
    expect(summary.hasCost(id) ? workOrderCost(f.store, id) : 0).toBe(workOrderCost(f.store, id));
    expect(executionState(f.store, w, "local", [])).toEqual(executionState(f.store, w, "local"));
  }
});
