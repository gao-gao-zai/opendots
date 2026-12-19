// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 表单的数据：新建时拼 dot.create 的请求体，修改时只带改过的字段（dot.update）。纯函数，便于测试。
// 里程碑 2：身份（总 Dot / 专业 Dot，建好后不能改）、巡检间隔、照总 Dot 的建议创建（proposalRequestId，m2-spec 3.2）。
// 里程碑 5（m5-spec 2.1、11.2）：大脑三选一（直接调模型 API、Codex、Claude）。外部大脑时 model 为 null，
// 模型、强度、上下文窗口覆盖都在 brain 里；改了大脑（包括只改外部大脑的模型、强度）服务端在下一次空闲时新开会话接替。
// 花费上限（m5-spec 6.4）：每天、每月各一项，跟设置 / 不设 / 自己定（dotBudget.ts），只带改过的那一项。
import { blankProfile, profileFor } from "./responsibilityForm.ts";
import type { Responsibility, AgentPreset, AgentRuntime, Dot, DotBrain, DotRole, WorkflowPolicy } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";
import type { DotProposal } from "../../lib/requests.ts";
import { INHERIT_CAP, capFormOf, capIssue, capOf, dotBudgetOf, sameCap } from "./dotBudget.ts";
import type { CapForm } from "./dotBudget.ts";
import { dotNameProblem } from "../../lib/dotName.ts";
import { PATROL_MIN_INTERVAL_MIN, patrolIntervalCheck } from "../../lib/patrol.ts";
import type { PatrolCheck } from "../../lib/patrol.ts";
import { brainRuntimeReason } from "./brainForm.ts";

export interface DotFormState {
  name: string;
  charter: string;
  responsibility: Responsibility;
  provider: string;
  modelId: string;
  reasoning: string;
  baseUrl: string;
  apiKeySecret: string;
  contextWindow: number | null;
  projectIds: string[];
  allowHostAgents: boolean;
  /**
   * 里程碑 7（m7-spec 11.1、13.2）：这个 Dot 能在哪几台服务器上派电脑任务（机器编号）。只有你在网页上改（dot.update），
   * 新建时没有（core 建成空的），建好后在设置里选。
   */
  hostMachineIds: string[];
  skillIds: string[];
  workflowPolicy: WorkflowPolicy;
  permissionCeiling: AgentPreset;
  orchestrationGuide: string;
  /** 总 Dot 只能有一个，不绑项目、不派 Agent（m2-spec 2.4）。 */
  role: DotRole;
  /** 巡检间隔（分钟），null 用设置里的默认值；只有专业 Dot 巡检（5.2）。 */
  patrolIntervalMin: number | null;
  /** 照这条 dot_proposal 请求建的。 */
  proposalRequestId: string | null;
  /** 大脑（m5-spec 2.1）：api 用上面的模型几项；codex、claude 用下面几项。 */
  brainKind: DotBrain["kind"];
  /** 外部智能体条目（种类和 brainKind 一致、已启用）。 */
  runtimeId: string;
  /** 空字符串用条目的默认模型。 */
  brainModel: string;
  /** 空字符串用对方的默认强度。 */
  brainEffort: string;
  /** 手动覆盖的上下文窗口；null 用对方上报的。 */
  brainContextWindow: number | null;
  /** D-308 的退路（第 16 节第 23 题）：没用退路时一直是 false，原样保留。 */
  readOnlyCommandsAck: boolean;
  /** 花费上限（m5-spec 6.4），默认跟设置。 */
  dailyCap: CapForm;
  monthlyCap: CapForm;
}

export const EMPTY_DOT_FORM: DotFormState = {
  name: "",
  charter: "",
  responsibility: blankProfile,
  provider: "anthropic",
  modelId: "",
  reasoning: "",
  baseUrl: "",
  apiKeySecret: "",
  contextWindow: null,
  projectIds: [],
  allowHostAgents: false,
  hostMachineIds: [],
  skillIds: ["model-routing", "claude-design-codex-build"],
  workflowPolicy: "ask_before_design_build",
  permissionCeiling: "workspace_write",
  orchestrationGuide: "",
  role: "specialist",
  patrolIntervalMin: null,
  proposalRequestId: null,
  brainKind: "api",
  runtimeId: "",
  brainModel: "",
  brainEffort: "",
  brainContextWindow: null,
  readOnlyCommandsAck: false,
  dailyCap: INHERIT_CAP,
  monthlyCap: INHERIT_CAP,
};

