// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 项目的新建表单（m7-spec 2.4、第 10 节、13.2）：三种来源（本机、服务器上已有的目录、在服务器上 clone），
// 选哪台机器、地址和目录的核对（和 contracts、core 的规则一样算）、clone 的请求体和进度的说法。纯函数，便于测试。
import { cloneBranchProblem, cloneDefaultName, cloneUrlProblem, posixAbsPathProblem } from "@opendots/contracts";
import type { MachineView, Project } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";
import type { CloneStatusView } from "../../api/machines.ts";

export type ProjectSource = "local" | "remote_dir" | "clone";

export const PROJECT_SOURCES: { value: ProjectSource; label: string }[] = [
  { value: "local", label: "本机" },
  { value: "remote_dir", label: "服务器上已有的目录" },
  { value: "clone", label: "在服务器上 clone" },
];

export const projectFormText = {
  source: "在哪台机器上",
  sourceHint: "本机、SSH 服务器上已有的 git 仓库，或者让服务器自己 clone 一个",
  machine: "服务器",
  machineHint: "要连着才能登记、clone（助手在服务器上 realpath、确认是 git 仓库、读默认分支）",
  noMachines: "还没有登记服务器：先到 设置 → 机器 添加。",
  remoteRoot: "服务器上的目录",
  remoteRootHint: "服务器上的绝对路径，要是一个 git 仓库。登记的是 realpath 以后的路径",
  url: "仓库地址",
  urlHint: "https://…、ssh://… 或 user@host:path。用服务器自己的 git 凭据（credential helper、ssh 密钥），本机的凭据不带过去",
  target: "clone 到",
  targetHint: "服务器上的绝对路径：父目录要存在，目标本身不能存在（或者是空目录）",
  branch: "分支",
  branchHint: "可选，不填用仓库的默认分支。不带子模块，要的话在初始化命令里配",
  nameHint: (fallback: string) => `可选，不填用目录名“${fallback}”`,
  cloneSubmit: "开始 clone",
  sshFirst: "ssh 地址第一次连 git 主机要确认指纹，会失败：先在服务器上手动连一次（OpenDots 不替你接受指纹）。",
  running: "正在 clone…",
  queued: "已经发出，等服务器开始 clone…",
  succeeded: "clone 好了，已登记成项目",
  registering: "clone 好了，正在登记成项目…",
  existing: "clone 好了；这个目录早就是一个项目，没有重复登记",
  notRegistered: (rootPath: string | null) =>
    `clone 好了，但没有登记成项目（原因见通知）。仓库在服务器上的 ${rootPath ?? "目标目录"}，要的话选“服务器上已有的目录”手动登记。`,
  failed: "clone 没成，目标目录没动",
  noRetry: "不会自动重试：改好后再点一次。",
  lost: "没拿到这次 clone 的进度（进度只在 OpenDots 的内存里，重启后就没了；没开始就失败的会另发一条通知）：到项目列表和通知里看有没有登记上。",
} as const;

type MachineChoice = Pick<MachineView, "id" | "name" | "enabled" | "link">;

/** 服务器能不能用来登记、clone：要启用、连着（core 的 project.clone、server 的 ws.probeProject）。能用返回 null。 */
export function machineBlocker(m: MachineChoice | null | undefined): string | null {
  if (!m) return "先选一台服务器";
  if (!m.enabled) return `服务器 ${m.name} 已停用，先在机器页启用`;
  if (m.link.state !== "ready") return `服务器 ${m.name} 没连上，连上后才能登记、clone`;
  return null;
}

/** 服务器下拉：连不上的照样列出来，标上状态。 */
export function machineOptions(machines: readonly MachineChoice[]): { value: string; label: string }[] {
  return [
    { value: "", label: machines.length ? "选一台服务器" : "还没有登记服务器" },
    ...machines.map((m) => ({ value: m.id, label: `${m.name}${machineBlocker(m) === null ? "" : !m.enabled ? "（已停用）" : "（没连上）"}` })),
  ];
}

export interface ProjectCreateForm {
  source: ProjectSource;
  machineId: string;
  name: string;
  /** 本机、服务器上已有的目录用。 */
  rootPath: string;
  description: string;
  /** clone 用。 */
  url: string;
  targetPath: string;
  branch: string;
}

export const EMPTY_PROJECT_FORM: ProjectCreateForm = { source: "local", machineId: "", name: "", rootPath: "", description: "", url: "", targetPath: "", branch: "" };

export interface ProjectFormIssues {
  machineId: string | null;
  name: string | null;
  rootPath: string | null;
  url: string | null;
  targetPath: string | null;
  branch: string | null;
}

