// SPDX-License-Identifier: GPL-3.0-or-later
import { goalCandidateProblem, resourceDefault, type Agent, type Dot, type PlanEdit, type PlanOption } from "@opendots/contracts";
import { allRuntimes, capStatus } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { selectReadOnlyExecutors } from "../execution-selection/select.ts";
import type { HttpAppDeps } from "./deps.ts";
import { digest } from "./dialogue-log.ts";
import { hardLimit, onlyCurrent, readLimit } from "./plan-content.ts";

type Env = Pick<HttpAppDeps, "store" | "clock" | "quotas">;
const named = (text: string, name: string) => {
  if (!name) return false;
  const pattern = name.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![a-zA-Z0-9_-])" + pattern + "(?![a-zA-Z0-9_-])", "iu").test(text);
};
function unique(options: PlanOption[]) {
  return options.length === 1 ? options[0]!.id : null;
}
const identity = (dot?: Dot) => dot && [dot.id, dot.role, dot.name, dot.charter, dot.contextGeneration ?? 1,
  dot.permissionCeiling, dot.projectIds, dot.responsibility, dot.brain, dot.model];

/** A preview evaluates the consequences of selecting each account independently.
 * The approval path re-reads the directory and pins exactly one identity. */
export function planDirectory({ store, clock, quotas }: Env, source: Dot) {
  const settings = store.settings();
  const runtimes = allRuntimes(store, clock.now());
  const accounts = store.find("accounts", {});
  const samples = quotas?.selectionOverview?.() ?? [];
  const nowMs = clock.nowMs();
  const directory = store.find("projects", {});
  const projects: PlanOption[] = directory.map(p => ({ id: p.id, label: p.name + " · " +
    (p.machineId ? "远端 " + p.machineId : "本机") + " · " + p.rootPath + " · " + p.id,
    ...(p.machineId && { reason: "此计划只支持本机项目" }) }));
  const known = store.find("dots", {}).filter(d => d.role === "specialist");
  const specialists = known.filter(d => !d.archivedAt &&
    (source.role === "chief" || d.id === source.id));
  const spaces = store.find("workspaces", {});
  const limited = new Set(specialists.filter(d => capStatus(store, d.id, nowMs)).map(d => d.id));
  const queued = new Map<string, number>();
  for (const a of store.find("agents", { status: "queued" }))
    queued.set(a.runtimeId, 1 + (queued.get(a.runtimeId) ?? 0));
  return (edit: PlanEdit, original: string, suggest: "preview" | "project" | "workspace" | "owner" | false = false) => {
    const item = { ...edit };
    const issues: string[] = [];
    const wording = item.title + "\n" + item.description;
    const mentioned = directory.filter(p => named(wording, p.name));
    if (suggest === "preview") {
      const namedId = unique(mentioned.map(p => ({ id: p.id, label: p.name })));
      item.projectId = namedId ?? (!mentioned.length && !/(?:项目|仓库|工作区)\s*\S/u.test(wording) ? unique(projects) : null);
    }
    const project = directory.find(p => p.id === item.projectId) ?? null;
    if (!project || project.machineId) issues.push("请选择一个明确的本机项目，核对名称与目录。");
    const workspaces = spaces.filter(w => w.projectId === project?.id).map(w => ({
      id: w.id, label: [w.shortName, w.branch, w.path, w.id].filter(Boolean).join(" · "),
      ...((w.status !== "ready" || w.machineId !== null || w.kind === "merge_temp" || w.workOrderId) &&
        { reason: "需要就绪且未被其他任务占用的本机工作区" }),
    }));
    if (suggest === "preview" || suggest === "project") item.workspaceId ??= unique(workspaces.filter(w => !w.reason));
    const workspace = spaces.find(w => w.id === item.workspaceId && w.projectId === project?.id) ?? null;
    if (!workspace || workspaces.find(w => w.id === item.workspaceId)?.reason) issues.push("请核对并固定一个可用的工作区。");
    const scope = project ? { kind: "project" as const, projectId: project.id, workspaceId: workspace?.id } : undefined;
    const owners = specialists.map(dot => {
      const reason = goalCandidateProblem(dot, scope, runtimes) ||
        (limited.has(dot.id) ? "负责人已达到费用上限" : null);
      return { id: dot.id, label: dot.name + " · " + dot.id, ...(reason && { reason }) };
    });
    // Never fall back to a default when the owner asked for someone else.
    // Keep out-of-scope identities out of the picker and of the explanation.
    const mentionedOwners = known.filter(d => named(wording, d.name));
    const namedOwners = owners.filter(o => mentionedOwners.some(d => d.id === o.id));
    const unavailable = namedOwners.length !== mentionedOwners.length ||
      (!mentionedOwners.length && /(?:交给|指派给|指定负责人(?:为|是)?|改派给)\s*[^，。；,;\n\s]|(?:请让|指定|由|让|找)\s*[^，。；,;\n]{1,28}(?:助手|核查员|专员|Dot)/iu.test(wording));
    if (suggest && suggest !== "owner" && project && !item.dotId && !unavailable) {
      const available = owners.filter(x => !x.reason);
      const defaults = available.filter(o => resourceDefault(specialists.find(d => d.id === o.id)!, scope!));
      item.dotId = namedOwners.length ? unique(namedOwners) : unique(defaults) ?? unique(available);
    }
    const owner = specialists.find(d => d.id === item.dotId);
    const ownerProblem = owners.find(o => o.id === item.dotId)?.reason;
    if (!owner && unavailable) issues.push("指定的负责人已归档、不在当前可选范围或无法识别。请明确选择本项目可用的专业 Dot。");
    else if (!owner || ownerProblem) issues.push(ownerProblem ?? "请选择有此项目权限的专业 Dot。");
    const paused = source.archivedAt || source.rotating || source.compacting || !["idle", "running"].includes(source.status) ||
      store.platformState("paused");
    if (paused) issues.push("当前已暂停或会话不可用，请稍后重新核对。");
    const limits = [original, wording, item.criterion].join("\n");
    const strict = hardLimit(limits);
    const fixed = onlyCurrent.test(limits);
    const authorized = runtimes.filter(rt => !fixed || rt.id === settings.agents.defaultRuntime);
    const pins = runtimes.map(rt => ({ runtimeId: rt.id, accountId: rt.accountId, loginGeneration: rt.status.loginGeneration ?? null }));
    const selection = selectReadOnlyExecutors({
      nowMs, runtimes, accounts, queued, quotas: samples, project, workspace,
      permission: { projectIds: owner?.projectIds ?? [], readOnly: !!owner && !ownerProblem && !paused },
      authorizedRuntimeIds: authorized.map(rt => rt.id), approvedAccounts: pins,
      budget: { strict, problem: null }, defaultRuntimeId: settings.agents.defaultRuntime,
      codexDefaultModel: settings.codex.defaultModel,
    });
    const byId = (id: string | null) => runtimes.find(rt => rt.id === id);
    // Informational snapshot only. Never make a transient queue length part
    // of a grant or select a different account when a candidate is waiting.
    const executorNotes = selection.candidates.map(c => {
      const check = c.reasons.map(r => r.checkAfter).filter((date): date is string => !!date).sort().at(-1);
      const rank = selection.eligibleRuntimeIds.indexOf(c.runtimeId);
      const note = rank < 0 ? c.reasons.map(r => r.message).join("。") +
        (check ? "。可在 " + check + " 后重新核对，仍需新读数" : "") :
        [rank === 0 ? "优先核对" : "其他可选", c.runtimeId === settings.agents.defaultRuntime ? "职责默认" : "非默认",
          c.rankingReasons[2], "排队 " + c.queued + " 项", c.quota?.at ? "额度采样 " + c.quota.at : "暂无可用额度读数"].join(" · ");
      return { id: c.runtimeId, note };
    });
    const executors = selection.candidates.map(c => ({
      id: c.runtimeId, label: [byId(c.runtimeId)?.name, c.accountId, c.model ?? "驱动默认模型", c.runtimeId].join(" · "),
      ...(c.status !== "eligible" && { reason: c.reasons.map(r => r.message).join("。") }),
    }));
    if (suggest && !item.runtimeId) {
      const requested = executors.filter(o => named(wording, byId(o.id)!.name));
      item.runtimeId = requested.length ? unique(requested) : unique(executors.filter(o => !o.reason));
    }
    const rt = byId(item.runtimeId);
    const candidate = selection.candidates.find(c => c.runtimeId === item.runtimeId);
    if (readLimit(limits))
      issues.push("本次有额外的读取范围限制，当前工作区不能证明已强制隔离。请先使用隔离的工作区并重新制定计划。");
    if (strict) issues.push("当前执行器无法保证费用硬上限。未执行，请改用可强制限额的方式。");
    if (fixed && item.runtimeId !== settings.agents.defaultRuntime) issues.push("已限制为当前默认账户，不会切换账户。");
    if (candidate?.status !== "eligible") issues.push(candidate?.reasons[0]?.message ?? "请选择已就绪、有可信额度且能强制只读的执行器。");
    const binding = digest([identity(source), source.currentSessionId, identity(owner), project,
      workspace && [workspace.id, workspace.path, workspace.projectId, workspace.branch, workspace.kind, workspace.machineId],
      rt && { ...rt, status: [rt.status.version, rt.status.loginGeneration, rt.status.capabilities, rt.status.supportedLevels] },
      candidate?.model, candidate?.sharedAccountKey, settings.providers]);
    return { item, binding, rt, candidate, view: { ...item, issues, projects, owners, workspaces, executors, executorNotes } };
  };
}

