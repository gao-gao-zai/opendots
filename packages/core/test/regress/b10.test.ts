// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn } from "./helpers.ts";

test("B15: limit_resume via agent.send (session still loaded) is lost on restart: agent becomes interrupted, not re-queued", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  boot(s, agentId);
  s.ingest(agentId, { type: "limit.reached", resetsAt: "2026-01-01T00:05:00.000Z", message: "limit" });
  endTurn(s, agentId, "failed", { kind: "usage_limit", message: "usage limit" });
  const a = s.get("agents", agentId);
  expect(a.status).toBe("limited");
  expect(a.sessionLoaded).toBe(true);
  s.advance(5 * 60_000);
  s.run("timer", { type: "account.limit_expired", payload: { accountId: "acc:codex:default", limitedUntil: "2026-01-01T00:05:00.000Z" } });
  s.run("timer", { type: "limit.resume_due", payload: { agentId, sinceSequence: a.limited!.sinceSequence } });
  const r = s.get("agents", agentId);
  s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now } });
  const after = s.get("agents", agentId);
  expect(["queued", "starting"]).toContain(after.status);
});
