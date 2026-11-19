// SPDX-License-Identifier: GPL-3.0-or-later
// 状态板不随历史变慢（D-03、m2-spec 3.3）：每批投递都要算一次状态板，collect 只读在办的（状态条件下推到查询），
// 取出后按 (createdAt, 编号) 排。这里核对：
// 1. 有几千条已结束的历史和没有历史，状态板（快照和完整版）、状态更新逐字一样，SQLite 和内存读模型也一样；
// 2. 对象的次序和原来的取法（全部读出、按 createdAt 排、再筛掉已结束的）一样；
// 3. 从读模型读出的行数只和在办的有关，不随历史增长；刚结束、要说一次"已结束"的照样按基线逐个 get 到。
import type { BoardSnapshot, Dot, EventBody } from "@opendots/contracts";
import {
  AGENT_NOT_ARCHIVED,
  AgentStatus,
  INFO_TASK_ACTIVE,
  INFO_TASK_TERMINAL,
  InfoTaskStatus,
  WORK_ORDER_OPEN,
  WORK_ORDER_TERMINAL,
  WorkOrderStatus,
} from "@opendots/contracts";
import { MemoryState, buildBoard, diffBoard, type StateView } from "@opendots/core";
import { afterAll, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

const T = "2026-11-15T00:00:00.000Z";
const AT = "2026-11-15T18:00:00+08:00";
const AT2 = "2026-11-15T18:05:00+08:00";
const H = (h: number) => new Date(Date.parse(T) + h * 3_600_000).toISOString();
/** 历史的条数：原来的写法下，这么多已结束的单要整个读出来、解析、排序。 */
const HISTORY = 1500;

const dbs: Db[] = [];
afterAll(() => {
  for (const db of dbs.splice(0)) db.close();
});

interface World {
  store: SqliteStore;
  mem: MemoryState;
  emit(...bodies: EventBody[]): void;
}

function world(): World {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const mem = new MemoryState();
  let n = 0;
  return {
    store,
    mem,
    emit: (...bodies) =>
      db.tx(() => {
        for (const body of bodies) {
          projector.apply(appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T }));
          mem.applyEvent(body);
        }
      }),
  };
}

const step = (id: string, status: "pending" | "in_progress" | "done" | "skipped" | "blocked", agentIds: string[] = []) => ({
  id,
  title: `步骤 ${id}`,
  status,
  dependsOn: [],
  agentIds,
  notes: null,
});

/** 在办的那些：两张建单时间相同的单（按编号排）、一张更早但编号更大的单、用户交代的单，Agent、信息搜集、待处理的请求。 */
function liveEvents(): EventBody[] {
  return [
    { type: "dot.created", payload: fx.dot({ id: "dot_s", name: "专业", projectIds: [], currentSessionId: null, createdAt: H(-100) }) },
    { type: "dot.created", payload: fx.dot({ id: "dot_c", name: "总", role: "chief", projectIds: [], currentSessionId: null, createdAt: H(-100) }) },
    { type: "dot.created", payload: fx.dot({ id: "dot_p", name: "暂停的", status: "paused", pauseReason: "user", projectIds: [], currentSessionId: null, createdAt: H(-99) }) },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_b", dotId: "dot_s", origin: "dot", issuerDotId: "dot_c", status: "working", createdAt: H(2), progress: "做了一半", plan: [step("s1", "done"), step("s2", "in_progress", ["ag_r"])] }) },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_a", dotId: "dot_s", origin: "dot", issuerDotId: "dot_c", status: "submitted", createdAt: H(2) }) },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_z", dotId: "dot_s", origin: "dot", issuerDotId: "dot_c", status: "input_required", inputRequired: "要密码", createdAt: H(1) }) },
    { type: "work_order.updated", payload: fx.workOrder({ id: "wo_u", dotId: "dot_s", origin: "user", status: "working", createdAt: H(3) }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_r", dotId: "dot_s", workOrderId: "wo_b", status: "running", title: "跑测试", createdAt: H(4) }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_u", dotId: "dot_s", status: "idle", takenOverAt: H(1), title: "交接来的", createdAt: H(2) }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_q", dotId: "dot_s", status: "queued", title: "排队的", createdAt: H(2) }) },
    { type: "info_task.updated", payload: fx.infoTask({ id: "inf_c", dotId: "dot_c", status: "running", startedAt: H(5), createdAt: H(5) }) },
    { type: "info_task.updated", payload: fx.infoTask({ id: "inf_w", dotId: "dot_s", status: "awaiting_approval", createdAt: H(6) }) },
    { type: "info_task.updated", payload: fx.infoTask({ id: "inf_s", dotId: "dot_s", status: "queued", mode: "local", createdAt: H(5) }) },
    { type: "request.updated", payload: fx.request({ id: "req_c", kind: "dot_question", agentId: null, dotId: "dot_c", responseCapability: "platform", title: "问你", createdAt: H(1) }) },
    { type: "request.updated", payload: fx.request({ id: "req_a", agentId: "ag_r", dotId: "dot_s", title: "批准", createdAt: H(2) }) },
  ];
}

