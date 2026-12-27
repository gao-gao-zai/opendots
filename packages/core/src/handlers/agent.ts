// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 的命令：派活、发消息、中断、停止、重新打开、交回汇报（3.6、4.5、4.7、4.9），
// 以及里程碑 2 你直接管的 Agent：新建、交给 Dot 接管、归档（m2-spec 第 6 节）。
import {
  AGENT_HOLDS_SLOT,
  AGENT_MCP_SERVER_NAME,
  CLAUDE_RUNTIME_ID,
  CODEX_RUNTIME_ID,
  remoteRuntimeId,
  remoteRuntimeName,
  type RemoteRuntimeKind,
  DOT_WORK_MIN_TOOLSET,
  PRESET_LABEL,
  PRESET_RANK,
  RUNTIME_SELECT_MIN_TOOLSET,
  WORK_ORDER_TERMINAL,
  accountIdFor,
  builtinHostTaskProblem,
  downgradeLevel,
  effectiveNetwork,
  enforcement,
  enforcementText,
  needsSpawnApproval,
  spawnApprovalReason,
  supportedLevels,
  type Agent,
  type AgentCapabilities,
  type AgentPreset,
  type AgentRuntime,
  type AgentTurn,
  type Command,
  type Dot,
  type OutboxMessage,
  type Request,
  type WorkOrder,
  type Workspace,
  type AgentTargetV8,
} from "@opendots/contracts";
import { managedSpawn, bindWorkflowAgent, allowWorkflowMessage, workflowRuntime } from "./workflow-state.ts";
import { workspaceOrderProblem } from "../managed-context.ts";
import type { HandlerMap } from "../decide.ts";
import { escapeEnvelope } from "../envelope.ts";
import type { Draft } from "../draft.ts";
import type { StateView } from "../state.ts";
import { upcastEntity } from "../memory.ts";
import { machineLabel, workspaceMachineId } from "./machine.ts";
import { stepAgentWarning } from "../patrol.ts";
import {
  agentAttrs,
  callerDot,
  checkTitle,
  clip,
  deliver,
  deliverToAgentDot,
  ensureAccount,
  initSkippedText,
  initSkippedNoSandbox,
  must,
  newRequest,
  oneLine,
  reject,
  requireAccepted,
  requireOwnedBy,
  requireRole,
  roleOf,
  setAgent,
} from "./helpers.ts";
import { formatReport, stopAgent } from "./lifecycle.ts";
import { markUserActedInPause, platformPaused } from "./platform.ts";
import { fallbackCapabilities, needsStateDir, runtimeByName, runtimeOf, stateDirName, unusableReason } from "./runtime-records.ts";

type H = Pick<
  HandlerMap,
  | "agent.spawn"
  | "agent.message.send"
  | "agent.interrupt"
  | "agent.stop"
  | "agent.reopen"
  | "agent.report.submit"
  | "agent.create"
  | "agent.handover"
  | "agent.archive"
  | "agent.environment.clean"
>;

/** 新 Agent 的初始快照：排队等启动。agent.spawn 和 agent.create（B 块）共用。里程碑 2 的字段取 contracts 的默认值。 */
export type NewAgentFields = Pick<
  Agent,
  | "id"
  | "dotId"
  | "workOrderId"
  | "workspaceId"
  | "title"
  | "brief"
  | "model"
  | "reasoningEffort"
  | "preset"
  | "network"
  | "changeScope"
  | "allowSharedWrite"
  | "dedupeKey"
  | "queuedReason"
  | "spawnApprovalRequestId"
> &
  Partial<Agent>;

export function newAgentRecord(d: Draft, f: NewAgentFields): Agent {
  // 账号按 Agent 所在的条目算（m4-spec 2.4）；没给条目的是 Codex（老写法）。
  const runtimeId = f.runtimeId ?? CODEX_RUNTIME_ID;
  const base = {
    executionKind: "workspace",
    hostEnvironment: null,
    nativeThreadEnvironmentGeneration: null,
    // 里程碑 7（m7-spec 11.1）：派活时按工作区所在的机器填（agent.spawn、agent.create）；电脑任务由 O1 块接服务器。
    machineId: null,
    accountId: accountIdFor(runtimeId),
    driver: "codex",
    // 里程碑 5（m5-spec 5.10 第 1 点）：新 Agent 的会话都是新开的，用新的汇报服务名。createdViaTokenId 由 D 块按调用方填。
    reportServerName: AGENT_MCP_SERVER_NAME,
    createdViaTokenId: null,
    status: "queued",
    nativeThreadId: null,
    generation: 0,
    sessionLoaded: false,
    startCommit: null,
    currentTurnId: null,
    turnCount: 0,
    briefSent: false,
    outbox: [],
    pendingAnswerRequestIds: [],
    queuedAt: d.now,
    pendingIntent: "start",
    queuedFrom: null,
    finishing: null,
    interruptRequested: false,
    limited: null,
    stopping: null,
    stopReason: null,
    failReason: null,
    archivePending: false,
    usage: null,
    lastActivityAt: null,
    idleSince: null,
    version: 0,
    createdAt: d.now,
    updatedAt: d.now,
  } as const;
  return upcastEntity("agents", { ...base, ...f } as Agent);
}

/**
 * 以 Dot 的身份操作 Agent（发消息、停止，m2-spec 3.2）：Dot 发的，调用方必须是专业 Dot、而且是这个 Agent 的 Dot；
 * 别人以 Dot 的名义发的（比如运行时），Agent 的 Dot 要存在、是专业 Dot。
 */
function checkDotActsOnAgent(d: Draft, cmd: Parameters<H["agent.stop"]>[1] | Parameters<H["agent.message.send"]>[1], a: Agent): void {
  const caller = callerDot(d, cmd);
  if (caller) {
    requireRole(d, caller, "specialist");
    requireOwnedBy(caller, a.dotId);
    return;
  }
  if (!a.dotId) reject("invalid_state", "这个 Agent 没有 Dot");
  requireRole(d, must(d, "dots", a.dotId, "Dot"), "specialist");
}

/** 计划某一步负责的 Agent 太多时的提醒（m2-spec 5.4），写进工具结果；没有时不加这个字段，结果和 M1 一样。 */
function withStepWarning<T extends object>(result: T, warning: string | null): T | (T & { warning: string }) {
  return warning ? { ...result, warning } : result;
}

const DEAD: readonly Agent["status"][] = ["interrupted", "failed", "stopped", "archived"];

/** Agent 能不能在这个工作区里干活（m1-spec 3.6、2.3）。agent.spawn 和 agent.create（m2-spec 6.1）共用。 */
function requireAgentWorkspace(ws: Workspace): void {
  if (ws.kind === "merge_temp") reject("bad_request", "合并检查用的临时工作区不能派 Agent");
  if (ws.status === "init_failed") reject("invalid_state", "工作区初始化失败：请先修好初始化命令，或者换一个工作区");
  if (ws.status === "removing" || ws.status === "removed") reject("invalid_state", "工作区已被清理");
}


/**
 * 你对 Agent 的任何操作都唤醒 Dot（D-50、D-146）。
 * 这条投递来源是你，但正文是平台拼的，会引用 Agent 写的提问、Dot 起的标题：整段转义，免得被引用的内容伪造信封（3.3、D-135）。
 */
export function userActedOnAgent(d: Draft, a: Agent, what: string): void {
  // 没有 Dot 的 Agent：你自己的操作不用再告诉你（m2-spec 6.2）。
  if (!a.dotId) return;
  deliver(d, { dotId: a.dotId, kind: "user_agent_action", source: "user", text: escapeEnvelope(what), attrs: agentAttrs(a), agentId: a.id });
}

// ---------- 你直接管的 Agent：交给 Dot 接管（m2-spec 6.3） ----------

/** 认识 agent_handover 和 adoptAgentIds 的最低工具集版本（m2-spec 3.6 第 3 条、m3-spec 5.1）。 */
const HANDOVER_MIN_TOOLSET = DOT_WORK_MIN_TOOLSET;
/** 交接说明里简报最多放多少字。 */
const HANDOVER_BRIEF_CHARS = 4000;
/** 交接时转过去的每条请求原文最多多少字。 */
const HANDOVER_REQUEST_CHARS = 2000;

/** 交接的目标 Dot 不能还在旧会话：旧会话不认识 agent_handover，也没有 adoptAgentIds（m2-spec 3.6 第 3 条）。还没有会话的按新会话算。 */
function requireHandoverSession(d: Draft, dot: Dot): void {
  const session = dot.currentSessionId ? d.get("dotSessions", dot.currentSessionId) : null;
  if (!session || session.toolsetVersion >= HANDOVER_MIN_TOOLSET) return;
  if (dot.rotating) reject("conflict", `「${dot.name}」正在新开会话，开好之后再交接`);
  reject("invalid_state", `「${dot.name}」还在旧会话里，认不出交接过来的 Agent：请先给它新开会话`);
}

/**
 * 交接时附给 Dot 的最近一份汇报（m2-spec 6.3）。还没投出去的那一轮不算：它收尾时会照常投给新的 Dot，
 * 不然 Dot 会收到两遍（在跑或收尾中的轮次、停止时还在跑的那一轮）。
 */
