// SPDX-License-Identifier: GPL-3.0-or-later
import { runtimeDefaultModel, supportsGoalExecution, type Account, type AgentRuntime, type PlatformQuota, type Project, type Workspace } from "@opendots/contracts";

/** Server-created identity pins. Never accept these values from a recommendation request. */
export interface ExecutionAccountPin {
  runtimeId: string;
  accountId: string;
  loginGeneration: string | null;
}

/** A passive QuotaService projection, joined before its opaque public row IDs leave the server. */
export interface ExecutionQuotaBinding extends ExecutionAccountPin {
  /** Opaque, generation-bound identity from the quota service; not a secret reference or endpoint. */
  sharedAccountKey: string;
  quota: PlatformQuota;
}

export type SelectionReasonCode = "scope" | "permission" | "disabled" | "login" | "isolation" |
  "account_approval" | "account_changed" | "account_switch_refused" | "model" | "hard_budget" |
  "budget" | "limited" | "quota_unknown" | "quota_stale" | "reset_wait" | "quota_exhausted";
export interface SelectionReason {
  code: SelectionReasonCode;
  message: string;
  /** An observation may be checked after this time; this never authorizes a probe or execution. */
  checkAfter?: string;
}
export interface ExecutionSelectionInput {
  nowMs: number;
  runtimes: readonly AgentRuntime[];
  accounts: readonly Account[];
  project: Pick<Project, "id" | "machineId"> | null;
  workspace: Pick<Workspace, "id" | "projectId" | "machineId" | "status" | "kind" | "workOrderId"> | null;
  /** Current effective resource permission, computed on the server. */
  permission: { projectIds: readonly string[]; readOnly: boolean };
  /** Current effective runtime allowlist, not a model recommendation. */
  authorizedRuntimeIds: readonly string[];
  approvedAccounts: readonly ExecutionAccountPin[];
  /** An explicit refusal to change accounts excludes all other identities, including approved ones. */
  refusedAccountSwitch?: ExecutionAccountPin;
  quotas: readonly ExecutionQuotaBinding[];
  /** Result of the existing server-side goalBudgetProblem check. Preview never reserves funds. */
  budget: { strict: boolean; problem: string | null };
  preferredRuntimeId?: string;
  defaultRuntimeId?: string;
  requestedModel?: string | null;
  codexDefaultModel?: string | null;
  queued?: ReadonlyMap<string, number>;
}
export interface ExecutionCandidate {
  runtimeId: string;
  accountId: string;
  model: string | null;
  status: "eligible" | "waiting" | "confirmation_required" | "unavailable";
  reasons: SelectionReason[];
  quota: PlatformQuota | null;
  /** No aggregate balance: each upstream window retains its own unit and reset. */
  sharedAccountKey: string | null;
  queued: number;
  rankingReasons: string[];
}
export interface ExecutionSelection {
  candidates: ExecutionCandidate[];
  /** Ranked identifiers, never an implicit selection or dispatch permission. */
  eligibleRuntimeIds: string[];
  sharedAccounts: { key: string; runtimeIds: string[]; quota: PlatformQuota }[];
}

const MAX_AGE_MS = 20 * 60_000;
const waitCodes = new Set<SelectionReasonCode>(["limited", "quota_unknown", "quota_stale", "reset_wait", "quota_exhausted"]);
const confirmationCodes = new Set<SelectionReasonCode>(["account_approval", "account_changed"]);
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const stamp = (at: string | null | undefined) => at ? Date.parse(at) : Number.NaN;
function sameAccount(pin: ExecutionAccountPin, rt: AgentRuntime): boolean {
  return pin.runtimeId === rt.id && pin.accountId === rt.accountId && pin.loginGeneration === (rt.status.loginGeneration ?? null);
}
function sameIdentity(pin: ExecutionAccountPin, rt: AgentRuntime): boolean {
  return pin.accountId === rt.accountId && pin.loginGeneration === (rt.status.loginGeneration ?? null);
}
function reason(code: SelectionReasonCode, message: string, checkAfter?: string): SelectionReason {
  return { code, message, ...(checkAfter && { checkAfter }) };
}

