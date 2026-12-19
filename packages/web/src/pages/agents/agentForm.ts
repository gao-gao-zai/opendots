// SPDX-License-Identifier: GPL-3.0-or-later
// "新建 Agent"表单的数据（m2-spec 6.1）：选项目和工作区，或者新开 worktree；拼 agent.create、workspace.create 的请求体。
// 里程碑 4（m4-spec 11.2）：选外部智能体条目（只列启用、可用的），档位按条目标出不支持的和降档后实际用的，写明约束强度；
// 模型、思考强度换成条目的列表。条目从 GET /system 的 runtimes 读（老的后台没有这一项，只当 Codex）。
// 纯函数，便于测试。
import {
  CODEX_RUNTIME_ID,
  builtinHostTaskProblem,
  LEVELS_STRICT_TO_WIDE,
  downgradeLevel,
  enforcement,
  enforcementText,
  supportedLevels,
} from "@opendots/contracts";
import type { AgentPreset, AgentRuntime, LevelRuntime, MachineView, Project, Workspace } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";

export interface AgentFormState {
  executionKind: "workspace" | "host";
  /**
   * 里程碑 7（m7-spec 11.1、13.2）：电脑任务在哪台机器上跑（机器编号）；空字符串是本机。
   * 工作区任务不用填：在项目所在的机器上（Project.machineId）。
   */
  machineId: string;
  /** 外部智能体条目；空字符串：用设置里的默认条目（不可用时用第一个可用的，见 chosenRuntime）。 */
  runtimeId: string;
  projectId: string;
  /** existing：用已有的 ready 工作区；new：先新开 worktree。 */
  workspaceMode: "existing" | "new";
  workspaceId: string;
  baseRef: string;
  shortName: string;
  title: string;
  brief: string;
  preset: AgentPreset;
  network: boolean;
  /** 空字符串：用条目的默认模型。 */
  model: string;
  reasoningEffort: string;
  /** 改动范围，一行一个路径或 glob；空的表示不声明。 */
  changeScope: string;
  allowSharedWrite: boolean;
}

export const EMPTY_AGENT_FORM: AgentFormState = {
  executionKind: "workspace",
  machineId: "",
  runtimeId: "",
  projectId: "",
  workspaceMode: "existing",
  workspaceId: "",
  baseRef: "",
  shortName: "",
  title: "",
  brief: "",
  preset: "workspace_write",
  network: false,
  model: "",
  reasoningEffort: "",
  changeScope: "",
  allowSharedWrite: false,
};

/** Codex 的推理强度（model_reasoning_effort）。 */
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;

/** 能选的工作区：这个项目的、ready 的；合并用的临时工作区不给 Agent 用。 */
export function selectableWorkspaces(list: readonly Workspace[], projectId: string): Workspace[] {
  return list.filter((w) => w.projectId === projectId && w.status === "ready" && w.kind !== "merge_temp");
}

const orNull = (s: string): string | null => (s.trim() ? s.trim() : null);

/** 一行一个，去掉空行和重复。 */
export function parseLines(s: string): string[] {
  return [...new Set(s.split("\n").map((x) => x.trim()).filter(Boolean))];
}

// ---------- 外部智能体条目（m4-spec 11.2） ----------

/**
 * 能派活的条目：启用的，检测结果不是没装、要登录、出错（还没检测完的 unknown 不挡），和核心的 unusableReason 一样。
 */
export function runtimeUsable(rt: AgentRuntime): boolean {
  return rt.enabled && rt.status.state !== "not_installed" && rt.status.state !== "needs_auth" && rt.status.state !== "error";
}

/** 表单里列出的条目：只列启用、可用的，顺序照 /system 的（内置的在前）。 */
export function usableRuntimes(list: readonly AgentRuntime[] | undefined, kind: AgentFormState["executionKind"] = "workspace"): AgentRuntime[] {
  return (list ?? []).filter((rt) => runtimeUsable(rt) && (kind === "workspace" || hostLevelChoices(rt, false).some((c) => c.actual !== null)));
}

