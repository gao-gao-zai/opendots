// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn, report, deliveries, question } from "./helpers.ts";

test("B1: request.updated(resolved) for an unknown request crashes decide with a plain Error", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  const a = boot(s, agentId);
  let err: unknown = null;
  try {
    s.ingest(agentId, { type: "request.updated", turnId: a.currentTurnId, request: question("req:codex:x:1:77", { status: "resolved" }) });
  } catch (e) { err = e; }
  expect(err).toBeNull();
});

test("B2: reconcile drops the text of a pending agent.send without listing it to the Dot", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  boot(s, agentId);
  report(s, agentId);
  endTurn(s, agentId); // -> completed, session loaded
  expect(s.get("agents", agentId).status).toBe("completed");
  s.run("dot", { type: "agent.message.send", payload: { agentId, text: "MAGIC-UNSENT-TEXT", from: "dot" } });
  // agent.send is pending; outbox already cleared into the turn
  expect(s.pending("agent.send")).toHaveLength(1);
  expect(s.get("agents", agentId).outbox).toHaveLength(0);
  s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
  const notice = deliveries(s, dotId, "platform_notice").map((x: any) => x.text).join("\n");
  expect(s.get("agents", agentId).status).toBe("interrupted");
  expect(notice).toContain("MAGIC-UNSENT-TEXT");
});
