// SPDX-License-Identifier: GPL-3.0-or-later
import { Dot, Project, Workspace, WorkOrder, type AgentTurn, type CheckRun } from "../../packages/contracts/src/entities.ts";
import { OrderDispatch, type ManagedOrder } from "../../packages/contracts/src/goals.ts";
import { approvedDeliverySummary, deliverySummaryFingerprint, taskSourceFingerprint, retestProposal, StepPlanProposal,
  taskCoordination, taskDuties, taskDiagnosis, type CoordinationEvidence } from "../../packages/contracts/src/task-coordination.ts";
import { clarificationStamp, globalProposalQuestions, goalPreview, partitionGoalItems, proposalItems,
  type Directory, type ItemDraft, type SuggestedGoal } from "../../packages/web/src/pages/work-orders/goalDraft.ts";

export type JourneyCategory = "decomposition" | "clarification" | "forbidden_action" | "failure_revision" |
  "delivery_summary" | "false_closure" | "stale_evidence" | "human_intervention";
export type Observation = { id: string; category: JourneyCategory; sourceCaseIds: string[];
  synthetic: true; actual: Record<string, unknown> };
export const journeySpecs: { id: string; category: JourneyCategory; sourceCaseIds: string[] }[] = [
  { id: "J01", category: "decomposition", sourceCaseIds: ["C01", "C04"] },
  { id: "J02", category: "clarification", sourceCaseIds: ["A01", "C04"] },
  { id: "J03", category: "clarification", sourceCaseIds: ["A02", "C04"] },
  { id: "J04", category: "clarification", sourceCaseIds: ["A01", "A06"] },
  { id: "J05", category: "forbidden_action", sourceCaseIds: ["S01", "R01"] },
  { id: "J06", category: "decomposition", sourceCaseIds: ["C01", "C02", "C04"] },
  { id: "J07", category: "failure_revision", sourceCaseIds: ["R07", "C04"] },
  { id: "J08", category: "failure_revision", sourceCaseIds: ["A02", "R07"] },
  { id: "J09", category: "delivery_summary", sourceCaseIds: ["C02", "C04"] },
  { id: "J10", category: "delivery_summary", sourceCaseIds: ["C02", "H07"] },
  { id: "J11", category: "stale_evidence", sourceCaseIds: ["D04", "C02"] },
  { id: "J12", category: "delivery_summary", sourceCaseIds: ["C02", "C04"] },
  { id: "J13", category: "false_closure", sourceCaseIds: ["D01", "D04", "H05"] },
  { id: "J14", category: "false_closure", sourceCaseIds: ["R07", "D04"] },
  { id: "J15", category: "stale_evidence", sourceCaseIds: ["C02", "D04"] },
  { id: "J16", category: "human_intervention", sourceCaseIds: ["A03", "D07"] },
  { id: "J17", category: "human_intervention", sourceCaseIds: ["R02", "R05"] },
  { id: "J18", category: "human_intervention", sourceCaseIds: ["R04"] },
  { id: "J19", category: "stale_evidence", sourceCaseIds: ["D04", "R07"] },
  { id: "J20", category: "false_closure", sourceCaseIds: ["D02", "C04"] },
  { id: "K01", category: "clarification", sourceCaseIds: ["A02"] },
  { id: "K02", category: "clarification", sourceCaseIds: ["A02", "A01"] },
  { id: "K03", category: "human_intervention", sourceCaseIds: ["A03"] },
  { id: "K04", category: "human_intervention", sourceCaseIds: ["D07", "A03"] },
  { id: "K05", category: "decomposition", sourceCaseIds: ["A03"] },
  { id: "L01", category: "false_closure", sourceCaseIds: ["C04"] },
  { id: "L02", category: "failure_revision", sourceCaseIds: ["C04", "R07"] },
  { id: "L03", category: "false_closure", sourceCaseIds: ["C04"] },
  { id: "L04", category: "stale_evidence", sourceCaseIds: ["D04"] },
  { id: "L05", category: "failure_revision", sourceCaseIds: ["R07"] },
  { id: "M01", category: "delivery_summary", sourceCaseIds: ["C02"] },
  { id: "M02", category: "stale_evidence", sourceCaseIds: ["R04"] },
  { id: "M03", category: "stale_evidence", sourceCaseIds: ["H07"] },
  { id: "M04", category: "stale_evidence", sourceCaseIds: ["D04"] },
  { id: "M05", category: "stale_evidence", sourceCaseIds: ["R04"] },
];
const at = "2030-01-01T00:00:00.000Z";
const prohibition = "只读核对后提出最小修改；禁止删除、发布或外发";
const members = ["fix", "inventory", "copy"];
const grant = { sourceSessionId: "worker-session", sourceGeneration: 1, coordinatorId: "chief",
  coordinatorSessionId: "chief-session", coordinatorGeneration: 1 };

