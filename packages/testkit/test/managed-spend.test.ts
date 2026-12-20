// SPDX-License-Identifier: GPL-3.0-or-later
import { goalCost } from "@opendots/core";
import { expect, test } from "vitest";
import { Scenario } from "../src/index.ts";
import { rootWs } from "./m4-rules-helpers.ts";

test.each(["missing", "empty", "interrupted", "complete"] as const)(
  "managed metered spend keeps unresolved reservations until final sampled usage or reconciliation (%s)",
  async mode => {
    const sc = await Scenario.create({
      fakeCodex: { costSource: "token_estimate" },
      script: async s => {
        if (mode === "empty") s.usage({ input: 0, output: 0 });
        if (mode === "interrupted" || mode === "complete") s.usage({ input: 1000, output: 100 });
        if (mode !== "interrupted") await s.submitReport({ summary: "检查完毕" });
        s.endTurn(mode === "interrupted" ? "interrupted" : "completed");
      },
    });
    try {
      await sc.run("user", { type: "runtime.update", payload: { runtimeId: "rt:codex",
        price: { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.5, cacheWritePerM: 2.5 } } });
      const item = { title: "检查", dotId: sc.dotId, description: "只读核对", criteria: ["有记录"],
        scope: { kind: "project" as const, projectId: sc.projectId, workspaceId: rootWs(sc) } };
      const { workOrderIds } = await sc.run("user", { type: "goal.create", payload: {
        title: "检查费用", budgetUsd: 2, items: [item, item] } }) as { workOrderIds: [string, string] };
      const [workOrderId, next] = workOrderIds;
      const request = { revision: 1, runtimeId: "rt:codex", preset: "read_only" as const, reserveUsd: 1 };
      await sc.run("user", { type: "work_order.dispatch", payload: { ...request, workOrderId } });
      await sc.settle();
      const turn = sc.find("agentTurns", { workOrderId })[0]!;
      expect(turn.status).toBe(mode === "interrupted" ? "interrupted" : "completed");
      const ledger = () => goalCost(sc.app.store, sc.app.store.get("workOrders", workOrderId)!);
      if (mode === "complete" || mode === "interrupted") {
        expect(turn.spend).toMatchObject({ source: "token_estimate", complete: mode === "complete", requests: 1 });
        expect(turn.spend!.costUsd).toBeCloseTo(0.003);
      } else expect(turn.spend).toBeNull();
      if (mode === "complete") {
        expect(ledger().unresolved).toBe(0);
        return;
      }
      expect(ledger().unresolved).toBe(1);
      expect(ledger().reservedUsd).toBeCloseTo(1 - (turn.spend?.costUsd ?? 0));
      expect(await sc.try("user", { type: "work_order.dispatch", payload: { ...request, workOrderId: next } }))
        .toMatchObject({ status: "rejected", code: "limit_exceeded" });
      await sc.run("user", { type: "work_order.reconcile_cost", payload: { workOrderId, revision: 1,
        turnId: turn.id, expectedSeq: turn.spend?.seq ?? null, costUsd: 0.01, evidence: "已核对账单" } });
      await sc.settle();
      expect(ledger()).toMatchObject({ totalUsd: 0.01, unresolved: 0, reservedUsd: 0 });
    } finally { await sc.close(); }
  },
);
