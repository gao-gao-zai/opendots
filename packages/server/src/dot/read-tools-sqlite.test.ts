// SPDX-License-Identifier: GPL-3.0-or-later
// 总 Dot 的查询工具在真的 SQLite 读模型上（m2-spec 3.2、9.3"按身份限定查询范围"）：查询工具单元测试用的是假宿主的内存读模型，
// 服务端跑的是 SqliteStore（按索引列查、排序、in 查询），这里把同一份数据投影进 SQLite，逐个工具核对两边逐字一样，
// 再核对总 Dot 看得到全部、专业 Dot 只看自己的。数据库在内存里，不写文件。
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import type { ReadStore } from "../types.ts";
import { runReadTool, type ReadToolContext } from "./read-tools.ts";
import { FakeHost } from "./testing/fake-host.ts";
import { addAgent, addDot, addDotMail, addInfoTask, addProject, addTurn, addWorkOrder, addWorkspace } from "./testing/e2-fixtures.ts";

let host: FakeHost;
let db: Db;
let sqlite: SqliteStore;
let chief: string;
let s1: string;
let s2: string;

const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

/** 假宿主上发生过的事件按原样追加进 SQLite 的事件表并投影（和服务端的命令总线一样，一个事务一条）。 */
function project(): void {
  db = openDatabase(":memory:");
  dbs.push(db);
  const projector = new Projector(db);
  db.tx(() => {
    for (const e of host.events) {
      projector.apply(appendEvent(db, { eventId: e.eventId, body: e.body, commandId: e.commandId, occurredAt: e.occurredAt }));
    }
  });
  sqlite = new SqliteStore(db);
}

beforeEach(() => {
  host = new FakeHost();
  addProject(host, { id: "prj_1", name: "前端仓库", description: "网页" });
  addProject(host, { id: "prj_2", name: "后端仓库" });
  addProject(host, { id: "prj_3", name: "没人管的仓库" });
  addWorkspace(host, { id: "ws_1", projectId: "prj_1" });
  addWorkspace(host, { id: "ws_2", projectId: "prj_2", kind: "worktree", branch: "feat/api" });
  chief = addDot(host, { name: "总 Dot", role: "chief" });
  s1 = addDot(host, { name: "前端 Dot", charter: "负责前端\n第二行", projectIds: ["prj_1"], contextWindow: 100_000 });
  s2 = addDot(host, { name: "后端 Dot", charter: "负责后端", projectIds: ["prj_2"], toolsetVersion: 1 });
  host.mutate((d) => d.update("dots", s2, { status: "paused", pauseReason: "user" }));

  // 任务单：你交代的、总 Dot 下发还没接受的、在办带计划和受阻的、已经结束的、改派引用原单的。
  addWorkOrder(host, { id: "wo_u", dotId: s1, title: "你交代的单" });
  addWorkOrder(host, { id: "wo_sub", dotId: s1, origin: "dot", issuerDotId: chief, status: "submitted", title: "待接受", deadline: "2026-11-14T00:00:00.000Z" });
  addWorkOrder(host, {
    id: "wo_w",
    dotId: s2,
    origin: "dot",
    issuerDotId: chief,
    status: "working",
    title: "接口",
    acceptanceCriteria: "能调通",
    blockedReason: "等账号",
    decisionsNeeded: ["用 REST 还是 RPC？"],
    refs: { branches: ["feat/api"], commits: [], paths: ["api/"], agentIds: [] },
    plan: [
      { id: "s1", title: "设计", status: "done", dependsOn: [], agentIds: [], notes: null },
      { id: "s2", title: "实现", status: "in_progress", dependsOn: ["s1"], agentIds: ["ag_2"], notes: "进行中" },
    ],
    forwardedReports: [{ agentId: "ag_2", turnId: "tu_2" }],
  });
  addWorkOrder(host, { id: "wo_done", dotId: s1, status: "completed", result: "做完了", closedAt: "2026-11-15T09:00:00.000Z" });
  addWorkOrder(host, { id: "wo_re", dotId: s1, origin: "dot", issuerDotId: chief, status: "working", title: "改派", basedOnWorkOrderId: "wo_w" });

  // Agent：两个 Dot 的、各种状态、你直接开的。
  addAgent(host, { id: "ag_1", dotId: s1, workOrderId: "wo_u", status: "running", title: "改页面" });
  addAgent(host, { id: "ag_2", dotId: s2, workOrderId: "wo_w", status: "completed", title: "写接口" });
  addAgent(host, { id: "ag_3", dotId: s1, status: "queued", title: "排队的" });
  addAgent(host, { id: "ag_u", dotId: null, status: "starting", title: "你开的" });
  addTurn(host, { id: "tu_2", agentId: "ag_2", ordinal: 1, report: { status: "done", summary: "接口写好了", changes: "api/", openIssues: "", decisionsNeeded: "" } });

  // 信息搜集、Dot 之间转交了报告的消息、待处理的请求。
  addInfoTask(host, { id: "it_c", dotId: chief, result: { summary: "总 Dot 查的", findings: [], sources: [], gaps: [], submitted: true, truncated: false } });
  addInfoTask(host, { id: "it_1", dotId: s1, status: "running" });
  addDotMail(host, { id: "dml_1", fromDotId: s2, toDotId: chief, forwardedReports: [{ agentId: "ag_2", turnId: "tu_2" }] });
  const asked = host.run("dot.ask_user", { dotId: s1, question: "要不要上线？" });
  expect(asked.status).toBe("accepted");
  project();
});

