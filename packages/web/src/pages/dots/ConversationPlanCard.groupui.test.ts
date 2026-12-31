// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import type { ConversationPlan } from "@opendots/contracts";
import { planPauseGroupComplete, planSelectionMissingParents } from "./ConversationPlanCard.tsx";

it("A→B 可先批 A；只选 B 需要未验收的 A；同批或 A 已核实后可批 B", () => {
  const plan = { items: [{ dependsOn: [] }, { dependsOn: [0] }, { dependsOn: [1] }] } as unknown as ConversationPlan;
  expect(planSelectionMissingParents(plan, [0])).toEqual([]);
  expect(planSelectionMissingParents(plan, [1])).toEqual([0]);
  expect(planSelectionMissingParents(plan, [0, 1])).toEqual([]);
  expect(planSelectionMissingParents(plan, [2])).toEqual([1]);
  plan.items[0]!.attempt = { outcome: "active" } as NonNullable<ConversationPlan["items"][number]["attempt"]>;
  expect(planSelectionMissingParents(plan, [1])).toEqual([0]);
  plan.items[0]!.attempt.outcome = "verified";
  expect(planSelectionMissingParents(plan, [1])).toEqual([]);
});
it("改口、转交或新增成员留下不完整向量时不可整组暂停；旧卡保持兼容", () => {
  type Job = Parameters<typeof planPauseGroupComplete>[0][number];
  const job = (id: string, groupSize?: number) => ({ index: 0, attempt: { orderId: id, revision: 2, groupSize } }) as Job;
  expect(planPauseGroupComplete([job("a", 3), job("b", 3)])).toBe(false);
  expect(planPauseGroupComplete([job("a", 4), job("b", 4), job("c", 4)])).toBe(false);
  expect(planPauseGroupComplete([job("a", 3), job("b", 3), job("c", 3)])).toBe(true);
  expect(planPauseGroupComplete([job("a"), job("b")])).toBe(true);
  expect(planPauseGroupComplete([job("a", 2), job("a", 2)])).toBe(false);
});
