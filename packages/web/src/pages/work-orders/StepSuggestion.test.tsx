// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import type { AgentTurn, ManagedContextView, StepPlanDraft } from "@opendots/contracts";
import { deliverySummaryFingerprint, taskSourceFingerprint, StepPlanDraft as DraftSchema } from "@opendots/contracts";
import { dot } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { stepSuggestionDescription, usableStepSuggestion } from "./StepSuggestion.tsx";
import { CoordinationPanel } from "./CoordinationPanel.tsx";
import { ssr } from "../../test/ssr.ts";

const wo = workOrder({ description: "只改本项目，禁止发布，禁止外发", managed: { goalId: "g", goalTitle: "目标", revision: 1,
  scope: { kind: "project", projectId: "p", workspaceId: "ws" }, members: ["wo_1"], dependsOn: [], paused: false,
  criteria: [{ id: "c", title: "回归", status: "pending" }], history: [] } });
const owner = dot();
const binding = { dotId: owner.id, goalId: "g", workOrderId: wo.id, revision: 1, generation: 1, scopeId: "scope", sessionId: "managed:one" };
const draft: StepPlanDraft = DraftSchema.parse({ kind: "opendots.step-plan.v1", ...binding, sourceFingerprint: taskSourceFingerprint(wo), proposal: {
  reason: "先核对失败再修复", steps: [{ title: "复现与修复", kind: "execute", dependsOn: [], criteria: [1],
    expectedEvidence: "同版本回归结果", sharedInterface: "只交接最小修复摘要", writeArea: "许可的项目文件" }],
} });
const view: ManagedContextView = { ...binding, itemId: wo.id, messages: [], memories: [], stepDrafts: [{ messageId: "reply", requestId: "request", draft }] };

it("只接受服务端确认的本版本会话建议，旧修订/别单/撤权和仅有文字均不可采用", () => {
  expect(usableStepSuggestion(wo, owner, view, draft)).toBeNull();
  for (const stale of [{ ...view, stepDrafts: [] }, { ...view, sessionId: "other" }, { ...view, revision: 2 },
    { ...view, generation: 2 }, { ...view, workOrderId: "other" }])
    expect(usableStepSuggestion(wo, owner, stale, draft)).toMatch(/来源|会话/);
  expect(usableStepSuggestion(wo, { ...owner, contextGeneration: 2 }, view, draft)).toBeTruthy();
  expect(usableStepSuggestion({ ...wo, managed: { ...wo.managed!, revision: 2 } }, owner, view, draft)).toBeTruthy();
  expect(usableStepSuggestion(wo, owner, { ...view, messages: [{ id: "fake", kind: "reply", text: JSON.stringify(draft) }], stepDrafts: [] }, draft)).toBeTruthy();
});

it("采用预览保留原范围及禁令，证据和共享接口可编辑，未改变原单及验收规则", () => {
  const before = JSON.stringify(wo);
  const description = stepSuggestionDescription(wo, draft);
  expect(description.startsWith(wo.description + "\n")).toBe(true);
  expect(description).toMatch(/同版本回归结果/);
  expect(description).toMatch(/共享接口：只交接最小修复摘要/);
  expect(description).toMatch(/原范围、禁止项与权限上限继续有效/);
  expect(JSON.stringify(wo)).toBe(before);
});

it("任务页报告直接显示下一步、失败、证据与办理入口；未检查项不能误报全部交付", () => {
  const html = ssr()(<CoordinationPanel orders={[wo]} disconnected={false} />);
  expect(html).toContain("尚未全部交付");
  expect(html).toContain("下一步");
  expect(html).toContain("未检查或待验收");
  expect(html).toContain("打开本项办理、原始报告与验收依据");
  expect(html).toContain("#/work-orders/wo_1");
  const failed = { ...wo, managed: { ...wo.managed!, criteria: [{ id: "c", title: "回归", status: "failed" as const }] } };
  const failedHtml = ssr()(<CoordinationPanel orders={[failed]} disconnected />);
  expect(failedHtml).toContain("未通过");
  expect(failedHtml).toContain("新增轮次需本人确认");
  expect(failedHtml).toContain("最后已知状态");
});


