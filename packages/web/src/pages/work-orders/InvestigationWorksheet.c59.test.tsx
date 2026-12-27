// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { StepPlanDraft, taskSourceFingerprint, type ManagedContextView } from "@opendots/contracts";
import { dot } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { CoordinationPanel } from "./CoordinationPanel.tsx";
import { usableStepSuggestion } from "./StepSuggestion.tsx";

const order = workOrder({ description: "禁止发布", managed: { goalId: "g", goalTitle: "长期接续", revision: 1,
  scope: { kind: "project", projectId: "p", workspaceId: "ws" }, members: ["wo_1"], dependsOn: [], paused: false,
  criteria: [{ id: "c", title: "回归", status: "failed" }], history: [] } });

it("C59：生产协调面板展示可编辑核对清单、解除条件和复制申请材料入口", () => {
  const html = ssr()(<CoordinationPanel orders={[order]} disconnected={false} />);
  expect(html).toContain("只读调查清单与下一步申请材料");
  expect(html).toContain("textarea");
  expect(html).toContain("解除条件");
  expect(html).toContain("复制清单及申请材料");
  expect(html).toContain("原验收项全部保留");
  expect(html).toContain("尚未全部交付");
});

it("C59：实时状态中断时编辑复制入口保持禁用，重启按当前记录重建而不恢复旧批准", () => {
  const html = ssr()(<CoordinationPanel orders={[order]} disconnected />);
  expect(html).toContain("最后已知状态");
  expect(html).toMatch(/<textarea[^>]*disabled/);
  expect(html).toContain("刷新后按当前记录重建");
  expect(html).toContain("跨日或重启不增加授权");
});

it("C59：调查材料不替代原建议的来源审查，无指纹旧建议和改口前建议仍不能采用", () => {
  const owner = dot();
  const binding = { dotId: owner.id, goalId: "g", workOrderId: order.id, revision: 1, generation: 1,
    scopeId: "scope", sessionId: "managed:one" };
  const draft = StepPlanDraft.parse({ kind: "opendots.step-plan.v1", ...binding,
    sourceFingerprint: taskSourceFingerprint(order), proposal: { reason: "只读调查之后另行核对",
      steps: [{ title: "待本人核对的最小修正", kind: "execute", dependsOn: [], criteria: [1], expectedEvidence: "本版检查" }] } });
  const view: ManagedContextView = { ...binding, itemId: order.id, messages: [], memories: [],
    stepDrafts: [{ messageId: "reply", requestId: "request", draft }] };
  expect(usableStepSuggestion(order, owner, view, draft)).toBeNull();
  const legacy = { ...draft, sourceFingerprint: undefined };
  expect(usableStepSuggestion(order, owner, { ...view, stepDrafts: [{ ...view.stepDrafts![0]!, draft: legacy }] }, legacy))
    .toContain("旧版未记录指纹");
  expect(usableStepSuggestion({ ...order, description: "新增禁止联网" }, owner, view, draft)).toContain("来源证据已变化");
});