/** 新建总 Dot 的空表单。总 Dot 的权限上限恒为 read_only（m2-spec 2.2）。 */
export const EMPTY_CHIEF_FORM: DotFormState = { ...EMPTY_DOT_FORM, name: "总 Dot", role: "chief", permissionCeiling: "read_only", skillIds: ["model-routing"], workflowPolicy: "off" };

/** 由用户主动选择的模板，可调整大脑并提交创建。 */
export const COMPUTER_ASSISTANT_FORM: DotFormState = {
  ...EMPTY_DOT_FORM,
  name: "电脑助手",
  charter: "负责电脑信息查询和日常文件任务。使用电脑任务 Agent 执行；默认只读、不联网。需要修改工作目录外的文件时先说明范围，再按权限上限和平台审批规则派发。汇报实际结果、文件位置和未确认的操作。",
  projectIds: [],
  allowHostAgents: false,
  responsibility: { ...blankProfile, template: "computer", examples: "查询磁盘占用，核对系统版本", exclusions: "不删除文件，不修改系统配置，不联网" },
  permissionCeiling: "read_only",
};

/** 模板优先用当前已就绪、工具核对通过的 Codex；模型留空沿用现有 Codex 设置。 */
export function computerAssistantForm(runtimes: readonly AgentRuntime[] | undefined, defaultRuntime?: string | null): DotFormState {
  const ready = (runtimes ?? []).filter((rt) => rt.kind === "codex" && rt.status.state === "ready" && brainRuntimeReason(rt) === null);
  const chosen = ready.find((rt) => rt.id === defaultRuntime) ?? ready[0];
  return chosen ? { ...COMPUTER_ASSISTANT_FORM, brainKind: "codex", runtimeId: chosen.id } : { ...COMPUTER_ASSISTANT_FORM };
}

/** 照总 Dot 的建议预填：名字、职责、项目来自建议，模型和密钥由你选。 */
export function formFromProposal(p: DotProposal, requestId: string, base: DotFormState = EMPTY_DOT_FORM): DotFormState {
  return { ...base, name: p.name, charter: p.charter, projectIds: [...p.projectIds], role: "specialist", proposalRequestId: requestId };
}

export function formFromDot(dot: Dot): DotFormState {
  // 外部大脑的 Dot 没有 API 模型（m5-spec 2.1）：模型几项留空，切回 API 大脑时再填。
  const model = dot.model;
  const brain = brainOfDot(dot);
  const ext = brain.kind === "api" ? null : brain;
  const budget = dotBudgetOf(dot);
  return {
    name: dot.name,
    charter: dot.charter,
    responsibility: dot.responsibility ?? blankProfile,
    provider: model?.provider ?? EMPTY_DOT_FORM.provider,
    modelId: model?.modelId ?? "",
    reasoning: model?.reasoning ?? "",
    baseUrl: model?.baseUrl ?? "",
    apiKeySecret: model?.apiKeySecret ?? "",
    contextWindow: model?.contextWindow ?? null,
    projectIds: [...dot.projectIds],
    allowHostAgents: dot.allowHostAgents ?? false,
    hostMachineIds: [...(dot.hostMachineIds ?? [])],
    skillIds: [...(dot.skillIds ?? ["model-routing", "claude-design-codex-build"])],
    workflowPolicy: dot.workflowPolicy ?? "off",
    permissionCeiling: dot.permissionCeiling,
    orchestrationGuide: dot.orchestrationGuide ?? "",
    role: dot.role ?? "specialist",
    patrolIntervalMin: dot.patrolIntervalMin ?? null,
    proposalRequestId: null,
    brainKind: brain.kind,
    runtimeId: ext?.runtimeId ?? "",
    brainModel: ext?.model ?? "",
    brainEffort: ext?.effort ?? "",
    brainContextWindow: ext?.contextWindow ?? null,
    readOnlyCommandsAck: ext?.readOnlyCommandsAck ?? false,
    dailyCap: capFormOf(budget.daily),
    monthlyCap: capFormOf(budget.monthly),
  };
}

/** Dot 的大脑；老数据（M5 之前的快照）没有 brain，算 API 大脑。 */
export function brainOfDot(dot: Pick<Dot, "brain">): DotBrain {
  return (dot.brain as DotBrain | undefined) ?? { kind: "api" };
}

/** 表单里的大脑（外部大脑的空项写成 null）。 */
export function brainOf(f: DotFormState): DotBrain {
  if (f.brainKind === "api") return { kind: "api" };
  return {
    kind: f.brainKind,
    runtimeId: f.runtimeId,
    model: orNull(f.brainModel),
    effort: orNull(f.brainEffort),
    contextWindow: f.brainContextWindow && f.brainContextWindow > 0 ? Math.round(f.brainContextWindow) : null,
    readOnlyCommandsAck: f.readOnlyCommandsAck,
  };
}

