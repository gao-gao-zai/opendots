// SPDX-License-Identifier: GPL-3.0-or-later
import { evidenceControlFingerprint, deliverySummaryFingerprint, goalReport, WorkOrder, type Command } from "@opendots/contracts";
import { decide, dependenciesReady, managedBinding } from "@opendots/core";
import { afterEach, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { currentDeliverySummary } from "../managed-context/delivery-summary.ts";
import { purgeLeak } from "./purge.ts";

let db: Db;
afterEach(() => db.close());
const needle = "private-material-742b";

async function setup() {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db);
  const dot = fx.dot();
  new Projector(db).upsert("dots", dot);
  let n = 0;
  const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + ++n } });
  const run = (body: Command["body"]) => bus.submit({ commandId: "cmd-purge-" + ++n, actor: "user", issuedAt: clock.now(), body });
  const item = { dotId: dot.id, title: "资料", scope: { kind: "materials" as const }, description: "核对", criteria: ["核对来源"] };
  const created = await run({ type: "goal.create", payload: { title: "资料交付", items: [
    item, { ...item, dependsOn: [0] }, { ...item, dependsOn: [1] }, { ...item, dependsOn: [0], criteria: ["来源", "结果"] },
    { ...item, criteria: ["第一项", "第二项"] },
  ] } });
  if (created.status !== "accepted") throw new Error(JSON.stringify(created));
  const ids = (created.result as { workOrderIds: string[] }).workOrderIds;
  const address = (i: number, revision = 1) => ({ workOrderId: ids[i]!, revision });
  const order = (i: number) => WorkOrder.parse(store.get("workOrders", ids[i]!));
  const review = (i: number, evidence: string, revision = 1, criterion = 1) => run({ type: "work_order.review",
    payload: { ...address(i, revision), criterionId: "r" + revision + "-c" + criterion, status: "passed", evidence } });
  const share = (i: number, summary: string) => run({ type: "work_order.control", payload: {
    ...address(i), action: "share", source: { ...address(0), criterionId: "r1-c1" }, summary, confirmed: true,
    dotId: dot.id, generation: 1,
  } });
  const purge = () => purgeLeak(db, { values: () => [], reveal: () => null },
    { outputsDir: "", reportsDir: "" }, { secretNames: [], values: [needle] });
  return { address, order, run, review, share, purge, store, dot, item };
}

it("T28：资料依据被清除后保留原判定与清除时间，旧共享、间接引用和新验收均失效，重建后不复活", async () => {
  const { address, order, run, review, share, purge, store, dot } = await setup();
  expect((await review(0, "报告片段 " + needle)).status).toBe("accepted");
  expect((await share(1, "已获准的独立摘要")).status).toBe("accepted");
  expect((await review(1, "独立确认", 2)).status).toBe("accepted");
  expect(managedBinding(store, dot, address(1, 2))).not.toBeNull();
  expect(dependenciesReady(store, order(2).managed!)).toBe(true);
  const original = order(0);
  const report = purge();
  expect(report.rewrittenEvents).toBeGreaterThan(0);
  expect((await run({ type: "secret.purge_leak", payload: { secretNames: [], values: [], report } })).status).toBe("accepted");
  const cleared = order(0);
  expect(cleared).toMatchObject({ status: "completed", closedAt: original.closedAt, managed: { criteria: [{
    status: "passed", reviewedAt: original.managed!.criteria[0]!.reviewedAt, evidenceClearedAt: expect.any(String),
  }] } });
  expect(cleared.managed!.criteria[0]!.evidence).toBeUndefined();
  expect(cleared.result).toContain("当前无法复核");
  expect(JSON.stringify(store.eventsAfter(0, 100))).not.toMatch(/报告片段|private-material-742b/);
  expect(store.eventsAfter(0, 100).some(e => e.body.type === "leak.purged")).toBe(true);
  expect(goalReport([0, 1, 2, 3, 4].map(order))?.rows[0]?.status).toContain("已验收，证据已清除");
  expect(managedBinding(store, dot, address(0))).not.toBeNull();
  expect(managedBinding(store, dot, address(1, 2))).toBeNull();
  expect((await share(3, "不能再次授权")).status).toBe("rejected");
  expect((await review(2, "间接引用")).status).toBe("rejected");
  expect((await run({ type: "work_order.dispatch", payload: { ...address(2), runtimeId: "rt:codex", preset: "read_only" } })))
    .toMatchObject({ status: "rejected", code: "invalid_state" });
  expect(purge().rewrittenEvents).toBe(0);
  rebuildProjections(db);
  new Projector(db).upsert("dots", dot);
  expect(order(0)).toEqual(cleared);
  expect(managedBinding(store, dot, address(1, 2))).toBeNull();
  expect(dependenciesReady(store, order(2).managed!)).toBe(false);
});

