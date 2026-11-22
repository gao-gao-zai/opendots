// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  Agent,
  AgentTurn,
  CheckRun,
  CommandConfig,
  Delivery,
  Dot,
  DotMessage,
  DotSession,
  EventBody,
  Item,
  Merge,
  Notification,
  Project,
  Request,
  WorkOrder,
  Workspace,
} from "@opendots/contracts";
import { COMMAND_ROUTES, READ_ROUTES } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { makeHarness, type Harness } from "./test-helpers.ts";

const AT = "2026-11-15T00:00:00.000Z";
// 测试只关心路由用到的字段，其余字段省略
const ent = <T>(o: Record<string, unknown>): T => ({ createdAt: AT, updatedAt: AT, ...o }) as T;

function seed(h: Harness): void {
  const ev = (type: string, payload: unknown) => h.store.append({ type, payload } as EventBody);
  ev("project.created", ent<Project>({ id: "prj_1", name: "p1" }));
  ev("project.created", ent<Project>({ id: "prj_2", name: "p2" }));
  ev("command_config.updated", ent<CommandConfig>({ id: "cfg_1", projectId: "prj_1", kind: "check", status: "active" }));
  ev("command_config.updated", ent<CommandConfig>({ id: "cfg_2", projectId: "prj_1", kind: "init", status: "pending" }));
  ev("command_config.updated", ent<CommandConfig>({ id: "cfg_3", projectId: "prj_2", kind: "check", status: "active" }));
  ev("workspace.updated", ent<Workspace>({ id: "ws_1", projectId: "prj_1", status: "ready", kind: "worktree", path: "/w/1" }));
  ev("workspace.updated", ent<Workspace>({ id: "ws_2", projectId: "prj_2", status: "ready", kind: "worktree", path: "/w/2" }));
  ev("dot.created", ent<Dot>({ id: "dot_1", name: "d1", status: "idle" }));
  ev("dot.created", ent<Dot>({ id: "dot_2", name: "d2", status: "paused" }));
  ev("dot_session.started", ent<DotSession>({ id: "dss_2", dotId: "dot_1", status: "active", startedAt: "2026-11-15T02:00:00.000Z" }));
  ev("dot_session.started", ent<DotSession>({ id: "dss_1", dotId: "dot_1", status: "ended", startedAt: "2026-11-15T01:00:00.000Z" }));
  ev("dot_session.started", ent<DotSession>({ id: "dss_9", dotId: "dot_2", status: "active", startedAt: AT }));
  for (let i = 0; i < 5; i++) {
    ev("dot.message.appended", ent<DotMessage>({ dotId: "dot_1", sessionId: "dss_2", ordinal: i, messageId: `m${i}`, role: "user", excluded: false }));
  }
  ev("delivery.updated", ent<Delivery>({ id: "dlv_1", dotId: "dot_1", status: "pending", kind: "report", agentId: "ag_1" }));
  ev("delivery.updated", ent<Delivery>({ id: "dlv_2", dotId: "dot_1", status: "delivered", kind: "user_message", agentId: null }));
  ev("delivery.updated", ent<Delivery>({ id: "dlv_3", dotId: "dot_2", status: "pending", kind: "report", agentId: null }));
  ev("work_order.updated", ent<WorkOrder>({ id: "wo_1", dotId: "dot_1", status: "working" }));
  ev("work_order.updated", ent<WorkOrder>({ id: "wo_2", dotId: "dot_1", status: "completed" }));
  ev("work_order.updated", ent<WorkOrder>({ id: "wo_3", dotId: "dot_2", status: "working" }));
  ev("agent.updated", ent<Agent>({ id: "ag_1", dotId: "dot_1", workOrderId: "wo_1", workspaceId: "ws_1", status: "running" }));
  ev("agent.updated", ent<Agent>({ id: "ag_2", dotId: "dot_1", workOrderId: "wo_1", workspaceId: "ws_1", status: "idle" }));
  ev("agent.updated", ent<Agent>({ id: "ag_3", dotId: "dot_2", workOrderId: null, workspaceId: "ws_2", status: "failed" }));
  ev("agent_turn.updated", ent<AgentTurn>({ id: "agt_2", agentId: "ag_1", ordinal: 1, report: null, reportFile: null }));
  ev(
    "agent_turn.updated",
    ent<AgentTurn>({
      id: "agt_1",
      agentId: "ag_1",
      ordinal: 0,
      report: { status: "done", summary: "好了", changes: "", openIssues: "", decisionsNeeded: "" },
      reportFile: "/data/reports/agt_1.md",
    }),
  );
  ev("agent_turn.updated", ent<AgentTurn>({ id: "agt_3", agentId: "ag_1", ordinal: 2, report: null, reportFile: "/data/reports/gone.md" }));
  for (let i = 0; i < 4; i++) {
    ev("item.updated", ent<Item>({ id: `itm_${i}`, agentId: "ag_1", ordinal: i, type: "command", outputTail: `tail ${i}`, outputFile: null }));
  }
  ev("item.updated", ent<Item>({ id: "itm:codex:ag_1:full", agentId: "ag_1", ordinal: 10, type: "command", outputTail: "tail", outputFile: "/data/outputs/full.txt" }));
  ev("item.updated", ent<Item>({ id: "itm_msg", agentId: "ag_1", ordinal: 11, type: "assistant_message", outputTail: null, outputFile: null }));
  ev("item.updated", ent<Item>({ id: "itm_other", agentId: "ag_2", ordinal: 0, type: "command", outputTail: "x", outputFile: null }));
  ev("request.updated", ent<Request>({ id: "req_1", status: "pending", kind: "approval", agentId: "ag_1", dotId: "dot_1" }));
  ev("request.updated", ent<Request>({ id: "req_2", status: "answered", kind: "question", agentId: "ag_1", dotId: "dot_1" }));
  ev("request.updated", ent<Request>({ id: "req_3", status: "expired", kind: "question", agentId: null, dotId: "dot_2" }));
  ev("notification.updated", ent<Notification>({ id: "ntf_1", status: "unread", kind: "info", dotId: "dot_1", agentId: null }));
  ev("notification.updated", ent<Notification>({ id: "ntf_2", status: "read", kind: "info", dotId: "dot_1", agentId: null }));
  ev(
    "check_run.updated",
    ent<CheckRun>({
      id: "chk_1",
      agentId: "ag_1",
      workspaceId: "ws_1",
      status: "failed",
      results: [
        { commandConfigId: "cfg_1", name: "test", commandLine: "pnpm test", status: "failed", exitCode: 1, durationMs: 5, outputTail: "FAIL tail", outputFile: "/data/outputs/chk_1_0.txt" },
        { commandConfigId: null, name: "lint", commandLine: "pnpm lint", status: "passed", exitCode: 0, durationMs: 1, outputTail: "ok", outputFile: null },
      ],
    }),
  );
  ev("merge.updated", ent<Merge>({ id: "mrg_1", projectId: "prj_1", dotId: "dot_1", status: "merged" }));
  ev("merge.updated", ent<Merge>({ id: "mrg_2", projectId: "prj_2", dotId: "dot_2", status: "conflict" }));
  h.files.set("/data/reports/agt_1.md", "汇报全文");
  h.files.set("/data/outputs/full.txt", "完整输出\n第二行");
  h.files.set("/data/outputs/chk_1_0.txt", "FAIL full output");
}

