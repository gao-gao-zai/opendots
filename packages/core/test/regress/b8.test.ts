// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn } from "./helpers.ts";

function approveInit(s: any, projectId: string) {
  s.run("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "install", commandLine: "pnpm install" } });
  const cfgReq = s.state.find("requests", { kind: "command_config_approval" }).at(-1)!;
  s.run("user", { type: "request.respond", payload: { requestId: cfgReq.id, by: "user", optionId: "approve" } });
}

test("B12: agent spawned while a cancelled init is still running stays queued forever on an init_failed workspace", () => {
  const { s, dotId, projectId } = setup();
  approveInit(s, projectId);
  const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree" } }).result as { workspaceId: string };
  const a1 = spawn(s, dotId, r.workspaceId, { title: "A1" });
  s.succeed(s.one("workspace.create_worktree"), { path: "/data/wt/1", branch: "opendots/x", headCommit: "b" });
  const init = s.one("workspace.init");
  s.state.setEffectStatus(init.effectId, "running", s.now); // executor picked it up
  s.run("user", { type: "agent.stop", payload: { agentId: a1.agentId, by: "user" } });
  expect(s.get("workspaces", r.workspaceId).status).toBe("initializing"); // waits for the cancelled result
  const a2 = spawn(s, dotId, r.workspaceId, { title: "A2", preset: "read_only" });
  expect(a2.status).toBe("queued");
  s.run("executor", { type: "effect.result", payload: { effectId: init.effectId, effectType: "workspace.init", outcome: "cancelled", result: null } });
  // 修复后：有 Agent 在等，被取消的初始化重新开始，而不是停在 init_failed 上一直排队。
  expect(s.get("workspaces", r.workspaceId).status).toBe("initializing");
  const again = s.pending("workspace.init");
  expect(again).toHaveLength(1);
  s.succeed(again[0]!, { status: "passed", results: [], message: null });
  expect(s.get("workspaces", r.workspaceId).status).toBe("ready");
  expect(s.get("agents", a2.agentId).status).toBe("starting");
});
