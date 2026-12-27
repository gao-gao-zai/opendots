// SPDX-License-Identifier: GPL-3.0-or-later
import { hash } from "node:crypto";
import { expect, it } from "vitest";
import { managedBinding, managedListReader, type Collection, type Entities } from "@opendots/core";
import type { ManagedBinding, WorkOrder } from "@opendots/contracts";
import { fx } from "./fixtures.ts";

const digest = (text: string) => hash("sha256", text, "hex");
const head = "a".repeat(40), tree = "b".repeat(40);
const address = (w: WorkOrder) => ({ workOrderId: w.id, revision: w.managed!.revision });
function fixture(count = 16) {
  const rows = new Map<string, unknown>(), reads = new Map<string, number>();
  const key = (collection: string, id: string) => collection + ":" + id;
  const get = <C extends Collection>(collection: C, id: string): Entities[C] | null => {
    const k = key(collection, id);
    reads.set(k, (reads.get(k) ?? 0) + 1);
    return (rows.get(k) as Entities[C] | undefined) ?? null;
  };
  const put = <C extends Collection>(collection: C, row: Entities[C] & { id: string }) => rows.set(key(collection, row.id), row);
  const dot = fx.dot(), project = fx.project(), workspace = fx.workspace();
  put("dots", dot); put("projects", project); put("workspaces", workspace);
  const view = { get }, work: WorkOrder[] = [], bindings: ManagedBinding[] = [];
  const members = Array.from({ length: count }, (_, i) => "dense_" + i);
  for (let i = 0; i < count; i++) {
    const id = members[i]!, agentId = "agent_" + id, turnId = "turn_" + id, checkRunId = "check_" + id;
    put("agents", fx.agent({ id: agentId, dotId: dot.id, workOrderId: id, workspaceId: workspace.id,
      status: "completed", startCommit: head, preset: "read_only" }));
    put("agentTurns", fx.agentTurn({ id: turnId, agentId, dotId: dot.id, workOrderId: id, status: "completed",
      completedAt: dot.createdAt, checkpointUnchangedHead: head, checkRunId, report: { status: "done", summary: "已核对", changes: "", openIssues: "", decisionsNeeded: "" } }));
    put("checkRuns", fx.checkRun({ id: checkRunId, agentId, turnId, workspaceId: workspace.id, status: "passed",
      completedAt: dot.createdAt, headCommit: head, tree, results: [{ commandConfigId: null, name: "离线检查",
        commandLine: "offline", status: "passed", exitCode: 0, durationMs: 0, outputTail: "", outputFile: null }] }));
    let order = fx.workOrder({ id, dotId: dot.id, status: "completed", managed: {
      goalId: "dense-goal", goalTitle: "密集共享", members, revision: 1,
      scope: { kind: "project", projectId: project.id, workspaceId: workspace.id },
      dependsOn: members.slice(0, i), paused: false, history: [], inputs: [], agentId, artifactAgentId: agentId,
      criteria: [{ id: "proof", title: "核对产物", status: "passed", source: "check", reviewedAt: dot.createdAt,
        evidence: "已核对", turnId, checkRunId, proofHead: head, checkTree: tree }],
    } });
    put("workOrders", order);
    const binding = managedBinding(view, dot, address(order), digest)!;
    bindings.push(binding);
    order = { ...order, managed: { ...order.managed!, inputs: work.map((source, n) => {
      const proof = source.managed!.criteria[0]!, sourceBinding = bindings[n]!;
      return { workOrderId: source.id, revision: 1, criterionId: proof.id, summary: "本人确认的最小摘要",
        sharedAt: dot.createdAt, generation: binding.generation, scopeId: binding.scopeId,
        sourceSessionId: sourceBinding.sessionId, turnId: proof.turnId, checkRunId: proof.checkRunId,
        checkpointCommit: proof.checkpointCommit, proofHead: proof.proofHead, checkTree: proof.checkTree };
    }) } };
    put("workOrders", order); work.push(order);
  }
  reads.clear();
  return { view, dot, work, reads, get, put };
}