/** 几个月的历史：都已结束（任务单、信息搜集）或已归档（Agent），建单时间比在办的早。 */
function historyEvents(n: number): EventBody[] {
  const out: EventBody[] = [];
  for (let i = 0; i < n; i++) {
    const at = H(-10 - i / 10);
    const status = WORK_ORDER_TERMINAL[i % WORK_ORDER_TERMINAL.length]!;
    out.push({ type: "work_order.updated", payload: fx.workOrder({ id: `wo_h${i}`, dotId: "dot_s", origin: i % 3 === 0 ? "user" : "dot", issuerDotId: i % 3 === 0 ? null : "dot_c", status, result: "做完了".repeat(50), createdAt: at, basedOnWorkOrderId: i > 0 && i % 7 === 0 ? `wo_h${i - 1}` : null }) });
    out.push({ type: "agent.updated", payload: fx.agent({ id: `ag_h${i}`, dotId: "dot_s", workOrderId: `wo_h${i}`, status: "archived", createdAt: at }) });
    out.push({ type: "info_task.updated", payload: fx.infoTask({ id: `inf_h${i}`, dotId: i % 2 === 0 ? "dot_s" : "dot_c", status: INFO_TASK_TERMINAL[i % INFO_TASK_TERMINAL.length]!, startedAt: at, completedAt: at, createdAt: at }) });
    out.push({ type: "request.updated", payload: fx.request({ id: `req_h${i}`, agentId: `ag_h${i}`, dotId: "dot_s", status: "resolved", createdAt: at }) });
  }
  return out;
}

/** 数一数从读模型读出了多少行（find 返回的行数和 get 的次数）。 */
function counting(view: StateView): { view: StateView; stats: { rows: number; gets: number } } {
  const stats = { rows: 0, gets: 0 };
  const wrapped: StateView = {
    get: (c, id) => {
      stats.gets++;
      return view.get(c, id);
    },
    find: (c, where, opts) => {
      const rows = view.find(c, where, opts);
      stats.rows += rows.length;
      return rows;
    },
    count: (c, where) => view.count(c, where),
    sum: (c, field, where) => view.sum(c, field, where),
    settings: () => view.settings(),
    system: () => view.system(),
    effects: (w) => view.effects(w),
    conflictReported: (...a) => view.conflictReported(...a),
    lastSequence: () => view.lastSequence(),
    secretNames: () => view.secretNames(),
    platformState: (k) => view.platformState(k),
  };
  return { view: wrapped, stats };
}

const dotOf = (view: StateView, id: string): Dot => view.get("dots", id)!;

