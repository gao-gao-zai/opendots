// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import type { Dot, ManagedContextView, WorkOrder } from "@opendots/contracts";
import { summaryPreview } from "./DeliverySummary.tsx";

it("C30 C31：最小摘要预览固定原来源、受众与授权，拒绝缺证据和私有路径", () => {
  const owner = { id: "worker", contextGeneration: 1 } as Dot;
  const chief = { id: "chief", role: "chief", contextGeneration: 1, currentSessionId: "chief-session" } as Dot;
  const order = { id: "a", dotId: owner.id, status: "completed", description: "private-source", plan: [], managed: {
    goalId: "g", revision: 1, scope: { kind: "materials" }, dependsOn: [], paused: false,
    coordination: { coordinatorId: "chief" }, criteria: [{ id: "c", status: "passed", source: "owner", reviewedAt: "now", evidence: "private-proof" }],
  } } as unknown as WorkOrder;
  const view = { dotId: owner.id, workOrderId: "a", goalId: "g", revision: 1, generation: 1, sessionId: "source" } as ManagedContextView;
  const preview = summaryPreview(order, owner, chief, view, "可预览草案，尚未发布")!;
  expect(preview).toMatchObject({ action: "approve_summary", expectedVersion: 0, sourceSessionId: "source", coordinatorSessionId: "chief-session" });
  expect(JSON.stringify(preview)).not.toMatch(/private-source|private-proof/);
  expect(summaryPreview(order, owner, chief, undefined, "草案")).toBeUndefined();
  expect(summaryPreview(order, owner, chief, { ...view, generation: 2 }, "草案")).toBeUndefined();
  expect(summaryPreview(order, owner, chief, view, "C:/private/report.txt")).toBeUndefined();
  const changed = { ...order, managed: { ...order.managed!, criteria: [{ ...order.managed!.criteria[0]!, evidence: "changed" }] } };
  expect(summaryPreview(changed, owner, chief, view, "可预览草案，尚未发布")?.sourceFingerprint).not.toBe(preview.sourceFingerprint);
});