/**
 * Agent 在哪台机器上跑（null 是本机）：电脑任务看表单里选的机器，工作区任务看项目在哪台机器上（m7-spec 11.1、12.3）。
 */
export function formMachineId(f: Pick<AgentFormState, "executionKind" | "machineId" | "projectId">, projects: readonly Pick<Project, "id" | "machineId">[]): string | null {
  if (f.executionKind === "host") return f.machineId || null;
  return projects.find((p) => p.id === f.projectId)?.machineId ?? null;
}

/** 表单里列出的条目（13.2）：能用的里面只要这台机器的（本机的、或者"Codex@gpu1"这类这台服务器的）。 */
export function machineRuntimes(list: readonly AgentRuntime[] | undefined, kind: AgentFormState["executionKind"], machineId: string | null): AgentRuntime[] {
  return usableRuntimes(list, kind).filter((rt) => (rt.machineId ?? null) === machineId);
}

/** 换了电脑任务的机器：条目、模型、档位都重新选（不同机器上的条目、能力不一样）。 */
export function switchHostMachine(f: AgentFormState, machineId: string): AgentFormState {
  if (f.machineId === machineId) return f;
  return { ...f, machineId, runtimeId: "", model: "", reasoningEffort: "", preset: "read_only", network: false };
}

type MachineChoice = Pick<MachineView, "id" | "name" | "enabled" | "link">;

/** 服务器的状态写在名字后面：连着的不写，停用、连不上的写出来（照样能选：你直接建的排队等它连上）。 */
function machineStateNote(m: MachineChoice): string {
  if (!m.enabled) return "（已停用）";
  return m.link.state === "ready" ? "" : m.link.state === "connecting" ? "（连接中）" : "（现在连不上）";
}

/**
 * 电脑任务"在哪台机器上"的下拉（11.1、13.2）：本机加上登记的服务器。你直接建的不受 Dot 的 hostMachineIds 限制
 * （core 的 agent.create，O1），所以列全部；选着的机器删了也留一项，免得下拉框显示错。
 */
export function hostMachineOptions(machines: readonly MachineChoice[], current: string): { value: string; label: string }[] {
  const out = [{ value: "", label: "本机" }, ...machines.map((m) => ({ value: m.id, label: `服务器 ${m.name}${machineStateNote(m)}` }))];
  if (current && !machines.some((m) => m.id === current)) out.push({ value: current, label: `服务器 ${current}（找不到）` });
  return out;
}

// ---------- 没有沙箱的服务器（m7-spec 8.3，D-349；接 N1） ----------

/**
 * 这台服务器上的 Codex 有没有沙箱：
 * - unavailable：探测成用不了。只能选"完全访问"，表单上写明风险（和 core 的 noSandboxRiskText 一字不差）；
 *   你在网页上直接新建、提交表单就是批准，core 记 noSandboxRiskAccepted，不另要卡片。
 * - probing：还没探测完（facts.sandbox 为 null：从没探测过，或者刚连上、重新检测后清空了，N1 复核第 1 条）。
 *   照常能选，但要是后来探测成用不了，开工前还要你批准一张写明风险的卡片（N1 复核第 3 条）。
 * 本机、别的条目（Claude 没有系统沙箱，和本机一样）、沙箱能用的为 null。
 */
export type NoSandbox = { state: "unavailable"; where: string; risk: string } | { state: "probing"; name: string } | null;

export function noSandboxOf(machine: Pick<MachineView, "name" | "facts"> | null, rt: Pick<AgentRuntime, "kind"> | null): NoSandbox {
  if (!machine || !rt || rt.kind !== "codex") return null;
  const sb = machine.facts?.sandbox ?? null;
  if (sb === null) return { state: "probing", name: machine.name };
  if (sb.state !== "unavailable") return null;
  // 照 core 的 codexNoSandboxWhere：原因里的空白压成一个空格，最多 300 个字
  const reason = clipText(sb.reason.replace(/\s+/g, " ").trim(), 300);
  const where = `服务器 ${machine.name} 上 Codex 的沙箱用不了（${reason}）`;
  return { state: "unavailable", where, risk: noSandboxRiskText(where) };
}