function lastDeliveredReport(d: Draft, a: Agent): AgentTurn | null {
  const pending = new Set([a.finishing?.turnId, a.stopping?.turnIdAtStop].filter((x): x is string => !!x));
  return (
    d
      .find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true })
      .find((t) => t.report !== null && t.status !== "running" && !pending.has(t.id)) ?? null
  );
}

/**
 * agent_handover 的正文（source=user）：你的说明加上平台拼的现状。只放你写的、平台生成的文字、编号和折成一行、截断后的标题
 * （第 12 节第 32 题）：待处理的请求只列编号和种类，原文另投一条 source=agent。整段转义，和 userActedOnAgent 一样（D-135）。
 * 标题和项目名可能是 Dot 写的（总 Dot 下的单、专业 Dot 派的 Agent）：带换行就能在这条条目里另起一段"用户的说明"（inj-1）。
 */
function handoverText(a: Agent, ws: Workspace | null, projectName: string, wo: WorkOrder | null, note: string | null, pending: readonly Request[]): string {
  const lines = [`用户把 Agent「${oneLine(a.title, 200)}」（${a.id}）交给你接管。`];
  if (note && note.trim()) lines.push("", "用户的说明：", note.trim());
  lines.push(
    "",
    "现状（平台生成）：",
    `- 状态：${a.status}，已跑 ${a.turnCount} 轮`,
    `- 预设：${PRESET_LABEL[a.preset]}${a.effectiveNetwork ? "，联网" : ""}`,
    ...(ws ? [`- 项目：${oneLine(projectName, 200)}（${ws.projectId}）`, `- 工作区：${ws.path}（${ws.id}）${ws.branch ? `，分支 ${ws.branch}` : ""}`] : [`- 执行目标：电脑任务，工作环境第 ${a.hostEnvironment?.generation ?? 1} 代`]),
    `- 任务单：${wo ? `「${oneLine(wo.title, 200)}」（${wo.id}）` : "没挂"}`,
    `- 待处理的请求：${pending.length ? `${pending.map((r) => `${r.id}（${r.kind}）`).join("、")}，原文见紧接着的一条` : "没有"}`,
    "- 简报：",
    clip(a.brief, HANDOVER_BRIEF_CHARS),
  );
  if (!wo) lines.push("", "这个 Agent 没挂任务单。除了闲聊或只问问题，请用 work_order_open 的 adoptAgentIds 登记。");
  return escapeEnvelope(lines.join("\n"));
}

/** handover_requests 的正文（source=agent）：Agent 写的提问、审批的原文，写法照 M1 的 agent_question 投递。 */
function handoverRequestsText(pending: readonly Request[]): string {
  return pending
    .map((r) => {
      const opts = r.options.length ? `\n选项：${r.options.map((o) => `${o.id}=${o.label}`).join("，")}` : "";
      const how = r.kind === "agent_question" ? `用 agent_answer 回答，requestId=${r.id}` : `审批只能由用户处理，requestId=${r.id}`;
      return `【${r.kind}】${clip(r.title, 200)}\n${clip(r.body, HANDOVER_REQUEST_CHARS)}${opts}\n（${how}）`;
    })
    .join("\n\n");
}

// ---------- 选条目、降档、批准（m4-spec 3.4、3.5、8.1） ----------

/** 派活时定下来的外部智能体设置（m4-spec 6.1、13.1），抄到 Agent 上，之后只读这一份。 */
interface SpawnPlan {
  rt: AgentRuntime;
  /** 实际用的档位（降过的），记在 Agent.preset。 */
  level: AgentPreset;
  /** 请求的档位；没降档时为 null。 */
  levelRequested: AgentPreset | null;
  effectiveNetwork: boolean;
  capabilities: AgentCapabilities;
  needsApproval: boolean;
  /** 降了档的说明（派活结果里写"实际用的是 X"）。 */
  note: string | null;
}

/** 这条派活来自旧会话（工具集第 1～3 版，m4-spec 8.1）：一律派 Codex，不跟设置里的默认条目走，也不能选"每步审批"。 */
function fromLegacySession(d: Draft, cmd: Command): boolean {
  const dot = callerDot(d, cmd);
  const session = dot?.currentSessionId ? d.get("dotSessions", dot.currentSessionId) : null;
  return !!session && session.toolsetVersion < RUNTIME_SELECT_MIN_TOOLSET;
}

/** 选条目（m4-spec 8.1）：给了编号或名字用给的，都没给用设置里的默认条目；旧会话一律 Codex。 */
function chooseRuntime(d: Draft, p: { runtimeId?: string | undefined; runtimeName?: string | undefined; preset: AgentPreset }, legacy: boolean): AgentRuntime {
  if (p.runtimeId !== undefined && p.runtimeName !== undefined) reject("bad_request", "runtimeId 和 runtimeName 只能给一个");
  if (legacy) {
    const codex = runtimeOf(d, CODEX_RUNTIME_ID)!;
    if ((p.runtimeId !== undefined && p.runtimeId !== codex.id) || (p.runtimeName !== undefined && p.runtimeName.trim() !== codex.name)) {
      reject("invalid_state", "这个会话的工具集是旧版，只能派 Codex。要用别的外部智能体，请用户给你新开会话");
    }
    if (p.preset === "ask") reject("bad_request", "这个会话的工具集是旧版，没有\"每步审批\"。请用户给你新开会话");
    return codex;
  }
  if (p.runtimeName !== undefined) {
    const rt = runtimeByName(d, p.runtimeName.trim());
    if (!rt) reject("not_found", `没有叫「${oneLine(p.runtimeName, 60)}」的外部智能体，可用的名字见 capabilities`);
    return rt;
  }
  const id = p.runtimeId ?? d.settings().agents.defaultRuntime;
  const rt = runtimeOf(d, id);
  if (!rt) reject("not_found", p.runtimeId !== undefined ? `外部智能体 ${id} 不存在` : `设置里的默认外部智能体 ${id} 不存在，请在设置里换一个`);
  return rt;
}

/**
 * 条目按机器换算（m7-spec 2.5、8.1，D-347）。machineId 是 Agent 要跑的机器（null 是本机）。
 * - 本机：远端条目一律拒绝（它只能派到它那台服务器上的项目）。
 * - 远端：就是这台机器的条目，照用；没指定条目（用设置里的默认），或者指定的是本机内置的 Codex、Claude，按种类换成
 *   这台机器的"Codex@<机器名>""Claude@<机器名>"（没指定时默认条目是 Claude 的换 Claude，别的都换 Codex）；
 *   指定了别的条目（你加的本机条目、ACP、别的机器的条目）拒绝，列出这台机器上能用的名字。
 */
export function runtimeForMachine(d: Draft, rt: AgentRuntime, machineId: string | null, explicit: boolean): AgentRuntime {
  if (machineId === null) {
    if (rt.machineId) reject("bad_request", `「${rt.name}」在服务器 ${machineLabel(d, rt.machineId)} 上，只能派到那台服务器上的项目`);
    return rt;
  }
  if (rt.machineId === machineId && rt.kind !== "antigravity" && rt.kind !== "builtin") return rt;
  const label = machineLabel(d, machineId);
  let kind: RemoteRuntimeKind | null = null;
  if (!explicit) kind = rt.kind === "claude" ? "claude" : "codex";
  else if (rt.id === CODEX_RUNTIME_ID) kind = "codex";
  else if (rt.id === CLAUDE_RUNTIME_ID) kind = "claude";
  if (kind) {
    const hit = d.get("agentRuntimes", remoteRuntimeId(kind, machineId));
    if (hit) return hit;
    reject("invalid_state", `服务器 ${label} 上还没有「${remoteRuntimeName(kind, label)}」：连上这台服务器、检测过之后会自动建`);
  }
  const names = d.find("agentRuntimes", { machineId }).map((r) => `「${r.name}」`);
  reject("bad_request", `「${rt.name}」不能派到服务器 ${label} 上的项目。这台服务器上能用的：${names.length > 0 ? names.join("、") : "还没有（连上这台服务器、检测过之后会自动建）"}`);
}

/** 模型按条目的模型列表校验（m4-spec 8.1）：列表非空、又不在列表里的拒绝。Claude 另认 claude- 开头的模型编号。 */
function checkModel(rt: AgentRuntime, model: string | null): void {
  if (model === null) return;
  const list = rt.status.models;
  if (list.length === 0 || list.includes(model)) return;
  if (rt.kind === "claude" && model.startsWith("claude-")) return;
  reject("bad_request", `「${rt.name}」没有模型「${oneLine(model, 80)}」。可选的：${list.join("、")}`);
}

/**
 * 派活前的核对和换算（m4-spec 3.4、3.5、8.1）：条目停用、没装、要登录、出错的拒绝（unknown 不挡）；
 * 不支持的档位降到更严的、支持的最宽一档，没有就拒绝，从不往宽里降；模型按列表校验；批准按实际效果。
 */
