// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { setup, spawn, boot, endTurn, report, worktree } from "./helpers.ts";

test("B13: schema-valid effect.result with a partial result object throws TypeError inside decide", () => {
  const { s, dotId, projectId } = setup();
  const ws = worktree(s, dotId, projectId);
  const { agentId } = spawn(s, dotId, ws);
  boot(s, agentId);
  report(s, agentId);
  endTurn(s, agentId);
  const cp = s.one("checkpoint.commit");
  let err: unknown = null;
  try { s.succeed(cp, { commit: "abc" } as any); } catch (e) { err = e; }
  expect(err).toBeNull();
});

test("B14: Dot actor with from:'user' / by:'user' skips the old-session check", () => {
  const { s, dotId, rootWs } = setup();
  const { agentId } = spawn(s, dotId, rootWs);
  boot(s, agentId);
  const r1 = s.try("dot", { type: "agent.message.send", payload: { agentId, text: "hi", from: "user" } }, "cmd:dot:dss_OLD:1:0");
  const r2 = s.try("dot", { type: "agent.stop", payload: { agentId, by: "user" } }, "cmd:dot:dss_OLD:1:1");
  const r3 = s.try("dot", { type: "agent.message.send", payload: { agentId, text: "hi", from: "dot" } }, "cmd:dot:dss_OLD:1:2");
  expect(r1.ok).toBe(false);
  expect(r2.ok).toBe(false);
  expect(r3.ok).toBe(false);
});
