// SPDX-License-Identifier: GPL-3.0-or-later
// G 块：新读接口的筛选在 SQLite 读模型上也成立（null 翻成 IS NULL、数组翻成 IN、按 payload 字段排序）。
import type { DotHierarchy, DotListItem, EventBody, WorkOrderDetail } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { makeHarness, type Harness } from "./test-helpers.ts";

const T = (min: number) => new Date(Date.parse("2026-11-15T00:00:00.000Z") + min * 60_000).toISOString();
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

async function setup(): Promise<Harness> {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const projector = new Projector(db);
  let n = 0;
  const emit = (...bodies: EventBody[]) =>
    db.tx(() => {
      for (const body of bodies) projector.apply(appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T(0) }));
    });
  emit(
    { type: "dot.created", payload: fx.dot({ id: "dot_c", name: "总", role: "chief", projectIds: [], permissionCeiling: "read_only", currentSessionId: "dss_c", createdAt: T(0) }) },
    { type: "dot.created", payload: fx.dot({ id: "dot_s", name: "专", currentSessionId: "dss_s", createdAt: T(1) }) },
    { type: "dot_session.started", payload: fx.dotSession({ id: "dss_c", dotId: "dot_c", toolsetVersion: 2 }) },
    { type: "dot_session.started", payload: fx.dotSession({ id: "dss_s", dotId: "dot_s" }) },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_1", dotId: "dot_s", origin: "dot", issuerDotId: "dot_c", status: "working", createdAt: T(2) }) },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_2", dotId: "dot_s", status: "completed", createdAt: T(3) }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_1", dotId: "dot_s", workOrderId: "wo_1", status: "running", createdAt: T(4) }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_2", dotId: "dot_s", workOrderId: null, status: "idle", takenOverAt: T(5), createdAt: T(5) }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_3", dotId: null, workOrderId: null, status: "running", createdBy: "user", createdAt: T(6) }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_4", dotId: null, workOrderId: null, status: "archived", createdBy: "user", createdAt: T(7) }) },
    { type: "dot_mail.updated", payload: fx.dotMail({ id: "dml_2", fromDotId: "dot_c", toDotId: "dot_s", workOrderId: "wo_1", createdAt: T(8) }) },
    { type: "dot_mail.updated", payload: fx.dotMail({ id: "dml_1", fromDotId: "dot_s", toDotId: "dot_c", kind: "help", workOrderId: "wo_1", createdAt: T(9) }) },
    { type: "info_task.updated", payload: fx.infoTask({ id: "inf_1", dotId: "dot_s", workOrderId: "wo_1", status: "running", createdAt: T(10) }) },
    { type: "info_task.updated", payload: fx.infoTask({ id: "inf_2", dotId: "dot_c", mode: "local", status: "completed", createdAt: T(11) }) },
  );
  return makeHarness({ store: new SqliteStore(db) });
}

async function json<T = { items: { id: string }[] }>(h: Harness, path: string): Promise<T> {
  const res = await h.request("GET", path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}
const ids = (r: { items: { id: string }[] }) => r.items.map((x) => x.id);

describe("G 块：新读接口在 SQLite 读模型上", () => {
  it("Dot 列表、层级图、任务单详情", async () => {
    const h = await setup();
    const dots = await json<{ items: DotListItem[] }>(h, "/api/v1/dots?role=chief");
    expect(dots.items.map((d) => [d.id, d.toolsetVersion])).toEqual([["dot_c", 2]]);
    expect((await json<{ items: DotListItem[] }>(h, "/api/v1/dots?role=specialist")).items.map((d) => d.toolsetVersion)).toEqual([1]);
    const tree = await json<DotHierarchy>(h, "/api/v1/dots/hierarchy");
    expect(tree.chief?.workOrders.map((w) => w.id)).toEqual(["wo_1"]);
    expect(tree.specialists[0]?.agents.map((a) => [a.id, a.untracked])).toEqual([
      ["ag_1", false],
      ["ag_2", true],
    ]);
    expect(tree.unownedAgents.map((a) => a.id)).toEqual(["ag_3"]);
    const d = await json<WorkOrderDetail>(h, "/api/v1/work-orders/wo_1");
    expect([d.agents.map((a) => a.id), d.infoTasks.map((t) => t.id), d.dotMails.map((m) => m.id)]).toEqual([["ag_1"], ["inf_1"], ["dml_2", "dml_1"]]);
  });

  it("筛选：issuerDotId、origin、owner=none、untracked=1、Dot 消息的收发方、信息搜集任务", async () => {
    const h = await setup();
    expect(ids(await json(h, "/api/v1/work-orders?issuerDotId=dot_c"))).toEqual(["wo_1"]);
    expect(ids(await json(h, "/api/v1/work-orders?origin=user"))).toEqual(["wo_2"]);
    expect(ids(await json(h, "/api/v1/agents?owner=none"))).toEqual(["ag_3", "ag_4"]);
    expect(ids(await json(h, "/api/v1/agents?owner=none&status=archived"))).toEqual(["ag_4"]);
    expect(ids(await json(h, "/api/v1/agents?untracked=1"))).toEqual(["ag_2"]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_c"))).toEqual(["dml_2", "dml_1"]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_c&kind=help"))).toEqual(["dml_1"]);
    expect(ids(await json(h, "/api/v1/info-tasks?status=running,completed&mode=web"))).toEqual(["inf_1"]);
    expect(ids(await json(h, "/api/v1/info-tasks?dotId=dot_c"))).toEqual(["inf_2"]);
  });
});