async function json<T = { items: { id: string }[]; nextCursor: string | null }>(h: Harness, path: string): Promise<T> {
  const res = await h.request("GET", path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}

const ids = (r: { items: { id: string }[] }) => r.items.map((x) => x.id);

describe("读接口", () => {
  it("系统信息和设置", async () => {
    const h = await makeHarness();
    expect((await json<{ version: string }>(h, "/api/v1/system")).version).toBe("0.1.0");
    expect(await json(h, "/api/v1/settings")).toEqual(h.store.settings());
  });

  it("项目、检查命令、工作区（含磁盘占用）", async () => {
    const h = await makeHarness({
      workspaceDiskUsage: async (ws) => {
        if (ws.id === "ws_2") throw new Error("du 失败");
        return 1234;
      },
    });
    seed(h);
    const projects = await json(h, "/api/v1/projects");
    expect(ids(projects)).toEqual(["prj_1", "prj_2"]);
    expect(projects.nextCursor).toBeNull();
    expect((await json<Project>(h, "/api/v1/projects/prj_1")).name).toBe("p1");
    expect(ids(await json(h, "/api/v1/projects/prj_1/command-configs"))).toEqual(["cfg_1", "cfg_2"]);
    expect(ids(await json(h, "/api/v1/projects/prj_1/command-configs?status=pending"))).toEqual(["cfg_2"]);
    const ws = await json<{ items: (Workspace & { diskUsageBytes: number | null })[] }>(h, "/api/v1/workspaces");
    expect(ws.items.map((w) => [w.id, w.diskUsageBytes])).toEqual([
      ["ws_1", 1234],
      ["ws_2", null],
    ]);
    expect(ids(await json(h, "/api/v1/workspaces?projectId=prj_2"))).toEqual(["ws_2"]);
  });

  it("没有磁盘占用函数时为 null", async () => {
    const h = await makeHarness();
    seed(h);
    const ws = await json<{ items: { diskUsageBytes: number | null }[] }>(h, "/api/v1/workspaces");
    expect(ws.items.every((w) => w.diskUsageBytes === null)).toBe(true);
  });

  it("Dot、会话、对话分页、投递", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/dots"))).toEqual(["dot_1", "dot_2"]);
    expect(ids(await json(h, "/api/v1/dots?status=paused"))).toEqual(["dot_2"]);
    expect((await json<Dot>(h, "/api/v1/dots/dot_2")).name).toBe("d2");
    expect(ids(await json(h, "/api/v1/dots/dot_1/sessions"))).toEqual(["dss_1", "dss_2"]);
    type Page = { items: DotMessage[]; nextCursor: string | null };
    const p1 = await json<Page>(h, "/api/v1/dots/dot_1/sessions/dss_2/messages?limit=2");
    expect(p1.items.map((m) => m.ordinal)).toEqual([0, 1]);
    expect(p1.nextCursor).toBe("1");
    const p2 = await json<Page>(h, `/api/v1/dots/dot_1/sessions/dss_2/messages?limit=2&after=${p1.nextCursor}`);
    expect(p2.items.map((m) => m.ordinal)).toEqual([2, 3]);
    const p3 = await json<Page>(h, "/api/v1/dots/dot_1/sessions/dss_2/messages?after=3");
    expect(p3.items.map((m) => m.ordinal)).toEqual([4]);
    expect(p3.nextCursor).toBeNull();
    // 会话不属于这个 Dot
    expect((await h.request("GET", "/api/v1/dots/dot_1/sessions/dss_9/messages")).status).toBe(404);
    expect(ids(await json(h, "/api/v1/dots/dot_1/deliveries"))).toEqual(["dlv_1", "dlv_2"]);
    expect(ids(await json(h, "/api/v1/dots/dot_1/deliveries?status=pending"))).toEqual(["dlv_1"]);
  });

  it("任务单和 Agent 的筛选（status 可以是逗号列表）", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/work-orders?dotId=dot_1"))).toEqual(["wo_1", "wo_2"]);
    expect(ids(await json(h, "/api/v1/work-orders?dotId=dot_1&status=working"))).toEqual(["wo_1"]);
    expect((await json<WorkOrder>(h, "/api/v1/work-orders/wo_3")).dotId).toBe("dot_2");
    expect(ids(await json(h, "/api/v1/agents"))).toEqual(["ag_1", "ag_2", "ag_3"]);
    expect(ids(await json(h, "/api/v1/agents?status=running,failed"))).toEqual(["ag_1", "ag_3"]);
    expect(ids(await json(h, "/api/v1/agents?dotId=dot_1&workOrderId=wo_1&status=idle"))).toEqual(["ag_2"]);
    expect((await json<Agent>(h, "/api/v1/agents/ag_3")).status).toBe("failed");
  });

  it("轮次、时间线分页、汇报全文", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/agents/ag_1/turns"))).toEqual(["agt_1", "agt_2", "agt_3"]);
    type Page = { items: Item[]; nextCursor: string | null };
    const p = await json<Page>(h, "/api/v1/agents/ag_1/items?limit=3");
    expect(p.items.map((i) => i.ordinal)).toEqual([0, 1, 2]);
    expect(p.nextCursor).toBe("2");
    const rest = await json<Page>(h, "/api/v1/agents/ag_1/items?after=2");
    expect(rest.items.map((i) => i.ordinal)).toEqual([3, 10, 11]);
    expect(rest.nextCursor).toBeNull();
    const rep = await json<{ report: { summary: string } | null; fullText: string | null }>(h, "/api/v1/agents/ag_1/turns/agt_1/report");
    expect(rep).toEqual({ report: expect.objectContaining({ summary: "好了" }), fullText: "汇报全文" });
    expect(await json(h, "/api/v1/agents/ag_1/turns/agt_2/report")).toEqual({ report: null, fullText: null });
    // 文件丢了：fullText 为 null
    expect(await json(h, "/api/v1/agents/ag_1/turns/agt_3/report")).toEqual({ report: null, fullText: null });
    expect((await h.request("GET", "/api/v1/agents/ag_2/turns/agt_1/report")).status).toBe(404);
  });

  it("命令输出：有文件读文件，没有退回尾部", async () => {
    const h = await makeHarness();
    seed(h);
    const full = await h.request("GET", `/api/v1/agents/ag_1/items/${encodeURIComponent("itm:codex:ag_1:full")}/output`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toContain("text/plain");
    expect(await full.text()).toBe("完整输出\n第二行");
    expect(await (await h.request("GET", "/api/v1/agents/ag_1/items/itm_2/output")).text()).toBe("tail 2");
    h.files.delete("/data/outputs/full.txt");
    expect(await (await h.request("GET", "/api/v1/agents/ag_1/items/itm:codex:ag_1:full/output")).text()).toBe("tail");
    expect((await h.request("GET", "/api/v1/agents/ag_1/items/itm_msg/output")).status).toBe(404);
    // 条目不属于这个 Agent
    expect((await h.request("GET", "/api/v1/agents/ag_1/items/itm_other/output")).status).toBe(404);
  });

  it("请求、通知、检查运行和输出、合并", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(h, "/api/v1/requests?status=pending"))).toEqual(["req_1"]);
    expect(ids(await json(h, "/api/v1/requests?status=pending,answered"))).toEqual(["req_1", "req_2"]);
    expect(ids(await json(h, "/api/v1/notifications?status=unread"))).toEqual(["ntf_1"]);
    expect((await json<CheckRun>(h, "/api/v1/check-runs/chk_1")).results).toHaveLength(2);
    expect(await (await h.request("GET", "/api/v1/check-runs/chk_1/output")).text()).toBe("FAIL full output");
    expect(await (await h.request("GET", "/api/v1/check-runs/chk_1/output?index=0")).text()).toBe("FAIL full output");
    expect(await (await h.request("GET", "/api/v1/check-runs/chk_1/output?index=1")).text()).toBe("ok");
    expect((await h.request("GET", "/api/v1/check-runs/chk_1/output?index=2")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/check-runs/chk_1/output?index=-1")).status).toBe(400);
    expect(ids(await json(h, "/api/v1/merges?projectId=prj_1"))).toEqual(["mrg_1"]);
    expect((await json<Merge>(h, "/api/v1/merges/mrg_2")).status).toBe("conflict");
  });

  it("不存在的返回 404 ApiError", async () => {
    const h = await makeHarness();
    seed(h);
    for (const p of [
      "/projects/nope",
      "/projects/nope/command-configs",
      "/dots/nope",
      "/dots/nope/sessions",
      "/dots/nope/deliveries",
      "/dots/nope/sessions/dss_2/messages",
      "/work-orders/nope",
      "/agents/nope",
      "/agents/nope/turns",
      "/agents/nope/items",
      "/agents/ag_1/items/nope/output",
      "/agents/ag_1/turns/nope/report",
      "/check-runs/nope",
      "/check-runs/nope/output",
      "/merges/nope",
    ]) {
      const res = await h.request("GET", `/api/v1${p}`);
      expect(res.status, p).toBe(404);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code, p).toBe("not_found");
    }
  });

  it("分页参数不对返回 400", async () => {
    const h = await makeHarness();
    seed(h);
    expect((await h.request("GET", "/api/v1/agents/ag_1/items?limit=0")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/agents/ag_1/items?limit=abc")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/agents/ag_1/items?after=1.5")).status).toBe(400);
    // 上限截到 1000
    expect((await h.request("GET", "/api/v1/agents/ag_1/items?limit=99999")).status).toBe(200);
  });

  it("READ_ROUTES 里的每条都注册了", async () => {
    const h = await makeHarness();
    seed(h);
    for (const r of READ_ROUTES) {
      if (r === "/events") continue;
      const res = await h.request("GET", `/api/v1${r.replace(/:([a-z]+)/gi, "x")}`);
      expect(await res.text(), r).not.toContain("没有这个接口");
    }
  });
});