function planSpawn(rt: AgentRuntime, requested: AgentPreset, network: boolean, model: string | null): SpawnPlan {
  const why = unusableReason(rt);
  if (why) reject("invalid_state", `${why}，不能派活`);
  if (rt.kind === "builtin" && rt.status.sandbox?.mode === "windows_mxc" && network) {
    reject("bad_request", "Windows 内置 Agent 的 MXC 沙箱当前仅支持离线，不能批准联网或降级执行");
  }
  const supported = supportedLevels(rt);
  const level = downgradeLevel(supported, requested);
  if (!level) {
    reject("invalid_state", `「${rt.name}」不支持"${PRESET_LABEL[requested]}"，也没有更严的档位可用。它支持：${supported.map((l) => PRESET_LABEL[l]).join("、")}`);
  }
  checkModel(rt, model);
  return {
    rt,
    level,
    levelRequested: level === requested ? null : requested,
    effectiveNetwork: effectiveNetwork(rt, level, network),
    capabilities: rt.status.capabilities ?? fallbackCapabilities(rt.kind),
    needsApproval: needsSpawnApproval(rt, level, network),
    note: level === requested ? null : `请求的是"${PRESET_LABEL[requested]}"，「${rt.name}」不支持，实际用的是"${PRESET_LABEL[level]}"`,
  };
}

/** 抄到新 Agent 上的条目字段（m4-spec 13.1）。 */
function runtimeFields(plan: SpawnPlan, agentId: string): Partial<Agent> {
  return {
    runtimeId: plan.rt.id,
    driver: plan.rt.kind,
    levelRequested: plan.levelRequested,
    effectiveNetwork: plan.effectiveNetwork,
    capabilities: plan.capabilities,
    stateDir: needsStateDir(plan.rt) ? stateDirName(agentId) : null,
  };
}

/**
 * 派活结果里多出的字段：别的条目写名字，降了档写实际的档位和说明；工作区因为没有沙箱没跑初始化命令的，
 * 写 workspaceNote（m4-spec 第 10 节）。Codex、没降档、初始化照常的和以前一样。
 */
function planResult(d: Draft, plan: SpawnPlan, workspaceId: string | null): { agent?: string; level?: AgentPreset; note?: string; workspaceNote?: string } {
  return {
    ...(plan.rt.id !== CODEX_RUNTIME_ID ? { agent: plan.rt.name } : {}),
    ...(plan.note ? { level: plan.level, note: plan.note } : {}),
    ...(workspaceId && initSkippedNoSandbox(d, workspaceId) ? { workspaceNote: initSkippedText(d, workspaceId) } : {}),
  };
}

/**
 * 批准派活时重新核对（m4-spec 3.4、3.6、7.1）：等批准的这段时间里条目可能删了、停用了、变得不可用，
 * 档位可能不再支持，Dot 的权限上限可能收紧了。还能派返回 null，不能派返回原因（"没有启动"由调用方补）。
 */
export function staleSpawnReason(d: Draft, a: Agent): string | null {
  const mismatch = workspaceOrderProblem(d, a.workspaceId, a.workOrderId, a.dotId);
  if (mismatch) return mismatch;
  const rt = runtimeOf(d, a.runtimeId);
  if (!rt) return `外部智能体 ${a.runtimeId} 已经删了`;
  if (rt.kind === "antigravity" && (a.executionKind !== "workspace" || !a.workspaceId || a.machineId !== null)) {
    return "Antigravity 只支持本机项目任务";
  }
  const why = unusableReason(rt);
  if (why) return why;
  if (!supportedLevels(rt).includes(a.preset)) return `「${rt.name}」现在不支持"${PRESET_LABEL[a.preset]}"`;
  // 等批准期间这台服务器的沙箱探测成了"用不了"（m7-spec 8.3）：不是完全访问的派不了
  const noSandbox = noSandboxLevelProblem(d, a);
  if (noSandbox) return noSandbox;
  const dot = a.dotId ? d.get("dots", a.dotId) : null;
  if (a.executionKind === "host") {
    if (rt.kind === "builtin") {
      if (a.machineId !== null) return "内置轻量助手的电脑任务只支持本机";
      const problem = builtinHostTaskProblem(rt, a.preset, a.network);
      if (problem) return problem;
    } else if (!hostLevelSupported(rt.status.capabilities ?? fallbackCapabilities(rt.kind), a.preset)) {
      return `「${rt.name}」尚不支持这个档位的电脑任务`;
    }
    if (dot && !dot.allowHostAgents) return `「${oneLine(dot.name, 60)}」已经关闭电脑任务权限`;
    if (a.machineId && !d.get("machines", a.machineId)) return `服务器 ${a.machineId} 已经删了`;
    if (dot && a.machineId && !(dot.hostMachineIds ?? []).includes(a.machineId)) return `「${oneLine(dot.name, 60)}」已经不能在服务器 ${machineLabel(d, a.machineId)} 上派电脑任务`;
  }
  const requested = a.levelRequested ?? a.preset;
  if (dot && PRESET_RANK[requested] > PRESET_RANK[dot.permissionCeiling]) {
    return `"${PRESET_LABEL[requested]}"超过了「${oneLine(dot.name, 60)}」现在的权限上限"${PRESET_LABEL[dot.permissionCeiling]}"`;
  }
  return null;
}

/**
 * 派活的批准卡片（m4-spec 3.5）：写出条目、档位、实际的约束强度，以及为什么要批准。
 * Codex 的标题和以前逐字相同（D-135 第 3 点）：完全访问那句已经写明管不住，"联网"仍按开关写；
 * 实际联网（effectiveNetwork）在卡片的 data 里。别的条目按实际联网写。
 */
function spawnApprovalText(plan: SpawnPlan, network: boolean): string {
  const { rt, level } = plan;
  if (rt.kind === "codex") {
    return [level === "full_access" ? "完全访问：能读写你所有的文件，包括 ~/.ssh，做不到拒绝读取" : null, network ? "联网" : null].filter(Boolean).join("；");
  }
  const e = enforcement(rt, level, network);
  return `${spawnApprovalReason(rt, rt.name, level, network)}；档位"${PRESET_LABEL[level]}"${plan.effectiveNetwork ? "、联网" : ""}：${enforcementText(rt, e)}`;
}

function spawnApprovalData(plan: SpawnPlan, network: boolean): Record<string, unknown> {
  const { rt, level } = plan;
  const e = enforcement(rt, level, network);
  return {
    runtimeId: rt.id,
    runtimeName: rt.name,
    runtimeKind: rt.kind,
    levelRequested: plan.levelRequested,
    effectiveNetwork: plan.effectiveNetwork,
    enforcement: e,
    enforcementText: enforcementText(rt, e),
    reason: spawnApprovalReason(rt, rt.name, level, network),
  };
}

/** 审批卡写明电脑任务在哪台服务器上（m7-spec 11.2）。本机的、工作区任务不加（文字和以前一样）。 */
function hostMachineText(d: Draft, target: NormalizedAgentTarget, machineId: string | null): string {
  if (target.kind !== "host" || machineId === null) return "";
  return `；这个电脑任务会在服务器 ${machineLabel(d, machineId)} 上以你的账号运行`;
}

function hostMachineData(d: Draft, target: NormalizedAgentTarget, machineId: string | null): Record<string, unknown> {
  if (target.kind !== "host" || machineId === null) return {};
  return { machineId, machineName: machineLabel(d, machineId) };
}

/** 电脑任务的 machineId：null 是本机（m7-spec 11.1，D-353）。 */
export type NormalizedAgentTarget = { kind: "workspace"; workspaceId: string } | { kind: "host"; machineId: string | null };

/** Every entry point uses an explicit target. Absence never means host. */
export function normalizeAgentTarget(p: { target?: { kind: "workspace"; workspaceId: string } | { kind: "host"; machineId?: string | null | undefined } | AgentTargetV8; workspaceId?: string }): NormalizedAgentTarget {
  if (p.target !== undefined && p.workspaceId !== undefined) reject("bad_request", "target 和 workspaceId 只能给一个");
  if (p.target) {
    if (p.target.kind === "workspace") return { kind: "workspace", workspaceId: p.target.workspaceId };
    // 里程碑 7（m7-spec 11.1）：host 目标可以带 machineId，在那台服务器上派电脑任务；不给就是本机，和 V7 一样
    const machineId = "machineId" in p.target ? (p.target.machineId ?? null) : null;
    if (machineId !== null && !machineId.trim()) reject("bad_request", "target.machineId 不能是空的");
    return { kind: "host", machineId };
  }
  if (typeof p.workspaceId === "string" && p.workspaceId.trim()) return { kind: "workspace", workspaceId: p.workspaceId };
  reject("bad_request", "必须明确选择项目任务或电脑任务");
}

/**
 * 服务器上的电脑任务（m7-spec 11.1、14.3，D-353）：机器要在；Dot 派的只能用它 hostMachineIds 里的机器、会话要是第 8 版工具集
 * （老会话看不到 machineId）。你直接建的（dot 为 null）不受 hostMachineIds 限制。连没连上不在这里挡：由调度排 machine_unavailable。
 */
function requireHostMachine(d: Draft, machineId: string, dot: Dot | null): void {
  const m = d.get("machines", machineId);
  if (!m) reject("not_found", `服务器 ${machineId} 不存在`);
  if (!dot) return;
  if (!(dot.hostMachineIds ?? []).includes(machineId)) reject("forbidden", `「${oneLine(dot.name, 60)}」没有获准在服务器 ${m.name} 上派电脑任务，请用户在 Dot 设置中允许这台机器`);
  const session = dot.currentSessionId ? d.get("dotSessions", dot.currentSessionId) : null;
  if (session && session.toolsetVersion < 8) reject("invalid_state", "在服务器上派电脑任务需要第 8 版工具集，请用户给 Dot 新开会话");
}