/** A session revoke, scope change or expired quota while queued must precede any native start. */
export function planLaunchProblem(db: Db, env: Env, agent: Agent, disableCoordination: boolean) {
  const m = agent.workOrderId ? env.store.get("workOrders", agent.workOrderId)?.managed : null;
  const approval = m?.planApproval;
  if (!m || !approval) return null;
  if (agent.briefSent || (agent.currentTurnId && env.store.get("agentTurns", agent.currentTurnId)?.nativeTurnId)) return null;
  if (disableCoordination && (m.dependsOn.length || approval.priorChecks?.length))
    return "自动跟进已停用，尚未发出后续检查。";
  const scope = m.scope;
  const origin = m.coordination?.origin;
  const source = origin && env.store.get("dots", origin.dotId);
  if (!origin || !source || scope.kind !== "project" || !scope.workspaceId || source.currentSessionId !== origin.sessionId ||
      !db.get("SELECT 1 FROM goal_receipts r JOIN web_sessions s ON r.session_hash=s.session_hash " +
        "WHERE r.request_hash GLOB 'plan:*' AND substr(r.request_hash,-36)=? AND r.expires_ms>? AND s.expires_at>?",
        approval.planId, env.clock.nowMs(), env.clock.now()))
    return "计划来源或主控会话已失效，未启动。";
  const current = planDirectory(env, source)({
    title: "", description: "", criterion: "", budgetUsd: null, dotId: agent.dotId,
    projectId: scope.projectId, workspaceId: scope.workspaceId, runtimeId: agent.runtimeId,
  }, "");
  return current.view.issues[0] ?? (current.binding !== approval.fingerprint ? "执行范围或账户已变化，未启动。" : null);
}