describe("OpenAPI", () => {
  it("列出所有读写路由，并带上 zod 生成的结构", async () => {
    const h = await makeHarness();
    const doc = await json<{
      openapi: string;
      paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: { properties?: Record<string, unknown> } }> } }>>;
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
    }>(h, "/api/v1/openapi.json");
    expect(doc.openapi).toBe("3.1.0");
    for (const r of READ_ROUTES) {
      const p = r.replace(/:([A-Za-z]+)/g, "{$1}");
      expect(doc.paths[p]?.get, r).toBeDefined();
    }
    for (const r of COMMAND_ROUTES) {
      const p = r.path.replace(/:([A-Za-z]+)/g, "{$1}");
      expect(doc.paths[p]?.[r.method.toLowerCase()], `${r.method} ${r.path}`).toBeDefined();
    }
    expect(Object.keys(doc.components.schemas.Agent?.properties ?? {})).toContain("status");
    // 请求体去掉了路径参数和服务端补的字段
    const send = doc.paths["/agents/{id}/messages"]?.post?.requestBody?.content["application/json"]?.schema.properties ?? {};
    expect(Object.keys(send).sort()).toEqual(["commandId", "mode", "text", "workflowId", "workflowOperationId"]);
    const secret = doc.paths["/secrets/{name}"]?.put?.requestBody?.content["application/json"]?.schema.properties ?? {};
    expect(Object.keys(secret).sort()).toEqual(["commandId", "value"]);
    // 检查命令的运行时机（6.4）：实体和提议命令都带着。
    expect(Object.keys(doc.components.schemas.CommandConfig?.properties ?? {})).toContain("runOn");
    const propose = doc.paths["/projects/{id}/command-configs"]?.post?.requestBody?.content["application/json"]?.schema.properties ?? {};
    expect(Object.keys(propose)).toContain("runOn");
  });
});