function requireHostParameters(p: { changeScope: string[] | null; allowSharedWrite: boolean }): void {
  if (p.changeScope?.length || p.allowSharedWrite) reject("bad_request", "电脑任务不能设置项目改动范围或共享工作区写入");
}

function requireHostDot(d: Draft, dot: Dot): void {
  if (!dot.allowHostAgents) reject("forbidden", "这个 Dot 尚未获准派电脑任务，请用户在设置中开启");
  const session = dot.currentSessionId ? d.get("dotSessions", dot.currentSessionId) : null;
  if (session && session.toolsetVersion < 6) reject("invalid_state", "电脑任务需要第 6 版工具集，请用户给 Dot 新开会话");
}

export function hostLevelSupported(caps: AgentCapabilities, level: AgentPreset): boolean {
  const x = caps.execution;
  return level === "full_access" ? x?.hostFullAccess === true : level === "workspace_write" ? x?.hostWorkspaceWrite === true : x?.hostReadOnly === true;
}

/**
 * 服务器上 Codex 的沙箱用不了（m7-spec 8.3，D-349 扩展 D-165）：这台机器上的 Codex 只给"完全访问"，另两档派活时拒绝；
 * 每次派活都要你批准（D-135），不管 Dot 的最高权限怎么设、有没有别的自动批准（工作流的批准不算）。
 * 返回批准卡上写的风险；不是这种情况返回 null。Claude 没有系统沙箱，和本机一样，不在这里管。
 */
export function noSandboxSpawnRisk(d: Draft, machineId: string | null, rt: Pick<AgentRuntime, "kind">, level: AgentPreset): string | null {
  const where = codexNoSandboxWhere(d, machineId, rt.kind);
  if (where === null) return null;
  if (level !== "full_access") reject("invalid_state", noSandboxLevelText(where));
  return noSandboxRiskText(where);
}

/** 这台机器上 Codex 的沙箱用不了时，写明是哪台服务器、为什么（m7-spec 8.3）；本机、别的条目、沙箱能用或还没探测完的返回 null。 */
export function codexNoSandboxWhere(d: StateView, machineId: string | null, kind: AgentRuntime["kind"]): string | null {
  if (machineId === null || kind !== "codex") return null;
  const m = d.get("machines", machineId);
  const sb = m?.facts?.sandbox ?? null;
  if (!m || sb === null || sb.state !== "unavailable") return null;
  return `服务器 ${m.name} 上 Codex 的沙箱用不了（${clip(sb.reason.replace(/\s+/g, " ").trim(), 300)}）`;
}

function noSandboxLevelText(where: string): string {
  return `${where}，这台机器上的 Codex 只能用"完全访问"派活`;
}

/** 批准卡上写的风险（m7-spec 8.3、4.11 末，D-349）。 */
function noSandboxRiskText(where: string): string {
  return `${where}。这个 Agent 会用完全访问在服务器上跑，能读写你账号在服务器上能碰的所有文件，包括 OpenDots 的助手和别的 Agent 的汇报令牌；它也能改到这台服务器上别的工作区。`;
}

/**
 * 没有沙箱的服务器上的 Codex 用的不是完全访问：开不了会话（m7-spec 8.3）。返回原因，没问题返回 null。
 * 还没开始干活（简报没发）的派不了；已经开始、会话没加载着的也接不着干（监工开会话前会拒绝，N1 复核第 2 条）。
 * 会话还加载着的照旧（那个会话是沙箱能用时开的，监工不再开新的）。
 */
export function noSandboxLevelProblem(d: StateView, a: Agent): string | null {
  if (a.preset === "full_access" || (a.briefSent && a.sessionLoaded)) return null;
  const where = codexNoSandboxWhere(d, a.machineId ?? null, a.driver);
  return where === null ? null : noSandboxLevelText(where);
}

/** 你在网页上直接建的（不是外部程序建的）：提交表单就是批准（m2-spec 6.1）。 */
function userCreatedDirectly(a: Agent): boolean {
  return a.createdBy === "user" && !a.createdViaTokenId;
}

/**
 * 没有沙箱的服务器上完全访问的 Codex，这条风险你认过了（m7-spec 8.3，D-349）：你批准过一张写明这条风险的派活卡片，
 * 或者你在网页上直接新建它时沙箱已经探测成"用不了"（noSandboxRiskAccepted）。新建时还没探测完的不算（表单上写不出这条风险）。
 * 监工开会话前也照这个兜底（server 的 supervisor）。
 */
export function noSandboxRiskCleared(view: StateView, a: Agent): boolean {
  if (userCreatedDirectly(a) && a.noSandboxRiskAccepted === true) return true;
  return view
    .find("requests", { agentId: a.id, kind: "spawn_approval" })
    .some((r) => hasNoSandboxRisk(r) && r.status === "resolved" && (r.response as { decision?: unknown } | null)?.decision === "approve");
}

/** 排队判断（schedule.ts）会去接着发消息的那几种状态。 */
const RESTING_WITH_WORK: Agent["status"][] = ["idle", "completed", "interrupted", "failed", "stopped"];

function hasNoSandboxRisk(r: Request | null | undefined): boolean {
  return typeof (r?.data as { noSandboxRisk?: unknown } | null | undefined)?.noSandboxRisk === "string";
}

/**
 * 没有沙箱的服务器上派 Codex（m7-spec 8.3、11.2 第 2 条，D-349）：派活时机器的沙箱还能用、还没探测完，排着队时探测成了"用不了"。
 * 每条命令的排队判断之前调（decide.ts，在 holdUnapprovedSpawns 之前），只看还没开始干活（简报没发）、又要开始干活的 Agent
 * （和 holdUnapprovedSpawns 的候选一样：排着队的，或者停下了、存着消息或待送答案的——你拒绝了卡片、Dot 停了它以后再发消息，
 * 排队判断会带着简报开新会话，同样要过这一关）：
 * - 不是完全访问的：派不了，转为 failed，告诉 Dot（等着的批准卡片撤掉）；存着的消息留着，排队判断不会拿它去开会话；
 * - 完全访问的：要有一张写明这条风险、你批准了的卡片；没有的（原来的卡片没写这条风险、批过的是没写的那张、写明风险的被你拒绝了），
 *   撤掉没写的那张，重新建一张写明风险的，排队等你批。Dot、外部程序、工作流都绕不过；你在网页上直接建、建的时候沙箱已经探测成
 *   "用不了"的不另要批准（noSandboxRiskCleared），建的时候还没探测完的照样要批（N1 复核第 3 条）。
 * 已经开始干活（简报发过）、会话没加载着、又不是完全访问的，同样转为 failed（N1 复核第 2 条）。
 */
export function holdNoSandboxSpawns(d: Draft): void {
  const candidates = [
    ...d.find("agents", { status: "queued" }),
    ...d.find("agents", { status: RESTING_WITH_WORK }).filter((a) => a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0),
  ];
  for (const a of candidates) {
    if (a.archivePending) continue;
    const where = codexNoSandboxWhere(d, a.machineId ?? null, a.driver);
    if (where === null) continue;
    const pending = a.spawnApprovalRequestId ? d.get("requests", a.spawnApprovalRequestId) : null;
    const queued = a.status === "queued";
    if (a.preset !== "full_access") {
      // 已经开始干活、会话还加载着的：照旧用那个会话（noSandboxLevelProblem）
      if (!noSandboxLevelProblem(d, a)) continue;
      if (pending?.status === "pending") d.put("requests", { ...pending, status: "cancelled", resolvedAt: d.now });
      const why = noSandboxLevelText(where);
      // 已经开始干活的（简报发过、会话没加载着）：接不着干，同样转为 failed、写明原因（N1 复核第 2 条），不再一轮轮去开会话、一次次失败
      const failReason = a.briefSent ? `${why}，不能接着干活` : `${why}，没有启动`;
      // 已经因为这个转成 failed 的（还存着消息）：不再重复处理、重复告诉 Dot
      if (a.status === "failed" && a.failReason === failReason && !pending) continue;
      const next = setAgent(d, a.id, { spawnApprovalRequestId: null, status: "failed", failReason, queuedReason: null, pendingIntent: null, queuedAt: null, queuedFrom: null });
      const what = a.briefSent ? "不能接着干活" : "没有启动";
      deliverToAgentDot(d, next, "agent_error", "platform", escapeEnvelope(`Agent「${oneLine(a.title, 120)}」（${a.id}）${what}：${why}。它已转为 failed，要的话用"完全访问"重新派一个（每次都要用户批准）。`));
      continue;
    }
    // 完全访问的：已经开始干活的不在这里管（派活时的批准管的是这一次派活）
    if (a.briefSent) continue;
    if (pending?.status === "pending" && hasNoSandboxRisk(pending)) continue;
    if (noSandboxRiskCleared(d, a)) continue;
    const reqs = d.find("requests", { agentId: a.id, kind: "spawn_approval" }, { orderBy: "createdAt" });
    if (pending?.status === "pending") d.put("requests", { ...pending, status: "cancelled", resolvedAt: d.now });
    const last = reqs.at(-1) ?? null;
    const risk = noSandboxRiskText(where);
    const rt = runtimeOf(d, a.runtimeId);
    const fresh = newRequest(d, {
      kind: "spawn_approval",
      responseCapability: "platform",
      dotId: a.dotId,
      agentId: a.id,
      title: last?.title ?? `批准派出 Agent：${a.title}（完全访问：能读写你所有的文件，包括 ~/.ssh，做不到拒绝读取${a.network ? "；联网" : ""}${a.executionKind === "host" && a.machineId ? `；这个电脑任务会在服务器 ${machineLabel(d, a.machineId)} 上以你的账号运行` : ""}）`,
      body: `【风险】${risk}\n\n${a.brief}`,
      options: [
        { id: "approve", label: "批准" },
        { id: "reject", label: "拒绝" },
      ],
      data: {
        ...((last?.data as Record<string, unknown> | null | undefined) ?? {
          preset: a.preset,
          network: a.network,
          executionKind: a.executionKind,
          workspaceId: a.workspaceId,
          workspacePath: a.workspaceId ? (d.get("workspaces", a.workspaceId)?.path ?? null) : null,
          title: a.title,
          runtimeId: a.runtimeId,
          runtimeName: rt?.name ?? null,
          runtimeKind: a.driver,
        }),
        machineId: a.machineId,
        noSandboxRisk: risk,
      },
    });
    setAgent(d, a.id, {
      status: "queued",
      queuedReason: "spawn_approval",
      spawnApprovalRequestId: fresh.id,
      // 停下了又要干活的：和 holdUnapprovedSpawns 一样排队，批了以后先发简报
      ...(queued ? {} : { pendingIntent: "start" as const, queuedAt: d.now, queuedFrom: a.status }),
    });
  }
}