/** 批准卡和表单上写的风险（m7-spec 8.3、14.4，core 的 noSandboxRiskText）。 */
export function noSandboxRiskText(where: string): string {
  return `${where}。这个 Agent 会用完全访问在服务器上跑，能读写你账号在服务器上能碰的所有文件，包括 OpenDots 的助手和别的 Agent 的汇报令牌；它也能改到这台服务器上别的工作区。`;
}

/** 没有沙箱时只剩"完全访问"一档（另两档 core 派活时拒绝）：别的档灰掉，写"不支持"。 */
export function onlyFullAccess(levels: readonly LevelChoice[]): LevelChoice[] {
  return levels.map((c) => (c.level === "full_access" ? c : { ...c, supported: false, actual: null, enforcement: null }));
}

/** 截到 max 个字（照 core 的 clip，按 UTF-16 长度算，写法一样）。 */
function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字）`;
}

/** 项目下拉的一项：服务器上的写"在 gpu1 上"。 */
export function projectOptionLabel(p: Pick<Project, "name" | "machineId">, machines: readonly Pick<MachineView, "id" | "name">[]): string {
  if (!p.machineId) return p.name;
  const name = machines.find((m) => m.id === p.machineId)?.name ?? p.machineId;
  return `${p.name}（在 ${name} 上）`;
}

/** 切换目标不继承更宽的权限；电脑任务由平台分配目录，不沿用项目写入选项。 */
export function switchExecutionKind(f: AgentFormState, executionKind: AgentFormState["executionKind"]): AgentFormState {
  if (f.executionKind === executionKind) return f;
  return { ...f, executionKind, preset: executionKind === "host" ? "read_only" : EMPTY_AGENT_FORM.preset, network: false, changeScope: "", allowSharedWrite: false, machineId: "" };
}

export const hostPresetLabel: Record<AgentPreset, string> = {
  read_only: "只读", ask: "每步审批（实际只读）", workspace_write: "仅工作目录可写", full_access: "完全访问",
};
export const hostPresetMeaning: Record<AgentPreset, string> = {
  read_only: "查询系统信息、读取允许读取的文件；默认关闭外部联网。",
  ask: "当前支持电脑任务的 Codex 不提供每步审批，实际使用只读权限。",
  workspace_write: "只在平台分配的工作目录、结果目录和本任务临时目录写入；修改外部文件需另建完全访问任务。",
  full_access: "可以修改用户文件；以 OpenDots 当前用户身份运行，不等于管理员。不能保证关闭联网或保护拒绝读取清单中的文件。",
};

/** 只信检测快照中已验证的电脑任务档位；旧能力快照默认不开放。 */
export function hostLevelChoices(rt: AgentRuntime | null, network: boolean): LevelChoice[] {
  if (rt?.kind === "builtin") return LEVELS_STRICT_TO_WIDE.map((level) => {
    const allowed = builtinHostTaskProblem(rt, level, network) === null;
    return { level, supported: allowed, actual: allowed ? level : null, enforcement: allowed ? enforcementText(rt, enforcement(rt, level, network)) : null };
  });
  const caps = rt?.status.capabilities?.execution;
  const supported = rt ? supportedLevels(rt) : [];
  return LEVELS_STRICT_TO_WIDE.map((level) => {
    const actual = downgradeLevel(supported, level);
    const allowed = actual === "read_only" ? caps?.hostReadOnly : actual === "workspace_write" ? caps?.hostWorkspaceWrite : actual === "full_access" ? caps?.hostFullAccess : false;
    return { level, supported: supported.includes(level) && !!allowed, actual: allowed ? actual : null, enforcement: allowed && rt && actual ? enforcementText(rt, enforcement(rt, actual, network)) : null };
  });
}

/**
 * 表单实际用的条目：选了的；没选（或者选的不在可用列表里了）用设置里的默认条目；默认的不可用时用第一个可用的。
 * 一个可用的都没有返回 null。
 */
export function chosenRuntime(usable: readonly AgentRuntime[], picked: string, defaultId: string | null | undefined): AgentRuntime | null {
  return usable.find((r) => r.id === picked) ?? usable.find((r) => r.id === defaultId) ?? usable[0] ?? null;
}

/** 老的后台（/system 没有 runtimes）只有 Codex：档位照 Codex 算。 */
export const LEGACY_CODEX: LevelRuntime = { id: CODEX_RUNTIME_ID, kind: "codex", launch: null };

/** 档位一列里的一行：这一档、条目支不支持、实际用哪一档（不支持又没有更严的可降时为 null）、实际的约束强度。 */
export interface LevelChoice {
  level: AgentPreset;
  supported: boolean;
  actual: AgentPreset | null;
  /** 实际用的那一档在这个条目、这个联网开关下的约束强度（m4-spec 3.2 的第二张表），一句话。 */
  enforcement: string | null;
}

/** 四档按从严到宽，每档标出支不支持、降成哪一档、约束强度（m4-spec 3.2、3.4）。 */
export function levelChoices(rt: LevelRuntime, network: boolean): LevelChoice[] {
  const supported = supportedLevels(rt);
  return LEVELS_STRICT_TO_WIDE.map((level) => {
    const actual = downgradeLevel(supported, level);
    return {
      level,
      supported: supported.includes(level),
      actual,
      enforcement: actual ? enforcementText(rt, enforcement(rt, actual, network)) : null,
    };
  });
}

/**
 * 整列下面的一行约束强度（m4-spec 3.2）：选中的那一档（降过档的是降到的那一档）在这个智能体上实际挡得住什么。
 * 没选的时候，各档一样的照样写这一句（只写一次）；不一样的等你选了再写。
 */
export function levelNote(levels: readonly Pick<LevelChoice, "level" | "enforcement">[], picked: AgentPreset | null): string | null {
  if (picked) return levels.find((c) => c.level === picked)?.enforcement ?? null;
  const texts = new Set(levels.filter((c) => c.level !== "full_access" && c.enforcement).map((c) => c.enforcement));
  return texts.size === 1 ? [...texts][0]! : null;
}

/** 条目的模型列表；Codex 的检测结果里没有时用 /system 的 codex.models（老的后台）。 */
export function runtimeModels(rt: Pick<AgentRuntime, "kind" | "status"> | null, codexModels: readonly string[]): string[] {
  if (!rt) return [...codexModels];
  if (rt.status.models.length) return [...rt.status.models];
  return rt.kind === "codex" ? [...codexModels] : [];
}

/** 条目可选的思考强度；Codex 的检测结果里没有时用固定的一列。别家没有就不给选。 */
export function runtimeEfforts(rt: Pick<AgentRuntime, "kind" | "status"> | null): readonly string[] {
  if (rt && rt.status.efforts.length) return rt.status.efforts;
  return !rt || rt.kind === "codex" ? REASONING_EFFORTS : [];
}

/** 表单里没填好的一处：field 是哪个字段（表单把说明标在它下面）。 */
export interface AgentFormIssue {
  field: "runtimeId" | "projectId" | "workspaceId" | "title" | "brief" | "preset";
  text: string;
}

/** 条目这一块的情况（agentFormIssues 用）：runtimes 为 undefined 是老的后台，不查。 */
export interface RuntimeContext {
  runtimes: readonly AgentRuntime[] | undefined;
  runtime: AgentRuntime | null;
  /** 里程碑 7（m7-spec 8.3）：这台服务器上的 Codex 没有沙箱（noSandboxOf 的 where），只能选"完全访问"。不给不查。 */
  noSandboxWhere?: string | null;
}

/**
 * 表单里还缺什么，按字段；空数组表示可以提交。workspaces 是当前的工作区列表（判断选中的还能不能用）。
 * 新开 worktree 的，先提交 workspace.create，等它变成 ready 再提交 agent.create（m2-spec 6.1 要 ready 的工作区）。
 * rc：条目的情况（不给不查）。没有可用的条目、这一档不支持又没有更严的可降的，提交了服务端也会拒绝。
 */
export function agentFormIssues(f: AgentFormState, workspaces: readonly Workspace[], rc?: RuntimeContext): AgentFormIssue[] {
  const out: AgentFormIssue[] = [];
  const host = f.executionKind === "host";
  if ((host || (rc && rc.runtimes !== undefined)) && !rc?.runtime) {
    out.push({ field: "runtimeId", text: host ? "没有支持电脑任务的外部智能体：请先在设置里检测支持的条目" : "没有可用的外部智能体：先在设置的外部智能体里启用一个" });
  }
  if (rc?.runtime && rc.noSandboxWhere && f.preset !== "full_access") {
    // 和 core 的 noSandboxLevelText 一样的说法：另两档派活时会被拒绝
    out.push({ field: "preset", text: `${rc.noSandboxWhere}，这台机器上的 Codex 只能用"完全访问"派活` });
  } else if (host && rc?.runtime && !hostLevelChoices(rc.runtime, f.network).find((c) => c.level === f.preset)?.actual) {
    out.push({ field: "preset", text: `「${rc.runtime.name}」尚未验证支持这一档电脑任务，请换用受支持的档位` });
  } else if (!host && rc?.runtime && !downgradeLevel(supportedLevels(rc.runtime), f.preset)) {
    out.push({ field: "preset", text: `「${rc.runtime.name}」不支持这一档，也没有更严的可用，请换一档` });
  }
  if (!host && !f.projectId) out.push({ field: "projectId", text: "请选一个项目" });
  if (!host && f.workspaceMode === "existing") {
    if (!f.workspaceId) out.push({ field: "workspaceId", text: "请选一个工作区，或者新开 worktree" });
    else if (f.projectId && !selectableWorkspaces(workspaces, f.projectId).some((w) => w.id === f.workspaceId)) {
      out.push({ field: "workspaceId", text: "选中的工作区现在不能用（还没 ready）" });
    }
  } else if (!host && f.projectId) {
    // 还没点“新开 worktree”：没有工作区可用，提交了服务端也会拒绝
    out.push({ field: "workspaceId", text: "先新开 worktree，建好之后再提交" });
  }
  if (!f.title.trim()) out.push({ field: "title", text: "请填写标题" });
  if (!f.brief.trim()) out.push({ field: "brief", text: "请写任务简报" });
  return out;
}

/** 表单里还缺什么（agentFormIssues 的说明）；空数组表示可以提交。 */
export function agentFormProblems(f: AgentFormState, workspaces: readonly Workspace[]): string[] {
  return agentFormIssues(f, workspaces).map((x) => x.text);
}

export function workspaceCreateBody(f: Pick<AgentFormState, "projectId" | "baseRef" | "shortName">): InputOf<"workspace.create"> {
  return { projectId: f.projectId, baseRef: orNull(f.baseRef), shortName: orNull(f.shortName) };
}

/** runtimeId：实际用的条目（chosenRuntime）；不给（老的后台）就不带，用设置里的默认条目。 */
export function agentCreateBody(f: AgentFormState, workspaceId: string, runtimeId?: string | null): InputOf<"agent.create"> {
  const scope = parseLines(f.changeScope);
  return {
    ...(runtimeId ? { runtimeId } : {}),
    target: f.executionKind === "host" ? (f.machineId ? { kind: "host", machineId: f.machineId } : { kind: "host" }) : { kind: "workspace", workspaceId },
    title: f.title.trim(),
    brief: f.brief,
    preset: f.preset,
    network: f.network,
    model: orNull(f.model),
    reasoningEffort: orNull(f.reasoningEffort),
    changeScope: f.executionKind === "host" ? null : scope.length ? scope : null,
    allowSharedWrite: f.executionKind === "host" ? false : f.allowSharedWrite,
  };
}

/** 命令结果里的编号（{ workspaceId } / { agentId }，旧写法 { id }）。 */
export function resultId(result: unknown, key: string): string | null {
  const r = result as Record<string, unknown> | null | undefined;
  if (r && typeof r[key] === "string") return r[key] as string;
  if (r && typeof r.id === "string") return r.id;
  return null;
}
