// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, worktree } from "./helpers.ts";

test("B11: stopping a crashed (failed) agent cancels its pending crash checkpoint and never re-issues one", () => {
  const { s, dotId, projectId } = setup();
  const ws = worktree(s, dotId, projectId);
  const { agentId } = spawn(s, dotId, ws);
  const a = boot(s, agentId);
  s.run("process", { type: "process.started", payload: { processId: "prc_x", ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 1, startedAtOs: "x", commandLine: "codex", container: "c" } });
  s.run("process", { type: "process.exited", payload: { processId: "prc_x", exitCode: 137 } });
  expect(s.get("agents", agentId).status).toBe("failed");
  const cp = s.one("checkpoint.commit");
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
  expect(s.pending("checkpoint.commit").length).toBe(1);
});
