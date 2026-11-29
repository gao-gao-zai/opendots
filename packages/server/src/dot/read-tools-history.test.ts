// SPDX-License-Identifier: GPL-3.0-or-later
// 查询工具不随历史变慢（D-03、m2-spec 3.2）：capabilities、agent_list、work_order_list、dot_list、dot_status 和专业 Dot 列在办的单，
// 状态条件下推到查询，已结束的任务单只数个数。这里拿同一份在办的数据，一边什么历史都没有，一边加上几百条已结束的任务单、
// 已归档的 Agent、做完的信息搜集和以前的 Dot 轮次，核对：
// 1. 工具的文字逐字一样（work_order_list 末尾"另有 N 张已经结束"的个数按历史变多，别的一字不差），内存和 SQLite 也一样；
// 2. 从读模型读出的行数一样：历史不会被读出来再筛掉。
import { WORK_ORDER_TERMINAL } from "@opendots/contracts";
import { afterAll, describe, expect, test } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import type { ReadStore } from "../types.ts";
import { runReadTool, type ReadToolContext } from "./read-tools.ts";
import { FakeHost } from "./testing/fake-host.ts";
import { addAgent, addDot, addInfoTask, addProject, addWorkOrder, addWorkspace } from "./testing/e2-fixtures.ts";

/** 每一类历史的条数。 */
const N = 400;
const NOW_MS = Date.parse("2026-11-15T12:00:00.000Z");
const OLD = (i: number) => new Date(Date.parse("2026-08-01T00:00:00.000Z") + i * 60_000).toISOString();

const dbs: Db[] = [];
afterAll(() => {
  for (const d of dbs.splice(0)) d.close();
});

interface World {
  host: FakeHost;
  sqlite: SqliteStore;
  chief: string;
  s1: string;
  s2: string;
}

/** 在办的那些：和 read-tools-sqlite.test.ts 同一类摆法，外加一轮 Dot 轮次。history 为真时再加上几个月的历史。 */
function build(history: boolean): World {
  const host = new FakeHost();
  addProject(host, { id: "prj_1", name: "前端仓库" });
  addProject(host, { id: "prj_2", name: "后端仓库" });
  addWorkspace(host, { id: "ws_1", projectId: "prj_1" });
  const chief = addDot(host, { name: "总 Dot", role: "chief" });
  const s1 = addDot(host, { name: "前端 Dot", charter: "负责前端", projectIds: ["prj_1"], contextWindow: 100_000 });
  const s2 = addDot(host, { name: "后端 Dot", projectIds: ["prj_2"] });

  addWorkOrder(host, { id: "wo_u", dotId: s1, title: "你交代的单" });
  addWorkOrder(host, { id: "wo_sub", dotId: s1, origin: "dot", issuerDotId: chief, status: "submitted", title: "待接受" });
  addWorkOrder(host, { id: "wo_w", dotId: s2, origin: "dot", issuerDotId: chief, status: "working", title: "接口", blockedReason: "等账号" });
  addWorkOrder(host, { id: "wo_ir", dotId: s2, origin: "dot", issuerDotId: chief, status: "input_required", inputRequired: "要密码", title: "要输入" });
  addWorkOrder(host, { id: "wo_done", dotId: s1, status: "completed", result: "做完了" });
  addAgent(host, { id: "ag_1", dotId: s1, workOrderId: "wo_u", status: "running", title: "改页面" });
  addAgent(host, { id: "ag_2", dotId: s2, workOrderId: "wo_w", status: "completed", title: "写接口" });
  addAgent(host, { id: "ag_3", dotId: s1, status: "queued", title: "排队的" });
  addAgent(host, { id: "ag_u", dotId: null, status: "starting", title: "你开的" });
  addInfoTask(host, { id: "it_c", dotId: chief, status: "running" });
  addInfoTask(host, { id: "it_1", dotId: s1, status: "queued" });
  const sess = host.state.get("dots", s1)!.currentSessionId!;
  host.mutate((d) => {
    d.put("dotTurns", fx.dotTurn({ id: "dtn_live", sessionId: sess, dotId: s1, startedAt: "2026-11-15T09:00:00.000Z", endedAt: "2026-11-15T09:01:00.000Z" }));
  });

  if (history) {
    host.mutate((d) => {
      for (let i = 0; i < N; i++) {
        const dotId = i % 2 === 0 ? s1 : s2;
        const byChief = i % 3 !== 0;
        d.put("workOrders", {
          ...addable(d.get("workOrders", "wo_u")!),
          id: `wo_h${i}`,
          dotId,
          origin: byChief ? "dot" : "user",
          issuerDotId: byChief ? chief : null,
          status: WORK_ORDER_TERMINAL[i % WORK_ORDER_TERMINAL.length]!,
          title: `以前的单 ${i}`,
          result: "结果".repeat(100),
          basedOnWorkOrderId: i > 1 && i % 5 === 0 ? `wo_h${i - 2}` : null,
          createdAt: OLD(i),
          updatedAt: OLD(i),
        });
        d.put("agents", { ...d.get("agents", "ag_1")!, id: `ag_h${i}`, dotId, workOrderId: i % 4 === 0 ? "wo_u" : `wo_h${i}`, status: "archived", createdAt: OLD(i), updatedAt: OLD(i) });
        d.put("infoTasks", { ...d.get("infoTasks", "it_1")!, id: `it_h${i}`, dotId: i % 2 === 0 ? chief : s1, status: i % 3 === 0 ? "failed" : "completed", createdAt: OLD(i), startedAt: OLD(i), completedAt: OLD(i), updatedAt: OLD(i) });
        d.put("dotTurns", fx.dotTurn({ id: `dtn_h${i}`, sessionId: sess, dotId: s1, startedAt: OLD(i), endedAt: OLD(i), costUsd: 0.01 }));
      }
    });
  }

  const db = openDatabase(":memory:");
  dbs.push(db);
  const projector = new Projector(db);
  db.tx(() => {
    for (const e of host.events) projector.apply(appendEvent(db, { eventId: e.eventId, body: e.body, commandId: e.commandId, occurredAt: e.occurredAt }));
  });
  return { host, sqlite: new SqliteStore(db), chief, s1, s2 };
}