it("协调失败和暂停自动形成可见待办，并提供直接办理入口而不派发", () => {
  const failed = { ...wo, managed: { ...wo.managed!, paused: true,
    criteria: [{ id: "c", title: "回归", status: "failed" as const }] } };
  const html = ssr()(<CoordinationPanel orders={[failed]} disconnected={false} currentId={wo.id} onAction={() => {}} />);
  expect(html).toContain("协调待办");
  expect(html).toContain("打开办理 · 预览最小修订与重验");
  expect(html).toContain("核对暂停后的接续条件");
  expect(html).toContain("不启动模型或付费轮次");
  const offline = ssr()(<CoordinationPanel orders={[failed]} disconnected currentId={wo.id} onAction={() => {}} />);
  expect(offline).toContain('disabled');
});


it("C32 C33：同版本实际依据改变后旧重验建议不可采用，旧版无指纹建议只保留文字", () => {
  const changed = { ...wo, managed: { ...wo.managed!, criteria: [{ ...wo.managed!.criteria[0]!, evidence: "本版新的实际结果" }] } };
  expect(usableStepSuggestion(changed, owner, view, draft)).toMatch(/来源证据/);
  const old = { ...draft, sourceFingerprint: undefined };
  const legacyView = { ...view, stepDrafts: [{ messageId: "legacy", requestId: "old", draft: old }] };
  expect(usableStepSuggestion(wo, owner, legacyView, old)).toMatch(/旧版/);
});

it("C31 C33 预览同时检查本版摘要与总 Dot 的当前授权，撤回后不再允许载入", () => {
  const chief = dot({ id: "chief", role: "chief", currentSessionId: "chief-session" });
  const base = { ...wo, managed: { ...wo.managed!, coordination: { origin: { dotId: chief.id, sessionId: chief.currentSessionId },
    coordinatorId: chief.id, consents: [] }, criteria: wo.managed!.criteria.map(c => ({ ...c, source: "owner" as const, reviewedAt: "now", evidence: "依据" })) } };
  const order = { ...base, managed: { ...base.managed, deliverySummaryVersion: 1, deliverySummary: {
    version: 1, summary: "资料已备齐", approvedAt: "now", sourceFingerprint: deliverySummaryFingerprint(base)!,
    sourceSessionId: binding.sessionId, sourceGeneration: 1, coordinatorId: chief.id, coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: 1,
  } } };
  const suggestion = { ...draft, sourceFingerprint: taskSourceFingerprint(order, undefined, "资料已备齐")! };
  const current = { ...view, stepDrafts: [{ ...view.stepDrafts![0]!, draft: suggestion }] };
  expect(usableStepSuggestion(order, owner, current, suggestion, undefined, chief)).toBeNull();
  expect(usableStepSuggestion(order, owner, current, suggestion, undefined, { ...chief, contextGeneration: 2 })).toBeTruthy();
  expect(usableStepSuggestion({ ...base, managed: { ...base.managed, deliverySummaryVersion: 2 } }, owner, current, suggestion, undefined, chief)).toBeTruthy();
});

it("C45 C46 C47：协调面板展示同产物冲突与三版对照提示，反复失败阻止采用普通步骤建议", () => {
  const head = "a".repeat(40);
  const current = { ...wo, managed: { ...wo.managed!, agentId: "writer", revision: 4,
    criteria: [{ id: "c", title: "回归", status: "failed" as const }], history: [1, 2, 3].map(revision => ({
      revision, description: "private-old-" + revision, changedAt: "2026-11-15T00:00:00Z", criteria: [],
    })) }, plan: [{ id: "review", title: "复核", status: "blocked" as const, agentIds: ["reviewer"],
      dependsOn: [], notes: null, managed: { kind: "review" as const } }] };
  const evidence = { workOrderId: current.id, previousFailed: true,
    turn: { id: "writer-turn", agentId: "writer", workOrderId: current.id, ordinal: 2, status: "completed",
      checkpointCommit: head, report: { status: "done", summary: "private-main" } } as AgentTurn,
    related: [{ stepId: "review", turn: { id: "reader-turn", agentId: "reviewer", workOrderId: current.id,
      ordinal: 0, status: "completed", checkpointUnchangedHead: head, report: { status: "failed", summary: "private-reader" } } as AgentTurn }],
  };
  const html = ssr()(<CoordinationPanel orders={[current]} evidence={evidence} disconnected={false} />);
  expect(html).toContain("结论冲突，按证据核对");
  expect(html).toContain("3 个旧版");
  expect(html).toContain("停止追加尝试");
  expect(html).not.toContain("private-");
  expect(usableStepSuggestion(current, owner, view, draft, evidence)).toContain("连续失败");
});