function quotaProblems(quota: PlatformQuota | undefined, now: number, since: number): SelectionReason[] {
  if (!quota) return [reason("quota_unknown", "没有当前账户的可信额度样本，等待新证据")];
  const at = stamp(quota.at);
  if (!Number.isFinite(at) || at > now || quota.source !== "official")
    return [reason("quota_unknown", "额度来源或观测时间未知，等待新证据")];
  if (at < since) return [reason("account_changed", "额度样本早于当前账户或配置，需重新确认并等待新证据")];
  if (quota.limitedUntil && stamp(quota.limitedUntil) > now)
    return [reason("limited", "当前共享账户暂时受限", quota.limitedUntil)];
  if (quota.limitedUntil && stamp(quota.limitedUntil) <= now && at <= stamp(quota.limitedUntil))
    return [reason("reset_wait", "受限等待时间已到，仍需新的额度证据")];
  const reset = quota.windows.find(w => w.resetsAt !== null && (!Number.isFinite(stamp(w.resetsAt)) || stamp(w.resetsAt) <= now));
  if (reset) return [reason("reset_wait", "额度窗口已到重置时间，等待新样本，不能推断恢复")];
  if (quota.status === "stale" || now - at >= MAX_AGE_MS)
    return [reason("quota_stale", "额度样本已过期，等待新证据")];
  if (quota.status !== "ok" || !quota.windows.length)
    return [reason("quota_unknown", "额度不可确认，等待可信的当前样本")];
  // One exhausted window blocks the account. Windows never sum or offset one another.
  const exhausted = quota.windows.find(w => w.remaining !== null && Number.isFinite(w.remaining) && w.remaining <= 0);
  if (exhausted) return [reason("quota_exhausted", "至少一个额度窗口已用尽", exhausted.resetsAt ?? undefined)];
  if (quota.windows.some(w => w.remaining === null ? !w.unlimited : !Number.isFinite(w.remaining)))
    return [reason("quota_unknown", "部分额度窗口未知，不能当作零或充足")];
  return [];
}

/**
 * Pure, local and read-only. It reads no keys, starts no quota refresh, changes no permission,
 * reserves no budget and chooses no replacement account. The dispatch transaction must revalidate.
 * S2 intentionally supports only a fixed, non-dedicated local project workspace.
 */
