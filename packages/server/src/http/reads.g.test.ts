// SPDX-License-Identifier: GPL-3.0-or-later
// G 块：里程碑 2 的读接口（m2-spec 8.1）——Dot 列表和层级图、任务单筛选和详情、Agent 的新筛选、
// Dot 消息、信息搜集任务、工具调用记录和抓到的网页；参数校验。
import { resolve } from "node:path";
import type {
  Agent,
  Dot,
  DotHierarchy,
  DotListItem,
  DotMail,
  DotSession,
  EventBody,
  InfoLogEntry,
  InfoPage,
  InfoPageSummary,
  InfoTask,
  WorkOrder,
  WorkOrderDetail,
} from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { formatInfoPageFile } from "./info-files.ts";
import { makeHarness, type Harness } from "./test-helpers.ts";

const AT = "2026-11-15T00:00:00.000Z";
const at = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
// 测试只关心路由用到的字段，其余字段省略
const ent = <T>(o: Record<string, unknown>): T => ({ createdAt: AT, updatedAt: AT, ...o }) as T;

function seed(h: Harness): void {
  const ev = (type: string, payload: unknown) => h.store.append({ type, payload } as EventBody);
  // 总 Dot、两个专业 Dot（dot_s1 在新会话里，dot_s2 是 M1 留下的会话，dot_s3 还没有会话）
  ev("dot.created", ent<Dot>({ id: "dot_c", name: "总", role: "chief", status: "idle", currentSessionId: "dss_c", createdAt: at(0) }));
  ev("dot.created", ent<Dot>({ id: "dot_s1", name: "前端", role: "specialist", status: "running", currentSessionId: "dss_s1", createdAt: at(1) }));
  ev("dot.created", ent<Dot>({ id: "dot_s2", name: "后端", status: "paused", currentSessionId: "dss_s2", createdAt: at(2) }));
  ev("dot.created", ent<Dot>({ id: "dot_s3", name: "文档", status: "idle", currentSessionId: null, createdAt: at(3) }));
  ev("dot_session.started", ent<DotSession>({ id: "dss_c", dotId: "dot_c", status: "active", toolsetVersion: 2 }));
  ev("dot_session.started", ent<DotSession>({ id: "dss_s1", dotId: "dot_s1", status: "active", toolsetVersion: 2 }));
  // M1 的会话：没有 toolsetVersion，upcast 补成 1
  ev("dot_session.started", ent<DotSession>({ id: "dss_s2", dotId: "dot_s2", status: "active" }));

  ev("work_order.updated", ent<WorkOrder>({ id: "wo_1", dotId: "dot_s1", title: "首页", status: "working", origin: "dot", issuerDotId: "dot_c", createdAt: at(10) }));
  ev("work_order.updated", ent<WorkOrder>({ id: "wo_2", dotId: "dot_s1", title: "登录", status: "submitted", origin: "dot", issuerDotId: "dot_c", createdAt: at(11) }));
  ev("work_order.updated", ent<WorkOrder>({ id: "wo_3", dotId: "dot_s2", title: "接口", status: "input_required", createdAt: at(12) }));
  ev("work_order.updated", ent<WorkOrder>({ id: "wo_4", dotId: "dot_s1", title: "旧单", status: "completed", origin: "dot", issuerDotId: "dot_c", createdAt: at(13) }));
  ev("work_order.updated", ent<WorkOrder>({ id: "wo_5", dotId: "dot_s2", title: "M1 的单", status: "canceled", createdAt: at(14) }));

  ev("agent.updated", ent<Agent>({ id: "ag_1", workspaceId: "ws_test", title: "a1", dotId: "dot_s1", workOrderId: "wo_1", status: "running", createdAt: at(20) }));
  ev("agent.updated", ent<Agent>({ id: "ag_2", workspaceId: "ws_test", title: "a2", dotId: "dot_s1", workOrderId: null, status: "idle", takenOverAt: at(21), createdAt: at(21) }));
  ev("agent.updated", ent<Agent>({ id: "ag_3", workspaceId: "ws_test", title: "a3", dotId: "dot_s1", workOrderId: "wo_4", status: "archived", createdAt: at(22) }));
  ev("agent.updated", ent<Agent>({ id: "ag_4", workspaceId: "ws_test", title: "a4", dotId: null, workOrderId: null, status: "running", createdBy: "user", createdAt: at(23) }));
  ev("agent.updated", ent<Agent>({ id: "ag_5", workspaceId: "ws_test", title: "a5", dotId: null, workOrderId: null, status: "archived", createdBy: "user", createdAt: at(24) }));
  ev("agent.updated", ent<Agent>({ id: "ag_6", workspaceId: "ws_test", title: "a6", dotId: "dot_s2", workOrderId: null, status: "archived", takenOverAt: at(25), createdAt: at(25) }));

  // createdAt 和编号的先后故意不一致，核对按时间排
  ev("dot_mail.updated", ent<DotMail>({ id: "dml_b", fromDotId: "dot_c", toDotId: "dot_s1", kind: "notice", workOrderId: "wo_1", createdAt: at(30) }));
  ev("dot_mail.updated", ent<DotMail>({ id: "dml_a", fromDotId: "dot_s1", toDotId: "dot_c", kind: "help", workOrderId: "wo_1", createdAt: at(31) }));
  ev("dot_mail.updated", ent<DotMail>({ id: "dml_c", fromDotId: "dot_c", toDotId: "dot_s2", kind: "help", workOrderId: null, createdAt: at(32) }));

  ev("info_task.updated", ent<InfoTask>({ id: "inf_2", dotId: "dot_s1", workOrderId: "wo_1", mode: "web", status: "running", logFile: "info/inf_2/log.jsonl", createdAt: at(40) }));
  ev("info_task.updated", ent<InfoTask>({ id: "inf_1", dotId: "dot_c", workOrderId: null, mode: "local", status: "completed", logFile: null, createdAt: at(41) }));
  ev("info_task.updated", ent<InfoTask>({ id: "inf_3", dotId: "dot_s1", workOrderId: null, mode: "web", status: "queued", logFile: null, createdAt: at(42) }));
}