/** 原来 collect 的取法：全部读出、按 createdAt 排，再在 JS 里筛掉已结束的。用来核对次序。 */
function oldOrder(view: StateView, dot: Dot): { orders: string[]; agents: string[]; infos: string[] } {
  const chief = dot.role === "chief";
  const orders = view
    .find("workOrders", chief ? { issuerDotId: dot.id } : { dotId: dot.id }, { orderBy: "createdAt" })
    .filter((w) => !WORK_ORDER_TERMINAL.includes(w.status));
  const agents = chief ? [] : view.find("agents", { dotId: dot.id }, { orderBy: "createdAt" }).filter((a) => a.status !== "archived");
  const infos = view.find("infoTasks", { dotId: dot.id }, { orderBy: "createdAt" }).filter((t) => !INFO_TASK_TERMINAL.includes(t.status));
  return { orders: orders.map((w) => w.id), agents: agents.map((a) => a.id), infos: infos.map((t) => t.id) };
}

describe("状态板只读在办的，结果和原来一样（F1）", () => {
  const live = world();
  live.emit(...liveEvents());
  const hist = world();
  hist.emit(...liveEvents());
  hist.emit(...historyEvents(HISTORY));
  const views: [string, StateView][] = [
    ["SQLite，没有历史", live.store],
    ["SQLite，有历史", hist.store],
    ["内存，有历史", hist.mem],
  ];

  it.each(["dot_c", "dot_s"])("%s：有没有历史、SQLite 还是内存，快照和完整版逐字一样；次序和原来的取法一样", (dotId) => {
    const boards = views.map(([, v]) => buildBoard(v, dotOf(v, dotId), AT));
    for (const b of boards.slice(1)) {
      expect(b.snapshot).toEqual(boards[0]!.snapshot);
      expect(b.full).toBe(boards[0]!.full);
    }
    for (const [, v] of views) {
      const old = oldOrder(v, dotOf(v, dotId));
      const snap = boards[0]!.snapshot;
      expect(Object.keys(snap.workOrders)).toEqual(old.orders);
      expect(Object.keys(snap.agents)).toEqual(old.agents);
      expect(Object.keys(snap.infoTasks)).toEqual(old.infos);
    }
  });

  it("次序：建单时间早的在前，建单时间相同的按编号", () => {
    const b = buildBoard(hist.store, dotOf(hist.store, "dot_c"), AT);
    expect(Object.keys(b.snapshot.workOrders)).toEqual(["wo_z", "wo_a", "wo_b"]);
    expect(Object.keys(b.snapshot.infoTasks)).toEqual(["inf_c"]);
    expect(Object.keys(b.snapshot.dots)).toEqual(["dot_s", "dot_p"]);
    expect(Object.keys(b.snapshot.requests)).toEqual(["req_c"]);
    const lines = b.full.split("\n");
    const at = (id: string) => lines.findIndex((l) => l.startsWith(`- ${id} `));
    expect(at("wo_z")).toBeLessThan(at("wo_a"));
    expect(at("wo_a")).toBeLessThan(at("wo_b"));
    expect(b.full).not.toContain("wo_h");
    expect(b.full).toContain("- dot_p「暂停的」[paused：user]");
    const s = buildBoard(hist.store, dotOf(hist.store, "dot_s"), AT);
    expect(Object.keys(s.snapshot.workOrders)).toEqual(["wo_z", "wo_a", "wo_b", "wo_u"]);
    expect(Object.keys(s.snapshot.agents)).toEqual(["ag_q", "ag_u", "ag_r"]);
    expect(Object.keys(s.snapshot.infoTasks)).toEqual(["inf_s", "inf_w"]);
    expect(Object.keys(s.snapshot.requests)).toEqual(["req_a"]);
    expect(s.snapshot.agents.ag_u?.untracked).toBe(true);
  });

  it.each(["dot_c", "dot_s"])("%s：读出的行数只和在办的有关，有几千条历史也一样", (dotId) => {
    const a = counting(live.store);
    const b = counting(hist.store);
    buildBoard(a.view, dotOf(live.store, dotId), AT);
    buildBoard(b.view, dotOf(hist.store, dotId), AT);
    expect(b.stats).toEqual(a.stats);
    // 总 Dot：3 张在办的单 + 3 个 Dot + 1 个信息搜集 + 2 个待处理请求；专业 Dot：4 张单 + 3 个 Agent + 2 个信息搜集 + 2 个请求。
    expect(a.stats.rows).toBe(dotId === "dot_c" ? 9 : 11);
  });
});

