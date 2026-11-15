// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn, report } from "./helpers.ts";

function approveInit(s: any, projectId: string) {
  s.run("user", { type: "command_config.propose", payload: { projectId, kind: "init", name: "install", commandLine: "pnpm install" } });
  const cfgReq = s.state.find("requests", { kind: "command_config_approval" }).at(-1)!;
  s.run("user", { type: "request.respond", payload: { requestId: cfgReq.id, by: "user", optionId: "approve" } });
}

test("B6: stopping a failed agent (not waiting for init) cancels the user's workspace reinit", () => {
  const { s, dotId, projectId } = setup();
  approveInit(s, projectId);
  const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree" } }).result as { workspaceId: string };
  const { agentId } = spawn(s, dotId, r.workspaceId);
  s.succeed(s.one("workspace.create_worktree"), { path: "/data/wt/1", branch: "opendots/x", headCommit: "b" });
  s.succeed(s.one("workspace.init"), { status: "failed", results: [], message: "boom" });
  expect(s.get("agents", agentId).status).toBe("failed");
  s.run("user", { type: "workspace.reinit", payload: { workspaceId: r.workspaceId } });
  expect(s.get("workspaces", r.workspaceId).status).toBe("initializing");
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
  const ws = s.get("workspaces", r.workspaceId);
  expect(ws.status).toBe("initializing");
});

test("B7: stopping a finishing agent with a not-yet-started check leaves the CheckRun 'running' forever", () => {
  const { s, dotId, projectId } = setup();
  s.run("user", { type: "command_config.propose", payload: { projectId, kind: "check", name: "test", commandLine: "pnpm test" } });
  const cfgReq = s.state.find("requests", { kind: "command_config_approval" })[0]!;
  s.run("user", { type: "request.respond", payload: { requestId: cfgReq.id, by: "user", optionId: "approve" } });
  const { agentId } = spawn(s, dotId, s.state.find("workspaces", { kind: "project_root" })[0]!.id);
  const a = boot(s, agentId);
  s.run("process", { type: "process.started", payload: { processId: "prc_x", ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 1, startedAtOs: "x", commandLine: "codex", container: "c" } });
  report(s, agentId);
  endTurn(s, agentId);
  const f = s.get("agents", agentId).finishing!;
  expect(f.step).toBe(4);
  expect(s.pending("check_run.execute")).toHaveLength(1);
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
  s.run("process", { type: "process.exited", payload: { processId: "prc_x", exitCode: null, terminateReason: "stop" } });
  expect(s.get("agents", agentId).status).toBe("stopped");
  const cr = s.get("checkRuns", f.checkRunId!);
  expect(cr.status).toBe("cancelled");
});