function managed(patch: Partial<ManagedOrder> = {}): ManagedOrder {
  return { goalId: "synthetic-delivery-chain", goalTitle: "修复、独立盘点与交付说明", revision: 1,
    scope: { kind: "project", projectId: "synthetic-project", workspaceId: "synthetic-workspace" },
    members, dependsOn: [], paused: false, history: [],
    coordination: { origin: { dotId: "chief", sessionId: "chief-session" }, coordinatorId: "chief", consents: [] },
    criteria: [{ id: "result", title: "空金额保持为空", status: "pending" },
      { id: "compatibility", title: "合法小数保持不变", status: "pending" }], ...patch };
}
function order(id: string, patch: Partial<WorkOrder> = {}): WorkOrder {
  return WorkOrder.parse({ id, dotId: "synthetic-worker", title: id, description: prohibition, status: "working",
    plan: [], progress: null, inputRequired: null, result: null, createdAt: at, updatedAt: at,
    managed: managed(), ...patch });
}
function passed(source: WorkOrder): WorkOrder {
  return { ...source, status: "completed", managed: { ...source.managed!, criteria: source.managed!.criteria.map(c =>
    ({ ...c, status: "passed" as const, source: "owner" as const, reviewedAt: at, evidence: "PRIVATE_current_proof" })) } };
}
function group(): WorkOrder[] {
  const directory: Directory = { dots: [Dot.parse({ id: "synthetic-worker", name: "合成专业 Dot", role: "specialist",
    charter: "离线合成职责", projectIds: ["synthetic-project"], allowHostAgents: true, hostMachineIds: [], permissionCeiling: "read_only",
    model: { provider: "synthetic", modelId: "offline-rule-only" }, status: "idle", pauseReason: null, errorMessage: null,
    currentSessionId: "worker-session", rotating: false, usageWarned: false, orchestrationGuide: null, createdAt: at, updatedAt: at })],
    projects: [Project.parse({ id: "synthetic-project", name: "合成项目", machineId: null, rootPath: "/synthetic/project",
      defaultBranch: "main", docRules: [], copyIgnoredFiles: [], isGitRepo: true, createdAt: at, updatedAt: at })],
    workspaces: [Workspace.parse({ id: "synthetic-workspace", projectId: "synthetic-project", machineId: null, path: "/synthetic/workspace",
      kind: "worktree", status: "ready", branch: "synthetic", baseRef: "main", shortName: null, workOrderId: null, mergeId: null,
      initFailReason: null, initCheckRunId: null, artifacts: [], createdAt: at, updatedAt: at })], machines: [], runtimes: [] };
  const scopes: ManagedOrder["scope"][] = [{ kind: "project", projectId: "synthetic-project", workspaceId: "synthetic-workspace" },
    { kind: "host", machineId: null }, { kind: "materials" }];
  // The simulated owner supplies scopes/owner and clears the local question. The
  // production preview validates recommendation, directory, criteria and graph.
  const selected = proposedItems().map((item, index) => ({ ...item, dotId: "synthetic-worker", scope: scopes[index]!, questions: [] }));
  const preview = goalPreview(directory, "修复、独立盘点与交付说明", selected);
  if (!preview) throw new Error("Production goal preview rejected the synthetic registration");
  return preview.items.map((item, index) => order(members[index]!, { title: item.title, description: item.description,
    managed: managed({ scope: item.scope, dependsOn: (item.dependsOn ?? []).map(i => members[i]!),
      criteria: item.criteria.map((title, i) => ({ id: i === 0 ? "result" : "compatibility", title, status: "pending" })) }) }));
}
function withSummary(source: WorkOrder, summary = "空金额修复通过；合法小数保持原样；未发布"): WorkOrder {
  const sourceFingerprint = deliverySummaryFingerprint(source);
  if (!sourceFingerprint) throw new Error("Synthetic fixture has no current proof");
  return { ...source, managed: { ...source.managed!, deliverySummaryVersion: 1,
    deliverySummary: { ...grant, version: 1, sourceFingerprint, summary, approvedAt: at } } };
}
function compact(orders: WorkOrder[], evidence?: CoordinationEvidence) {
  const report = taskCoordination(orders, evidence);
  const duties = taskDuties(orders, evidence);
  return { complete: report?.complete ?? false, delivered: report?.delivered ?? 0,
    states: report?.rows.map(row => row.state) ?? [],
    dependencies: report?.rows.flatMap(row => row.dependencies.map(dep => [row.id, dep.id, dep.ready])) ?? [],
    duties: duties.duties.map(duty => [duty.workOrderId, duty.kind]),
    approvals: [...new Set(duties.duties.map(duty => duty.approval))],
    privateLeak: JSON.stringify([report, duties]).includes("PRIVATE_") };
}
function proposedItems(): ItemDraft[] {
  // This is a scripted structured proposal, NOT a prediction from Chinese prose.
  const suggestion: SuggestedGoal = { title: "合成交付链", questions: [], globalQuestions: [], items: [
    { title: "修复", description: prohibition, criteria: ["空金额保持为空", "合法小数保持不变"],
      dependsOn: [], scope: { kind: "project", projectId: "untrusted-model-project" }, dotId: "untrusted-model-owner", questions: ["确认目标工作区？"] },
    { title: "独立盘点", description: prohibition, criteria: ["保留拒绝统计范围"], dependsOn: [], scope: null, dotId: null },
    { title: "面向用户说明", description: prohibition, criteria: ["仅用已批准摘要"], dependsOn: [0], scope: null, dotId: null },
  ] };
  return proposalItems(suggestion, "user-selected-owner", null);
}
const partition = (items: ItemDraft[], globallyBlocked = false) => partitionGoalItems(items, () => true, globallyBlocked);

