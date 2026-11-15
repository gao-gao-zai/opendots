// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 25（9.4，D-135 第 3 点）：Dot 派"完全访问"或联网的 Agent，即使没有超过它的权限上限，也先进收件箱等你批准；
// 批准后启动，拒绝后进入 stopped。Dot 自己处理不了这种审批。
import { afterEach, expect, test } from "vitest";
import type { Workspace } from "@opendots/contracts";
import { Scenario } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

async function setup(): Promise<{ sc: Scenario; ws: Workspace }> {
  s = await Scenario.create({
    script: async (sess) => {
      sess.message("开始干活");
      await sess.submitReport({ status: "done", summary: "干完了" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  // 上限放到"完全访问"：审批跟上限无关，派这两种 Agent 都要你批准。
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, permissionCeiling: "full_access" } });
  const r = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "approve" });
  await sc.until("worktree 建好", () => sc.get("workspaces", r.workspaceId).status === "ready");
  return { sc, ws: sc.get("workspaces", r.workspaceId) };
}

test("场景 25：派完全访问的 Agent：先进收件箱、不启动；你批准后启动并跑完，Dot 收到你的批准", async () => {
  const { sc, ws } = await setup();
  const spawned = await sc.dotTool<{ agentId: string; status: string; queuedReason: string; approvalRequestId: string }>("agent_spawn", {
    title: "整理系统配置",
    brief: "需要读写工作区以外的文件。完成后用 submit_report 汇报。",
    workspaceId: ws.id,
    preset: "full_access",
  });
  expect(spawned.status).toBe("queued");
  expect(spawned.queuedReason).toBe("spawn_approval");

  // 在收件箱里等你：说明了是完全访问，Agent 没开会话。
  const req = sc.get("requests", spawned.approvalRequestId);
  expect(req).toMatchObject({ kind: "spawn_approval", status: "pending", responseCapability: "platform", agentId: spawned.agentId });
  expect(req.title).toContain("完全访问");
  expect(sc.codex.sessions).toHaveLength(0);
  expect(sc.get("agents", spawned.agentId).status).toBe("queued");

  // Dot 不能替你批准。
  const self = await sc.try("dot", { type: "request.respond", payload: { requestId: req.id, by: "dot", optionId: "approve", text: null } });
  expect(self).toMatchObject({ status: "rejected", code: "forbidden" });
  expect(self.status === "rejected" ? self.message : "").toContain("只有你本人");
  await sc.settle();
  expect(sc.get("requests", req.id).status).toBe("pending");
  expect(sc.codex.sessions).toHaveLength(0);

  // 你批准：Agent 启动、跑完这一轮；会话按完全访问开。
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
  await sc.until("Agent 跑完这一轮", () => sc.get("agents", spawned.agentId).status === "completed");
  expect(sc.get("requests", req.id).status).toBe("resolved");
  expect(sc.codex.sessions).toHaveLength(1);
  expect(sc.codex.sessions[0]!.input.preset).toBe("full_access");
  const reply = sc.deliveries({ kind: "user_reply" }).filter((x) => x.attrs.request === req.id);
  expect(reply).toHaveLength(1);
  expect(reply[0]!.source).toBe("user");
  expect(reply[0]!.text).toContain("你批准了派出 Agent「整理系统配置」");
});

test("场景 25：派联网的 Agent：同样要批准；你拒绝后 Agent 进入 stopped、从没启动，Dot 收到你的拒绝", async () => {
  const { sc, ws } = await setup();
  const spawned = await sc.dotTool<{ agentId: string; status: string; approvalRequestId: string }>("agent_spawn", {
    title: "查文档",
    brief: "要上网查资料。完成后用 submit_report 汇报。",
    workspaceId: ws.id,
    preset: "workspace_write",
    network: true,
  });
  expect(spawned.status).toBe("queued");
  const req = sc.get("requests", spawned.approvalRequestId);
  expect(req.kind).toBe("spawn_approval");
  expect(req.title).toContain("联网");
  expect(req.title).not.toContain("完全访问");

  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "reject", text: "先别联网" } });
  await sc.until("Agent 进入 stopped", () => sc.get("agents", spawned.agentId).status === "stopped");

  const a = sc.get("agents", spawned.agentId);
  expect(a.stopReason).toContain("派活未获批准");
  expect(sc.codex.sessions).toHaveLength(0);
  expect(sc.find("agentTurns", { agentId: a.id })).toHaveLength(0);
  const reply = sc.deliveries({ kind: "user_reply" }).filter((x) => x.attrs.request === req.id);
  expect(reply).toHaveLength(1);
  expect(reply[0]!.text).toContain("你没有批准派出 Agent「查文档」，它已停止");
  expect(reply[0]!.text).toContain("先别联网");

  // 不联网、不是完全访问的 Agent 不用审批，直接启动。
  const plain = await sc.dotTool<{ agentId: string; approvalRequestId: string | null }>("agent_spawn", {
    title: "离线整理",
    brief: "只在工作区里改文件。完成后用 submit_report 汇报。",
    workspaceId: ws.id,
    preset: "workspace_write",
  });
  expect(plain.approvalRequestId).toBeNull();
  await sc.until("普通 Agent 跑完", () => sc.get("agents", plain.agentId).status === "completed");
  expect(sc.find("requests", { kind: "spawn_approval" })).toHaveLength(1);
});
