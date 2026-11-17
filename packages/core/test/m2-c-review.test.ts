// SPDX-License-Identifier: GPL-3.0-or-later
// C 块审查补的测试：停滞检测里"合并成功算进展"（m2-spec 5.3 第 3 条），巡检到点的升级回退（5.2），
// 汇报交了、这一轮还在跑时不清空 errorStreak（5.4）。
import { describe, expect, it } from "vitest";
import { ids, type Merge } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { CoreSim, boot, deliveries, endTurn, report, setup, spawn } from "./regress/helpers.ts";

const MIN = 60_000;

let mutations = 0;
function mutate(s: CoreSim, fn: (d: Draft) => void): void {
  const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
  fn(d);
  s.state.apply(d.output(), `cmd:mutate:c-review:${++mutations}`, s.now);
}

function patrol(s: CoreSim, dotId: string) {
  const seq = s.get("dots", dotId).patrol.seq;
  return s.run(
    "watchdog",
    { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: dotId, version: seq, repeat: null } },
    `${ids.watchdog("model_patrol", dotId, seq)}:r${++mutations}`,
  );
}

function startAgent(s: CoreSim, dotId: string, ws: string, extra: Record<string, unknown> = {}): string {
  const { agentId } = spawn(s, dotId, ws, extra);
  boot(s, agentId);
  return agentId;
}

function openWorkOrder(s: CoreSim, dotId: string): string {
  return (s.run("dot", { type: "work_order.open", payload: { dotId, title: "补齐登录接口" } }).result as { workOrderId: string }).workOrderId;
}

/** 直接放一条合并记录（完整的 merge.prepare/check/apply 链和这里要测的无关）。 */
function putMerge(s: CoreSim, dotId: string, projectId: string, workOrderId: string, status: Merge["status"]): string {
  const id = s.newId("merge");
  mutate(s, (d) =>
    d.put("merges", {
      id,
      projectId,
      dotId,
      workOrderId,
      sourceBranch: "opendots/auth",
      targetBranch: "main",
      status,
      oldTarget: null,
      mergeCommit: status === "merged" ? "m1" : null,
      tree: null,
      conflictFiles: [],
      checkRunId: null,
      tempWorkspaceId: null,
      checkedOutAt: null,
      attempt: 1,
      checkSkip: null,
      message: null,
      createdAt: s.now,
      updatedAt: s.now,
    }),
  );
  return id;
}

const texts = (s: CoreSim, dotId: string, kind: string) => deliveries(s, dotId, kind).map((x: { text: string }) => x.text);

describe("C 块审查：停滞检测里合并成功算进展（m2-spec 5.3）", () => {
  it("自上次检查以来有合并成功：计数和级别清零；上次检查之前的合并、没成功的合并不算", () => {
    const { s, dotId, rootWs, projectId } = setup();
    const wo = openWorkOrder(s, dotId);
    startAgent(s, dotId, rootWs, { workOrderId: wo });
    // 检查之前就合并过的：不算这一段的进展
    putMerge(s, dotId, projectId, wo, "merged");
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toMatchObject({ count: 1, level: 0 });

    // 没成功的合并不算
    s.advance(5 * MIN);
    putMerge(s, dotId, projectId, wo, "conflicted");
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toMatchObject({ count: 2, level: 0 });

    s.advance(5 * MIN);
    putMerge(s, dotId, projectId, wo, "merged");
    s.advance(10 * MIN);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toEqual({ count: 0, level: 0, lastCheckedAt: s.now, lastErrorSignature: null });
    expect(texts(s, dotId, "patrol").at(-1)).toContain("自上次巡检有合并成功 1 次。连续没有实质进展：0/3。");
  });

  it("有提交、一直报同一个错，但同时合并成功了：算进展（例外只在只有新提交时成立）", () => {
    const { s, dotId, rootWs, projectId } = setup();
    const wo = openWorkOrder(s, dotId);
    const a = startAgent(s, dotId, rootWs, { workOrderId: wo, title: "别的活" });
    const sig = "error:boom";
    mutate(s, (d) => d.update("workOrders", wo, { stall: { count: 2, level: 1, lastCheckedAt: s.now, lastErrorSignature: sig } }));
    s.advance(5 * MIN);
    // 这一段里：一轮失败（同一个错）且有检查点提交，同时合并成功
    const turnId = s.get("agents", a).currentTurnId!;
    endTurn(s, a, "failed", { kind: "other", message: "boom" });
    mutate(s, (d) => d.put("agentTurns", { ...d.get("agentTurns", turnId)!, checkpointCommit: "c1" }));
    putMerge(s, dotId, projectId, wo, "merged");
    startAgent(s, dotId, rootWs, { workOrderId: wo, preset: "read_only" });
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toMatchObject({ count: 0, level: 0, lastErrorSignature: sig });
  });
});

describe("C 块审查：从 M1 升级上来的 Agent（m2-spec 5.2）", () => {
  it("runningSince 为 null 时先回退到当前一轮的开始时间，不是 updatedAt", () => {
    const { s, dotId, rootWs } = setup();
    const agentId = startAgent(s, dotId, rootWs);
    s.advance(10 * MIN);
    // 升级上来：runningSince 为 null，updatedAt 比这一轮开始晚 10 分钟
    mutate(s, (d) => d.put("agents", { ...d.get("agents", agentId)!, runningSince: null, updatedAt: s.now }));
    s.advance(5 * MIN);
    const r = patrol(s, dotId);
    expect(r.events.map((e) => e.type)).toContain("watchdog.fired");
    expect(texts(s, dotId, "patrol")[0]).toContain("这次连续运行 15 分钟");
  });
});

describe("C 块审查：交回 done 的汇报要等这一轮结束才清空 errorStreak（m2-spec 5.4）", () => {
  it("汇报交了、这一轮还在跑：之后的条目事件不清空；这一轮结束后才清空", () => {
    const { s, dotId, rootWs } = setup();
    const a = startAgent(s, dotId, rootWs);
    mutate(s, (d) => d.put("agents", { ...d.get("agents", a)!, errorStreak: { signature: "error:a", count: 2, warned: false } }));
    report(s, a);
    const turnId = s.get("agents", a).currentTurnId!;
    s.ingest(a, {
      type: "item.updated",
      turnId,
      item: { id: `itm:codex:${a}:x1`, nativeId: "x1", type: "assistant_message", status: "completed", text: "还在收尾", command: null, cwd: null, exitCode: null, output: null, files: null, requestId: null },
    });
    expect(s.get("agents", a).errorStreak).toMatchObject({ count: 2 });
    endTurn(s, a);
    expect(s.get("agents", a).errorStreak).toBeNull();
  });
});