async function json<T = { items: { id: string }[]; nextCursor: string | null }>(h: Harness, path: string): Promise<T> {
  const res = await h.request("GET", path);
  expect(res.status, path).toBe(200);
  expect(res.headers.get("content-type"), path).toContain("application/json");
  return (await res.json()) as T;
}

async function error(h: Harness, path: string, status: number): Promise<string> {
  const res = await h.request("GET", path);
  expect(res.status, path).toBe(status);
  const body = (await res.json()) as { error: { code: string; message: string } };
  return body.error.message;
}

const ids = (r: { items: { id: string }[] }) => r.items.map((x) => x.id);

describe("G 块：Dot 列表和层级图", () => {
  it("/dots 每项带当前会话的 toolsetVersion，没有会话为 null；按 role、status 筛选", async () => {
    const h = await makeHarness();
    seed(h);
    const all = await json<{ items: DotListItem[] }>(h, "/api/v1/dots");
    expect(all.items.map((d) => [d.id, d.role, d.toolsetVersion])).toEqual([
      ["dot_c", "chief", 2],
      ["dot_s1", "specialist", 2],
      ["dot_s2", "specialist", 1],
      ["dot_s3", "specialist", null],
    ]);
    // Dot 的字段照旧在最外层
    expect(all.items[0]).toMatchObject({ id: "dot_c", name: "总", status: "idle" });
    expect(ids(await json(h, "/api/v1/dots?role=chief"))).toEqual(["dot_c"]);
    expect(ids(await json(h, "/api/v1/dots?role=specialist&status=idle,paused"))).toEqual(["dot_s2", "dot_s3"]);
    expect(await error(h, "/api/v1/dots?role=boss", 400)).toContain("role 只能是 chief、specialist");
    expect(await error(h, "/api/v1/dots?status=sleeping", 400)).toContain("status");
  });

  it("层级图：总 Dot 和它下发的在办单、专业 Dot 和它办理的在办单、没归档的 Agent、没有 Dot 的 Agent", async () => {
    const h = await makeHarness();
    seed(h);
    const tree = await json<DotHierarchy>(h, "/api/v1/dots/hierarchy");
    expect(tree.chief).toEqual({
      id: "dot_c",
      name: "总",
      role: "chief",
      status: "idle",
      toolsetVersion: 2,
      workOrders: [
        { id: "wo_1", title: "首页", status: "working", origin: "dot", dotId: "dot_s1", issuerDotId: "dot_c" },
        { id: "wo_2", title: "登录", status: "submitted", origin: "dot", dotId: "dot_s1", issuerDotId: "dot_c" },
      ],
      agents: [],
    });
    expect(tree.specialists.map((d) => d.id)).toEqual(["dot_s1", "dot_s2", "dot_s3"]);
    const s1 = tree.specialists[0]!;
    // 结束了的 wo_4 不在；归档的 ag_3 不在；ag_2 是交接过来（takenOverAt 有值）、没挂任务单的
    expect(s1.workOrders.map((w) => w.id)).toEqual(["wo_1", "wo_2"]);
    expect(s1.agents).toEqual([
      { id: "ag_1", title: "a1", status: "running", workOrderId: "wo_1", untracked: false },
      { id: "ag_2", title: "a2", status: "idle", workOrderId: null, untracked: true },
    ]);
    const s2 = tree.specialists[1]!;
    expect(s2).toMatchObject({ status: "paused", toolsetVersion: 1, agents: [] });
    expect(s2.workOrders).toEqual([{ id: "wo_3", title: "接口", status: "input_required", origin: "user", dotId: "dot_s2", issuerDotId: null }]);
    expect(tree.specialists[2]).toMatchObject({ toolsetVersion: null, workOrders: [], agents: [] });
    expect(tree.unownedAgents).toEqual([{ id: "ag_4", title: "a4", status: "running", workOrderId: null, untracked: false }]);
  });

  it("层级图：没有总 Dot 时 chief 为 null；什么都没有时都是空的", async () => {
    const h = await makeHarness();
    expect(await json(h, "/api/v1/dots/hierarchy")).toEqual({ chief: null, specialists: [], unownedAgents: [] });
    h.store.append({ type: "dot.created", payload: ent<Dot>({ id: "dot_m1", name: "m1", status: "idle", currentSessionId: null }) } as EventBody);
    const tree = await json<DotHierarchy>(h, "/api/v1/dots/hierarchy");
    expect(tree.chief).toBeNull();
    expect(tree.specialists.map((d) => [d.id, d.role])).toEqual([["dot_m1", "specialist"]]);
  });
});

