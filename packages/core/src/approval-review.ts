// SPDX-License-Identifier: GPL-3.0-or-later
// 独立审核只处理获授权的一次工具操作或派活，不是新的权限档位。
import { PRESET_RANK, type Agent, type ApprovalReviewAudit, type Request, type Settings } from "@opendots/contracts";
import type { StateView } from "./state.ts";
import type { Draft } from "./draft.ts";
import { capStatus, localDayRange, totalCapStatus } from "./cost.ts";
import { sha256Hex } from "./sha256.ts";
import { workOrderBudgetReached } from "./handlers/budget.ts";
import { approvalReviewOption, settleApprovalReview } from "./approval-review-response.ts";

export const APPROVAL_REVIEW_POLICY_VERSION = 5;

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((k) => `${JSON.stringify(k)}:${stable(object[k])}`).join(",")}}`;
}

function completeBuiltinMutation(raw: Record<string, unknown>): boolean {
  const args = raw.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)
    || typeof raw.argumentFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(raw.argumentFingerprint)) return false;
  const input = args as Record<string, unknown>;
  if (raw.tool === "patch") return typeof input.patch === "string" && input.patch.trim().length > 0;
  if (typeof input.path !== "string" || !input.path.trim()) return false;
  if (raw.tool === "write") return typeof input.content === "string";
  const validEdit = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const edit = value as Record<string, unknown>;
    return typeof edit.oldText === "string" && edit.oldText.length > 0 && typeof edit.newText === "string";
  };
  if (Object.hasOwn(input, "edits")) return !Object.hasOwn(input, "oldText") && !Object.hasOwn(input, "newText")
    && Array.isArray(input.edits) && input.edits.length > 0 && input.edits.length <= 100 && input.edits.every(validEdit);
  return validEdit(input);
}

export function approvalReviewPolicyHash(settings: Settings): string {
  return sha256Hex(stable({ version: APPROVAL_REVIEW_POLICY_VERSION, review: settings.approvalReview, providers: settings.providers }));
}

/** 每次发送前和应用结果前都重新计算；不读取磁盘或执行模型建议。 */
export function approvalReviewContext(view: StateView, r: Request): Record<string, unknown> {
  const a = r.agentId ? view.get("agents", r.agentId) : null;
  const dot = a?.dotId ? view.get("dots", a.dotId) : null;
  const ws = a?.workspaceId ? view.get("workspaces", a.workspaceId) : null;
  const runtime = a ? view.get("agentRuntimes", a.runtimeId) : null;
  const wo = a?.workOrderId ? view.get("workOrders", a.workOrderId) : null;
  const turn = a?.currentTurnId ? view.get("agentTurns", a.currentTurnId) : null;
  const machine = a?.machineId ? view.get("machines", a.machineId) : null;
  const userDeliveries = view.find("deliveries", { source: "user" }).filter((delivery) =>
    !delivery.managed && !wo?.managed && (delivery.dotId === a?.dotId || delivery.dotId === wo?.issuerDotId || delivery.agentId === a?.id));
  const userIntent = [
    ...(a?.createdBy === "user" && !a.createdViaTokenId ? [{ source: "user_agent_create", text: a.brief }] : []),
    ...userDeliveries.filter((delivery) => delivery.kind === "user_message" && delivery.userInputSource === "user").map((delivery) => ({ source: "user_message", id: delivery.id, text: delivery.text, createdAt: delivery.createdAt })),
    ...(a?.outbox.filter((message) => message.from === "user" && message.userInputSource === "user").map((message) => ({ source: "user_agent_message", ...message })) ?? []),
  ];
  const itemId = (r.data as { itemNativeId?: string } | null)?.itemNativeId;
  const item = a && itemId ? view.find("items", { agentId: a.id, nativeId: itemId })[0] : null;
  return {
    policyVersion: APPROVAL_REVIEW_POLICY_VERSION,
    request: { id: r.id, method: r.nativeMethod, params: r.nativeParams, title: r.title, body: r.body, options: r.options, generation: r.generation, turnId: r.turnId, data: r.data },
    agent: a ? { id: a.id, generation: a.generation, nativeThreadId: a.nativeThreadId, currentTurnId: a.currentTurnId,
      title: a.title, taskBrief: a.brief, driver: a.driver, runtimeId: a.runtimeId, preset: a.preset, network: a.network,
      effectiveNetwork: a.effectiveNetwork, executionKind: a.executionKind, machineId: a.machineId,
      workspaceId: a.workspaceId, changeScope: a.changeScope, workOrderId: a.workOrderId,
      createdBy: a.createdBy, createdViaTokenId: a.createdViaTokenId, outbox: a.outbox, interruptRequested: a.interruptRequested,
      model: a.model } : null,
    userIntent,
    userDeliveryRevision: userDeliveries.map((delivery) => ({ id: delivery.id, dotId: delivery.dotId, agentId: delivery.agentId,
      kind: delivery.kind, text: delivery.text, userInputSource: delivery.userInputSource, createdAt: delivery.createdAt })),
    workOrder: wo,
    turn: turn ? { id: turn.id, input: turn.input, queuedSteers: turn.queuedSteers } : null,
    workspace: ws ? { id: ws.id, path: ws.path, projectId: ws.projectId, machineId: ws.machineId } : null,
    authority: dot ? { id: dot.id, permissionCeiling: dot.permissionCeiling, projectIds: dot.projectIds, allowHostAgents: dot.allowHostAgents, hostMachineIds: dot.hostMachineIds } : null,
    runtime: runtime ? { id: runtime.id, enabled: runtime.enabled, kind: runtime.kind, accountId: runtime.accountId,
      defaultModel: runtime.defaultModel, launch: runtime.launch, modelApi: runtime.modelApi, claude: runtime.claude,
      builtin: runtime.builtin, remote: runtime.remote, machineId: runtime.machineId,
      sandbox: runtime.status.sandbox, capabilities: runtime.status.capabilities, supportedLevels: runtime.status.supportedLevels } : null,
    machine: machine ? { id: machine.id, sshAlias: machine.sshAlias, port: machine.port, enabled: machine.enabled,
      identity: machine.identity, pendingIdentity: machine.pendingIdentity, hostKeys: machine.hostKeys,
      pendingHostKeys: machine.pendingHostKeys, settings: machine.settings, linkState: machine.link.state } : null,
    item: item ? { type: item.type, command: item.command, cwd: item.cwd, files: item.files, tool: item.tool } : null,
  };
}

export function approvalReviewRequestHash(view: StateView, r: Request): string {
  return sha256Hex(stable(approvalReviewContext(view, r)));
}

export function approvalReviewProblem(view: StateView, r: Request, now: string): string | null {
  const config = view.settings().approvalReview;
  if (!config.enabled || !config.model) return "自动审核未启用或未配置模型";
  if (view.platformState("paused")) return "平台已暂停，拒绝本次请求";
  const spawn = r.kind === "spawn_approval" && config.reviewSpawns;
  if ((!spawn && r.kind !== "agent_approval") || r.status !== "pending" || r.responseCapability !== (spawn ? "platform" : "live") || !r.hasFullText) return "仅支持已授权范围内的待处理审批";
  const a = r.agentId ? view.get("agents", r.agentId) : null;
  if (!a || a.archivePending || (spawn ? a.status !== "queued" || a.spawnApprovalRequestId !== r.id : !a.sessionLoaded || a.generation !== r.generation || a.currentTurnId !== r.turnId || !["waiting", "running"].includes(a.status))) return "Agent 会话、轮次或派活状态已变化";
  if (a.workOrderId && view.get("workOrders", a.workOrderId)?.managed) return "受管任务必须由本人单独确认";
  if (!spawn && a.driver !== "builtin") return "此工具请求由原生审核负责，平台不调用独立模型重复批准";
  if (a.interruptRequested) return "Agent 正在中断，旧审核不能继续生效";
  if (workOrderBudgetReached(view, a.workOrderId)) return "任务单费用预算已耗尽，拒绝本次请求";
  if (r.dotId ? capStatus(view, r.dotId, Date.parse(now)) : totalCapStatus(view, Date.parse(now))) return "已达到平台或 Dot 费用上限，拒绝本次请求";
  const dot = a.dotId ? view.get("dots", a.dotId) : null;
  const ws = a.workspaceId ? view.get("workspaces", a.workspaceId) : null;
  if (dot && (PRESET_RANK[a.preset] > PRESET_RANK[dot.permissionCeiling] || (ws && !dot.projectIds.includes(ws.projectId)))) return "Agent 超出专业 Dot 当前权限";
  if (dot && a.executionKind === "host" && (!dot.allowHostAgents || (a.machineId && !dot.hostMachineIds.includes(a.machineId)))) return "专业 Dot 未获准在目标机器上派电脑任务";
  if ((r.data as { noSandboxRisk?: unknown } | null)?.noSandboxRisk) return "未确认无沙箱服务器风险，拒绝本次请求";
  if (!spawn && (r.data as { grantsNetwork?: boolean } | null)?.grantsNetwork) return "拒绝运行中新增联网授权";
  if (!approvalReviewOption(r, "allow_once") || !approvalReviewOption(r, "deny")) return "此原生协议没有已核对的单次批准和拒绝选项";
  const raw = r.nativeParams as Record<string, unknown> | null;
  if (!spawn && (!raw || typeof raw !== "object" || Array.isArray(raw))) return "缺少结构化工具参数";
  if (!spawn && r.nativeMethod === "builtin/tool_approval" && (raw!.tool === "write" || raw!.tool === "edit" || raw!.tool === "patch")) {
    if (!completeBuiltinMutation(raw!)) {
      return "缺少与执行批准绑定的完整写入或编辑参数，拒绝本次请求";
    }
  }
  if (!spawn && ["grantRoot", "grantRoots", "additionalWriteRoots", "writableRoots", "writeRoots", "permissions", "sandboxPolicy", "permissionMode", "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendment", "permissionUpdates", "updatedPermissions"].some((k) => raw![k] != null)) return "拒绝权限或策略变更";
  if (!spawn && Array.isArray(raw!.suggestions) && raw!.suggestions.length) return "拒绝会话权限规则变更";
  const context = approvalReviewContext(view, r);
  if (!(context.userIntent as unknown[]).length) return "缺少可验证来源的用户目标，拒绝本次请求";
  if (JSON.stringify(context).length > 96000) return "请求上下文过大，不截断后自动批准";
  const day = localDayRange(Date.parse(now));
  let calls = 0;
  let cost = 0;
  for (const request of view.find("requests", {})) {
    const audit = request.autoReview;
    if (!audit?.startedAt || audit.startedAt < day.from || audit.startedAt >= day.to) continue;
    if (request.id !== r.id) calls++;
    if (request.id !== r.id && config.dailyCostUsd !== null && audit.usage?.costUsd == null) return "今日存在费用未知的审核，金额上限无法核对，拒绝本次请求";
    cost += audit.usage?.costUsd ?? 0;
  }
  if (calls >= config.maxRequestsPerDay) return "自动审核今日请求次数已达上限";
  if (config.dailyCostUsd !== null && cost >= config.dailyCostUsd) return "自动审核今日费用已达软上限";
  return null;
}

export function queueApprovalReview(d: Draft, r: Request, a: Agent): void {
  if (a.workOrderId && d.get("workOrders", a.workOrderId)?.managed) return;
  const config = d.settings().approvalReview;
  if (!config.enabled || (r.kind !== "agent_approval" && !(r.kind === "spawn_approval" && config.reviewSpawns))) return;
  const native = r.kind === "agent_approval" && a.driver !== "builtin";
  const problem = native
    ? (a.driver === "codex" || a.driver === "claude" ? "原生自动审核未完成此权限请求，平台拒绝本次操作，不转人工" : "此驱动未接入原生自动审核，平台拒绝本次操作，不转人工")
    : approvalReviewProblem(d, r, d.now);
  const audit: ApprovalReviewAudit = {
    status: "queued", source: native ? "platform" : "independent", model: native || !config.model ? null : { ...config.model },
    policyHash: approvalReviewPolicyHash(d.settings()), requestHash: approvalReviewRequestHash(d, r),
    requestedAt: d.now, startedAt: null, completedAt: null,
    workOrderId: a.workOrderId, reason: problem ?? "等待独立审核", usage: null,
  };
  const queued = d.put("requests", { ...r, autoReview: audit });
  if (problem) settleApprovalReview(d, queued, "deny", problem);
  else d.effect({ type: "approval.review", payload: { requestId: r.id, requestHash: audit.requestHash, policyHash: audit.policyHash } });
}

export function queuePendingApprovalReviews(d: Draft): void {
  const config = d.settings().approvalReview;
  if (!config.enabled) return;
  for (const request of d.find("requests", { status: "pending", kind: ["agent_approval", "spawn_approval"] })) {
    if (request.kind === "spawn_approval" && (!config.reviewSpawns ||
        (request.data as { ownerOnly?: boolean } | null)?.ownerOnly)) continue;
    if (request.autoReview) {
      if (request.autoReview.status === "manual") settleApprovalReview(d, request, "deny", `旧审核未明确批准，拒绝本次请求：${request.autoReview.reason}`, request.autoReview.usage);
      continue;
    }
    if (!request.agentId) continue;
    const agent = d.get("agents", request.agentId);
    if (agent) queueApprovalReview(d, request, agent);
  }
}
