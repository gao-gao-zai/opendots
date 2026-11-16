// SPDX-License-Identifier: GPL-3.0-or-later
// 演示实例（e2e/demo-ui.ts）灌数据的冒烟测试：不起 Chrome，只灌一遍数据，经 HTTP（先配对拿 Cookie）和读模型核对
// 网页每一页要用的东西都在：3 个 Dot、各种状态的任务单、各种状态的 Agent、信息搜集、要你回复的请求、通知。
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startDemo, type Demo } from "../e2e/demo-ui/seed.ts";
import { demoShots } from "../e2e/demo-ui/shots.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let demo: Demo;
let cookie = "";

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`${demo.baseUrl}/api/v1${path}`, { headers: { cookie } });
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}

beforeAll(async () => {
  demo = await startDemo({ port: 0, staticDir: null });
  // 配对：一次性链接换会话 Cookie
  const res = await fetch(demo.pairingUrl(), { redirect: "manual" });
  expect(res.status).toBe(302);
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  expect(cookie).toMatch(/=/);
});

afterAll(async () => {
  await demo?.close();
});

describe("演示实例的数据", () => {
  it("3 个 Dot：一个总 Dot、两个专业 Dot，模型是假的供应商", async () => {
    const dots = (await api<{ items: { id: string; name: string; role: string; model: { provider: string; modelId: string } }[] }>("/dots")).items;
    expect(dots.map((d) => d.name).sort()).toEqual(["仓库管家", "总管", "文档编辑"].sort());
    expect(dots.filter((d) => d.role === "chief").map((d) => d.name)).toEqual(["总管"]);
    expect(new Set(dots.map((d) => d.model.provider))).toEqual(new Set(["demo-cloud"]));
  });

  it("任务单至少 5 张、状态各不相同：已提交、处理中、等决定、已完成、失败、已取消", async () => {
    const wos = (await api<{ items: { id: string; status: string; title: string }[] }>("/work-orders")).items;
    expect(wos.length).toBeGreaterThanOrEqual(5);
    const statuses = new Set(wos.map((w) => w.status));
    for (const s of ["submitted", "working", "input_required", "completed", "failed", "canceled"]) expect(statuses, s).toContain(s);
    // 处理中的那张有计划，等决定的那张有待决策的问题
    const working = demo.sc.get("workOrders", demo.ids.workOrders.currency);
    expect(working.status).toBe("working");
    expect(working.plan.length).toBe(4);
    expect(demo.sc.get("workOrders", demo.ids.workOrders.release).decisionsNeeded.length).toBeGreaterThan(0);
  });

  it("Agent：在跑、完成、失败、归档、等审批、等派活批准都有；在跑的那个时间线里有命令、文件改动、工具调用", async () => {
    const agents = (await api<{ items: { id: string; status: string }[] }>("/agents")).items;
    const statuses = new Set(agents.map((a) => a.status));
    for (const s of ["running", "completed", "failed", "archived", "waiting", "queued"]) expect(statuses, s).toContain(s);
    const items = demo.sc.find("items", { agentId: demo.ids.agents.currency });
    const types = new Set(items.map((i) => i.type));
    for (const t of ["command", "file_change", "tool_call", "assistant_message", "reasoning"]) expect(types, t).toContain(t);
    expect(items.some((i) => i.status === "in_progress")).toBe(true);
  });

  it("信息搜集：完成（带来源和抓到的网页）、在跑、失败、等批准", () => {
    const status = (id: string) => demo.sc.info.task(id).status;
    expect(status(demo.ids.infoTasks.cmb)).toBe("completed");
    expect(status(demo.ids.infoTasks.formatAmount)).toBe("running");
    expect(status(demo.ids.infoTasks.apps)).toBe("failed");
    expect(status(demo.ids.infoTasks.ecb)).toBe("awaiting_approval");
    expect(demo.sc.info.page(demo.ids.infoTasks.cmb, 1)).not.toBeNull();
    expect(demo.sc.info.task(demo.ids.infoTasks.cmb).result?.sources.length).toBe(3);
  });

  it("收件箱：派活批准、Agent 审批、联网信息搜集批准、Dot 的提问、建议新建 Dot 都在等你；通知有好几条", async () => {
    const reqs = (await api<{ items: { kind: string; status: string }[] }>("/requests?status=pending")).items;
    expect(new Set(reqs.map((r) => r.kind))).toEqual(new Set(["spawn_approval", "agent_approval", "info_approval", "dot_question", "dot_proposal"]));
    const notes = (await api<{ items: { kind: string }[] }>("/notifications")).items;
    expect(notes.length).toBeGreaterThanOrEqual(4);
  });

  it("时间看起来自然：最早的记录在几小时前，时钟已经推到现在", () => {
    expect(Math.abs(demo.clock.peekMs() - Date.now())).toBeLessThan(60_000);
    const first = Math.min(...demo.sc.find("workOrders", {}).map((w) => Date.parse(w.createdAt)));
    expect(Date.now() - first).toBeGreaterThan(3 * 60 * 60_000);
  });

  it("截图要走的页面都有编号（列表页和详情页）", () => {
    const shots = demoShots(demo.ids);
    expect(shots.length).toBeGreaterThan(20);
    for (const s of shots) expect(s.hash, s.name).not.toMatch(/undefined|null/);
  });
});