describe("G 块：任务单", () => {
  it("/work-orders 按 issuerDotId、origin 筛选，参数都校验", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/work-orders?issuerDotId=dot_c"))).toEqual(["wo_1", "wo_2", "wo_4"]);
    expect(ids(await json(h, "/api/v1/work-orders?origin=user"))).toEqual(["wo_3", "wo_5"]);
    expect(ids(await json(h, "/api/v1/work-orders?origin=dot&status=submitted,working"))).toEqual(["wo_1", "wo_2"]);
    expect(ids(await json(h, "/api/v1/work-orders?dotId=dot_s2&origin=dot"))).toEqual([]);
    expect(await error(h, "/api/v1/work-orders?origin=chief", 400)).toContain("origin 只能是 user、dot");
    expect(await error(h, "/api/v1/work-orders?status=done", 400)).toContain("status");
    expect(await error(h, `/api/v1/work-orders?issuerDotId=${"x".repeat(201)}`, 400)).toContain("issuerDotId");
    expect(await error(h, `/api/v1/work-orders?dotId=a${encodeURIComponent("\n")}b`, 400)).toContain("dotId");
  });

  it("/work-orders/:id 返回详情：任务单字段在最外层，加上名下的 Agent、信息搜集任务、相关的 Dot 消息", async () => {
    const h = await makeHarness();
    seed(h);
    const d = await json<WorkOrderDetail>(h, "/api/v1/work-orders/wo_1");
    expect(d).toMatchObject({ id: "wo_1", dotId: "dot_s1", status: "working", origin: "dot", issuerDotId: "dot_c", forwardedReports: [], stall: { count: 0 } });
    expect(d.agents.map((a) => a.id)).toEqual(["ag_1"]);
    expect(d.infoTasks.map((t) => t.id)).toEqual(["inf_2"]);
    // 按时间先后，不按编号
    expect(d.dotMails.map((m) => m.id)).toEqual(["dml_b", "dml_a"]);
    // 归档的 Agent 也算名下的
    expect((await json<WorkOrderDetail>(h, "/api/v1/work-orders/wo_4")).agents.map((a) => a.id)).toEqual(["ag_3"]);
    expect(await json<WorkOrderDetail>(h, "/api/v1/work-orders/wo_3")).toMatchObject({ agents: [], infoTasks: [], dotMails: [] });
    expect(await error(h, "/api/v1/work-orders/nope", 404)).toContain("任务单 nope 不存在");
  });
});