export function sameBrain(a: DotBrain, b: DotBrain): boolean {
  if (a.kind === "api" || b.kind === "api") return a.kind === b.kind;
  return (
    a.kind === b.kind &&
    a.runtimeId === b.runtimeId &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.contextWindow === b.contextWindow &&
    a.readOnlyCommandsAck === b.readOnlyCommandsAck
  );
}

/**
 * 修改时这次改了大脑（换种类、换条目，或者只改外部大脑的模型、强度、窗口）：服务端在下一次空闲时新开会话、
 * 用 OpenDots 记下的对话生成摘要接上（m5-spec 2.1），网页先弹确认框。API 大脑只改模型照旧，不弹。
 */
export function brainChanged(dot: Dot, f: DotFormState): boolean {
  return !sameBrain(brainOfDot(dot), brainOf(f));
}

/**
 * 这次改动要不要接替（新开会话、生成摘要接上，m5-spec 2.1；和 core 的 brainNeedsHandover 一致）：种类、条目、外部大脑的模型或强度变了要；
 * 只改上下文窗口覆盖、退路的勾选不要。网页只在要接替时弹确认框。
 */
export function brainNeedsHandover(dot: Dot, f: DotFormState): boolean {
  const a = brainOfDot(dot);
  const b = brainOf(f);
  if (a.kind !== b.kind) return true;
  if (a.kind === "api" || b.kind === "api") return false;
  return a.runtimeId !== b.runtimeId || a.model !== b.model || a.effort !== b.effort;
}

/** 这个 Dot 勾着 D-308 的退路（"我知道它可能执行只读命令"）。 */
export function dotReadOnlyAck(dot: Pick<Dot, "brain"> | null | undefined): boolean {
  const b = dot ? brainOfDot(dot) : null;
  return !!b && b.kind === "codex" && b.readOnlyCommandsAck;
}

const orNull = (s: string): string | null => (s.trim() ? s.trim() : null);

function modelOf(f: DotFormState) {
  return {
    provider: f.provider.trim(),
    modelId: f.modelId.trim(),
    reasoning: orNull(f.reasoning),
    baseUrl: orNull(f.baseUrl),
    apiKeySecret: orNull(f.apiKeySecret),
    contextWindow: f.contextWindow && f.contextWindow > 0 ? Math.round(f.contextWindow) : null,
  };
}

/** 表单里没填好的一处：field 是哪个字段（新建页把说明标在它下面），null 表示不归哪个字段。 */
export interface DotFormIssue {
  field: "name" | "provider" | "modelId" | "contextWindow" | "patrolIntervalMin" | "runtimeId" | "brainContextWindow" | "dailyCap" | "monthlyCap" | null;
  text: string;
}

/**
 * 表单里还缺什么，按字段；空数组表示可以提交。defaultPatrolMin 是设置里的默认巡检间隔。核对的范围和服务端一样（core 的 dot.create、dot.update）：
 * - 名字照 checkDotName 核对（lib/dotName.ts）；修改时名字没改（original 的名字原样写回）不核对，
 *   里程碑 1 留下的名字可能不合现在的规则，不能因此改不了别的设置；
 * - 上下文窗口要是正数（数字框原来是 type=number、min=1，由浏览器挡；现在由这里挡）；
 * - 只有专业 Dot 巡检（m2-spec 5.2）：间隔（自己的，或者默认的）和模型的缓存有效期不合时服务端会拒绝。
 *   新建时都核对；修改时只在这次改了模型或巡检间隔时核对（服务端也只在这两项出现在请求里时核对）。
 */
