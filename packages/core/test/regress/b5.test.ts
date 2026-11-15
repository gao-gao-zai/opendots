// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn } from "./helpers.ts";

test("B8: agent.start success processed after the unexpected exit marks a failed agent sessionLoaded=true; sends then fail forever", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  const start = s.one("agent.start");
  s.run("process", { type: "process.started", payload: { processId: "prc_x", ownerKind: "agent", ownerId: agentId, agentId, generation: 1, pid: 1, startedAtOs: "x", commandLine: "codex", container: "c" } });
  // process crashes; exit is processed before the executor's success result
  s.run("process", { type: "process.exited", payload: { processId: "prc_x", exitCode: 1 } });
  expect(s.get("agents", agentId).status).toBe("failed");
  s.succeed(start, { nativeThreadId: "thr", processId: "prc_x", headCommit: "c0" });
  const a = s.get("agents", agentId);
  for (let i = 0; i < 2; i++) {
    s.run("dot", { type: "agent.message.send", payload: { agentId, text: `msg ${i}`, from: "dot" } });
    const sends = s.pending("agent.send");
    const ens = s.pending("agent.ensure_session");
    if (sends.length) s.fail(sends[0]!, "Agent 进程不在", { failureKind: "no_session", message: "Agent 进程不在" });
    else if (ens.length) s.succeed(ens[0]!, { nativeThreadId: "thr", processId: "p2" });
    const b = s.get("agents", agentId);
  }
  expect(a.sessionLoaded).toBe(false);
});

test("B9: limited agent without resumeAt keeps a message forever after the account limit expires", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  boot(s, agentId);
  endTurn(s, agentId, "failed", { kind: "usage_limit", message: "limit" }); // no resetsAt known
  const a = s.get("agents", agentId);
  expect(a.status).toBe("limited");
  expect(a.limited!.resumeAt).toBeNull();
  // later another agent hits the limit with a known reset time
  const b = spawn(s, dotId, rootWs, { preset: "read_only", title: "读" });
  boot(s, b.agentId);
  s.ingest(b.agentId, { type: "limit.reached", resetsAt: "2026-01-01T02:00:00.000Z", message: "limit" });
  s.run("dot", { type: "agent.message.send", payload: { agentId, text: "额度好了就继续", from: "dot" } });
  expect(s.get("agents", agentId).status).toBe("limited");
  s.advance(2 * 3600_000);
  s.run("timer", { type: "account.limit_expired", payload: { accountId: "acc:codex:default", limitedUntil: "2026-01-01T02:00:00.000Z" } });
  const after = s.get("agents", agentId);
  expect(after.status).not.toBe("limited");
});