export function selectReadOnlyExecutors(input: ExecutionSelectionInput): ExecutionSelection {
  const { project, workspace, nowMs } = input;
  const scopeOkay = Number.isFinite(nowMs) && !!project && project.machineId === null && !!workspace &&
    workspace.machineId === null && workspace.projectId === project.id && workspace.status === "ready" &&
    workspace.kind !== "merge_temp" && workspace.workOrderId === null;
  const scopeReasons = !scopeOkay ? [reason("scope", "需要就绪的本机固定项目工作区，不能使用临时合并或专属工作区")] : [];
  const permissionOkay = input.permission.readOnly && !!project && input.permission.projectIds.includes(project.id);
  const authorized = new Set(input.authorizedRuntimeIds);
  const accounts = new Map(input.accounts.map(a => [a.id, a]));
  const runtimes = new Map(input.runtimes.map(r => [r.id, r]));
  const bindings = new Map<string, ExecutionQuotaBinding>();
  for (const binding of input.quotas) {
    const rt = runtimes.get(binding.runtimeId);
    if (rt && binding.sharedAccountKey && sameAccount(binding, rt)) bindings.set(rt.id, binding);
  }
  // Multiple executor views of one account share the newest observation as a whole.
  // A tied conflicting snapshot is conservatively unknown; never merge or add windows.
  const groups = new Map<string, { quota: PlatformQuota; runtimeIds: string[]; conflict: boolean; limitedUntil?: string }>();
  for (const [runtimeId, binding] of bindings) {
    const group = groups.get(binding.sharedAccountKey);
    if (!group) groups.set(binding.sharedAccountKey, { quota: binding.quota, runtimeIds: [runtimeId], conflict: false });
    else {
      group.runtimeIds.push(runtimeId);
      const priorAt = stamp(group.quota.at), nextAt = stamp(binding.quota.at);
      if (Number.isFinite(nextAt) && (!Number.isFinite(priorAt) || nextAt > priorAt)) {
        group.quota = binding.quota; group.conflict = false;
      } else if (nextAt === priorAt && JSON.stringify([group.quota.status, group.quota.source, group.quota.windows, group.quota.limitedUntil]) !==
          JSON.stringify([binding.quota.status, binding.quota.source, binding.quota.windows, binding.quota.limitedUntil])) group.conflict = true;
    }
  }
  for (const [runtimeId, binding] of bindings) {
    const rt = runtimes.get(runtimeId)!;
    const account = accounts.get(rt.accountId);
    const observation = account?.limitObservation;
    const since = Math.max(stamp(rt.updatedAt) || 0, stamp(rt.status.probedAt) || 0);
    if (account?.limitedUntil && observation && stamp(observation.at) >= since &&
        observation.loginGeneration === (rt.status.loginGeneration ?? null) && Number.isFinite(stamp(account.limitedUntil))) {
      const group = groups.get(binding.sharedAccountKey)!;
      if (!group.limitedUntil || stamp(account.limitedUntil) > stamp(group.limitedUntil)) group.limitedUntil = account.limitedUntil;
    }
  }
  const results = input.runtimes.map((rt): ExecutionCandidate => {
    const reasons = [...scopeReasons];
    if (!permissionOkay || !authorized.has(rt.id)) reasons.push(reason("permission", "缺少当前项目或执行器的有效只读许可"));
    if (!rt.enabled) reasons.push(reason("disabled", "执行器已停用"));
    if (rt.status.state !== "ready") reasons.push(reason("login", "执行器尚未就绪，请核对安装和当前登录"));
    if (rt.machineId !== null || rt.source === "machine" || !supportsGoalExecution(rt, false, "read_only"))
      reasons.push(reason("isolation", "执行器不能在本机强制只读、断网与拒绝读取；不得放宽权限替代"));
    const approval = input.approvedAccounts.find(a => a.runtimeId === rt.id);
    if (!approval) reasons.push(reason("account_approval", "此账户尚未得到本人批准，需明确选择后重新确认"));
    else if (!sameAccount(approval, rt)) reasons.push(reason("account_changed", "账户或登录代次已变化，原批准不再适用"));
    if (input.refusedAccountSwitch && !sameIdentity(input.refusedAccountSwitch, rt))
      reasons.push(reason("account_switch_refused", "本人已拒绝换账户，不能推荐此账户作为可执行替代"));
    const model = input.requestedModel || runtimeDefaultModel(rt, input.codexDefaultModel);
    if (rt.kind !== "codex" || !rt.status.loginGeneration || !model)
      reasons.push(reason("login", "此路径需要可在发出前核验登录与模型的 Codex 执行器，请重新检测并指定默认模型"));
    if (model && rt.status.models.length && !rt.status.models.includes(model)) reasons.push(reason("model", "指定模型在当前执行器不可用"));
    // Existing drivers cannot enforce a hard dollar cap. Quota is never a substitute for it.
    if (input.budget.strict) reasons.push(reason("hard_budget", "当前执行器不能强制限制单次费用，严格预算下不允许派发"));
    if (input.budget.problem) reasons.push(reason("budget", input.budget.problem));
    const binding = bindings.get(rt.id);
    const group = binding ? groups.get(binding.sharedAccountKey) : undefined;
    const quota = group?.quota;
    const account = accounts.get(rt.accountId);
    const since = Math.max(stamp(rt.updatedAt) || 0, stamp(rt.status.probedAt) || 0);
    const observation = account?.limitObservation;
    const limitedUntil = account?.limitedUntil;
    const validLimit = limitedUntil && observation && stamp(observation.at) >= since &&
      observation.loginGeneration === (rt.status.loginGeneration ?? null);
    if (group?.limitedUntil && stamp(group.limitedUntil) > nowMs)
      reasons.push(reason("limited", "共享账户有有效的受限记录", group.limitedUntil));
    else if (group?.limitedUntil && (!quota?.at || stamp(quota.at) <= stamp(group.limitedUntil)))
      reasons.push(reason("reset_wait", "共享账户的等待时间已到，仍需新样本核实恢复"));
    else if (validLimit && stamp(limitedUntil) > nowMs)
      reasons.push(reason("limited", "当前账户有有效的受限记录", limitedUntil!));
    else if (validLimit && stamp(limitedUntil) <= nowMs && (!quota?.at || stamp(quota.at) <= stamp(limitedUntil)))
      reasons.push(reason("reset_wait", "受限等待时间已到，仍需新样本核实恢复"));
    if (group?.conflict) reasons.push(reason("quota_unknown", "同一共享账户的同时样本冲突，等待新证据"));
    else reasons.push(...quotaProblems(quota, nowMs, since));
    const status = reasons.some(r => !waitCodes.has(r.code) && !confirmationCodes.has(r.code)) ? "unavailable" :
      reasons.some(r => confirmationCodes.has(r.code)) ? "confirmation_required" : reasons.length ? "waiting" : "eligible";
    const count = input.queued?.get(rt.id) ?? 0;
    return { runtimeId: rt.id, accountId: rt.accountId, model, status, reasons, quota: quota ? structuredClone(quota) : null,
      sharedAccountKey: binding?.sharedAccountKey ?? null, queued: Number.isSafeInteger(count) && count >= 0 ? count : 0,
      rankingReasons: [rt.id === input.preferredRuntimeId ? "本人指名" : "未指名", rt.id === input.defaultRuntimeId ? "职责默认" : "非职责默认",
        model && rt.status.models.includes(model) ? "模型匹配" : "模型由驱动默认", "当前共享账户额度样本", "排队数量", "可比较的已知单价", "稳定标识"] };
  });
  const fit = (candidate: ExecutionCandidate) => candidate.model && runtimes.get(candidate.runtimeId)!.status.models.includes(candidate.model) ? 0 : 1;
  const price = (candidate: ExecutionCandidate) => {
    const p = runtimes.get(candidate.runtimeId)!.price;
    return p && Number.isFinite(p.inputPerM) && Number.isFinite(p.outputPerM) && p.inputPerM >= 0 && p.outputPerM >= 0 ? p.inputPerM + p.outputPerM : null;
  };
  const rank = (a: ExecutionCandidate, b: ExecutionCandidate) => Number(b.runtimeId === input.preferredRuntimeId) - Number(a.runtimeId === input.preferredRuntimeId) ||
    Number(b.runtimeId === input.defaultRuntimeId) - Number(a.runtimeId === input.defaultRuntimeId) || fit(a) - fit(b) ||
    stamp(b.quota?.at) - stamp(a.quota?.at) || a.queued - b.queued ||
    // Unknown pricing is incomparable, not free. Compare only when both quotes are known.
    Number(price(a) === null) - Number(price(b) === null) ||
    (price(a) !== null && price(b) !== null ? price(a)! - price(b)! : 0) || compareId(a.runtimeId, b.runtimeId);
  const eligible = results.filter(c => c.status === "eligible").sort(rank);
  return { candidates: [...eligible, ...results.filter(c => c.status !== "eligible").sort((a, b) => compareId(a.runtimeId, b.runtimeId))],
    eligibleRuntimeIds: eligible.map(c => c.runtimeId),
    sharedAccounts: [...groups].sort(([a], [b]) => compareId(a, b)).map(([key, group]) => ({ key,
      runtimeIds: [...group.runtimeIds].sort(compareId), quota: structuredClone(group.quota) })) };
}