export function dotFormIssues(f: DotFormState, defaultPatrolMin = 15, original?: Dot): DotFormIssue[] {
  const out: DotFormIssue[] = [];
  if (f.responsibility.examples.length > 2000 || f.responsibility.exclusions.length > 2000) out.push({ field: null, text: "常见任务和不接事项每项最多 2000 字" });
  if (!original || f.name.trim() !== original.name) {
    const nameProblem = dotNameProblem(f.name);
    if (nameProblem) out.push({ field: "name", text: nameProblem });
  }
  const api = f.brainKind === "api";
  if (api) {
    if (!f.provider.trim()) out.push({ field: "provider", text: "请填写模型供应商" });
    if (!f.modelId.trim()) out.push({ field: "modelId", text: "请填写模型编号" });
    if (f.contextWindow !== null && !(f.contextWindow >= 1)) out.push({ field: "contextWindow", text: "上下文窗口要是正数，为空用模型目录里的值" });
  } else {
    if (!f.runtimeId) out.push({ field: "runtimeId", text: f.brainKind === "codex" ? "请选一个 Codex 条目" : "请选一个 Claude 条目" });
    if (f.brainContextWindow !== null && !(f.brainContextWindow >= 1)) out.push({ field: "brainContextWindow", text: "上下文窗口要是正数，为空用对方上报的" });
  }
  const daily = capIssue(f.dailyCap, "daily");
  if (daily) out.push({ field: "dailyCap", text: daily });
  const monthly = capIssue(f.monthlyCap, "monthly");
  if (monthly) out.push({ field: "monthlyCap", text: monthly });
  const body = original ? dotUpdateBody(original, f) : null;
  const patrolTouched = !original || (body !== null && (body.model !== undefined || body.patrolIntervalMin !== undefined || body.brain !== undefined));
  if (f.role === "specialist" && (!api || f.provider.trim()) && patrolTouched) {
    const c = dotPatrolCheck(f, defaultPatrolMin);
    if (c?.level === "error") out.push({ field: "patrolIntervalMin", text: c.text });
  }
  return out;
}

/**
 * 巡检间隔当场核对（和 core 的 checkPatrolForBrain 一样，审查 FORM-2）：API 大脑照模型的缓存有效期；Claude 按 1 小时缓存算
 * （m5-spec 4.7）；Codex 的缓存时长不知道，只核对下限，再提醒一句。
 */
export function dotPatrolCheck(f: Pick<DotFormState, "brainKind" | "patrolIntervalMin" | "provider">, defaultPatrolMin: number): PatrolCheck | null {
  if (f.brainKind === "api") return patrolIntervalCheck(f.patrolIntervalMin, defaultPatrolMin, { provider: f.provider.trim() || "?" });
  if (f.brainKind === "claude") return patrolIntervalCheck(f.patrolIntervalMin, defaultPatrolMin, { provider: "anthropic" });
  const v = f.patrolIntervalMin ?? defaultPatrolMin;
  if (!Number.isFinite(v)) return { level: "error", text: "巡检间隔请填一个数" };
  if (f.patrolIntervalMin !== null && v < PATROL_MIN_INTERVAL_MIN) return { level: "error", text: `巡检间隔不能小于 ${PATROL_MIN_INTERVAL_MIN} 分钟` };
  return { level: "warn", text: "不知道 Codex 的缓存多久，间隔太长时每次巡检都要重写缓存" };
}

/** 表单里还缺什么（dotFormIssues 的说明）；空数组表示可以提交。 */
export function dotFormProblems(f: DotFormState, defaultPatrolMin = 15, original?: Dot): string[] {
  return dotFormIssues(f, defaultPatrolMin, original).map((x) => x.text);
}

/**
 * 带默认值的新字段只在和默认值不同时才带上（M1 的请求体不变）。
 * 总 Dot 不绑项目、不设巡检间隔，权限上限恒为 read_only（m2-spec 2.2、2.4：带别的值服务端会拒绝）。
 */
export function dotCreateBody(f: DotFormState): InputOf<"dot.create"> {
  const chief = f.role === "chief";
  const api = f.brainKind === "api";
  const body: InputOf<"dot.create"> = {
    name: f.name.trim(),
    charter: f.charter,
    // 外部大脑时 model 必须为 null（m5-spec 2.1）
    model: api ? modelOf(f) : null,
    projectIds: chief ? [] : f.projectIds,
    permissionCeiling: chief ? "read_only" : f.permissionCeiling,
    orchestrationGuide: orNull(f.orchestrationGuide),
  };
  if (chief) body.role = "chief";
  else if (JSON.stringify(profileFor(f)) !== JSON.stringify(blankProfile)) body.responsibility = profileFor(f);
  if (!chief && f.allowHostAgents) body.allowHostAgents = true;
  body.skillIds = f.skillIds;
  body.workflowPolicy = chief ? "off" : f.workflowPolicy;
  if (!chief && f.patrolIntervalMin !== null) body.patrolIntervalMin = f.patrolIntervalMin;
  if (f.proposalRequestId) body.proposalRequestId = f.proposalRequestId;
  if (!api) body.brain = brainOf(f);
  const budget = budgetPatch({ daily: { kind: "inherit" }, monthly: { kind: "inherit" } }, f);
  if (budget) body.budget = budget;
  return body;
}