function requireHostPlan(plan: SpawnPlan, requested: AgentPreset, network: boolean): void {
  if (plan.rt.kind === "antigravity") reject("invalid_state", "Antigravity 只支持本机项目任务");
  if (plan.rt.kind === "builtin") {
    const problem = builtinHostTaskProblem(plan.rt, requested, network);
    if (problem) reject("invalid_state", problem);
    return;
  }
  if (!hostLevelSupported(plan.capabilities, plan.level)) reject("invalid_state", `「${plan.rt.name}」尚不支持这个档位的电脑任务`);
}

// ---------- 归档（m2-spec 6.4） ----------

/** 归档前要先当场停下的状态：没有占名额，停下就能归档（D-173 的"queued、没有会话的 limited"）。 */
const STOP_THEN_ARCHIVE: readonly Agent["status"][] = ["queued", "limited"];

export const agentHandlers: H = {
  "agent.spawn"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const title = checkTitle(p.title, "Agent");
    const target = normalizeAgentTarget(p);
    const ws = target.kind === "workspace" ? must(d, "workspaces", target.workspaceId, "工作区") : null;
    if (ws) {
      if (!dot.projectIds.includes(ws.projectId)) reject("forbidden", "这个工作区不属于你绑定的项目");
      const mismatch = workspaceOrderProblem(d, ws.id, p.workOrderId, dot.id);
      if (mismatch) reject("forbidden", mismatch);
      requireAgentWorkspace(ws);
    } else {
      requireHostDot(d, dot);
      requireHostParameters(p);
      if (target.kind === "host" && target.machineId !== null) requireHostMachine(d, target.machineId, dot);
    }
    // 里程碑 7：工作区在服务器上的（m7-spec 2.5），条目换成那台机器的；电脑任务就是 target 里给的机器（11.1）。
    const machineId = ws ? workspaceMachineId(d, ws) : target.kind === "host" ? target.machineId : null;
    if (p.dedupeKey) {
      const same = d.find("agents", { dotId: dot.id, dedupeKey: p.dedupeKey }).find((a) => !DEAD.includes(a.status));
      if (same) {
        if (same.workOrderId !== p.workOrderId || same.executionKind !== (ws ? "workspace" : "host") ||
            same.workspaceId !== (ws?.id ?? null) || (same.machineId ?? null) !== machineId)
          reject("conflict", "这个去重键已用于另一个执行目标，请使用新的去重键");
        d.put("agents", same);
        d.result = { agentId: same.id, status: same.status, deduplicated: true };
        return;
      }
    }
    // 权限上限按统一的从严到宽顺序比较请求的档位（m4-spec 3.6，第 15 节第 5 条）。
    if (PRESET_RANK[p.preset] > PRESET_RANK[dot.permissionCeiling]) {
      reject("forbidden", `权限超过上限：你的上限是"${PRESET_LABEL[dot.permissionCeiling]}"`);
    }
    let wo: WorkOrder | null = null;
    if (p.workOrderId) {
      wo = must(d, "workOrders", p.workOrderId, "任务单");
      if (wo.dotId !== dot.id) reject("forbidden", "这张任务单不属于你");
      if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
      requireAccepted(d, wo);
    }
    const rt = runtimeForMachine(d, chooseRuntime(d, p, fromLegacySession(d, cmd)), machineId, p.runtimeId !== undefined || p.runtimeName !== undefined);
    const plan = planSpawn(rt, p.preset, p.network, p.model);
    if (!ws) requireHostPlan(plan, p.preset, p.network);
    const noSandboxRisk = noSandboxSpawnRisk(d, machineId, rt, plan.level);
    const managed = managedSpawn(d, { ...p, preset: plan.level }, ws?.id ?? null, rt, cmd.actor === "runtime" && cmd.commandId.startsWith("cmd:workflow:"));
    if (managed.existingAgentId) {
      const existing = must(d, "agents", managed.existingAgentId, "Agent"); d.put("agents", existing);
      d.result = { agentId: existing.id, status: existing.status, deduplicated: true }; return;
    }
    if (managed.model !== p.model) checkModel(rt, managed.model);
    ensureAccount(d, { runtimeId: rt.id, driver: rt.kind });
    const id = d.newId("agent");
    let approvalId: string | null = null;
    // 派出的 Agent 不经批准就能联网、或者能读到你所有的文件，就要你批准（m4-spec 3.5，第 15 节第 6 条）。
    // 服务器上没有沙箱的 Codex 每次都要你批准，工作流的批准也不算（m7-spec 8.3）。
    if (d.requireOwnerApproval || (plan.needsApproval && !managed.approvalCovered) || noSandboxRisk !== null) {
      approvalId = newRequest(d, {
        kind: "spawn_approval",
        responseCapability: "platform",
        dotId: dot.id,
        agentId: id,
        title: d.requireOwnerApproval ? `本人确认后派出${plan.level === "read_only" ? "只读" : "工作区写入"} Agent：${title}` :
          `批准派出 Agent：${title}（${spawnApprovalText(plan, p.network)}${hostMachineText(d, target, machineId)}）`,
        body: noSandboxRisk !== null ? `【风险】${noSandboxRisk}\n\n${p.brief}` : p.brief,
        options: [
          { id: "approve", label: "批准" },
          { id: "reject", label: "拒绝" },
        ],
        data: {
          preset: plan.level,
          network: p.network,
          executionKind: target.kind === "host" ? "host" : "workspace",
          workspaceId: ws?.id ?? null,
          workspacePath: ws?.path ?? null,
          title,
          ...spawnApprovalData(plan, p.network),
          ...(d.requireOwnerApproval && { ownerOnly: true }),
          ...hostMachineData(d, target, machineId),
          ...(noSandboxRisk !== null ? { machineId, noSandboxRisk } : {}),
        },
      }).id;
    }
    d.put(
      "agents",
      newAgentRecord(d, {
        id,
        dotId: dot.id,
        workOrderId: p.workOrderId,
        workspaceId: ws?.id ?? null,
        // 里程碑 7（m7-spec 12.3、11.1）：工作区任务在工作区所在的机器上；电脑任务在 target 给的机器上（不给是本机）。
        machineId,
        executionKind: ws ? "workspace" : "host",
        hostEnvironment: ws ? null : { generation: 1, state: "preparing", error: null },
        title,
        brief: p.brief,
        model: managed.model,
        workflowId: managed.workflowId,
        workflowOperationId: managed.workflowOperationId,
        workflowRole: managed.workflowRole,
        reasoningEffort: p.reasoningEffort,
        preset: plan.level,
        network: p.network,
        changeScope: p.changeScope,
        allowSharedWrite: p.allowSharedWrite,
        dedupeKey: p.dedupeKey,
        queuedReason: approvalId ? "spawn_approval" : null,
        spawnApprovalRequestId: approvalId,
        ...runtimeFields(plan, id),
      }),
    );
    bindWorkflowAgent(d, must(d, "agents", id));
    // 名额、写锁、工作区是否 ready 由 schedule 判断；返回的是判断之后的状态。
    // 同一步派了太多 Agent 的提醒（m2-spec 5.4，C 块）：agent.spawn 不指定步骤，传 null。
    const warning = wo ? stepAgentWarning(d, wo, null) : null;
    d.result = () => {
      const a = d.get("agents", id)!;
      return withStepWarning({ agentId: id, status: a.status, queuedReason: a.queuedReason, approvalRequestId: approvalId, ...planResult(d, plan, a.workspaceId) }, warning);
    };
  },

  "agent.message.send"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    const mismatch = workspaceOrderProblem(d, a.workspaceId, a.workOrderId, a.dotId);
    if (mismatch) reject("forbidden", mismatch);
    allowWorkflowMessage(d, a, p);
    if (cmd.actor === "dot" && p.from !== "dot") reject("forbidden", "Dot 只能以自己的身份发消息");
    if (p.from === "dot") {
      checkDotActsOnAgent(d, cmd, a);
    }
    if (a.status === "stopping" || a.status === "archived") reject("invalid_state", `Agent 处于 ${a.status}，不能发消息`);
    const ws = a.workspaceId ? d.get("workspaces", a.workspaceId) : null;
    if (a.status === "failed" && ws?.status === "init_failed") {
      reject("invalid_state", "工作区初始化失败：请先修好初始化命令，或者换一个工作区派新的 Agent");
    }
    if (ws && (ws.status === "removing" || ws.status === "removed")) reject("invalid_state", "Agent 的工作区已被清理");
    // 不能中途插话的智能体（m4-spec 6.2）：插话直接照 D-121 排到这一轮结束，作为新一轮发出。
    const steering = a.capabilities.turns.steering;
    const mode = p.mode === "steer" && steering === "none" ? "queue" : p.mode;
    const steerNote = p.mode !== "steer" ? null : steering === "none" ? "已排队：这个智能体不能中途插话" : steering === "after_tools" ? "会在当前工具结束后送达" : null;
    const msg: OutboxMessage = { id: d.newId("outbox"), text: p.text, mode, from: p.from, createdAt: d.now,
      ...(p.from === "user" ? { userInputSource: d.viaClient ? "client" as const : "user" as const } : {}) };
    let patch: Partial<Agent> = { outbox: [...a.outbox, msg] };
    if (p.mode === "interrupt_then_send" && (a.status === "running" || a.status === "waiting") && a.currentTurnId) {
      patch.interruptRequested = true;
      if (a.sessionLoaded) d.effect({ type: "agent.interrupt", payload: { agentId: a.id, turnId: a.currentTurnId } });
    }
    if (a.status === "limited") {
      // 当作手动续跑：撤销自动续跑；账号仍然受限的，保持 limited 等恢复（4.9）。
      const acc = d.get("accounts", accountIdFor(a.runtimeId));
      const still = !!acc?.limitedUntil && acc.limitedUntil > d.now;
      if (!still) patch = { ...patch, status: "idle", limited: null };
    }
    const next = setAgent(d, a.id, patch);
    if (p.from === "user") {
      // 全局暂停期间你直接发的照常送出（m6-spec 4.7 第 5 点）：记下这一次暂停的编号，排队判断放行一次。
      markUserActedInPause(d, a.id);
      const how = { queue: "排队发送", steer: "插话", interrupt_then_send: "打断后发送" }[mode];
      userActedOnAgent(d, next, `你给 Agent「${oneLine(a.title, 120)}」发了消息（${how}）：\n${clip(p.text, 2000)}`);
    }
    // 插话：running 且进程在时由 schedule 立即产生 agent.steer；其余情况先存着（4.9）。
    d.result = () => {
      const cur = d.get("agents", a.id)!;
      const res = { agentId: a.id, status: cur.status, outboxId: msg.id, queued: cur.outbox.some((m) => m.id === msg.id) };
      return steerNote ? { ...res, note: steerNote } : res;
    };
  },

  "agent.interrupt"(d, cmd) {
    const a = must(d, "agents", cmd.body.payload.agentId, "Agent");
    if (!(a.status === "running" || a.status === "waiting") || !a.currentTurnId) reject("invalid_state", "Agent 没有进行中的轮次");
    setAgent(d, a.id, { interruptRequested: true });
    if (a.sessionLoaded) d.effect({ type: "agent.interrupt", payload: { agentId: a.id, turnId: a.currentTurnId } });
    userActedOnAgent(d, a, `你中断了 Agent「${oneLine(a.title, 120)}」这一轮。`);
    d.result = { agentId: a.id };
  },

  "agent.stop"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    if (cmd.actor === "dot" && p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份停止 Agent");
    if (p.by === "dot") {
      checkDotActsOnAgent(d, cmd, a);
    }
    if (a.status === "stopping") reject("invalid_state", "Agent 已经在停止");
    if (a.status === "stopped" || a.status === "archived") reject("invalid_state", `Agent 已经是 ${a.status}`);
    const next = stopAgent(d, a.id, { by: p.by, reason: p.reason || (p.by === "user" ? "你停止了它" : "Dot 停止了它") });
    if (p.by === "user") userActedOnAgent(d, next, `你停止了 Agent「${oneLine(a.title, 120)}」。`);
    d.result = { agentId: a.id, status: d.get("agents", a.id)!.status };
  },

  "agent.environment.clean"(d, cmd) {
    const a = must(d, "agents", cmd.body.payload.agentId, "Agent");
    if (a.executionKind !== "host" || !a.hostEnvironment) reject("bad_request", "项目任务没有电脑工作文件可清理");
    if (!["idle", "completed", "interrupted", "failed", "stopped", "archived"].includes(a.status)) reject("invalid_state", "请先停止 Agent，再清理工作文件");
    if (a.sessionLoaded || d.find("processes", { agentId: a.id, status: "running" }).length > 0) reject("conflict", "Agent 还有存活进程，请先停止它再清理");
    const pending = d.effects({ queueKey: `agent:${a.id}`, status: ["pending", "running"] });
    if (a.hostEnvironment.state === "cleaning") {
      if (pending.length === 0) d.effect({ type: "agent.environment.clean", payload: { agentId: a.id, environmentGeneration: a.hostEnvironment.generation } });
      d.put("agents", a); d.result = { agentId: a.id, state: "cleaning" }; return;
    }
    if (pending.length > 0) reject("conflict", "Agent 还有未完成的动作，请稍后再清理");
    if (a.hostEnvironment.state === "cleaned") { d.put("agents", a); d.result = { agentId: a.id, state: "cleaned" }; return; }
    setAgent(d, a.id, { hostEnvironment: { ...a.hostEnvironment, state: "cleaning", error: null }, nativeThreadId: null, nativeThreadEnvironmentGeneration: null });
    d.effect({ type: "agent.environment.clean", payload: { agentId: a.id, environmentGeneration: a.hostEnvironment.generation } });
    d.result = { agentId: a.id, state: "cleaning" };
  },

  "agent.reopen"(d, cmd) {
    const a = must(d, "agents", cmd.body.payload.agentId, "Agent");
    const mismatch = workspaceOrderProblem(d, a.workspaceId, a.workOrderId, a.dotId);
    if (mismatch) reject("forbidden", mismatch);
    if (a.dotId) must(d, "dots", a.dotId, "Dot");
    if (a.hostEnvironment?.state === "cleaning") reject("conflict", "工作文件还在清理，请完成后再重新打开");
    if (a.status !== "archived" && !(a.executionKind === "host" && ["cleaned", "missing"].includes(a.hostEnvironment?.state ?? "") && ["idle", "completed", "interrupted", "failed", "stopped", "queued"].includes(a.status))) reject("invalid_state", "只有已归档或工作环境已清理/丢失的 Agent 可以重新打开");
    if (d.find("processes", { agentId: a.id, status: "running" }).length > 0) reject("conflict", "Agent 还有存活进程，不能重新打开");
    const why = a.executionKind === "host" ? staleSpawnReason(d, a) : null;
    if (why) reject("invalid_state", why);
    const patch: Partial<Agent> = { status: "idle", archivePending: false, sessionLoaded: false };
    if (a.executionKind === "host" && a.hostEnvironment && ["cleaned", "missing"].includes(a.hostEnvironment.state)) {
      if (d.effects({ queueKey: `agent:${a.id}`, status: ["pending", "running"] }).some((e) => e.body.type === "agent.environment.clean" || e.body.type === "agent.environment.prepare")) reject("conflict", "工作环境还有未完成的动作");
      patch.hostEnvironment = { generation: a.hostEnvironment.generation + 1, state: "preparing", error: null };
      patch.nativeThreadId = null;
      patch.nativeThreadEnvironmentGeneration = null;
      patch.nativeThreadPending = false;
      d.effect({ type: "agent.environment.prepare", payload: { agentId: a.id, environmentGeneration: a.hostEnvironment.generation + 1 } });
    }
    // 归档时删掉了 Agent 自己的状态目录（第 15 节第 16 条）：ACP 的会话文件、API 密钥模式下 Claude 的配置目录都没了。
    // 清掉 nativeThreadId，下一轮开新会话、附接续说明（m4-spec 4.2、5.3、6.2、13.1）。
    if (a.driver === "acp" || a.driver === "builtin" || a.driver === "antigravity") patch.nativeThreadId = null;
    if (a.driver === "claude") {
      const rt = runtimeOf(d, a.runtimeId);
      const subscription = rt?.claude?.auth === "subscription";
      // 订阅登录、派活时也是订阅登录（没有自己的状态目录）的：会话还在条目的配置目录里，能恢复。
      if (!(subscription && a.stateDir === null)) patch.nativeThreadId = null;
      // 配置目录按条目现在的认证方式重新定（5.3）：条目的认证方式可能在归档期间改过。
      patch.stateDir = subscription ? null : stateDirName(a.id);
    }
    setAgent(d, a.id, patch);
    d.result = () => ({ agentId: a.id, status: d.get("agents", a.id)!.status });
  },

  "agent.report.submit"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    if (p.generation !== a.generation) reject("conflict", "这个令牌属于已经结束的进程");
    const turnId = a.finishing?.turnId ?? a.currentTurnId;
    if (!turnId) reject("invalid_state", "没有进行中的轮次");
    const turn = must(d, "agentTurns", turnId, "轮次");
    // 只记录，不触发检查（D-137）。
    d.put("agentTurns", { ...turn, report: p.report, reportFile: p.fullTextFile });
    d.result = { turnId: turn.id };
  },

  // ---- 里程碑 2：你直接管的 Agent（m2-spec 6.1、6.3、6.4） ----

  /**
   * 你直接新建 Agent（m2-spec 6.1）：没有 Dot、不挂任务单、没有去重键。提交表单就是批准，完全访问和联网都不另要批准；
   * 你是最高一层，没有权限上限（D-45）。名额、写锁、账号受限、工作区初始化和 Dot 派的一样，由 schedule 判断。
   */
  "agent.create"(d, cmd) {
    const p = cmd.body.payload;
    const target = normalizeAgentTarget(p);
    const ws = target.kind === "workspace" ? must(d, "workspaces", target.workspaceId, "工作区") : null;
    if (ws) {
      must(d, "projects", ws.projectId, "项目");
      const mismatch = workspaceOrderProblem(d, ws.id, null, null);
      if (mismatch) reject("forbidden", mismatch);
      requireAgentWorkspace(ws);
    } else {
      requireHostParameters(p);
      // 你直接在服务器上建电脑任务（m7-spec 14.3）：不受 Dot 的 hostMachineIds 限制，机器要在
      if (target.kind === "host" && target.machineId !== null) requireHostMachine(d, target.machineId, null);
    }
    // 选条目、降档、模型校验和 Dot 派的一样（m4-spec 8.1、11.2）；提交表单就是批准，不另要批准。
    const machineId = ws ? workspaceMachineId(d, ws) : target.kind === "host" ? target.machineId : null;
    const plan = planSpawn(runtimeForMachine(d, chooseRuntime(d, p, false), machineId, p.runtimeId !== undefined), p.preset, p.network, p.model);
    if (!ws) requireHostPlan(plan, p.preset, p.network);
    // 服务器上没有沙箱的 Codex（m7-spec 8.3）：只给完全访问；你在网页上提交就是批准，外部程序建的照样要你批
    const noSandboxRisk = noSandboxSpawnRisk(d, machineId, plan.rt, plan.level);
    const resolvedModel =
      p.model ??
      (plan.rt.kind === "codex"
        ? d.settings().codex.defaultModel ?? plan.rt.defaultModel
        : plan.rt.kind === "builtin"
          ? plan.rt.builtin?.model?.modelId ?? plan.rt.defaultModel
          : plan.rt.defaultModel);
    checkModel(plan.rt, resolvedModel);
    ensureAccount(d, { runtimeId: plan.rt.id, driver: plan.rt.kind });
    const id = d.newId("agent");
    // 外部程序新建的（m5-spec 5.6、5.7）：照 Dot 派活的批准规则（m4-spec 3.5），要批的先建派活批准请求、Agent 排队等你在网页上批；
    // 记下是哪个令牌建的。你在网页上提交的照旧不用批。
    const client = d.viaClient;
    const title = client ? checkTitle(p.title, "Agent") : p.title;
    let approvalId: string | null = null;
    if (client && (plan.needsApproval || noSandboxRisk !== null)) {
      approvalId = newRequest(d, {
        kind: "spawn_approval",
        responseCapability: "platform",
        dotId: null,
        agentId: id,
        title: `批准派出 Agent：${title}（外部程序「${oneLine(client.name, 60)}」新建；${spawnApprovalText(plan, p.network)}${hostMachineText(d, target, machineId)}）`,
        body: noSandboxRisk !== null ? `【风险】${noSandboxRisk}\n\n${p.brief}` : p.brief,
        options: [
          { id: "approve", label: "批准" },
          { id: "reject", label: "拒绝" },
        ],
        data: {
          preset: plan.level,
          network: p.network,
          executionKind: target.kind === "host" ? "host" : "workspace",
          workspaceId: ws?.id ?? null,
          workspacePath: ws?.path ?? null,
          title,
          viaClient: client.name,
          ...spawnApprovalData(plan, p.network),
          ...hostMachineData(d, target, machineId),
          ...(noSandboxRisk !== null ? { machineId, noSandboxRisk } : {}),
        },
      }).id;
    }
    d.put(
      "agents",
      newAgentRecord(d, {
        id,
        dotId: null,
        workOrderId: null,
        workspaceId: ws?.id ?? null,
        // 里程碑 7（m7-spec 12.3、11.1）：工作区任务在工作区所在的机器上；电脑任务在 target 给的机器上（不给是本机）。
        machineId,
        executionKind: ws ? "workspace" : "host",
        hostEnvironment: ws ? null : { generation: 1, state: "preparing", error: null },
        title,
        brief: p.brief,
        model: resolvedModel,
        reasoningEffort: p.reasoningEffort,
        preset: plan.level,
        network: p.network,
        changeScope: p.changeScope,
        allowSharedWrite: p.allowSharedWrite,
        dedupeKey: null,
        queuedReason: approvalId ? "spawn_approval" : null,
        spawnApprovalRequestId: approvalId,
        createdBy: "user",
        createdViaTokenId: client?.tokenId ?? null,
        // 沙箱已经探测成"用不了"时你在网页上提交的：提交就是认了这条风险（m7-spec 8.3）；还没探测完的不算，探测成"用不了"后要你批
        ...(!client && noSandboxRisk !== null ? { noSandboxRiskAccepted: true } : {}),
        // 全局暂停期间你新建的照常启动（m6-spec 4.7 第 5 点）：记下这一次暂停的编号，排队判断放行第一轮。
        userActedInPause: platformPaused(d)?.pauseId ?? null,
        ...runtimeFields(plan, id),
      }),
    );
    d.result = () => {
      const a = d.get("agents", id)!;
      return {
        agentId: id,
        status: a.status,
        queuedReason: a.queuedReason,
        ...(client ? { approvalRequestId: approvalId } : {}),
        ...planResult(d, plan, a.workspaceId),
      };
    };
  },

  /**
   * 把你建的 Agent 交给专业 Dot 接管（m2-spec 6.3）：只能交一次，只能交给专业 Dot，项目要已经绑定，预设不能超过 Dot 的上限。
   * Agent 自己的状态不变，之后的投递照 M1 投给这个 Dot。没给任务单的由 Dot 用 adoptAgentIds 登记，平台不自动开单（D-92）。
   */
  "agent.handover"(d, cmd) {
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    // 先看归属：已经归 Dot 管的，重新打开也交不了，不要提示"先重新打开"。
    if (a.dotId) reject("invalid_state", "这个 Agent 已经归 Dot 管了：只能交接一次，也不能在 Dot 之间转");
    if (a.status === "archived") reject("invalid_state", "Agent 已归档：先重新打开再交接");
    const dot = must(d, "dots", p.dotId, "Dot");
    if (roleOf(dot) !== "specialist") reject("forbidden", "只能交给专业 Dot：总 Dot 不能有 Agent（D-104）");
    const ws = a.executionKind === "workspace" && a.workspaceId ? must(d, "workspaces", a.workspaceId, "工作区") : null;
    const mismatch = workspaceOrderProblem(d, a.workspaceId, p.workOrderId, dot.id);
    if (mismatch) reject("forbidden", mismatch);
    const prj = ws ? must(d, "projects", ws.projectId, "项目") : null;
    if (prj && !dot.projectIds.includes(prj.id)) reject("forbidden", `「${dot.name}」没有绑定项目「${prj.name}」：先在这个 Dot 的设置里绑定它，再交接`);
    if (!ws) {
      requireHostDot(d, dot);
      // 服务器上的电脑任务只能交给允许用那台机器的 Dot（m7-spec 11.1）
      if (a.machineId && !(dot.hostMachineIds ?? []).includes(a.machineId)) {
        reject("forbidden", `「${oneLine(dot.name, 60)}」没有获准在服务器 ${machineLabel(d, a.machineId)} 上派电脑任务：先在这个 Dot 的设置里允许这台机器，再交接`);
      }
    }
    if (PRESET_RANK[a.preset] > PRESET_RANK[dot.permissionCeiling]) {
      reject("forbidden", `Agent 的预设"${PRESET_LABEL[a.preset]}"超过了「${dot.name}」的权限上限"${PRESET_LABEL[dot.permissionCeiling]}"：权限只能逐层收紧（D-45）`);
    }
    let wo: WorkOrder | null = null;
    if (p.workOrderId) {
      wo = must(d, "workOrders", p.workOrderId, "任务单");
      if (wo.dotId !== dot.id) reject("forbidden", `这张任务单不是「${dot.name}」办理的`);
      if (wo.status !== "working" && wo.status !== "input_required") reject("invalid_state", `任务单处于 ${wo.status}：只能挂到办理中（working、input_required）的单上`);
    }
    let handoverModel = a.model;
    if (wo?.executionPolicy.mode === "ask_before_design_build") {
      if (a.model === null && a.nativeThreadId) reject("invalid_state", "原线程的实际模型尚未明确，不能把当前默认值当作它的模型；请先核对或新建指定型号的 Agent");
      const bound = managedSpawn(d, { dotId: dot.id, workOrderId: wo.id, preset: a.preset, network: a.network, model: a.model }, a.workspaceId, workflowRuntime(d, a.runtimeId, d.now));
      handoverModel = bound.model;
    }
    requireHandoverSession(d, dot);

    const next = setAgent(d, a.id, { dotId: dot.id, workOrderId: wo?.id ?? null, takenOverAt: d.now, model: handoverModel });
    // 名下还没了结的请求改归这个 Dot；审批仍然只能你批（D-45，request.respond 里核对）。
    const open = d.find("requests", { agentId: a.id, status: ["pending", "answered"] }, { orderBy: "createdAt" });
    for (const r of open) if (r.dotId !== dot.id) d.put("requests", { ...r, dotId: dot.id });
    const pending = open.filter((r) => r.status === "pending");

    deliver(d, {
      dotId: dot.id,
      kind: "agent_handover",
      source: "user",
      text: handoverText(next, ws, prj?.name ?? "", wo, p.note, pending),
      attrs: agentAttrs(next),
      agentId: a.id,
    });
    // 请求原文是 Agent 写的：另起一条，标 source=agent（3.5"来源标注"、第 12 节第 32 题）。
    if (pending.length > 0) {
      deliver(d, { dotId: dot.id, kind: "handover_requests", source: "agent", text: handoverRequestsText(pending), attrs: { agent: a.id }, agentId: a.id });
    }
    // 最近一份汇报的原文，让 Dot 看到 Agent 自己写的（第 12 节第 22 题）。
    const turn = lastDeliveredReport(d, next);
    if (turn?.report) {
      deliver(d, {
        dotId: dot.id,
        kind: "agent_report",
        source: "agent",
        text: formatReport(turn.report, turn.reportFile),
        attrs: agentAttrs(next, { turn: turn.id, handover: "1" }),
        agentId: a.id,
      });
    }
    d.result = { agentId: a.id, dotId: dot.id, workOrderId: wo?.id ?? null };
  },

  /**
   * 手动归档（m2-spec 6.4）：空闲的直接归档；queued、limited 的先当场停下再归档（D-173）；占名额的拒绝，要先停止。
   * 正在停止的拒绝，停止超时的除外：记下待归档，停下后自动归档（返回 status=stopping）。
   * Dot 派的也能用，归档 Dot 的 Agent 时告诉 Dot（D-50）。归档后照旧能 agent.reopen。
   */
  "agent.archive"(d, cmd) {
    const a = must(d, "agents", cmd.body.payload.agentId, "Agent");
    if (a.status === "archived") reject("invalid_state", "Agent 已经归档了");
    if (a.status === "stopping") {
      // 已经记着待归档的（停止超时后归档过一次；或者归档排队中、额度受限的 Agent，取消任务单时它还有进程要停）：
      // 停下后本来就会自动归档。你又点了一次：照实回"还在停下"，不再结束一次进程树，也不再给 Dot 投同样的说明、唤醒它。
      // Agent 不动（版本不变）；被接受的命令至少要有一个事件（5.1），记一条 timer.skipped（和 ingest 没引起变化时一样）。
      if (a.archivePending) {
        d.emit({ type: "timer.skipped", payload: { commandType: "agent.archive", objectId: a.id, reason: "已经要求归档了：停下后自动归档" } });
        d.result = { agentId: a.id, status: a.status };
        return;
      }
      if (!a.stopping?.timedOut) reject("invalid_state", "Agent 正在停止：等它停下后再归档");
      // 停止超时的（4.5，已经不占名额）：进程一直不退出就一直停不下，也就一直归档不了。记下"待归档"，再结束一次进程树；
      // 进程退出、停止走完（检查点提交）就自动归档。还是不退出的，平台重启时清理残留进程，之后照样归档。
      const cur = setAgent(d, a.id, { archivePending: true });
      d.effect({ type: "process.terminate", payload: { processId: null, ownerKind: "agent", ownerId: a.id, reason: "stop" } });
      userActedOnAgent(d, cur, `你归档了 Agent「${oneLine(a.title, 120)}」：它的停止已经超时，进程还没全部退出；等进程退出、停止走完后自动归档。`);
      d.result = { agentId: a.id, status: cur.status };
      return;
    }
    if (AGENT_HOLDS_SLOT.includes(a.status)) reject("invalid_state", `Agent 处于 ${a.status}，还占着并发名额：请先停止它`);
    // 空闲的（AGENT_RESUMABLE_IDLE）在 setAgent 里当场归档（helpers.ts 的 archiveNow，结束进程、删私有临时目录）。
    let cur = setAgent(d, a.id, { archivePending: true });
    let how = "";
    if (STOP_THEN_ARCHIVE.includes(cur.status)) {
      const dropped = cur.outbox.length;
      // 当场停下的不另投"Agent 已停止"，由下面这条一并告诉 Dot（D-173）；进程还在的照 4.5 停下，停下后归档、仍投"Agent 已停止"。
      cur = stopAgent(d, cur.id, { by: "user", reason: "你归档了它", silent: true });
      const lost = dropped > 0 ? `，有 ${dropped} 条排着的消息没有发出去` : "";
      how = cur.status === "archived" ? `：它原来是 ${a.status}，已当场停下${lost}` : `：它原来是 ${a.status}，正在停下，停下后归档`;
    }
    // 标题是 Dot 起的：折成一行、截断后再放进这条 source=user 的条目（3.5"来源标注"、第 12 节第 32 题）。
    userActedOnAgent(d, cur, `你归档了 Agent「${oneLine(a.title, 120)}」${how}。`);
    d.result = { agentId: a.id, status: cur.status };
  },
};

