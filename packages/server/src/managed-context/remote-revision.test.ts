// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import type { WorkOrder } from "@opendots/contracts";
import { canRemoteAmend, remoteAmendPayload, remoteStructurePayload, structureSteps, structureCriteria, proposalQuestions } from "./remote-revision.ts";

function order(): WorkOrder {
  return { id: "wo:amend", description: "原要求", status: "working", executionPolicy: { strategy: "single" },
    managed: { revision: 3, paused: true, history: [], criteria: [
      { id: "c1", title: "同名验收", status: "pending", rule: { checkName: "offline" } },
      { id: "c2", title: "同名验收", status: "pending", rule: { applicableWhen: "修改接口时" } },
    ] }, plan: [
      { id: "s1", title: "实现", dependsOn: [], managed: { kind: "execute" } },
      { id: "s2", title: "独立审查", dependsOn: ["s1"], managed: { kind: "review" } },
    ] } as unknown as WorkOrder;
}

it("amends only the description and preserves positional rules and plan dependencies", () => {
  const w = order();
  const before = JSON.stringify(w);
  const payload = remoteAmendPayload(w, "  新要求  ");
  expect(payload).toEqual({ workOrderId: w.id, revision: 3, action: "revise", description: "新要求",
    criteria: ["同名验收", "同名验收"], criterionRules: [{ checkName: "offline" }, { applicableWhen: "修改接口时" }],
    steps: [{ title: "实现", kind: "execute", dependsOn: [] }, { title: "独立审查", kind: "review", dependsOn: [0] }] });
  expect(JSON.stringify(w)).toBe(before);
});

it("requires a pause and rejects unchanged, invalid or unsupported revisions", () => {
  const w = order();
  expect(canRemoteAmend(w)).toBe(true);
  expect(remoteAmendPayload(w, "原要求")).toBeNull();
  expect(remoteAmendPayload(w, " ")).toBeNull();
  expect(remoteAmendPayload(w, "新".repeat(12001))).toBeNull();
  expect(remoteAmendPayload({ ...w, managed: { ...w.managed!, paused: false } }, "新要求")).toBeNull();
  expect(canRemoteAmend({ ...w, status: "completed" })).toBe(false);
  expect(canRemoteAmend({ ...w, executionPolicy: { ...w.executionPolicy, strategy: "workflow" } })).toBe(false);
  expect(canRemoteAmend({ ...w, managed: { ...w.managed!, recovery: { confirmedAt: undefined } as never } })).toBe(false);
  expect(canRemoteAmend({ ...w, managed: { ...w.managed!, history: Array(50).fill({}) } })).toBe(false);
  expect(canRemoteAmend({ ...w, plan: [{ ...w.plan[0]!, dependsOn: ["missing"] }] })).toBe(false);
});

it("structured replacements require positional rules and ordered dependencies without weakening workflow gates", () => {
  const w = order(), steps = structureSteps("执行 | 修复 | -\n审查 | 独立复核 | 1")!;
  const checks = structureCriteria("回归 | offline | 修改代码时\n人工核对 | - | -")!;
  const input = { description: "新要求", steps, ...checks };
  expect(remoteStructurePayload(w, input)).toMatchObject({ revision: 3, steps,
    criteria: ["回归", "人工核对"], criterionRules: [{ checkName: "offline", applicableWhen: "修改代码时" }, {}] });
  expect(structureSteps("执行 | 后续 | 2\n审查 | 前置 | -")).toBeNull();
  expect(structureSteps("执行 | 首步 | -\n审查 | 复核 | 1,1")).toBeNull();
  expect(structureCriteria("标题 | offline")).toBeNull();
  expect(remoteStructurePayload(w, { ...input, criterionRules: [] })).toBeNull();
  expect(remoteStructurePayload({ ...w, managed: { ...w.managed!, paused: false } }, input)).toBeNull();
  expect(remoteStructurePayload({ ...w, executionPolicy: { strategy: "workflow" } as never }, input)).toBeNull();
  expect(proposalQuestions({ questions: ["全局"], items: [{ questions: ["局部", "全局"] }] })).toEqual(["全局", "局部"]);
});
