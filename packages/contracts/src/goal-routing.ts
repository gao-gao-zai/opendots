// SPDX-License-Identifier: GPL-3.0-or-later
import type { z } from "zod";
import type { AgentRuntime, Dot, Project, Workspace } from "./entities.ts";
import type { GoalCreate, GoalScope } from "./goals.ts";
import { builtinHostTaskProblem, enforcement, supportedLevels } from "./levels.ts";
import { sha256Hex } from "./sha256.ts";

type Goal = z.infer<typeof GoalCreate>;
type Directory = {
  dots: readonly Dot[];
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  runtimes: readonly AgentRuntime[];
  codexDefaultModel?: string | null;
};

/** Codex 默认值由全局设置提供，内置助手使用所配置的模型。未设置时沿用驱动默认值。 */
export function runtimeDefaultModel(rt: AgentRuntime, codexDefaultModel?: string | null): string | null {
  if (rt.kind === "codex") return codexDefaultModel ?? rt.defaultModel;
  if (rt.kind === "builtin") return rt.builtin?.model?.modelId ?? rt.defaultModel;
  return rt.defaultModel;
}

export function resourceDefault(dot: Dot, scope: GoalScope): boolean {
  const profile = dot.responsibility;
  return !!profile && (scope.kind === "project" ? profile.defaultProjects.includes(scope.projectId)
    : scope.kind === "host" && profile.defaultMachines.includes(scope.machineId));
}

/** 提案目录和人工选人共用。这里核对负责人资格，执行器的权限、预算和版本另在派发前核对。 */
export function goalCandidateProblem(dot: Dot, scope: GoalScope | undefined, runtimes: readonly AgentRuntime[],
    mode: "recommend" | "manual" = "recommend") {
  if (dot.role !== "specialist" || dot.archivedAt) return "已归档或不是专业 Dot";
  if (mode === "recommend" && !dot.charter.trim()) return "请先补充职责";
  if (dot.status === "paused") return "已暂停，请检查预算与暂停原因";
  if (!["idle", "running"].includes(dot.status) || dot.rotating || dot.compacting) return "会话尚未就绪";
  if (scope?.kind === "project" && !dot.projectIds.includes(scope.projectId)) return "未绑定此项目";
  if (scope?.kind === "host") {
    if (!dot.allowHostAgents) return "未启用电脑任务";
    if (scope.machineId !== null && !dot.hostMachineIds.includes(scope.machineId)) return "未允许这台机器";
  }
  const brain = dot.brain;
  return dotBrainProblem(dot, brain.kind === "api" ? null : runtimes.find(x => x.id === brain.runtimeId && x.kind === brain.kind));
}

export function dotBrainProblem(dot: Dot, rt: AgentRuntime | null | undefined) {
  const brain = dot.brain;
  if (brain.kind === "api") return dot.model?.modelId.trim() ? null : "未设置模型";
  if (!rt || rt.kind !== brain.kind || rt.id !== brain.runtimeId) return "所选大脑条目不可用";
  if (!rt?.enabled || rt.status.state !== "ready") return "大脑条目未就绪，请核对安装、登录与启用状态";
  if (brain.model && rt.status.models.length && !rt.status.models.includes(brain.model)) return "指定模型不可用";
  const check = rt.status.dotToolCheck;
  if (rt.kind === "codex" && (!check?.ok || check.version !== rt.status.version)) return "请先重新核对当前版本的 Codex 工具";
  return null;
}

/** 已登记的能力和驱动实际能强制执行的档位都须匹配。仍需派发时单独核对账号、模型和批准。 */
export function supportsGoalExecution(rt: AgentRuntime, host: boolean, level: "read_only" | "workspace_write") {
  if ((rt.source === "machine") !== (rt.machineId !== null) || !rt.enabled ||
      rt.status.state !== "ready" || !rt.status.supportedLevels.includes(level) ||
      !supportedLevels(rt).includes(level)) return false;
  if (host && (level !== "read_only" || !rt.status.capabilities?.execution.hostReadOnly ||
      (rt.kind === "builtin" && builtinHostTaskProblem(rt, level, false)))) return false;
  const actual = enforcement(rt, level, false);
  return actual.network === "blocked" && actual.writes === "os" && actual.denyRead === "yes";
}

export type GoalRoutingInput = {
  enabled: boolean;
  intent: "manual" | "read_only";
  source: "owner" | "proposal" | "conversation";
};

const fallback = {
  disabled: "自动分派预演未开启，按原规则推荐。",
  intent: "需要本人明确选择只读登记，不能从任务文字推断。",
  source: "模型提案、会话转交和续办需要本人核对。",
  incomplete: "请补全目标、固定范围、负责人和验收清单。",
  complex: "仅预演单项登记。依赖、执行步骤、平台检查和合并需要另行核对。",
  budget: "涉及预算或付费，请本人核对。预演不批准费用。",
  scope: "需要本机固定工作区或已授权的本机只读电脑范围。",
  missing: "未设置资源默认负责人。职责建议或只剩一名候选都需本人核对。",
  conflict: "该资源有多位默认负责人，请本人选择。",
  owner: "指定人和唯一资源默认负责人不一致，保留本人选择。",
  unavailable: "默认负责人未就绪、缺少职责或无法核实隔离会话资格。",
  permission: "负责人缺少资源授权，或项目权限上限未固定为只读。",
  runtime: "没有可强制只读和断网的本机执行器。",
} as const;

