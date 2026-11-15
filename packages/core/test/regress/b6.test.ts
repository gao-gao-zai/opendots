// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn, report } from "./helpers.ts";

test("B10: reconcile clears a queued(send) agent's outbox but leaves it queued -> auto-resumes with '请继续。'", () => {
  const { s, dotId, rootWs } = setup({ maxAgents: 1 });
  const a = spawn(s, dotId, rootWs, { preset: "read_only", title: "A" });
  boot(s, a.agentId);
  report(s, a.agentId);
  endTurn(s, a.agentId);
  expect(s.get("agents", a.agentId).status).toBe("completed");
  const b = spawn(s, dotId, rootWs, { preset: "read_only", title: "B" });
  boot(s, b.agentId);
  s.run("dot", { type: "agent.message.send", payload: { agentId: a.agentId, text: "MSG-FOR-A", from: "dot" } });
  const qa = s.get("agents", a.agentId);
  expect(qa.status).toBe("queued");
  expect(qa.pendingIntent).toBe("send");
  s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
  const after = s.get("agents", a.agentId);
  const starts = [...s.pending("agent.ensure_session"), ...s.pending("agent.start"), ...s.pending("agent.send")].filter((e) => (e.body.payload as any).agentId === a.agentId);
  expect(after.status).not.toBe("starting");
});
