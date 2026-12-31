// SPDX-License-Identifier: GPL-3.0-or-later
import type { Agent } from "@opendots/contracts";
import { expect, it } from "vitest";
import { Draft } from "../src/draft.ts";
import { fairAgentOrder } from "../src/schedule.ts";
import { setup, spawn } from "./regress/helpers.ts";

it("rotates Dot and work-object queues while preserving FIFO inside each object, including after reload", () => {
  const { s, dotId, rootWs } = setup();
  const first = spawn(s, dotId, rootWs, { preset: "read_only" });
  const original = s.get("agents", first.agentId);
  const queued = (id: string, dot: string, order: string): Agent => ({ ...original, id, dotId: dot,
    workOrderId: order, status: "queued", queuedAt: s.now });
  const rows = [queued("a1", "a", "one"), queued("a2", "a", "one"), queued("a3", "a", "two"), queued("b1", "b", "three")];
  const order = () => fairAgentOrder(new Draft(s.state, { now: s.now, newId: kind => kind + "-unused" }), rows).map(a => a.id);
  expect(order()).toEqual(["a1", "b1", "a3", "a2"]);
  const prior = s.get("agentTurns", original.currentTurnId!);
  s.state.applyEvent({ type: "agent_turn.updated", payload: { ...prior, id: "last-a", agentId: "previous-a", dotId: "a", workOrderId: "one" } });
  expect(order()).toEqual(["b1", "a3", "a1", "a2"]);
  expect(order()).toEqual(["b1", "a3", "a1", "a2"]);
});

it("an optional project cap applies across its workspaces, preserves unrelated projects and clears with null", () => {
  const { s, dotId, rootWs } = setup({ maxAgents: 4 });
  s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgentsPerProject: 1 } } });
  const first = spawn(s, dotId, rootWs, { preset: "read_only" });
  const second = spawn(s, dotId, rootWs, { preset: "read_only" });
  expect(s.get("agents", first.agentId).status).not.toBe("queued");
  expect(s.get("agents", second.agentId)).toMatchObject({ status: "queued", queuedReason: "concurrency" });
  const other = s.run("user", { type: "project.create", payload: { name: "other", rootPath: "/tmp/other", isGitRepo: true, defaultBranch: "main" } }).result as { projectId: string; workspaceId: string };
  const dot = s.get("dots", dotId); s.state.applyEvent({ type: "dot.updated", payload: { ...dot, projectIds: [...dot.projectIds, other.projectId] } });
  const independent = spawn(s, dotId, other.workspaceId, { preset: "read_only" });
  expect(s.get("agents", independent.agentId).status).not.toBe("queued");
  s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgentsPerProject: null } } });
  expect(s.get("agents", second.agentId).status).not.toBe("queued");
  expect(s.state.settings().maxConcurrentAgents).toBe(4);
});

it("keeps all ten thousand work objects while sharing the first round across eight Dots", () => {
  const { s, dotId, rootWs } = setup();
  const template = s.get("agents", spawn(s, dotId, rootWs, { preset: "read_only" }).agentId);
  const rows = Array.from({length: 10_000}, (_, i) => ({ ...template, id: "agent-" + i, workOrderId: "work-" + i,
    dotId: "specialist-" + Math.min(7, Math.floor(i / 1250)), status: "queued" as const, queuedAt: s.now }));
  const ordered = fairAgentOrder(new Draft(s.state, { now: s.now, newId: kind => kind + "-unused" }), rows);
  expect(new Set(ordered.map(a => a.id)).size).toBe(rows.length);
  for (const i of [0, 8, rows.length - 8]) expect(new Set(ordered.slice(i, i + 8).map(a => a.dotId)).size).toBe(8);
});