// ---------- 派活批准只能你在网页上给（m4-spec 3.5，m5-spec 5.6、5.12） ----------


/**
 * 这个 Agent 要批准而还没批过：名下有派活批准请求，而且没有一条是你批准的（返回最近的一条），否则 null。
 * 看的是请求的历史，不是 Agent 上的 spawnApprovalRequestId：停止、归档、重新打开、你拒绝、任务单取消都会把那个字段清掉，
 * "没批过"不能跟着丢。只有你在网页上批准（request.respond 选 approve，只有你能发）才算批过。
 */
export function unapprovedSpawnRequest(d: Draft, agentId: string): Request | null {
  const reqs = d.find("requests", { agentId, kind: "spawn_approval" }, { orderBy: "createdAt" });
  if (reqs.length === 0) return null;
  const approved = reqs.some((r) => r.status === "resolved" && (r.response as { decision?: unknown } | null)?.decision === "approve");
  return approved ? null : reqs.at(-1)!;
}

/**
 * 每条命令的排队判断之前调（decide.ts）：要批准而还没批过的 Agent，要开始干活了（排着队、或者存着消息或答案），
 * 又没有一张在等你的批准卡片时，照原来那张重新建一张，Agent 排队等你批，不启动。不管这条命令是谁发的
 * （外部程序、Dot、你自己在网页上发消息）都一样：停止、归档再重新打开、被你拒绝之后再发消息，都绕不过批准。
 */