function manual(code: keyof typeof fallback) {
  return { code, message: fallback[code], routing: undefined };
}

/**
 * 只评估在主控登记这一动作。不会调用模型、执行、批准、接单或外发。
 * 真实评估前只有预演和人工确认两种结果，任何客户端参数都不能切换为自动执行。
 */
export function previewGoalRouting(d: Directory, goal: Goal | null, input: GoalRoutingInput) {
  if (!input.enabled) return manual("disabled");
  const origin = goal?.origin;
  if (input.source !== "owner" || (origin && (!origin.resourceGeneration || origin.transfer))) return manual("source");
  if (goal && goal.items.length !== 1) return manual("complex");
  if (input.intent !== "read_only") return manual("intent");
  if (!goal) return manual("incomplete");
  const item = goal.items[0];
  if (!item || item.allowMerge || item.dependsOn?.length || item.steps?.length ||
      item.criterionRules?.length) return manual("complex");
  if (goal.budgetUsd !== undefined || item.budgetUsd !== undefined || goal.strictBudget) return manual("budget");
  const scope = item.scope;
  let target: unknown[];
  if (scope.kind === "project") {
    const p = d.projects.find(x => x.id === scope.projectId);
    const w = d.workspaces.find(x => x.id === scope.workspaceId);
    if (!p || p.machineId !== null || !w || w.machineId !== null || w.projectId !== p.id ||
        w.status !== "ready" || w.kind === "merge_temp" || w.workOrderId) return manual("scope");
    target = ["project", p.id, p.rootPath, p.updatedAt, w.id, w.kind, w.path, w.branch, w.updatedAt];
  } else if (scope.kind === "host" && scope.machineId === null) target = ["host", null];
  else return manual("scope");

  // A paused or misconfigured second default is still an ambiguity, not permission to pick the other.
  const bound = d.dots.filter(dot => !dot.archivedAt && dot.role === "specialist" && resourceDefault(dot, scope));
  const dot = bound[0];
  if (!dot) return manual("missing");
  if (bound.length !== 1) return manual("conflict");
  if (dot.id !== item.dotId) return manual("owner");
  if (origin && (origin.dotId !== dot.id || origin.sessionId !== dot.currentSessionId ||
    origin.resourceGeneration !== (dot.contextGeneration ?? 1))) return manual("source");
  if (!dot.charter.trim() || dot.rotating || dot.compacting || !["idle", "running"].includes(dot.status) ||
      dot.brain.kind !== "api" || !dot.model?.modelId.trim()) return manual("unavailable");
  if (scope.kind === "project" ? !dot.projectIds.includes(scope.projectId) || dot.permissionCeiling !== "read_only"
    : !dot.allowHostAgents) return manual("permission");

  const runtimes = d.runtimes.filter(r => r.machineId === null &&
    supportsGoalExecution(r, scope.kind === "host", "read_only"));
  if (!runtimes.length) return manual("runtime");
  const witnesses = runtimes.sort((a, b) => compareId(a.id, b.id)).map(r => [
    r.id, r.kind, r.accountId, r.updatedAt, r.status.loginGeneration, r.status.version, runtimeDefaultModel(r, d.codexDefaultModel),
  ]);
  const fingerprint = sha256Hex(JSON.stringify(["preview_read_only", goal.title, item.title, item.description,
    item.criteria, target, dot.id, dot.name, dot.charter, dot.responsibility?.version, dot.updatedAt,
    dot.contextGeneration, dot.permissionCeiling, dot.model.provider, dot.model.modelId, witnesses,
    ...(origin ? [origin.dotId, origin.sessionId, origin.resourceGeneration] : [])]));
  return { code: "eligible" as const, message: "唯一资源绑定与只读资格已核对。真实评估完成前仍需本人确认负责人和建单。",
    routing: { kind: "preview_read_only" as const, fingerprint } };
}

function compareId(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 仅排列已经可用的条目，不替用户选定执行器。已知单价以等量未缓存输入、输出作比较。 */
export function rankGoalExecutors(candidates: readonly AgentRuntime[], preferred?: string, queued?: ReadonlyMap<string, number>,
  codexDefaultModel?: string | null) {
  const modelFit = (r: AgentRuntime) => {
    const model = runtimeDefaultModel(r, codexDefaultModel);
    return model && r.status.models.includes(model) ? 0 : 1;
  };
  const price = (r: AgentRuntime) => r.price ? r.price.inputPerM + r.price.outputPerM : 0;
  return [...candidates].sort((a, b) =>
    Number(b.id === preferred) - Number(a.id === preferred) ||
    modelFit(a) - modelFit(b) ||
    Number(!!b.price) - Number(!!a.price) ||
    price(a) - price(b) ||
    (queued?.get(a.id) ?? 0) - (queued?.get(b.id) ?? 0) ||
    compareId(a.id, b.id));
}
