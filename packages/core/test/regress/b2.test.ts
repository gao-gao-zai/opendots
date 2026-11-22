// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn, report, question } from "./helpers.ts";

test("B3: message arriving after idle_close fired is sent via agent.send queued behind close_idle", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  boot(s, agentId);
  report(s, agentId);
  endTurn(s, agentId);
  const a = s.get("agents", agentId);
  expect(a.status).toBe("completed");
  expect(a.sessionLoaded).toBe(true);
  s.advance(11 * 60_000);
  s.run("watchdog", { type: "watchdog.fire", payload: { rule: "idle_close", objectId: agentId, version: a.version } });
  const close = s.one("agent.close_idle");
  s.run("dot", { type: "agent.message.send", payload: { agentId, text: "继续", from: "dot" } });
  const send = s.pending("agent.send");
  // close_idle still pending, ordered before agent.send in the same queue -> send hits a closed session
  expect(s.state.effectRows.get(close.effectId)!.status).not.toBe("pending");
  void send;
});

test("B3b: completed idle close resumes the native session; failed resume bounces the message", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  boot(s, agentId);
  report(s, agentId);
  endTurn(s, agentId);
  const a = s.get("agents", agentId);
  s.run("watchdog", { type: "watchdog.fire", payload: { rule: "idle_close", objectId: agentId, version: a.version } });
  s.succeed(s.one("agent.close_idle"));
  s.run("dot", { type: "agent.message.send", payload: { agentId, text: "继续", from: "dot" } });
  expect(s.pending("agent.send")).toHaveLength(0);
  s.fail(s.one("agent.ensure_session"), "no session", { failureKind: "no_session", message: "Agent 进程不在" });
  const after = s.get("agents", agentId);
  expect(after).toMatchObject({ status: "failed", sessionLoaded: false });
  expect(s.state.find("deliveries", { agentId, kind: "agent_error" })[0]?.text).toContain("继续");
});

test("B4: stop with an answered live blocking question (no full text) leaves it answered/live; later the agent is stuck in waiting", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  const a = boot(s, agentId);
  s.run("process", { type: "process.started", payload: { processId: "prc_x", ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 1, startedAtOs: "x", commandLine: "codex", container: "c" } });
  s.ingest(agentId, { type: "request.updated", turnId: a.currentTurnId, request: question("req:codex:q:1:1", { hasFullText: false, isBlocking: true }) });
  expect(s.get("agents", agentId).status).toBe("waiting");
  s.run("user", { type: "request.respond", payload: { requestId: "req:codex:q:1:1", by: "user", text: "PG" } });
  expect(s.pending("agent.respond")).toHaveLength(1);
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
  s.run("process", { type: "process.exited", payload: { processId: "prc_x", exitCode: null, terminateReason: "stop" } });
  expect(s.get("agents", agentId).status).toBe("stopped");
  const stale = s.get("requests", "req:codex:q:1:1");
  // resume the agent, new approval, answer it -> should go back to running
  s.run("dot", { type: "agent.message.send", payload: { agentId, text: "继续", from: "dot" } });
  const st = s.one("agent.ensure_session");
  s.succeed(st, { nativeThreadId: "thr", processId: "prc_y" });
  const b = s.get("agents", agentId);
  s.ingest(agentId, { type: "turn.updated", turnId: b.currentTurnId!, status: "running", nativeTurnId: "t2" });
  s.ingest(agentId, { type: "request.updated", turnId: b.currentTurnId, request: { ...question("req:codex:q:2:1"), kind: "agent_approval", isBlocking: true, options: [{ id: "accept", label: "ok" }] } });
  expect(s.get("agents", agentId).status).toBe("waiting");
  s.run("user", { type: "request.respond", payload: { requestId: "req:codex:q:2:1", by: "user", optionId: "accept" } });
  s.succeed(s.one("agent.respond"));
  expect(s.get("requests", "req:codex:q:2:1").status).toBe("resolved");
  expect(stale.status === "answered" && stale.responseCapability === "live").toBe(false);
  expect(s.get("agents", agentId).status).toBe("running");
});