describe("G 块：Agent 的新筛选", () => {
  it("owner=none 是没有 Dot 的；untracked=1 是交接过来、没挂任务单、没归档的；可以和 status 一起用", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/agents?owner=none"))).toEqual(["ag_4", "ag_5"]);
    expect(ids(await json(h, "/api/v1/agents?owner=none&status=running"))).toEqual(["ag_4"]);
    // ag_6 交接过来、没挂任务单，但已经归档：不算（和状态板、层级图、adoptAgentIds 一致）
    expect(ids(await json(h, "/api/v1/agents?untracked=1"))).toEqual(["ag_2"]);
    expect(ids(await json(h, "/api/v1/agents?untracked=1&status=archived"))).toEqual([]);
    expect(ids(await json(h, "/api/v1/agents?untracked=1&dotId=dot_s1"))).toEqual(["ag_2"]);
    expect(ids(await json(h, "/api/v1/agents?untracked=1&status=idle,running"))).toEqual(["ag_2"]);
    // M1 的筛选照旧
    expect(ids(await json(h, "/api/v1/agents?dotId=dot_s1&workOrderId=wo_1"))).toEqual(["ag_1"]);
  });

  it("新筛选的参数不对、互相矛盾时 400", async () => {
    const h = await makeHarness();
    seed(h);
    expect(await error(h, "/api/v1/agents?owner=dot_s1", 400)).toContain("owner 只能是 none");
    expect(await error(h, "/api/v1/agents?owner=none,none", 400)).toContain("owner 只能写一个值");
    expect(await error(h, "/api/v1/agents?untracked=true", 400)).toContain("untracked 只能是 1");
    expect(await error(h, "/api/v1/agents?untracked=0", 400)).toContain("untracked");
    expect(await error(h, "/api/v1/agents?owner=none&dotId=dot_s1", 400)).toContain("owner=none 不能和 dotId 一起用");
    expect(await error(h, "/api/v1/agents?owner=none&untracked=1", 400)).toContain("不能一起用");
    expect(await error(h, "/api/v1/agents?untracked=1&workOrderId=wo_1", 400)).toContain("untracked=1 不能和 workOrderId 一起用");
    expect(await error(h, "/api/v1/agents?status=zombie", 400)).toContain("status");
    const many = Array.from({ length: 101 }, (_, i) => `ag_${i}`).join(",");
    expect(await error(h, `/api/v1/agents?dotId=${many}`, 400)).toContain("最多列 100 个");
  });
});

describe("G 块：Dot 消息", () => {
  it("dotId 匹配发件方或收件方，按时间先后；也能按任务单、种类筛", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/dot-mails"))).toEqual(["dml_b", "dml_a", "dml_c"]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_s1"))).toEqual(["dml_b", "dml_a"]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_c"))).toEqual(["dml_b", "dml_a", "dml_c"]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_s2"))).toEqual(["dml_c"]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_c&workOrderId=wo_1"))).toEqual(["dml_b", "dml_a"]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_c&kind=help"))).toEqual(["dml_a", "dml_c"]);
    expect(ids(await json(h, "/api/v1/dot-mails?workOrderId=wo_3"))).toEqual([]);
    expect(ids(await json(h, "/api/v1/dot-mails?dotId=dot_s1,dot_s2"))).toEqual(["dml_b", "dml_a", "dml_c"]);
    expect(await error(h, "/api/v1/dot-mails?kind=spam", 400)).toContain("kind 只能是 help、notice");
  });
});

