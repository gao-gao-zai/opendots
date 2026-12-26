// SPDX-License-Identifier: GPL-3.0-or-later
import { goalCandidateProblem, GoalCreate, mergeCheckpoints, OrderMerge, rankGoalExecutors, remoteTargetVersion, resourceDefault, supportsGoalExecution, type ManagedOrder, type AgentRuntime, type Dot, type GoalOrigin, type GoalScope, type MachineView, type Project, type Workspace, type WorkOrder } from "@opendots/contracts";
import type { PlanDraft } from "./ManagedPlan.tsx";

export interface Directory {
  dots: readonly Dot[];
  projects: readonly Project[];
  machines: readonly MachineView[];
  runtimes: readonly AgentRuntime[];
  workspaces: readonly Workspace[];
  preferredRuntime?: string;
  codexDefaultModel?: string | null;
  queued?: ReadonlyMap<string, number>;
}

export function mergePreview(workOrderId: string, m: ManagedOrder, sourceBranch: string, targetBranch: string, targetCommit: string,
  plan: WorkOrder["plan"] = []) {
  const checkpoints = mergeCheckpoints(plan, m);
  const merge = OrderMerge.safeParse({ workOrderId, revision: m.revision, mergeVersion: m.mergeVersion ?? 0,
    ...(checkpoints.length && { checkpoints }),
    sourceBranch, targetBranch, sourceCommit: m.criteria[0]?.checkpointCommit, targetCommit }).data;
  return { merge, fingerprint: merge ? JSON.stringify(merge) : "" };
}

export function machineLabel(d: Directory, id: string | null) {
  return id === null ? "本机" : (d.machines.find((m) => m.id === id)?.name ?? "未登记") + " · " + id;
}

export function scopeLabel(d: Directory, scope: GoalScope) {
  if (scope.kind === "materials") return "仅本次提供的资料 · 不派文件或电脑执行器";
  if (scope.kind === "host") return "电脑 · " + machineLabel(d, scope.machineId) + " · 只读";
  const p = d.projects.find((x) => x.id === scope.projectId);
  if (!p) return "未登记的项目 · " + scope.projectId;
  const w = d.workspaces.find((x) => x.id === scope.workspaceId && x.projectId === p.id);
  return [p.name, machineLabel(d, p.machineId), w?.path ?? p.rootPath, p.id, w?.branch, scope.workspaceId].filter(Boolean).join(" · ");
}

export function availableWorkspaces(d: Directory, projectId: string) {
  const project = d.projects.find(p => p.id === projectId);
  if (!project) return [];
  return d.workspaces.filter(w => w.projectId === project.id && w.machineId === project.machineId &&
    w.status === "ready" && w.kind !== "merge_temp" && !w.workOrderId);
}

export function candidateProblem(dot: Dot, scope: GoalScope, d: Directory, mode: "recommend" | "manual" = "recommend") {
  return goalCandidateProblem(dot, scope, d.runtimes, mode);
}

export function resourceOrigin(d: Directory, items: readonly { dotId: string }[], drafts: readonly ItemDraft[] = [],
  byChief = false): GoalOrigin | undefined {
  const ids = new Set(items.map(item => item.dotId));
  const source = d.dots.find(x => (!byChief && ids.size === 1 ? ids.has(x.id) : x.role === "chief") &&
    !x.archivedAt && !x.rotating && !x.compacting && ["idle", "running"].includes(x.status));
  const manualItems = items.flatMap((item, i) => drafts[i]?.dotId === item.dotId ? [i] : []);
  if (source) return { dotId: source.id, sessionId: source.currentSessionId, resourceGeneration: source.contextGeneration ?? 1,
    ...(manualItems.length && { manualItems }) };
}

