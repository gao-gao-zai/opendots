// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn, report, question } from "./helpers.ts";

test("B5: answering a message-capability question while the agent is stopping resurrects it after the stop", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  const a = boot(s, agentId);
  s.run("process", { type: "process.started", payload: { processId: "prc_x", ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 1, startedAtOs: "x", commandLine: "codex", container: "c" } });
  s.ingest(agentId, { type: "request.updated", turnId: a.currentTurnId, request: question("req:codex:q:1:1") });
  report(s, agentId);
  endTurn(s, agentId);
  expect(s.get("requests", "req:codex:q:1:1").responseCapability).toBe("message");
  expect(s.get("agents", agentId).status).toBe("completed");
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
  expect(s.get("agents", agentId).status).toBe("stopping");
  const r = s.try("dot", { type: "request.respond", payload: { requestId: "req:codex:q:1:1", by: "dot", text: "SQLite" } });
  s.run("process", { type: "process.exited", payload: { processId: "prc_x", exitCode: null, terminateReason: "stop" } });
  const after = s.get("agents", agentId);
  expect(after.status).toBe("stopped");
});