it("S16 密集共享仍逐边核权，但同一快照只读取一次每份来源执行证明", () => {
  const f = fixture();
  const expected = f.work.map(w => managedBinding(f.view, f.dot, address(w), digest));
  f.reads.clear();
  const read = managedListReader(f.view, digest);
  expect(f.work.map(w => read(f.dot, address(w)))).toEqual(expected);
  const turns = [...f.reads].filter(([key]) => key.startsWith("agentTurns:"));
  expect(turns).toHaveLength(15);
  expect(turns.every(([, count]) => count === 1)).toBe(true);
  // Root visibility remains independently derived, not a reused parent verdict.
  expect(read(f.dot, { ...address(f.work[15]!), sessionId: "managed:stale" })).toBeNull();
  expect(read(f.dot, address(f.work[14]!))).toEqual(expected[14]);
});

it("S16 预热同一来源后，各条边的会话、版本、验收、证明和清除状态仍分别检查", () => {
  for (const invalid of [
    { revision: 2 }, { sourceSessionId: "managed:stale" }, { criterionId: "other" }, { turnId: "other" },
    { checkRunId: "other" }, { checkpointCommit: head }, { proofHead: "c".repeat(40) }, { checkTree: "d".repeat(40) },
    { scopeId: "other" }, { generation: 2 }, { summaryClearedAt: "now" },
  ]) {
    const f = fixture(), original = f.work[15]!, first = original.managed!.inputs![0]!;
    const corrupt = { ...original, managed: { ...original.managed!, inputs: [
      ...original.managed!.inputs!, { ...first, ...invalid },
    ] } };
    f.put("workOrders", corrupt);
    const read = managedListReader(f.view, digest);
    for (const w of f.work.slice(0, 15)) expect(read(f.dot, address(w))).toBeTruthy();
    expect(read(f.dot, address(corrupt))).toBeNull();
    expect(read(f.dot, address(f.work[14]!))).toBeTruthy();
    expect(read(f.dot, address(corrupt))).toBeNull();
  }
});

it("S16 来源轮次或检查变化后，新遍历重新核对；不跨快照复用证明，也不隐藏原单审计", () => {
  const f = fixture(), source = f.work[0]!, proof = source.managed!.criteria[0]!;
  const originalTurn = f.get("agentTurns", proof.turnId!)!, originalCheck = f.get("checkRuns", proof.checkRunId!)!;
  const read = () => managedListReader(f.view, digest);
  expect(read()(f.dot, address(f.work[15]!))).toBeTruthy();
  for (const changed of [
    { ...originalTurn, finishLost: true as const }, { ...originalTurn, status: "failed" as const },
    { ...originalTurn, workOrderId: "foreign" }, { ...originalTurn, checkpointUnchangedHead: "c".repeat(40) },
  ]) {
    f.put("agentTurns", changed);
    const current = read();
    expect(current(f.dot, address(source))).toBeTruthy();
    expect(current(f.dot, address(f.work[15]!))).toBeNull();
    f.put("agentTurns", originalTurn);
    expect(read()(f.dot, address(f.work[15]!))).toBeTruthy();
  }
  for (const changed of [
    { ...originalCheck, status: "failed" as const }, { ...originalCheck, workspaceId: "foreign" },
    { ...originalCheck, tree: "c".repeat(40) }, { ...originalCheck, completedAt: null },
  ]) {
    f.put("checkRuns", changed);
    expect(read()(f.dot, address(f.work[15]!))).toBeNull();
    f.put("checkRuns", originalCheck);
    expect(read()(f.dot, address(f.work[15]!))).toBeTruthy();
  }
});

it("S16 预热16项密集图不能抹去每个根的17项可达预算，拒绝后不污染合法前缀", () => {
  const f = fixture(17), read = managedListReader(f.view, digest);
  for (const w of f.work.slice(0, 16)) expect(read(f.dot, address(w))).toBeTruthy();
  expect(read(f.dot, address(f.work[16]!))).toBeNull();
  expect(read(f.dot, address(f.work[15]!))).toBeTruthy();
  expect(read(f.dot, address(f.work[16]!))).toBeNull();
});