export function executionTarget(d: Directory, scope: GoalScope) {
  const id = scope.kind === "host" ? scope.machineId : scope.kind === "project" ?
    d.projects.find(p => p.id === scope.projectId)?.machineId : null;
  const machine = id ? d.machines.find(m => m.id === id) : undefined;
  const invalid = id === null ? null : !machine ? "找不到原执行机" : !machine.enabled ? "原执行机已禁用" :
    !machine.identity || !machine.hostKeys.length || machine.pendingIdentity || machine.pendingHostKeys ?
      "请先在机器设置里核对原执行机身份与指纹" : null;
  const blocked = invalid ?? (machine && machine.link.state !== "ready" ? "原执行机未连接，任务保留在原机器，不能在本机代跑" :
    machine?.pendingCleanup ? "原执行机仍有进程未确认清理，请先核对远端状态" : null);
  // Include identity and directory changes even when the displayed name has not changed.
  const version = JSON.stringify([scopeLabel(d, scope), machine?.identity, machine?.hostKeys, blocked]);
  const expectedRemoteTarget = machine && !invalid ? remoteTargetVersion(machine,
    scope.kind === "project" ? d.projects.find(p => p.id === scope.projectId) : null,
    scope.kind === "project" ? d.workspaces.find(w => w.id === scope.workspaceId) : null) : undefined;
  return { invalid, blocked, version, expectedRemoteTarget };
}

export function executors(d: Directory, scope: GoalScope, level: "read_only" | "workspace_write") {
  if (scope.kind === "materials" || (scope.kind === "host" && level !== "read_only")) return [];
  const id = scope.kind === "host" ? scope.machineId : d.projects.find((p) => p.id === scope.projectId)?.machineId;
  if (id === undefined || executionTarget(d, scope).blocked) return [];
  const available = d.runtimes.filter(rt => rt.machineId === id && supportsGoalExecution(rt, scope.kind === "host", level));
  return rankGoalExecutors(available, d.preferredRuntime, d.queued, d.codexDefaultModel);
}

// 只计算建议。提案中的编号必须在已授权候选中，指定或续办对象不可用时不换人。
export function recommend(d: Directory, scope: GoalScope, choice: {
  explicit?: string; previous?: string; duty?: string; proposed?: readonly string[];
}) {
  const eligible = d.dots.filter((x) => !candidateProblem(x, scope, d));
  const requested = choice.explicit || choice.previous;
  if (requested) {
    const dot = d.dots.find((x) => x.id === requested);
    const reason = dot ? candidateProblem(dot, scope, d, "manual") : "指定负责人不存在或已归档";
    return { dot: reason ? undefined : dot, reason: reason ?? (choice.explicit ? "已明确指定" : "沿用原负责人") };
  }
  const byResource = eligible.filter(dot => resourceDefault(dot, scope));
  const duty = choice.duty?.trim();
  const levels: [Dot[], string][] = [
    [byResource, "资源默认负责人"],
    [eligible.filter((x) => duty && x.responsibility?.defaultDuty === duty), "职责默认负责人"],
    [eligible.filter((x) => choice.proposed?.includes(x.id)), "职责建议"],
    [eligible, "此范围仅有一位候选"],
  ];
  for (const [dots, reason] of levels) {
    if (dots.length === 1) return { dot: dots[0], reason };
    if (dots.length > 1) return { dot: undefined, reason: "多位候选符合条件，请指定负责人" };
  }
  return { dot: undefined, reason: "暂无合格候选，请检查职责和权限" };
}

export interface ItemDraft extends PlanDraft {
  questions?: string[];
  clarifiedFor?: string;
  // Dependencies on existing orders are held with the rest of an extension draft.
  waitFor?: string[];
  scope: GoalScope | null;
  dotId: string;
  title: string;
  description: string;
  criteria: string;
  duty: string;
  allowMerge?: boolean;
  proposed?: string;
  dependsOn: number[];
}

export function blankItem(dotId = "", scope: GoalScope | null = null): ItemDraft {
  return { scope, dotId, title: "", description: "", criteria: "", duty: "", dependsOn: [] };
}

export function lines(text: string) {
  return text.split("\n").map((s) => s.trim()).filter(Boolean);
}

export interface SuggestedGoal {
  title: string;
  questions: string[];
  globalQuestions?: string[];
  items: { title: string; description: string; criteria: string[]; dependsOn: number[]; scope: GoalScope | null; dotId: string | null; questions?: string[] }[];
}

// Use only the scope the user selected before the model call. A response cannot
// select a project, agent or authority on behalf of the user.
export function proposalItems(suggestion: SuggestedGoal, owner: string, scope: GoalScope | null) {
  return suggestion.items.map((item, index) => ({
    ...blankItem(owner, scope), proposed: item.dotId ?? undefined, title: item.title, description: item.description,
    criteria: item.criteria.join("\n"), dependsOn: item.dependsOn.filter((i) => i >= 0 && i < index),
    questions: item.questions ?? [],
  }));
}