export function holdUnapprovedSpawns(d: Draft): void {
  const candidates = [
    ...d.find("agents", { status: "queued" }),
    ...d.find("agents", { status: RESTING_WITH_WORK }).filter((a) => !a.archivePending && (a.outbox.length > 0 || a.pendingAnswerRequestIds.length > 0)),
  ];
  for (const a of candidates) {
    if (a.spawnApprovalRequestId && d.get("requests", a.spawnApprovalRequestId)?.status === "pending") continue;
    // 没有沙箱的服务器上派不了的（m7-spec 8.3，holdNoSandboxSpawns 已经转成 failed）：不再排队要批准
    if (noSandboxLevelProblem(d, a)) continue;
    const last = unapprovedSpawnRequest(d, a.id);
    if (!last) continue;
    const fresh = newRequest(d, {
      kind: "spawn_approval",
      responseCapability: "platform",
      dotId: last.dotId,
      agentId: a.id,
      title: last.title,
      body: last.body,
      options: last.options,
      data: last.data,
    });
    const queued = a.status === "queued";
    setAgent(d, a.id, {
      status: "queued",
      queuedReason: "spawn_approval",
      spawnApprovalRequestId: fresh.id,
      // 从没开始过的：批了以后先发简报
      pendingIntent: !a.briefSent ? "start" : queued ? (a.pendingIntent ?? "send") : "send",
      queuedAt: queued ? (a.queuedAt ?? d.now) : d.now,
      queuedFrom: queued ? a.queuedFrom : a.status,
    });
  }
}
