// SPDX-License-Identifier: GPL-3.0-or-later
// S6 / W23 / A36: real CommandBus, SQLite, decide and persisted projections.
// There is deliberately no executor/onCommitted handler, native CLI, network,
// model or account access. Pending agent.start rows are evidence, never run.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, ID_PREFIX, type CommandBodyInput } from "@opendots/contracts";
import { decide, goalCost } from "@opendots/core";
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { CommandBus } from "./command-bus.ts";

const NOW = "2026-12-19T00:00:00.000Z";
const databases = new Set<Db>();
const directories: string[] = [];
afterEach(() => {
  for (const db of databases) db.close();
  databases.clear();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function open(file: string, batchSize: number) {
  const db = openDatabase(file);
  databases.add(db);
  const store = new SqliteStore(db);
  const errors: unknown[] = [];
  const bus = new CommandBus({ db, store, decide, batchSize,
    clock: { now: () => NOW, nowMs: () => Date.parse(NOW) },
    ids: { newId: kind => `${ID_PREFIX[kind]}_${randomUUID()}` },
    logger: { error: (message, detail) => errors.push([message, detail]) },
  });
  return { db, store, bus, errors };
}

function command(body: CommandBodyInput, commandId = "cmd:s6:" + randomUUID(), actor: Command["actor"] = "user") {
  return Command.parse({ commandId, actor, issuedAt: NOW, body });
}

async function fixture(batchSize: number) {
  const directory = mkdtempSync(join(tmpdir(), "opendots-s6-budget-"));
  directories.push(directory);
  const file = join(directory, "state.sqlite");
  const h = open(file, batchSize);
  const run = async (body: CommandBodyInput, actor: Command["actor"] = "user") => {
    const result = await h.bus.submit(command(body, undefined, actor));
    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") throw new Error(result.message);
    return result.result;
  };
  // Pure domain setup: paths are labels and are never read or executed.
  const { projectId, workspaceId } = await run({ type: "project.create", payload: {
    name: "A36 offline fixture", rootPath: "/tmp/opendots-a36", isGitRepo: true, defaultBranch: "main",
  } }) as { projectId: string; workspaceId: string };
  const { dotId } = await run({ type: "dot.create", payload: {
    name: "A36 reader", workflowPolicy: "off", model: { provider: "faux", modelId: "faux-1" }, projectIds: [projectId],
  } }) as { dotId: string };
  await run({ type: "dot.session.rotated", payload: { dotId, oldSessionId: null,
    newSession: { nonce: "abcd1234", systemPrompt: "offline fixture", tools: [] },
  } }, "runtime");
  const item = { title: "Read only check", dotId, description: "Do not execute in this test", criteria: ["Reviewed"],
    scope: { kind: "project" as const, projectId, workspaceId } };
  const { workOrderIds } = await run({ type: "goal.create", payload: {
    title: "A36 shared final dollar", budgetUsd: 1, items: [item, item],
  } }) as { workOrderIds: [string, string] };
  const commands = workOrderIds.map(workOrderId => command({ type: "work_order.dispatch", payload: {
    workOrderId, revision: 1, runtimeId: "rt:codex", preset: "read_only", reserveUsd: 1,
  } }));
  return { ...h, file, workOrderIds, commands };
}

it.each([
  { batchSize: 1, reverse: false }, { batchSize: 1, reverse: true },
  { batchSize: 64, reverse: false }, { batchSize: 64, reverse: true },
])("A36 reserves the last dollar once across concurrent dispatch, replay and restart (%j)", async ({ batchSize, reverse }) => {
  const f = await fixture(batchSize);
  const commands = reverse ? [...f.commands].reverse() : f.commands;
  const winningOrderId = f.workOrderIds[reverse ? 1 : 0];
  const losingOrderId = f.workOrderIds[reverse ? 0 : 1];
  // Both commands enter the real queue before its scheduled drain runs.
  const pending = commands.map(cmd => f.bus.submit(cmd));
  expect(f.bus.pending).toBe(2);
  const outcomes = await Promise.all(pending);
  expect(outcomes).toMatchObject([
    { status: "accepted", duplicate: false },
    { status: "rejected", code: "limit_exceeded", duplicate: false },
  ]);
  expect(f.store.receipt(commands[0]!.commandId)?.status).toBe("accepted");
  expect(f.store.receipt(commands[1]!.commandId)?.status).toBe("rejected");

  const check = (h: ReturnType<typeof open>) => {
    const orders = f.workOrderIds.map(id => h.store.get("workOrders", id)!);
    expect(orders.every(Boolean)).toBe(true);
    for (const order of orders) expect(goalCost(h.store, order)).toMatchObject({
      totalUsd: 0, reservedUsd: 1, unresolved: 0,
    });
    const agents = h.store.find("agents", {});
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ workOrderId: winningOrderId,
      managedReserveUsd: 1, status: "starting" });
    expect(h.store.get("workOrders", losingOrderId)?.managed?.agentId).toBeUndefined();
    const starts = h.store.effects({ type: ["agent.start"] });
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ commandId: commands[0]!.commandId, status: "pending", attemptCount: 0 });
    expect(h.errors).toEqual([]);
    return { sequence: h.store.lastSequence(), effectId: starts[0]!.effectId, agentId: agents[0]!.id };
  };
  const original = check(f);
  expect(await Promise.all(commands.map(cmd => f.bus.submit(cmd)))).toMatchObject([
    { status: "accepted", duplicate: true },
    { status: "rejected", code: "limit_exceeded", duplicate: true },
  ]);
  expect(check(f)).toEqual(original);
  await f.bus.idle();
  f.db.close();
  databases.delete(f.db);

  const restarted = open(f.file, batchSize);
  expect(check(restarted)).toEqual(original);
  expect(rebuildProjections(restarted.db)).toBe(original.sequence);
  expect(check(restarted)).toEqual(original);
  expect(await Promise.all(commands.map(cmd => restarted.bus.submit(cmd)))).toMatchObject([
    { status: "accepted", duplicate: true },
    { status: "rejected", code: "limit_exceeded", duplicate: true },
  ]);
  expect(check(restarted)).toEqual(original);
  // A new ID must also recheck current funds after the rebuild, rather than
  // passing solely because its earlier rejection was not replayed.
  const retry = command(commands[1]!.body);
  expect(await restarted.bus.submit(retry)).toMatchObject({ status: "rejected", code: "limit_exceeded", duplicate: false });
  expect(check(restarted)).toEqual(original);
});