export function globalProposalQuestions(suggestion: SuggestedGoal) {
  // A legacy proposal has no trustworthy item binding.
  return suggestion.globalQuestions ?? suggestion.questions;
}

export function clarificationStamp(item: ItemDraft) {
  const { clarifiedFor: _stamp, ...content } = item;
  return JSON.stringify(content);
}

export function needsClarification(item: ItemDraft) {
  return !!item.questions?.length && item.clarifiedFor !== clarificationStamp(item);
}

/** Keep original indices stable. Never remove an edge to make an item ready. */
export function partitionGoalItems(items: readonly ItemDraft[], valid: (item: ItemDraft) => boolean,
  globallyBlocked = false, created: Readonly<Record<number, string>> = {}) {
  const ready: number[] = [];
  const deferred: number[] = [];
  items.forEach((item, i) => {
    if (created[i]) return;
    const dependenciesReady = item.dependsOn.every(n => Number.isInteger(n) && n >= 0 && n < i &&
      (!!created[n] || ready.includes(n)));
    if (!globallyBlocked && !needsClarification(item) && valid(item) && dependenciesReady) ready.push(i);
    else deferred.push(i);
  });
  return { ready, deferred };
}

export function selectedGoalItems(items: readonly ItemDraft[], indices: readonly number[]) {
  return indices.map(i => ({ ...items[i]!, dependsOn: items[i]!.dependsOn.map(n => indices.indexOf(n)) }));
}

export function replacementPreview(d: Directory, currentId: string, draft: ItemDraft, budget: string) {
  if (!draft.dotId || draft.dotId === currentId || !draft.title.trim() || draft.dependsOn.length) return null;
  const item = goalPreview(d, draft.title, [draft])?.items[0];
  if (!item || item.dotId !== draft.dotId) return null;
  const amount = budget.trim() ? Number(budget) : undefined;
  if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) return null;
  const { dotId, title, description, scope, criteria } = item;
  return { dotId, title, description, scope, criteria, expectedRemoteTarget: item.expectedRemoteTarget,
    ...(item.steps && { steps: item.steps }), ...(item.criterionRules && { criterionRules: item.criterionRules }),
    ...(amount !== undefined && { budgetUsd: amount }) };
}

export function selectionFor(item: ItemDraft) {
  return { explicit: item.dotId, duty: item.duty, proposed: item.proposed ? [item.proposed] : [] };
}

export function goalPreview(d: Directory, title: string, items: readonly ItemDraft[]) {
  const body = [];
  for (const [i, item] of items.entries()) {
    const s = item.scope;
    if (!s || item.dependsOn.some((n) => n < 0 || n >= i)) return null;
    if (s.kind === "project" && (!d.projects.some((p) => p.id === s.projectId) ||
      (s.workspaceId && !availableWorkspaces(d, s.projectId).some(w => w.id === s.workspaceId)))) return null;
    const { invalid, expectedRemoteTarget } = executionTarget(d, s);
    if (invalid) return null;
    const { dot } = recommend(d, s, selectionFor(item));
    if (new Set(lines(item.criteria)).size !== lines(item.criteria).length) return null;
    if (!dot) return null;
    if (item.steps?.length && (s.kind === "materials" || (s.kind === "project" && !s.workspaceId) ||
        item.steps.some((step, j) => (step.kind === "review" && (!step.dependsOn.length || s.kind !== "project")) ||
          step.dependsOn.some(n => n < 0 || n >= j)))) return null;
    if (item.criterionRules && item.criterionRules.length !== lines(item.criteria).length) return null;
    body.push({ ...(item.allowMerge && s.kind === "project" && s.workspaceId && { allowMerge: true }), dotId: dot.id,
      ...(item.steps?.length && { steps: item.steps }), ...(item.criterionRules && { criterionRules: item.criterionRules }),
      title: item.title || title, description: item.description, scope: s, expectedRemoteTarget, criteria: lines(item.criteria), dependsOn: item.dependsOn });
  }
  return GoalCreate.safeParse({ title, items: body }).data ?? null;
}