describe("刚结束的照样在状态更新里说一次\"已结束\"，文字和没有历史时逐字一样（F1）", () => {
  function run(withHistory: boolean): { chief: string | null; spec: string | null; chiefSnap: BoardSnapshot; again: string | null } {
    const w = world();
    w.emit(...liveEvents());
    if (withHistory) w.emit(...historyEvents(HISTORY));
    const prevC = buildBoard(w.store, dotOf(w.store, "dot_c"), AT).snapshot;
    const prevS = buildBoard(w.store, dotOf(w.store, "dot_s"), AT).snapshot;
    w.emit(
      { type: "work_order.updated", payload: { ...w.store.get("workOrders", "wo_b")!, status: "completed" } },
      { type: "agent.updated", payload: { ...w.store.get("agents", "ag_r")!, status: "archived" } },
      { type: "info_task.updated", payload: { ...w.store.get("infoTasks", "inf_s")!, status: "completed" } },
      { type: "info_task.updated", payload: { ...w.store.get("infoTasks", "inf_c")!, status: "failed" } },
      { type: "work_order.updated", payload: fx.workOrder({ id: "wo_n", dotId: "dot_s", origin: "dot", issuerDotId: "dot_c", status: "submitted", title: "新单", createdAt: H(7) }) },
    );
    const nextC = buildBoard(w.store, dotOf(w.store, "dot_c"), AT2, { prev: prevC });
    const nextS = buildBoard(w.store, dotOf(w.store, "dot_s"), AT2, { prev: prevS });
    // 下一次（基线里已经是结束状态）不再出现。
    const third = buildBoard(w.store, dotOf(w.store, "dot_c"), AT2, { prev: nextC.snapshot });
    return {
      chief: diffBoard(prevC, nextC.snapshot, nextC.full)?.text ?? null,
      spec: diffBoard(prevS, nextS.snapshot, nextS.full)?.text ?? null,
      chiefSnap: nextC.snapshot,
      again: diffBoard(nextC.snapshot, third.snapshot, third.full)?.text ?? null,
    };
  }

  it("有几千条历史和没有历史，状态更新逐字一样", () => {
    const a = run(false);
    const b = run(true);
    expect(b).toEqual(a);
    expect(a.chief).toContain("- 任务单 wo_b 已结束：completed");
    expect(a.chief).toContain("- 新任务单 wo_n [submitted] 新单（办理：dot_s）");
    expect(a.chief).toContain("- 信息搜集 inf_c 已结束：failed");
    expect(a.spec).toContain("- 任务单 wo_b 已结束：completed");
    expect(a.spec).toContain("- Agent ag_r 已结束：archived（已归档）");
    expect(a.spec).toContain("- 信息搜集 inf_s 已结束：completed");
    expect(a.chiefSnap.workOrders.wo_b?.status).toBe("completed");
    expect(a.again).toBeNull();
  });
});

describe("下推到查询的状态列表和原来 JS 里的判断等价", () => {
  it("没结束的 = 全部状态去掉结束状态，两者不重叠、合起来是全部", () => {
    const complement = <S extends string>(all: readonly S[], a: readonly S[], b: readonly S[]) => {
      expect([...a, ...b].sort()).toEqual([...all].sort());
      expect(a.filter((x) => b.includes(x))).toEqual([]);
    };
    complement(WorkOrderStatus.options, WORK_ORDER_OPEN, WORK_ORDER_TERMINAL);
    complement(InfoTaskStatus.options, INFO_TASK_ACTIVE, INFO_TASK_TERMINAL);
    complement(AgentStatus.options, AGENT_NOT_ARCHIVED, ["archived"]);
    expect(INFO_TASK_ACTIVE).toEqual(["awaiting_approval", "queued", "running"]);
  });
});