it("部分验收后取消，清除依据和重放均不覆盖取消原因", async () => {
  const { address, order, run, review, purge } = await setup();
  expect((await review(4, needle)).status).toBe("accepted");
  expect((await run({ type: "work_order.cancel", payload: {
    workOrderId: address(4).workOrderId, reason: "委托已结束", by: "user", dotId: null,
  } })).status).toBe("rejected");
  expect((await run({ type: "work_order.control", payload: {
    ...address(4), action: "cancel", reason: "委托已结束", revisions: [0, 1, 2, 3, 4].map(i => address(i)),
  } })).status).toBe("accepted");
  purge();
  const canceled = order(4);
  expect(db.all("SELECT * FROM purge_follow_up")).toEqual([]);
  expect(canceled.result).toBe("已取消：委托已结束");
  expect(canceled.managed!.criteria[0]!.evidenceClearedAt).toBeTruthy();
  rebuildProjections(db);
  expect(order(4)).toEqual(canceled);
});

it("仅清除共享摘要或旧版依据不污染来源或新修订，未完单不得沿用被清除的通过项", async () => {
  const { address, order, run, review, share, purge, store, dot } = await setup();
  expect((await review(0, "可保留的依据")).status).toBe("accepted");
  expect((await share(1, "摘要 " + needle)).status).toBe("accepted");
  expect((await review(4, needle)).status).toBe("accepted");
  const revise = (i: number, description: string, revision = 1) => run({ type: "work_order.control", payload: {
    ...address(i, revision), action: "revise", description, criteria: ["修订后重验"],
  } });
  expect((await review(3, needle)).status).toBe("accepted");
  expect((await revise(3, "代替旧资料")).status).toBe("accepted");
  expect((await review(3, "只核对新材料", 2)).status).toBe("accepted");
  purge();
  expect(db.all<{ work_order_id: string }>("SELECT work_order_id FROM purge_follow_up").map(r => r.work_order_id).sort())
    .toEqual([order(1).id, order(4).id].sort());
  expect(order(0).managed!.criteria[0]!.evidence).toBe("可保留的依据");
  expect(order(3).managed!.history[0]!.criteria[0]!.evidenceClearedAt).toBeTruthy();
  expect(order(3).managed!.criteria[0]!.evidence).toBe("只核对新材料");
  expect(dependenciesReady(store, order(3).managed!)).toBe(true);
  expect(order(1).managed!.inputs![0]).toMatchObject({ summaryClearedAt: expect.any(String), summary: "共享摘要已清除" });
  expect(managedBinding(store, dot, address(1, 2))).toBeNull();
  expect((await review(4, "第二项", 1, 2)).status).toBe("rejected");
  expect((await revise(4, "重新核对")).status).toBe("accepted");
  expect(order(4).managed!.history[0]!.criteria[0]!.evidenceClearedAt).toBeTruthy();
  expect((await review(4, "新依据", 2)).status).toBe("accepted");
  expect(order(4).result).toContain("新依据");
  expect((await revise(1, "移除引用", 2)).status).toBe("accepted");
  expect((await review(1, "重新确认", 3)).status).toBe("accepted");
});

it("已交付目标清除后仅原提醒转未读，清除中断重建可接续，重复清除和伪造报告不再提醒", async () => {
  const { run, purge, store, item, dot } = await setup();
  const created = await run({ type: "goal.create", payload: { title: "独立交付", items: [item] } });
  if (created.status !== "accepted") throw new Error(JSON.stringify(created));
  const workOrderId = (created.result as { workOrderIds: string[] }).workOrderIds[0]!;
  expect((await run({ type: "work_order.review", payload: { workOrderId, revision: 1, criterionId: "r1-c1",
    status: "passed", evidence: needle } })).status).toBe("accepted");
  const notes = () => store.find("notifications", { kind: "goal_follow_up" });
  const prior = notes().find(n => n.workOrderId === workOrderId)!;
  expect(prior.status).toBe("read");
  const other = notes().find(n => n.id !== prior.id)!;
  const mark = (notificationId: string) => run({ type: "notification.read", payload: { notificationId } });
  expect((await mark(other.id)).status).toBe("accepted");
  expect(purge().rewrittenEvents).toBeGreaterThan(0);
  // A failed repository rebuild can interrupt the first audit command. Replaying
  // the already rewritten events must not lose the pending edge or repeat it.
  rebuildProjections(db);
  new Projector(db).upsert("dots", dot);
  const audit = () => run({ type: "secret.purge_leak", payload: {
    secretNames: [], values: [], report: { ...purge(), clearedEvidence: [{ workOrderId: other.workOrderId, revision: 1 }] },
  } });
  expect((await audit()).status).toBe("accepted");
  expect(db.all("SELECT * FROM purge_follow_up")).toEqual([]);
  expect(notes()).toHaveLength(2);
  expect(store.get("notifications", prior.id)).toMatchObject({ status: "unread", readAt: null });
  expect(store.get("notifications", other.id)?.status).toBe("read");
  const auditEvents = store.eventsAfter(0, 100).filter(e => e.body.type === "leak.purged");
  expect(JSON.stringify(auditEvents)).not.toContain(workOrderId);
  expect(JSON.stringify(notes())).not.toContain(needle);
  expect((await mark(prior.id)).status).toBe("accepted");
  expect((await audit()).status).toBe("accepted");
  rebuildProjections(db);
  expect(notes().map(n => n.status)).toEqual(["read", "read"]);
});