/** 没填好的地方（空的输入框先不报格式，只挡提交：见 projectFormReady）。 */
export function projectFormIssues(f: ProjectCreateForm, machines: readonly MachineChoice[]): ProjectFormIssues {
  const none: ProjectFormIssues = { machineId: null, name: null, rootPath: null, url: null, targetPath: null, branch: null };
  if (f.source === "local") return none;
  const out = { ...none, machineId: machineBlocker(machines.find((m) => m.id === f.machineId)) };
  if (f.source === "remote_dir") {
    const root = f.rootPath.trim();
    out.rootPath = root === "" ? null : posixAbsPathProblem(root);
    return out;
  }
  const url = f.url.trim();
  out.url = url === "" ? null : cloneUrlProblem(url);
  const target = f.targetPath.trim();
  out.targetPath = target === "" ? null : target === "/" ? "目标目录不能是 /" : posixAbsPathProblem(target);
  const branch = f.branch.trim();
  out.branch = branch === "" ? null : cloneBranchProblem(branch);
  if (f.name.trim().length > 200) out.name = "项目名最多 200 个字";
  return out;
}

/** 能不能提交：没有问题、要填的都填了。 */
export function projectFormReady(f: ProjectCreateForm, machines: readonly MachineChoice[]): boolean {
  const issues = projectFormIssues(f, machines);
  if (Object.values(issues).some((v) => v !== null)) return false;
  if (f.source === "clone") return f.url.trim() !== "" && f.targetPath.trim() !== "";
  return f.name.trim() !== "" && f.rootPath.trim() !== "";
}

/** 本机、服务器上已有的目录：project.create（服务器上的带 machineId，server 先经助手探测）。 */
export function projectCreateBody(f: ProjectCreateForm): InputOf<"project.create"> {
  const body: InputOf<"project.create"> = { name: f.name.trim(), rootPath: f.rootPath.trim(), description: f.description };
  if (f.source === "remote_dir" && f.machineId) body.machineId = f.machineId;
  return body;
}

/** 在服务器上 clone：project.clone（机器编号在路径里）。没填的分支、名字不带。 */
export function projectCloneBody(f: ProjectCreateForm): Omit<InputOf<"project.clone">, "machineId"> {
  const body: Omit<InputOf<"project.clone">, "machineId"> = { url: f.url.trim(), targetPath: f.targetPath.trim() };
  if (f.branch.trim()) body.branch = f.branch.trim();
  if (f.name.trim()) body.name = f.name.trim();
  return body;
}

/** 没填项目名时用的（core 的 cloneDefaultName）。 */
export function cloneNameFallback(targetPath: string): string {
  const t = targetPath.trim();
  return t ? cloneDefaultName(t) : "目录名";
}

/** clone 命令的结果里的动作编号（{ machineId, targetPath, effectId }）。 */
export function cloneEffectId(result: unknown): string | null {
  const r = result as { effectId?: unknown } | null | undefined;
  return r && typeof r.effectId === "string" ? r.effectId : null;
}

/** 进度条的百分比（0～100 的整数）；没有百分比时为 null。 */
export function clonePercent(c: Pick<CloneStatusView, "state" | "percent">): number | null {
  if (c.state === "succeeded") return 100;
  if (c.percent === null || !Number.isFinite(c.percent)) return null;
  return Math.max(0, Math.min(100, Math.round(c.percent)));
}

/** 进度下面的一句话。 */
export function cloneStatusText(c: Pick<CloneStatusView, "state" | "phase" | "percent" | "message" | "registration" | "rootPath">): string {
  if (c.state === "succeeded") {
    // 助手回了结果不等于登记上了：core 可能不登记（EDGE-3），照后台算的登记情况写
    switch (c.registration) {
      case "registered":
        return projectFormText.succeeded;
      case "existing":
        return projectFormText.existing;
      case "not_registered":
        return projectFormText.notRegistered(c.rootPath);
      default:
        return projectFormText.registering;
    }
  }
  if (c.state === "failed") return c.message ? `${projectFormText.failed}：${c.message}` : projectFormText.failed;
  const pct = clonePercent(c);
  if (c.phase) return `${c.phase}${pct !== null ? ` ${pct}%` : ""}`;
  return projectFormText.running;
}

/** clone 好了以后链到的项目：登记上的，或者早就登记过的那个；还没登记完、没登记上为 null。 */
export function clonedProject(c: Pick<CloneStatusView, "state" | "registration" | "projectId">): string | null {
  if (c.state !== "succeeded") return null;
  return c.registration === "registered" || c.registration === "existing" ? c.projectId : null;
}

/** 项目列表上的一行副标题：服务器上的写"在 gpu1 上 · 目录"。 */
export function projectWhere(p: Pick<Project, "rootPath" | "machineId">, names: ReadonlyMap<string, string>): string {
  if (!p.machineId) return p.rootPath;
  return `在 ${names.get(p.machineId) ?? p.machineId} 上 · ${p.rootPath}`;
}