function ctxOf(store: ReadStore, dotId: string): ReadToolContext {
  const dot = store.get("dots", dotId)!;
  return {
    store,
    dot,
    role: dot.role ?? "specialist",
    nonce: "n0nce",
    nowMs: host.clock.nowMs(),
    workspaceRead: async () => "结构",
    docDiff: async () => ({ text: "", nextOffset: null }),
    readTextFile: async (path) => `全文 ${path}`,
  };
}

/** 同一个调用在内存读模型和 SQLite 上的结果（出错的取报错文字）。 */
async function both(dotId: string, name: string, params: unknown): Promise<{ mem: string; db: string }> {
  const run = (store: ReadStore) => runReadTool(ctxOf(store, dotId), name, params).catch((err: unknown) => `出错：${err instanceof Error ? err.message : String(err)}`);
  return { mem: await run(host.store), db: await run(sqlite) };
}

describe("总 Dot 的查询工具在 SQLite 读模型上", () => {
  test("投影过去的数据齐全", () => {
    expect(sqlite.find("dots", {}).map((d) => d.id).sort()).toEqual([chief, s1, s2].sort());
    expect(sqlite.find("workOrders", {}).length).toBe(5);
    expect(sqlite.find("dotMails", { toDotId: chief }).map((m) => m.id)).toEqual(["dml_1"]);
    expect(sqlite.get("dots", s2)!.status).toBe("paused");
  });

  const calls: [string, string, unknown][] = [
    ["capabilities", "capabilities", {}],
    ["agent_list 全部", "agent_list", {}],
    ["agent_list 按 Dot", "agent_list", { dotId: "S2" }],
    ["agent_list 按任务单", "agent_list", { workOrderId: "wo_u" }],
    ["agent_list 按状态", "agent_list", { status: "running" }],
    ["work_order_list 没结束的", "work_order_list", {}],
    ["work_order_list 按状态", "work_order_list", { status: "completed" }],
    ["work_order_list 我下发的", "work_order_list", { issuedByMe: true }],
    ["work_order_list 按 Dot 和来源", "work_order_list", { dotId: "S1", origin: "dot" }],
    ["work_order_read 在办的", "work_order_read", { workOrderId: "wo_w" }],
    ["work_order_read 改派的", "work_order_read", { workOrderId: "wo_re" }],
    ["work_order_read 任务单转交的报告", "work_order_read", { workOrderId: "wo_w", forwardedReport: { agentId: "ag_2", turnId: "tu_2" } }],
    ["work_order_read 消息转交的报告", "work_order_read", { workOrderId: "", forwardedReport: { agentId: "ag_2", turnId: "tu_2" } }],
    ["work_order_read 不存在（报错）", "work_order_read", { workOrderId: "wo_x" }],
    ["dot_list", "dot_list", {}],
    ["dot_status 在办的", "dot_status", { dotId: "S1" }],
    ["dot_status 暂停的旧会话", "dot_status", { dotId: "S2" }],
    ["dot_status 自己（报错）", "dot_status", { dotId: "CHIEF" }],
    ["info_read", "info_read", { infoTaskId: "it_c" }],
  ];

  test.each(calls)("%s：两边逐字一样", async (label, name, raw) => {
    const params = JSON.parse(JSON.stringify(raw).replaceAll('"S1"', JSON.stringify(s1)).replaceAll('"S2"', JSON.stringify(s2)).replaceAll('"CHIEF"', JSON.stringify(chief)));
    const r = await both(chief, name, params);
    expect(r.db).toBe(r.mem);
    expect(r.db).not.toBe("");
    // 标了"报错"的是故意的错误调用，两边的报错也要一样；其余都要真的读到内容。
    if (label.endsWith("（报错）")) expect(r.db).toMatch(/^出错：/);
    else expect(r.db).not.toMatch(/^出错：/);
  });

  test("总 Dot 看得到全部：所有 Dot 的 Agent 和任务单、所有项目；读到的内容按来源包信封", async () => {
    const agents = (await both(chief, "agent_list", {})).db;
    for (const id of ["ag_1", "ag_2", "ag_3", "ag_u"]) expect(agents).toContain(id);
    const list = (await both(chief, "work_order_list", {})).db;
    for (const id of ["wo_u", "wo_sub", "wo_w", "wo_re"]) expect(list).toContain(id);
    expect(list).not.toContain("wo_done");
    expect(list).toContain("另有 1 张已经结束");
    const caps = (await both(chief, "capabilities", {})).db;
    expect(caps).toContain("没人管的仓库（prj_3）");
    const read = (await both(chief, "work_order_read", { workOrderId: "wo_w" })).db;
    expect(read).toContain(`<<od:n0nce:item source=dot kind=work_order_text work_order=wo_w from_dot=${s2}>>`);
    expect(read).toContain("受阻原因：等账号");
    const mail = (await both(chief, "work_order_read", { workOrderId: "", forwardedReport: { agentId: "ag_2", turnId: "tu_2" } })).db;
    expect(mail).toContain("<<od:n0nce:item source=agent kind=forwarded_report agent=ag_2 turn=tu_2 mail=dml_1>>");
    const status = (await both(chief, "dot_status", { dotId: s1 })).db;
    expect(status).toContain("wo_u");
    expect(status).toContain("ag_1");
  });

  test("专业 Dot 在 SQLite 上同样只看自己的", async () => {
    const agents = await both(s1, "agent_list", {});
    expect(agents.db).toBe(agents.mem);
    expect(agents.db).toContain("ag_1");
    expect(agents.db).not.toContain("ag_2");
    const other = await both(s1, "work_order_read", { workOrderId: "wo_w" });
    expect(other.db).toBe(other.mem);
    // 改派引用的原单：只读看结果、待决策问题、引用和转交的报告，看不到计划。
    expect(other.db).toContain("（这是你办理的任务单引用的原单");
    expect(other.db).not.toContain("计划：");
    const notMine = await both(s1, "work_order_read", { workOrderId: "wo_x" });
    expect(notMine.db).toBe("出错：找不到你的任务单 wo_x");
    // 别人之间的消息转交的报告读不到。
    const mail = await both(s1, "work_order_read", { forwardedReport: { agentId: "ag_2", turnId: "tu_2" } });
    expect(mail.db).toBe(mail.mem);
    expect(mail.db).toMatch(/^出错：没有找到转交给你的这份报告/);
  });
});
