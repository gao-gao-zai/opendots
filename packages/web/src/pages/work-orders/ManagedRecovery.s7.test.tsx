// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { agentSpend, agentTurn } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { ManagedRecovery } from "./ManagedRecovery.tsx";

it("S7 A44 preserves S6 owner review only for the original legacy attempt without a conflict", () => {
  const turn = agentTurn({ status: "failed", spend: agentSpend() });
  const rec = { turnId: turn.id, detectedAt: turn.startedAt, effectId: "effect" };
  const managed = workOrder({ managed: { goalId: "g", goalTitle: "核实", revision: 1, scope: { kind: "materials" },
    members: ["wo_1"], dependsOn: [], paused: true, history: [], criteria: [{ id: "c", title: "核对", status: "pending" }],
    recovery: rec } }).managed!;
  const view = (opts: Partial<Parameters<typeof ManagedRecovery>[0]> = {}) => ssr()(
    <ManagedRecovery m={managed} turn={turn} pendingBills={false} disabled={false} compact={false} send={() => {}} {...opts} />);
  expect(view()).toContain("我已核实原轮次");
  expect(view()).not.toContain("disabled");
  expect(view({ pendingBills: true })).toContain("disabled");
  expect(view({ turn: undefined })).toContain("disabled");
  expect(view({ compact: true })).not.toContain("我已核实原轮次");
  const current = view({ m: { ...managed, recovery: { ...rec, generation: 0 } } });
  expect(current).not.toContain("我已核实原轮次");
  expect(current).toContain("保存核实结论");
  expect(view({ turn: { ...turn, recoveryNative: { generation: 1, nativeTurnId: "n", status: "failed",
    at: turn.startedAt, conflict: true } } })).not.toContain("我已核实原轮次");
});
