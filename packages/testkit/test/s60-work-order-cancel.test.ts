// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 60：你取消任务单（2.3）。Dot 被唤醒，收到一条平台通知，写明任务单已取消、名下的 Agent 各自怎样了；
// 在跑的 Agent 停下后另有一条"Agent 已停止"，不重复、不矛盾。
import { afterEach, expect, test } from "vitest";
import type { Workspace } from "@opendots/contracts";
import { Scenario, allText, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** Agent 的这一轮一直不结束（一直 running），由取消任务单来停。 */
const hold: TurnScript = (sess) => {
  sess.message("开始干活");
};

async function worktree(sc: Scenario): Promise<Workspace> {
  const r = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "cancel" });
  await sc.until("worktree 建好", () => sc.get("workspaces", r.workspaceId).status === "ready");
  return sc.get("workspaces", r.workspaceId);
}

/** Dot 收到的所有模型请求里，有没有出现过这段文字。 */
function dotSaw(sc: Scenario, text: string): boolean {
  return sc.model.requests.map(allText).join("\n").includes(text);
}

test("场景 60：取消没有 Agent 的任务单，Dot 被唤醒，收到平台通知", async () => {
  s = await Scenario.create();
  const sc = s;
  const wo = await sc.dotTool<{ workOrderId: string }>("work_order_open", { title: "写周报", description: "整理本周进展" });
  const before = sc.model.requests.length;

  await sc.run("user", { type: "work_order.cancel", payload: { workOrderId: wo.workOrderId, reason: "这周不用写了" } });
  await sc.settle();

  expect(sc.get("workOrders", wo.workOrderId).status).toBe("canceled");
  const notice = sc.one("deliveries", { kind: "platform_notice" });
  expect(notice).toMatchObject({ source: "platform", status: "delivered" });
  // Dot 被唤醒：又发了一次模型请求，里面带着这条通知。
  expect(sc.model.requests.length).toBeGreaterThan(before);
  expect(dotSaw(sc, "kind=platform_notice")).toBe(true);
  expect(dotSaw(sc, `work_order=${wo.workOrderId}`)).toBe(true);
  expect(dotSaw(sc, "用户取消了任务单「写周报」")).toBe(true);
  expect(dotSaw(sc, "原因：这周不用写了")).toBe(true);
  expect(sc.deliveries({ kind: "agent_stopped" })).toEqual([]);
});

test("场景 60：取消有在跑 Agent 的任务单：先收到取消通知，停下后收到一条\"Agent 已停止\"，然后归档", async () => {
  s = await Scenario.create({ script: hold });
  const sc = s;
  const ws = await worktree(sc);
  const wo = await sc.dotTool<{ workOrderId: string }>("work_order_open", { title: "加登录", description: "给网站加登录" });
  const { agentId } = await sc.dotTool<{ agentId: string }>("agent_spawn", {
    title: "写登录页",
    brief: "写登录页。完成后用 submit_report 汇报。",
    workspaceId: ws.id,
    preset: "workspace_write",
    workOrderId: wo.workOrderId,
  });
  await sc.until("Agent 在跑", () => sc.get("agents", agentId).status === "running");

  await sc.run("user", { type: "work_order.cancel", payload: { workOrderId: wo.workOrderId } });
  await sc.until("Agent 停下并归档", () => sc.get("agents", agentId).status === "archived");

  // 一条取消通知、一条"Agent 已停止"，没有别的重复消息。
  const notice = sc.one("deliveries", { kind: "platform_notice" });
  expect(notice.text).toContain(`${agentId}「写登录页」：正在停止`);
  expect(notice.text).toContain('另有一条"Agent 已停止"');
  const stopped = sc.one("deliveries", { kind: "agent_stopped" });
  expect(stopped.agentId).toBe(agentId);
  expect(stopped.text).toContain("用户取消了任务单");
  expect(sc.deliveries({ kind: "user_agent_action" })).toEqual([]);
  expect(notice.createdAt <= stopped.createdAt).toBe(true);
  expect([notice.status, stopped.status]).toEqual(["delivered", "delivered"]);
  expect(dotSaw(sc, "用户取消了任务单「加登录」")).toBe(true);
  expect(dotSaw(sc, "kind=agent_stopped")).toBe(true);
});