/** 复制一张在办的单当模板（去掉计划、引用之类的在办信息）。 */
function addable<T extends object>(w: T): T {
  return { ...w, plan: [], progress: null, blockedReason: null, inputRequired: null };
}

/** 数一数 find 读出了多少行。 */
function counting(store: ReadStore): { store: ReadStore; rows: () => number } {
  let rows = 0;
  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "find") {
        return (...args: Parameters<ReadStore["find"]>) => {
          const out = target.find(...args);
          rows += out.length;
          return out;
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { store: wrapped, rows: () => rows };
}

function ctxOf(store: ReadStore, dotId: string): ReadToolContext {
  const dot = store.get("dots", dotId)!;
  return {
    store,
    dot,
    role: dot.role ?? "specialist",
    nonce: "n0nce",
    nowMs: NOW_MS,
    workspaceRead: async () => "结构",
    docDiff: async () => ({ text: "", nextOffset: null }),
    readTextFile: async (path) => `全文 ${path}`,
  };
}

const base = build(false);
const hist = build(true);
// 两边的 Dot 编号一样（编号生成器按顺序给号，历史是最后才加的）。
expect([hist.chief, hist.s1, hist.s2]).toEqual([base.chief, base.s1, base.s2]);

/** 末尾"另有 N 张已经结束"那一行单独拿出来比。 */
const TAIL = /\n?另有 (\d+) 张已经结束，用 status 筛选查看。$/;
function splitTail(text: string): { body: string; closed: number } {
  const m = TAIL.exec(text);
  return { body: m ? text.slice(0, m.index) : text, closed: m ? Number(m[1]) : 0 };
}

async function call(w: World, store: ReadStore, who: "chief" | "s1", name: string, params: unknown): Promise<{ text: string; rows: number }> {
  const c = counting(store);
  const text = await runReadTool(ctxOf(c.store, who === "chief" ? w.chief : w.s1), name, params);
  return { text, rows: c.rows() };
}

const terminalOf = (pred: (i: number) => boolean) => Array.from({ length: N }, (_, i) => i).filter(pred).length;

describe("查询工具：有几百条历史和没有历史，文字逐字一样，读出的行数一样（F4）", () => {
  const S1 = base.s1;
  const S2 = base.s2;
  // [说明, 谁调, 工具, 参数, 历史里会多数出来的已结束的单]
  const calls: [string, "chief" | "s1", string, unknown, number][] = [
    ["capabilities", "chief", "capabilities", {}, 0],
    ["agent_list 全部（默认不列已归档的）", "chief", "agent_list", {}, 0],
    ["agent_list 按 Dot", "chief", "agent_list", { dotId: S1 }, 0],
    ["agent_list 按任务单（这张单名下有已归档的）", "chief", "agent_list", { workOrderId: "wo_u" }, 0],
    ["agent_list 按状态", "chief", "agent_list", { status: "queued" }, 0],
    ["work_order_list 没结束的", "chief", "work_order_list", {}, N],
    ["work_order_list 我下发的", "chief", "work_order_list", { issuedByMe: true }, terminalOf((i) => i % 3 !== 0)],
    ["work_order_list 按 Dot 和来源", "chief", "work_order_list", { dotId: S2, origin: "dot" }, terminalOf((i) => i % 2 === 1 && i % 3 !== 0)],
    ["work_order_list 按在办的状态", "chief", "work_order_list", { status: "working" }, 0],
    ["dot_list", "chief", "dot_list", {}, 0],
    ["dot_status 有历史轮次的", "chief", "dot_status", { dotId: S1 }, 0],
    ["dot_status 另一个", "chief", "dot_status", { dotId: S2 }, 0],
    ["专业 Dot 的 capabilities", "s1", "capabilities", {}, 0],
    ["专业 Dot 的 agent_list", "s1", "agent_list", {}, 0],
    ["专业 Dot 列在办的单", "s1", "work_order_read", {}, 0],
  ];

  test.each(calls)("%s", async (_label, who, name, params, moreClosed) => {
    const b = await call(base, base.sqlite, who, name, params);
    const h = await call(hist, hist.sqlite, who, name, params);
    const hm = await call(hist, hist.host.store, who, name, params);
    expect(b.text).not.toMatch(/^没有/);
    // SQLite 和内存读模型逐字一样，读出的行数也一样。
    expect(hm.text).toBe(h.text);
    expect(hm.rows).toBe(h.rows);
    // 有没有历史：正文逐字一样，已结束的个数多出历史里那些。
    const bt = splitTail(b.text);
    const ht = splitTail(h.text);
    expect(ht.body).toBe(bt.body);
    expect(ht.closed).toBe(bt.closed + moreClosed);
    if (moreClosed === 0) expect(h.text).toBe(b.text);
    // 历史不读出来：读出的行数和没有历史时一样。
    expect(h.rows).toBe(b.rows);
  });

  test("历史确实在：按已结束的状态查、按已归档查时读得到", async () => {
    const done = await call(hist, hist.sqlite, "chief", "work_order_list", { status: "completed" });
    expect(done.text).toContain("wo_h0");
    const archived = await call(hist, hist.sqlite, "chief", "agent_list", { workOrderId: "wo_u", status: "archived" });
    expect(archived.text).toContain("ag_h0");
    expect(hist.sqlite.count("workOrders", { status: WORK_ORDER_TERMINAL })).toBe(N + 1);
    expect(hist.sqlite.find("dotTurns", { dotId: hist.s1 }).length).toBe(N + 1);
  });

  test("dot_status 的最近一轮是最晚开始的那一轮，不是历史里的", async () => {
    const r = await call(hist, hist.sqlite, "chief", "dot_status", { dotId: hist.s1 });
    expect(r.text).toContain("最近一轮：2026-11-15T09:00:00.000Z 开始，2026-11-15T09:01:00.000Z 结束");
  });
});