describe("G 块：信息搜集任务", () => {
  it("列表按登记先后，能按 Dot、状态、模式、任务单筛；详情；不存在的 404", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/info-tasks"))).toEqual(["inf_2", "inf_1", "inf_3"]);
    expect(ids(await json(h, "/api/v1/info-tasks?dotId=dot_s1"))).toEqual(["inf_2", "inf_3"]);
    expect(ids(await json(h, "/api/v1/info-tasks?status=queued,running"))).toEqual(["inf_2", "inf_3"]);
    expect(ids(await json(h, "/api/v1/info-tasks?mode=local"))).toEqual(["inf_1"]);
    expect(ids(await json(h, "/api/v1/info-tasks?workOrderId=wo_1"))).toEqual(["inf_2"]);
    expect(await error(h, "/api/v1/info-tasks?status=done", 400)).toContain("status");
    expect(await error(h, "/api/v1/info-tasks?mode=both", 400)).toContain("mode 只能是 local、web");
    expect((await json<InfoTask>(h, "/api/v1/info-tasks/inf_1")).mode).toBe("local");
    expect(await error(h, "/api/v1/info-tasks/nope", 404)).toContain("信息搜集任务 nope 不存在");
  });

  const LOG = [
    JSON.stringify({ seq: 1, at: at(50), tool: "web_search", params: { query: "OpenDots" }, resultChars: 120, durationMs: 300, outbound: true, error: null }),
    JSON.stringify({ seq: 2, at: at(51), tool: "fetch_url", params: { url: "https://example.com/" }, resultChars: 5000, durationMs: 900, outbound: true, error: null }),
    "",
    JSON.stringify({ seq: 3, at: at(52), tool: "fetch_url", params: { url: "https://example.com/x" }, resultChars: 0, durationMs: 10, outbound: true, error: "超时" }),
    JSON.stringify({ seq: 4, at: at(53), tool: "submit_result", params: {}, resultChars: 0, durationMs: 1, outbound: false, error: null }),
    // 正在写的最后一行
    '{"seq":5,"at":',
  ].join("\n");

  it("工具调用记录：按 seq 分页，外发的带 outbound；没写完的行跳过", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    h.files.set(resolve("/data/info/inf_2/log.jsonl"), LOG);
    type Page = { items: InfoLogEntry[]; nextCursor: string | null };
    const all = await json<Page>(h, "/api/v1/info-tasks/inf_2/log");
    expect(all.items.map((e) => [e.seq, e.tool, e.outbound])).toEqual([
      [1, "web_search", true],
      [2, "fetch_url", true],
      [3, "fetch_url", true],
      [4, "submit_result", false],
    ]);
    expect(all.items[2]).toEqual({ seq: 3, at: at(52), tool: "fetch_url", params: { url: "https://example.com/x" }, resultChars: 0, durationMs: 10, outbound: true, error: "超时" });
    expect(all.nextCursor).toBeNull();
    const p1 = await json<Page>(h, "/api/v1/info-tasks/inf_2/log?limit=2");
    expect(p1.items.map((e) => e.seq)).toEqual([1, 2]);
    expect(p1.nextCursor).toBe("2");
    const p2 = await json<Page>(h, `/api/v1/info-tasks/inf_2/log?limit=2&after=${p1.nextCursor}`);
    expect(p2.items.map((e) => e.seq)).toEqual([3, 4]);
    // 正好取完：没有下一页
    expect(p2.nextCursor).toBeNull();
    expect((await json<Page>(h, "/api/v1/info-tasks/inf_2/log?after=4")).items).toEqual([]);
    expect(await error(h, "/api/v1/info-tasks/inf_2/log?limit=0", 400)).toContain("limit");
    expect(await error(h, "/api/v1/info-tasks/inf_2/log?after=x", 400)).toContain("after");
  });

  it("工具调用记录：logFile 为空时到 infoDir/<编号>/ 下找；还没有记录时返回空列表，任务不存在才 404", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    h.files.set(resolve("/data/info/inf_3/log.jsonl"), JSON.stringify({ tool: "fetch_url", params: { url: "https://a.example/" }, outbound: true }));
    const page = await json<{ items: InfoLogEntry[] }>(h, "/api/v1/info-tasks/inf_3/log");
    expect(page.items).toEqual([{ seq: 1, at: "", tool: "fetch_url", params: { url: "https://a.example/" }, resultChars: 0, durationMs: 0, outbound: true, error: null }]);
    // 文件还没有（任务还没开始）：空列表，不是 404（和网页的约定）
    expect(await json(h, "/api/v1/info-tasks/inf_1/log")).toEqual({ items: [], nextCursor: null });
    expect(await error(h, "/api/v1/info-tasks/nope/log", 404)).toContain("不存在");
    // 没有 infoDir：读不到文件，也是空列表
    const bare = await makeHarness();
    seed(bare);
    bare.files.set(resolve("/data/info/inf_2/log.jsonl"), LOG);
    expect(await json(bare, "/api/v1/info-tasks/inf_2/log")).toEqual({ items: [], nextCursor: null });
    expect(await json(bare, "/api/v1/info-tasks/inf_3/log")).toEqual({ items: [], nextCursor: null });
    expect(await error(bare, "/api/v1/info-tasks/nope/log", 404)).toContain("不存在");
  });

  it("工具调用记录：logFile 越出 info/ 时不读，当成还没有记录", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    h.store.append({
      type: "info_task.updated",
      payload: ent<InfoTask>({ id: "inf_x", dotId: "dot_s1", workOrderId: null, mode: "web", status: "running", logFile: "info/../outputs/log.jsonl", createdAt: at(43) }),
    } as EventBody);
    const read: string[] = [];
    const base = h.deps.readTextFile;
    h.deps.readTextFile = async (p) => {
      read.push(p);
      return base(p);
    };
    h.files.set(resolve("/data/outputs/log.jsonl"), LOG);
    expect(await json(h, "/api/v1/info-tasks/inf_x/log")).toEqual({ items: [], nextCursor: null });
    expect(await error(h, "/api/v1/info-tasks/inf_x/pages/1", 404)).toContain("没有第 1 页");
    expect(read).toEqual([]);
  });

  it("抓到的网页：按 JSON 返回 url、title、markdown，HTML 原样当文字，带 CSP 和 nosniff", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    const evil = '<script>alert(1)</script><a href="javascript:alert(2)">x</a>';
    // inf_2 的 logFile 是 core 写的相对路径 info/inf_2/log.jsonl，按数据目录 /data 解析
    h.files.set(resolve("/data/info/inf_2/pages/1.md"), formatInfoPageFile({ url: "https://example.com/", title: "示例 --> 标题", markdown: `# 标题\n\n${evil}` }));
    const res = await h.request("GET", "/api/v1/info-tasks/inf_2/pages/1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect((await res.json()) as InfoPage).toEqual({ n: 1, url: "https://example.com/", title: "示例 --> 标题", markdown: `# 标题\n\n${evil}` });
    // 没有说明行的文件：整个当正文
    h.files.set(resolve("/data/info/inf_2/pages/2.md"), "只有正文");
    expect(await json<InfoPage>(h, "/api/v1/info-tasks/inf_2/pages/2")).toEqual({ n: 2, url: "", title: "", markdown: "只有正文" });
    expect(await error(h, "/api/v1/info-tasks/inf_2/pages/3", 404)).toContain("没有第 3 页");
    // logFile 为空时到 infoDir 下找
    h.files.set(resolve("/data/info/inf_3/pages/1.md"), formatInfoPageFile({ url: "https://b.example/", title: "B", markdown: "b" }));
    expect(await json<InfoPage>(h, "/api/v1/info-tasks/inf_3/pages/1")).toMatchObject({ url: "https://b.example/", markdown: "b" });
  });

  it("抓到的网页：元数据单放在 pages/<n>.json 时（运行器的写法），网址取 finalUrl、title 取它，.md 整个是正文", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    h.files.set(resolve("/data/info/inf_3/pages/1.md"), "# 原文\n\n<img src=x onerror=alert(1)>");
    h.files.set(resolve("/data/info/inf_3/pages/1.json"), JSON.stringify({ n: 1, url: "https://c.example/", finalUrl: "https://c.example/final", title: "C", contentType: "text/html" }));
    const res = await h.request("GET", "/api/v1/info-tasks/inf_3/pages/1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await res.json()) as InfoPage).toEqual({ n: 1, url: "https://c.example/final", title: "C", markdown: "# 原文\n\n<img src=x onerror=alert(1)>" });
    // 只有元数据、没有正文：还是 404
    h.files.set(resolve("/data/info/inf_3/pages/2.json"), JSON.stringify({ url: "https://d.example/", title: "D" }));
    expect(await error(h, "/api/v1/info-tasks/inf_3/pages/2", 404)).toContain("没有第 2 页");
  });

  it("存下的网页列表：只列 pages/ 里实际有正文的编号（抓取失败占了编号但没存的不列），从小到大；url、title 取元数据文件", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    // 第 1、3 次抓取失败（占了编号、计入 pagesFetched，但没存网页）；第 2、4 次存下了；第 10 页只有正文、没有元数据
    h.files.set(resolve("/data/info/inf_2/pages/2.md"), "二");
    h.files.set(resolve("/data/info/inf_2/pages/2.json"), JSON.stringify({ n: 2, url: "https://a.example/", finalUrl: "https://a.example/final", title: "A" }));
    h.files.set(resolve("/data/info/inf_2/pages/10.md"), "十");
    h.files.set(resolve("/data/info/inf_2/pages/4.md"), "四");
    h.files.set(resolve("/data/info/inf_2/pages/4.json"), JSON.stringify({ n: 4, url: "https://b.example/", finalUrl: "https://b.example/", title: "B" }));
    // 不算网页的：只有元数据、编号不对、改写用的临时文件
    h.files.set(resolve("/data/info/inf_2/pages/5.json"), JSON.stringify({ n: 5, url: "https://c.example/", title: "C" }));
    for (const name of ["0.md", "01.md", "x.md", "3.md.purge-1.tmp", "1.txt"]) h.files.set(resolve(`/data/info/inf_2/pages/${name}`), "?");
    h.files.set(resolve("/data/info/inf_2/log.jsonl"), LOG);
    const listed = await json<{ items: InfoPageSummary[]; nextCursor: null }>(h, "/api/v1/info-tasks/inf_2/pages");
    expect(listed).toEqual({
      items: [
        { n: 2, url: "https://a.example/final", title: "A" },
        { n: 4, url: "https://b.example/", title: "B" },
        { n: 10, url: "", title: "" },
      ],
      nextCursor: null,
    });
    // 列出来的每一页都读得到
    for (const { n } of listed.items) expect((await h.request("GET", `/api/v1/info-tasks/inf_2/pages/${n}`)).status, String(n)).toBe(200);
    // 还没有网页（目录都没有）、没给 infoDir：空列表；任务不存在才 404
    expect(await json(h, "/api/v1/info-tasks/inf_3/pages")).toEqual({ items: [], nextCursor: null });
    const bare = await makeHarness();
    seed(bare);
    bare.files.set(resolve("/data/info/inf_2/pages/2.md"), "二");
    expect(await json(bare, "/api/v1/info-tasks/inf_2/pages")).toEqual({ items: [], nextCursor: null });
    expect(await error(h, "/api/v1/info-tasks/nope/pages", 404)).toContain("不存在");
  });

  it("存下的网页列表：logFile 越出 info/ 时不列那个目录", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    h.store.append({
      type: "info_task.updated",
      payload: ent<InfoTask>({ id: "inf_x", dotId: "dot_s1", workOrderId: null, mode: "web", status: "running", logFile: "info/../outputs/log.jsonl", createdAt: at(43) }),
    } as EventBody);
    h.files.set(resolve("/data/outputs/pages/1.md"), "不该被列出来");
    const listed: string[] = [];
    const base = h.deps.listDir!;
    h.deps.listDir = async (dir) => {
      listed.push(dir);
      return base(dir);
    };
    expect(await json(h, "/api/v1/info-tasks/inf_x/pages")).toEqual({ items: [], nextCursor: null });
    expect(listed).toEqual([]);
  });

  it("网页的页号必须是正整数，任务必须存在，不拿参数拼路径", async () => {
    const h = await makeHarness({ infoDir: "/data/info" });
    seed(h);
    const read: string[] = [];
    const base = h.deps.readTextFile;
    h.deps.readTextFile = async (p) => {
      read.push(p);
      return base(p);
    };
    for (const n of ["0", "-1", "1.5", "01", "abc", "1e3", "9999999999", "..%2F..%2Flog.jsonl", "1%00"]) {
      expect(await error(h, `/api/v1/info-tasks/inf_2/pages/${n}`, 400), n).toContain("页号必须是正整数");
    }
    // 网址里的 %2e%2e 在解析网址时就被当成 ..，落不到这个接口上
    expect((await h.request("GET", "/api/v1/info-tasks/inf_2/pages/%2e%2e")).status).toBe(404);
    expect(await error(h, "/api/v1/info-tasks/nope/pages/1", 404)).toContain("不存在");
    expect(await error(h, `/api/v1/info-tasks/${encodeURIComponent("../inf_2")}/pages/1`, 404)).toContain("不存在");
    expect(read).toEqual([]);
  });
});