it("C31：只清除已同意的交付摘要也使摘要失效，事件重建不会恢复，原验收记录保留", async () => {
  const h = await setup(), chief = fx.dot({ id: "summary-chief", role: "chief", currentSessionId: "summary-chief-session" });
  new Projector(db).upsert("dots", chief);
  new Projector(db).upsert("dotSessions", fx.dotSession({ id: chief.currentSessionId!, dotId: chief.id }));
  const created = await h.run({ type: "goal.create", payload: { title: "摘要清除", origin: { dotId: chief.id, sessionId: chief.currentSessionId }, items: [h.item] } });
  if (created.status !== "accepted") throw new Error("fixture goal rejected");
  const id = (created.result as { workOrderIds: string[] }).workOrderIds[0]!;
  expect((await h.run({ type: "work_order.review", payload: { workOrderId: id, revision: 1, criterionId: "r1-c1", status: "passed", evidence: "独立原依据" } })).status).toBe("accepted");
  const order = h.store.get("workOrders", id)!, binding = managedBinding(h.store, h.dot, { workOrderId: id, revision: 1 })!;
  expect((await h.run({ type: "work_order.control", payload: { action: "approve_summary", workOrderId: id, revision: 1,
    expectedVersion: 0, sourceFingerprint: deliverySummaryFingerprint(order)!, summary: "可用摘要 " + needle, confirmed: true,
    sourceSessionId: binding.sessionId, sourceGeneration: binding.generation, coordinatorId: chief.id,
    coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: 1 } })).status).toBe("accepted");
  expect(currentDeliverySummary(h.store, h.store.get("workOrders", id)!)).toContain(needle);
  h.purge();
  const cleared = h.store.get("workOrders", id)!;
  expect(cleared.managed?.deliverySummary?.clearedAt).toBeTruthy();
  expect(cleared.managed?.criteria[0]?.status).toBe("passed");
  expect(currentDeliverySummary(h.store, cleared)).toBeUndefined();
  expect(JSON.stringify(h.store.eventsAfter(0, 500))).not.toContain(needle);
  rebuildProjections(db);
  new Projector(db).upsert("dots", h.dot); new Projector(db).upsert("dots", chief);
  expect(h.store.get("workOrders", id)?.managed?.deliverySummary?.clearedAt).toBeTruthy();
  expect(currentDeliverySummary(h.store, h.store.get("workOrders", id)!)).toBeUndefined();
});


it("S3：清除另一项时不把已过期证据正文重新拼入完成结果，重建也不复活", async () => {
  const { address, order, run, review, purge } = await setup();
  expect((await review(4, "private-expired-proof", 1, 1)).status).toBe("accepted");
  expect((await review(4, needle, 1, 2)).status).toBe("accepted");
  const source = order(4);
  expect((await run({ type: "work_order.control", payload: { ...address(4), action: "expire_evidence", criterionId: "r1-c1", confirmed: true,
    expectedFingerprint: evidenceControlFingerprint(source, "r1-c1")! } })).status).toBe("accepted");
  expect(order(4).result).not.toContain("private-expired-proof");
  purge();
  expect(order(4).managed!.criteria[0]!.evidenceExpiredAt).toBeTruthy();
  expect(order(4).result).not.toContain("private-expired-proof");
  expect(order(4).result).toContain("无法复核");
  rebuildProjections(db);
  expect(order(4).result).not.toContain("private-expired-proof");
});