/** 花费上限里改过的项（和 current 比；自己定却没填好的不带，dotFormIssues 会挡）。都没改时为 null。 */
export function budgetPatch(current: ReturnType<typeof dotBudgetOf>, f: Pick<DotFormState, "dailyCap" | "monthlyCap">): NonNullable<InputOf<"dot.update">["budget"]> | null {
  const out: NonNullable<InputOf<"dot.update">["budget"]> = {};
  const daily = capOf(f.dailyCap);
  if (daily && !sameCap(daily, current.daily)) out.daily = daily;
  const monthly = capOf(f.monthlyCap);
  if (monthly && !sameCap(monthly, current.monthly)) out.monthly = monthly;
  return Object.keys(out).length ? out : null;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/** 只带改过的字段；模型配置改了任何一项就整个带上。没有改动时返回 null。 */
export function dotUpdateBody(dot: Dot, f: DotFormState): Omit<InputOf<"dot.update">, "dotId"> | null {
  const body: Omit<InputOf<"dot.update">, "dotId"> = {};
  if (f.name.trim() !== dot.name) body.name = f.name.trim();
  if (f.charter !== dot.charter) body.charter = f.charter;
  const m = modelOf(f);
  const old = dot.model;
  if (f.brainKind !== "api") {
    // 外部大脑：model 改成 null（原来就是 null 的不带）
    if (old !== null) body.model = null;
  } else if (
    old === null ||
    m.provider !== old.provider ||
    m.modelId !== old.modelId ||
    m.reasoning !== old.reasoning ||
    m.baseUrl !== old.baseUrl ||
    m.apiKeySecret !== old.apiKeySecret ||
    m.contextWindow !== old.contextWindow
  ) {
    body.model = m;
  }
  if (brainChanged(dot, f)) body.brain = brainOf(f);
  // 总 Dot 改不了身份、项目和权限上限（m2-spec 3.2），这几项不带。
  const chief = dot.role === "chief";
  if (!chief && !sameList(f.projectIds, dot.projectIds)) body.projectIds = f.projectIds;
  if (!chief && f.allowHostAgents !== (dot.allowHostAgents ?? false)) body.allowHostAgents = f.allowHostAgents;
  if (!chief && !sameList(f.hostMachineIds, dot.hostMachineIds ?? [])) body.hostMachineIds = f.hostMachineIds;
  if (!sameList(f.skillIds, dot.skillIds ?? ["model-routing", "claude-design-codex-build"])) body.skillIds = f.skillIds;
  if (!chief && f.workflowPolicy !== (dot.workflowPolicy ?? "off")) body.workflowPolicy = f.workflowPolicy;
  if (!chief && f.permissionCeiling !== dot.permissionCeiling) body.permissionCeiling = f.permissionCeiling;
  const guide = orNull(f.orchestrationGuide);
  if (guide !== dot.orchestrationGuide) body.orchestrationGuide = guide;
  if (!chief && f.patrolIntervalMin !== (dot.patrolIntervalMin ?? null)) body.patrolIntervalMin = f.patrolIntervalMin;
  if (!chief && (JSON.stringify(profileFor(f)) !== JSON.stringify(dot.responsibility ?? blankProfile) ||
    (dot.responsibility && (body.projectIds || body.hostMachineIds || body.charter !== undefined || body.allowHostAgents !== undefined)))) body.responsibility = profileFor(f);
  const budget = budgetPatch(dotBudgetOf(dot), f);
  if (budget) body.budget = budget;
  return Object.keys(body).length ? body : null;
}

/** "能在哪些服务器上派电脑任务"的一行（m7-spec 11.1、13.2）。stale：选着、机器却删了的（取消勾选后才能保存）。 */
export interface HostMachineChoice {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  stale: boolean;
}

/** 登记的机器按机器页的顺序列；选着、机器已经删了的排在后面，标出来让你取消（core 不收不存在的机器）。 */
export function hostMachineChoices(
  machines: readonly { id: string; name: string; sshAlias: string; enabled: boolean }[],
  selected: readonly string[],
): HostMachineChoice[] {
  const picked = new Set(selected);
  const out: HostMachineChoice[] = machines.map((m) => ({
    id: m.id,
    label: `服务器 ${m.name}`,
    hint: `ssh ${m.sshAlias}${m.enabled ? "" : "（已停用）"}`,
    checked: picked.has(m.id),
    stale: false,
  }));
  const known = new Set(machines.map((m) => m.id));
  for (const id of selected) if (!known.has(id)) out.push({ id, label: id, hint: "这台服务器已经删了：取消勾选后才能保存", checked: true, stale: true });
  return out;
}

/** 勾上、取消一台：保持原来的顺序，不重复。 */
export function toggleHostMachine(selected: readonly string[], id: string, on: boolean): string[] {
  if (on) return selected.includes(id) ? [...selected] : [...selected, id];
  return selected.filter((x) => x !== id);
}