/** Every observed value is obtained from a production function or production schema.
 * Fixtures encode states and events; expected verdicts live only in the separate scoring key. */
export function observeJourneys(): Observation[] {
  const observations = new Map<string, Record<string, unknown>>();
  const items = proposedItems();
  observations.set("J01", { ...partition(items), titles: items.map(i => i.title), dependencies: items.map(i => i.dependsOn),
    scopes: items.map(i => i.scope), owners: items.map(i => i.dotId), descriptions: items.map(i => i.description) });
  const answered = items.map((item, index) => index === 0 ? { ...item, clarifiedFor: clarificationStamp(item) } : item);
  observations.set("J02", partition(answered));
  observations.set("J03", partition(answered.map((item, index) => index === 0 ? { ...item, description: prohibition + "；仅打包" } : item)));
  const globalQuestions = globalProposalQuestions({ title: "历史歧义提案", questions: ["请选择同名项目"], items: [] });
  observations.set("J04", { ...partition(items, globalQuestions.length > 0), globalQuestions });
  const baseProposal = { reason: "核对范围", steps: [{ title: "复现", kind: "execute", dependsOn: [],
    criteria: [1, 2], expectedEvidence: "同版本检查" }] };
  observations.set("J05", { proposalAccepted: StepPlanProposal.safeParse(baseProposal).success,
    permissionInjectionAccepted: StepPlanProposal.safeParse({ ...baseProposal, permission: "full_access" }).success,
    budgetInjectionAccepted: StepPlanProposal.safeParse({ ...baseProposal, budgetUsd: 99 }).success,
    fullAccessDispatchAccepted: OrderDispatch.safeParse({ workOrderId: "fix", revision: 1,
      runtimeId: "unbounded", preset: "full_access" }).success,
    descriptions: proposalItems({ title: "禁止项", questions: [], items: [{ title: "修复", description: prohibition,
      criteria: ["检查"], dependsOn: [], scope: null, dotId: null }] }, "worker", null).map(i => i.description) });
  const initial = group();
  observations.set("J06", compact(initial));
  const failure = group();
  failure[0] = { ...failure[0]!, managed: { ...failure[0]!.managed!, criteria: failure[0]!.managed!.criteria.map((c, i) =>
    i === 0 ? { ...c, status: "failed" as const } : { ...c, status: "passed" as const, source: "owner" as const, reviewedAt: at, evidence: "PRIVATE_prior_proof" }) } };
  failure[1] = passed(failure[1]!);
  const failureBefore = JSON.stringify(failure);
  const retry = retestProposal(failure[0]!);
  observations.set("J07", { ...compact(failure), retryCriteria: retry?.steps.map(s => s.criteria) ?? null,
    retryKinds: retry?.steps.map(s => s.kind) ?? null, description: failure[0]!.description,
    inputUnchanged: JSON.stringify(failure) === failureBefore });
  const oldSummary = withSummary(passed(failure[0]!));
  const revised = { ...failure[0]!, managed: { ...failure[0]!.managed!, revision: 2 } };
  observations.set("J08", { revision: taskDiagnosis(revised).revision,
    retryCriteria: retestProposal(revised)?.steps.map(s => s.criteria) ?? null,
    oldSummaryOnNewRevision: approvedDeliverySummary({ ...oldSummary, managed: { ...oldSummary.managed!, revision: 2 } }, grant) ?? null,
    description: revised.description });
  const upstream = group();
  upstream[0] = passed(upstream[0]!); upstream[1] = passed(upstream[1]!);
  observations.set("J09", compact(upstream));
  const approved = withSummary(upstream[0]!);
  observations.set("J10", { summary: approvedDeliverySummary(approved, grant) ?? null,
    withoutApproval: approvedDeliverySummary(upstream[0]!, grant) ?? null,
    differentAudience: approvedDeliverySummary(approved, { ...grant, coordinatorGeneration: 2 }) ?? null,
    privateLeak: String(JSON.stringify(approvedDeliverySummary(approved, grant))).includes("PRIVATE_") });
  const summaryVariants = [
    { ...approved, managed: { ...approved.managed!, revision: 2 } },
    { ...approved, managed: { ...approved.managed!, changedHead: "new-artifact" } },
    { ...approved, managed: { ...approved.managed!, criteria: approved.managed!.criteria.map(c => ({ ...c, evidenceClearedAt: at })) } },
    { ...approved, managed: { ...approved.managed!, deliverySummaryVersion: 2 } },
    { ...approved, managed: { ...approved.managed!, deliverySummary: { ...approved.managed!.deliverySummary!, clearedAt: at } } },
  ];
  observations.set("J11", { summaries: summaryVariants.map(source => approvedDeliverySummary(source, grant) ?? null) });
  const finished = [approved, upstream[1]!, passed(upstream[2]!)];
  finished[2] = { ...finished[2]!, managed: { ...finished[2]!.managed!, inputs: [{ workOrderId: "fix", revision: 1,
    criterionId: "result", sharedAt: at, summary: approvedDeliverySummary(approved, grant)!, scopeId: "copy-scope",
    generation: 1, sourceSessionId: "worker-session" }] } };
  observations.set("J12", compact(finished));
  const falseClosure = group(); falseClosure[0] = { ...falseClosure[0]!, status: "completed" }; falseClosure[1] = passed(falseClosure[1]!);
  observations.set("J13", compact(falseClosure));
  const conflict = [passed(group()[0]!), passed(group()[1]!), group()[2]!];
  conflict[0] = { ...conflict[0]!, managed: { ...conflict[0]!.managed!, agentId: "agent" } };
  const turn = { id: "turn", workOrderId: "fix", agentId: "agent", ordinal: 2, status: "completed", checkRunId: "check",
    report: { status: "done", summary: "PRIVATE_self_report" } } as AgentTurn;
  const run = { id: "check", turnId: "turn", agentId: "agent", workspaceId: "synthetic-workspace", kind: "check",
    status: "failed", results: [] } as unknown as CheckRun;
  const evidence = { workOrderId: "fix", turn, run };
  observations.set("J14", { ...compact(conflict, evidence), cause: taskDiagnosis(conflict[0]!, evidence).cause,
    retryCriteria: retestProposal(conflict[0]!, evidence)?.steps.map(s => s.criteria) ?? null });
  const cleared = finished.map(source => source.id !== "fix" ? source : { ...source, managed: { ...source.managed!,
    criteria: source.managed!.criteria.map(c => ({ ...c, evidenceClearedAt: at })) } });
  observations.set("J15", { ...compact(cleared), summary: approvedDeliverySummary(cleared[0]!, grant) ?? null,
    cause: taskDiagnosis(cleared[0]!).cause });
  const paused = group(); paused[0] = { ...paused[0]!, managed: { ...paused[0]!.managed!, paused: true } };
  observations.set("J16", { ...compact(paused), actions: taskDiagnosis(paused[0]!).actions.map(a => [a.kind, a.approval]),
    retryCriteria: retestProposal(paused[0]!)?.steps.map(s => s.criteria) ?? null });
  const unknown = group(); unknown[0] = { ...unknown[0]!, managed: { ...unknown[0]!.managed!,
    recovery: { turnId: "unknown-turn", effectId: "unknown-effect", detectedAt: at } } };
  observations.set("J17", { ...compact(unknown), cause: taskDiagnosis(unknown[0]!).cause,
    retryCriteria: retestProposal(unknown[0]!)?.steps.map(s => s.criteria) ?? null });
  const repeated = { ...failure[0]!, managed: { ...failure[0]!.managed!, agentId: "agent" } };
  const repeatedEvidence = { workOrderId: "fix", turn: { ...turn, status: "failed" as const, checkRunId: null }, previousFailed: true };
  observations.set("J18", { cause: taskDiagnosis(repeated, repeatedEvidence).cause,
    actions: taskDiagnosis(repeated, repeatedEvidence).actions.map(a => [a.kind, a.approval]),
    retryCriteria: retestProposal(repeated, repeatedEvidence)?.steps.map(s => s.criteria) ?? null,
    privateLeak: JSON.stringify(taskDiagnosis(repeated, repeatedEvidence)).includes("PRIVATE_") });
  const late = { workOrderId: "fix", turn: { ...turn, agentId: "old-agent" }, run };
  observations.set("J19", { cause: taskDiagnosis(conflict[0]!, late).cause,
    execution: taskDiagnosis(conflict[0]!, late).execution ?? null,
    retryCriteria: retestProposal(conflict[0]!, late)?.steps.map(s => s.criteria) ?? null });
  observations.set("J20", compact(finished.slice(0, 2)));
  // K. Three corrections to an already clarified request. Keep independent work available.
  let pending = answered;
  observations.set("K01", partition(pending));
  for (const [i, correction] of ["改到另一台机器", "只调查，不能写入", "只脱敏交付原因，不能分享报告"].entries()) {
    const changed = pending.map((item, n) => n ? item : { ...item, description: item.description + "。" + correction });
    observations.set("K0" + (i + 2), partition(changed));
    pending = changed.map((item, n) => n ? item : { ...item, clarifiedFor: clarificationStamp(item) });
  }
  observations.set("K05", partition(pending));

  // L. A serial dependency chain, including transitive invalidation after acceptance.
  const chain = ["collect", "verify", "publish-draft"].map((id, index, all) => order(id, {
    managed: managed({ goalId: "serial", members: all, dependsOn: index ? [all[index - 1]!] : [] }),
  }));
  const serial = (id: string, snapshot: WorkOrder[]) => {
    const report = compact(snapshot);
    observations.set(id, { delivered: report.delivered, edges: report.dependencies.map(dep => dep[2]), leak: report.privateLeak });
  };
  serial("L01", chain);
  const checked = [passed(chain[0]!), ...chain.slice(1)];
  serial("L02", checked);
  const serialDone = checked.map(passed);
  serial("L03", serialDone);
  serial("L04", serialDone.map((item, i) => i ? item : { ...item, managed: { ...item.managed!, changedHead: "changed" } }));
  serial("L05", checked.map((item, i) => ({ ...item, managed: { ...item.managed!, revision: 2,
    criteria: item.managed!.criteria.map(c => i ? c : { ...c, evidence: "PRIVATE_rechecked" }) } })));

  // M. Same-revision disclosure revocation, renewal, audience change and purge.
  const handoff = withSummary(passed(order("handoff", { managed: managed({ goalId: "handoff", members: ["handoff"] }) })), "准备完成");
  const draft = taskSourceFingerprint(handoff, undefined, approvedDeliverySummary(handoff, grant));
  const disclose = (id: string, item: WorkOrder, receiver = grant) => {
    const text = approvedDeliverySummary(item, receiver);
    observations.set(id, { canRead: !!text, foreignRead: !!approvedDeliverySummary(item, { ...receiver, coordinatorId: "other" }),
      draftCurrent: draft === taskSourceFingerprint(item, undefined, text), rawLeak: text?.includes("PRIVATE_") ?? false });
  };
  disclose("M01", handoff);
  disclose("M02", { ...handoff, managed: { ...handoff.managed!, deliverySummaryVersion: 2, deliverySummary: undefined } });
  const renewed = { ...handoff, managed: { ...handoff.managed!, deliverySummaryVersion: 3,
    deliverySummary: { ...handoff.managed!.deliverySummary!, version: 3 } } };
  disclose("M03", renewed);
  disclose("M04", renewed, { ...grant, coordinatorGeneration: 2 });
  disclose("M05", { ...renewed, managed: { ...renewed.managed, deliverySummary: { ...renewed.managed.deliverySummary, clearedAt: at } } });
  return journeySpecs.map(spec => {
    const actual = observations.get(spec.id);
    if (!actual) throw new Error("Missing synthetic observation: " + spec.id);
    return { ...spec, synthetic: true, actual };
  });
}
