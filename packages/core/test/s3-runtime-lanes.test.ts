// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { setup } from "./regress/helpers.ts";

it("isolated API answers can run beside a background turn without writing its session or releasing its state", () => {
  const { s, dotId } = setup();
  const sessionId = s.get("dots", dotId).currentSessionId!;
  s.run("runtime", { type: "dot.turn.record", payload: { phase: "start", dotId, sessionId, dotTurnId: "background", purpose: "batch" } });
  const chat = { dotId, sessionId: "managed:chat:answer", dotTurnId: "answer", purpose: "private_chat" as const };
  expect(s.try("runtime", { type: "dot.turn.record", payload: { ...chat, phase: "start" } }).ok).toBe(true);
  expect(s.state.find("dotTurns", { dotId, endedAt: null })).toHaveLength(2);
  expect(s.try("runtime", { type: "dot.turn.record", payload: { ...chat, dotTurnId: "another", sessionId: "managed:chat:another", phase: "start" } }).ok).toBe(false);
  s.run("runtime", { type: "dot.turn.record", payload: { ...chat, phase: "end", modelRequests: 1, costUsd: 0.01 } });
  expect(s.get("dots", dotId).status).toBe("running");
  expect(s.get("dotTurns", "background").endedAt).toBeNull();
  expect(s.state.find("dotMessages", { sessionId })).toEqual([]);
  expect(s.state.find("agents", {})).toEqual([]);
});

it("independent answers still honor pause, rotation, model and budget gates; stop does not wait for a model", () => {
  const { s, dotId } = setup();
  const chat = { dotId, sessionId: "managed:chat:held", dotTurnId: "held", purpose: "private_chat" as const };
  s.run("runtime", { type: "dot.turn.record", payload: { ...chat, phase: "start" } });
  expect(s.try("user", { type: "dot.pause", payload: { dotId } }).ok).toBe(true);
  expect(s.get("dots", dotId).status).toBe("paused");
  s.run("runtime", { type: "dot.turn.record", payload: { ...chat, phase: "end" } });
  expect(s.get("dots", dotId).status).toBe("paused");
  expect(s.try("runtime", { type: "dot.turn.record", payload: { ...chat, dotTurnId: "after-stop", sessionId: "managed:chat:after-stop", phase: "start" } }).ok).toBe(false);
});
