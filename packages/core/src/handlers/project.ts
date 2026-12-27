// SPDX-License-Identifier: GPL-3.0-or-later
// 项目、检查命令、设置、密钥、系统状态（5.3）。
import {
  CODEX_RUNTIME_ID,
  DEFAULT_CHECK_RUN_ON,
  DEFAULT_DOC_RULES,
  Settings,
  compactionSettingsProblems,
  patrolIntervalProblem,
  posixAbsPathProblem,
  remoteGitProblem,
  type CheckRunOn,
  type CommandConfig,
  type SystemStatus,
} from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import type { HandlerMap } from "../decide.ts";
import { must, newRequest, notify, reject } from "./helpers.ts";
import { revokeDeliveryAccess } from "./managed-delivery.ts";
import { driverVersionNotice } from "./runtime.ts";

type H = Pick<
  HandlerMap,
  | "project.create"
  | "project.update"
  | "command_config.propose"
  | "settings.update"
  | "secret.put"
  | "secret.delete"
  | "secret.purge_leak"
  | "codex.windows_sandbox.setup"
  | "system.status"
  | "notification.read"
>;

/** 账号或供应商变更不能继续使用原模型会话。旧版 Dot 没有受管单时不产生额外事件。 */
function revokeApiContexts(d: Draft, name: string | null, providers = d.settings().providers): void {
  for (const dot of d.find("dots", {})) {
    if (dot.archivedAt || dot.brain.kind !== "api" || !dot.model) continue;
    const provider = d.settings().providers.find(p => p.provider === dot.model!.provider);
    const changed = name !== null ? (dot.model.apiKeySecret ?? provider?.apiKeySecret) === name :
      JSON.stringify(provider) !== JSON.stringify(providers.find(p => p.provider === dot.model!.provider));
    if (!changed || !d.count("workOrders", { dotId: dot.id, "managed.revision": { gte: 1 } })) continue;
    d.update("dots", dot.id, { contextGeneration: (dot.contextGeneration ?? 1) + 1 });
    revokeDeliveryAccess(d, dot.id);
  }
}

function deepMerge(base: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> = { ...(base && typeof base === "object" && !Array.isArray(base) ? (base as Record<string, unknown>) : {}) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) out[k] = deepMerge(out[k], v);
  return out;
}

/** 设置结构校验出的一个问题（zod 的 issue，只取说明要用的字段）。 */
interface SettingsIssue {
  code: string;
  path: readonly PropertyKey[];
  message: string;
  origin?: string;
  minimum?: number | bigint;
  maximum?: number | bigint;
  inclusive?: boolean;
  expected?: string;
  values?: readonly unknown[];
  keys?: readonly string[];
  divisor?: number | bigint;
}

const EXPECTED_LABEL: Record<string, string> = { number: "数字", int: "整数", string: "文字", boolean: "true 或 false", array: "列表", object: "对象" };

function issueReason(i: SettingsIssue): string {
  const n = (v: number | bigint | undefined) => String(v);
  switch (i.code) {
    case "too_small":
      if (i.origin === "number" || i.origin === "int") return i.inclusive ? `不能小于 ${n(i.minimum)}` : `必须大于 ${n(i.minimum)}`;
      if (i.origin === "string") return `至少 ${n(i.minimum)} 个字`;
      if (i.origin === "array") return `至少 ${n(i.minimum)} 项`;
      break;
    case "too_big":
      if (i.origin === "number" || i.origin === "int") return i.inclusive ? `不能大于 ${n(i.maximum)}` : `必须小于 ${n(i.maximum)}`;
      if (i.origin === "string") return `最多 ${n(i.maximum)} 个字`;
      if (i.origin === "array") return `最多 ${n(i.maximum)} 项`;
      break;
    case "invalid_type":
      if (i.expected) {
        const label = EXPECTED_LABEL[i.expected] ?? i.expected;
        return `必须是${/^[A-Za-z]/.test(label) ? " " : ""}${label}`;
      }
      break;
    case "invalid_value":
      if (i.values) return `只能是 ${i.values.map(String).join("、")}`;
      break;
    case "not_multiple_of":
      return `必须是 ${n(i.divisor)} 的倍数`;
    case "unrecognized_keys":
      if (i.keys) return `有不认识的字段：${i.keys.join("、")}`;
      break;
  }
  return i.message;
}

/**
 * 设置不合法时说清是哪一项、为什么（审查 journey-1）：取第一个问题，写成"设置不合法：info.maxCostUsd 必须大于 0"。
 * 只回"设置不合法"的话，网页上看不出该改哪一项，直接调 API 的人也一样。全部问题照旧放在拒绝的 details 里。
 */
export function settingsProblemText(issues: readonly SettingsIssue[]): string {
  const first = issues[0];
  if (!first) return "设置不合法";
  const path = first.path.map(String).join(".");
  return `设置不合法：${path ? `${path} ` : ""}${issueReason(first)}`;
}

export function emptySystem(d: Draft): SystemStatus {
  return { codex: { version: null, loggedIn: null, models: [], windowsSandbox: null, message: null }, updatedAt: d.now };
}

/** system.status 带来的外部智能体状态；versionMessage 只用来发通知，不进读模型。 */
type CodexStatusInput = Partial<SystemStatus["codex"]> & { versionMessage?: string | null };

function pickCodex(c: CodexStatusInput): Partial<SystemStatus["codex"]> {
  const out: Partial<SystemStatus["codex"]> = {};
  if (c.version !== undefined) out.version = c.version;
  if (c.loggedIn !== undefined) out.loggedIn = c.loggedIn;
  if (c.models !== undefined) out.models = c.models;
  if (c.windowsSandbox !== undefined) out.windowsSandbox = c.windowsSandbox;
  if (c.message !== undefined) out.message = c.message;
  return out;
}

function driverVersionTitle(version: string): string {
  return `Codex 版本 ${version}`;
}

/**
 * 探测结果引起的通知（4.4）：从"已登录或未知"变成"没登录"时发一次 codex_login_required，一直没登录不重复发；
 * 读到的版本和测试过的不同，每个版本发一次 driver_version（中间读不到版本、改回来也不再发）。
 */
function probeNotifications(d: Draft, prev: SystemStatus["codex"], c: CodexStatusInput): void {
  if (c.loggedIn === false && prev.loggedIn !== false) {
    notify(d, "codex_login_required", "Codex 没有登录", "请在终端里运行 codex login，登录之后新的 Agent 才能启动。");
  }
  // 读模型里只有上一次的版本，中间读不到（null）再恢复时会以为是新版本，所以查有没有发过这个版本的通知。
  // 同一个条目、同一个版本只发一条（m4-spec 7.2）：和 runtime.probe_result 共用 driverVersionNotice。
  if (c.version && c.versionMessage && c.version !== prev.version) {
    driverVersionNotice(d, { runtimeId: CODEX_RUNTIME_ID, title: driverVersionTitle(c.version), version: c.version, message: c.versionMessage });
  }
}

/** 这几项设置变了要重新探测：codex 的位置、CODEX_HOME、Windows 沙箱的实现。 */
function codexSettingsChanged(a: Settings["codex"], b: Settings["codex"]): boolean {
  return a.binary !== b.binary || a.codexHome !== b.codexHome || a.windowsSandbox !== b.windowsSandbox;
}

/** 登记项目要的字段（project.create 和 clone 好之后的登记共用，m7-spec 10.3）。 */
export interface ProjectInput {
  name: string;
  rootPath: string;
  description: string;
  docRules: string[];
  copyIgnoredFiles: string[];
  isGitRepo: boolean;
  defaultBranch: string;
  machineId: string | null;
}

/** 判重后写项目和它的根工作区。判重按 (machineId, rootPath)（12.5）。 */
export function insertProject(d: Draft, p: ProjectInput): { projectId: string; workspaceId: string } {
  const machineId = p.machineId;
  if (d.find("projects", { machineId, rootPath: p.rootPath }).length > 0) {
    reject("conflict", machineId === null ? `目录 ${p.rootPath} 已经登记过` : `服务器 ${d.get("machines", machineId)?.name ?? machineId} 上的目录 ${p.rootPath} 已经登记过`);
  }
  const id = d.newId("project");
  d.put("projects", {
    id,
    name: p.name,
    rootPath: p.rootPath,
    defaultBranch: p.defaultBranch,
    description: p.description,
    docRules: p.docRules,
    copyIgnoredFiles: p.copyIgnoredFiles,
    isGitRepo: p.isGitRepo,
    createdAt: d.now,
    updatedAt: d.now,
    machineId,
  });
  // 项目根目录本身就是一个工作区，登记时直接是 ready（2.3）。
  const wsId = d.newId("workspace");
  d.put("workspaces", {
    id: wsId,
    projectId: id,
    path: p.rootPath,
    kind: "project_root",
    status: "ready",
    branch: null,
    baseRef: null,
    shortName: null,
    workOrderId: null,
    mergeId: null,
    initFailReason: null,
    initCheckRunId: null,
    artifacts: [],
    createdAt: d.now,
    updatedAt: d.now,
    machineId,
  });
  return { projectId: id, workspaceId: wsId };
}

export const projectHandlers: H = {
  "project.create"(d, cmd) {
    const p = cmd.body.payload;
    // 里程碑 7（m7-spec 2.4、12.5）：服务器上的项目。rootPath 是 server 经助手 realpath 过的（ws.probeProject，D1 块），
    // 这里再核对一遍：机器在、连着，路径是规范化的 posix 绝对路径，是 git 仓库（worktree 要在服务器上建）。
    const machineId = p.machineId;
    if (machineId !== null) {
      const m = must(d, "machines", machineId, "服务器");
      if (m.link.state !== "ready") reject("invalid_state", `服务器 ${m.name} 没连上，连上后才能登记项目`);
      const problem = posixAbsPathProblem(p.rootPath);
      if (problem) reject("bad_request", `服务器上的路径不合格：${problem}`);
      if (!p.isGitRepo) reject("bad_request", `服务器 ${m.name} 上的 ${p.rootPath} 不是 git 仓库`);
      // git 低于 2.38 不让登记（第 20 节第 5 题）。HTTP 层探测时已经挡过一次（带升级命令），这里按事实再挡，绕开 HTTP 直接发的也挡住
      const gitProblem = remoteGitProblem(m.name, m.facts);
      if (gitProblem) reject("invalid_state", gitProblem);
    }
    d.result = insertProject(d, { ...p, docRules: p.docRules ?? DEFAULT_DOC_RULES, machineId });
  },

  "project.update"(d, cmd) {
    const p = cmd.body.payload;
    must(d, "projects", p.projectId, "项目");
    const patch: Record<string, unknown> = {};
    for (const k of ["name", "description", "docRules", "copyIgnoredFiles", "defaultBranch"] as const) {
      if (p[k] !== undefined) patch[k] = p[k];
    }
    d.update("projects", p.projectId, patch);
    d.result = { projectId: p.projectId };
  },

  "command_config.propose"(d, cmd) {
    const p = cmd.body.payload;
    must(d, "projects", p.projectId, "项目");
    if (p.replaces) {
      const old = must(d, "commandConfigs", p.replaces, "命令");
      if (old.projectId !== p.projectId) reject("bad_request", "要取代的命令不属于这个项目");
    }
    if (p.kind === "init" && p.runOn) reject("bad_request", "初始化命令没有运行时机，只有检查命令能设置");
    const id = d.newId("commandConfig");
    const settings = d.settings();
    const runOn = p.kind === "check" ? normalizeRunOn(p.runOn) : null;
    const req = newRequest(d, {
      kind: "command_config_approval",
      responseCapability: "platform",
      title: `批准${p.kind === "init" ? "初始化" : "检查"}命令：${p.name}`,
      body: p.commandLine,
      options: [
        { id: "approve", label: "批准" },
        { id: "reject", label: "拒绝" },
      ],
      data: { commandConfigId: id, projectId: p.projectId, kind: p.kind, replaces: p.replaces, ...(runOn ? { runOn } : {}) },
    });
    if (p.timeoutSec === undefined) {
      if (p.kind === "init") d.scheduling["workspace.initTimeoutMin"] = settings.workspace.initTimeoutMin;
      else d.scheduling["workspace.checkTimeoutMin"] = settings.workspace.checkTimeoutMin;
    }
    const cfg: CommandConfig = {
      id,
      projectId: p.projectId,
      kind: p.kind,
      name: p.name,
      commandLine: p.commandLine,
      timeoutSec: p.timeoutSec ?? (p.kind === "init" ? settings.workspace.initTimeoutMin : settings.workspace.checkTimeoutMin) * 60,
      runOn,
      status: "proposed",
      requestId: req.id,
      supersededBy: null,
      createdAt: d.now,
      updatedAt: d.now,
    };
    d.put("commandConfigs", cfg);
    d.result = { commandConfigId: id, requestId: req.id };
  },

  "settings.update"(d, cmd) {
    const merged = deepMerge(d.settings(), cmd.body.payload.patch);
    const parsed = Settings.safeParse(merged);
    if (!parsed.success) reject("bad_request", settingsProblemText(parsed.error.issues), parsed.error.issues);
    if (parsed.data.approvalReview.model && (!parsed.data.approvalReview.model.provider.trim() || !parsed.data.approvalReview.model.modelId.trim())) reject("bad_request", "独立审核模型的服务商和模型名不能为空");
    // 压缩和记忆设置的范围和相互关系（审查 api-1）：只拒绝这次改出来的新问题，已经存着的旧值不挡别的修改。
    const already = new Set(compactionSettingsProblems(d.settings()).map((p) => p.message));
    const problems = compactionSettingsProblems(parsed.data).filter((p) => !already.has(p.message));
    if (problems.length > 0) reject("bad_request", `设置不合法：${problems[0]!.message}`, problems);
    // 巡检间隔改了：没设自己间隔的专业 Dot 都按新值核对模型的缓存有效期（m2-spec 5.2）。小于 5 分钟由 Settings 结构拒绝。
    // 总 Dot 不巡检，不核对。
    const interval = parsed.data.patrol.intervalMin;
    if (interval !== d.settings().patrol.intervalMin) {
      for (const dot of d.find("dots", {})) {
        if (dot.archivedAt || (dot.role ?? "specialist") !== "specialist") continue;
        if (dot.patrolIntervalMin !== null && dot.patrolIntervalMin !== undefined) continue;
        // 外部大脑的 Dot 没有 API 模型（m5-spec 2.1），缓存有效期由 A 块另算。
        if (dot.model === null) continue;
        const problem = patrolIntervalProblem(interval, dot.model);
        if (problem) reject("bad_request", `${dot.name}：${problem}`);
      }
    }
    const before = d.settings().codex;
    if (JSON.stringify(parsed.data.providers) !== JSON.stringify(d.settings().providers)) revokeApiContexts(d, null, parsed.data.providers);
    d.emit({ type: "settings.updated", payload: parsed.data });
    if (codexSettingsChanged(before, parsed.data.codex)) d.effect({ type: "system.probe", payload: {} });
    d.result = parsed.data;
  },

  "secret.put"(d, cmd) {
    const p = cmd.body.payload;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(p.name)) reject("bad_request", "密钥名只能用字母、数字、_ . -");
    revokeApiContexts(d, p.name);
    d.emit({ type: "secret.updated", payload: { name: p.name, deleted: false, ciphertext: p.ciphertext, nonce: p.nonce } });
    d.result = { name: p.name };
  },

  "secret.delete"(d, cmd) {
    const name = cmd.body.payload.name;
    if (!d.secretNames().includes(name)) reject("not_found", `密钥 ${name} 不存在`);
    revokeApiContexts(d, name);
    d.emit({ type: "secret.updated", payload: { name, deleted: true, ciphertext: null, nonce: null } });
    d.result = { name };
  },

  "secret.purge_leak"(d, cmd) {
    const p = cmd.body.payload;
    const r = (p.report ?? {}) as Partial<{ rewrittenEvents: number; rewrittenFiles: number; valueCount: number }>;
    d.emit({
      type: "leak.purged",
      payload: {
        secretNames: p.secretNames,
        valueCount: r.valueCount ?? p.values.length,
        rewrittenEvents: r.rewrittenEvents ?? 0,
        rewrittenFiles: r.rewrittenFiles ?? 0,
      },
    });
  },

  "codex.windows_sandbox.setup"(d) {
    const sys = d.system() ?? emptySystem(d);
    const ws = sys.codex.windowsSandbox;
    if (!ws) reject("invalid_state", "只有 Windows 上需要初始化 Codex 沙箱");
    if (ws.setupInProgress) reject("conflict", "正在初始化");
    d.emit({ type: "system.updated", payload: { ...sys, codex: { ...sys.codex, windowsSandbox: { ...ws, setupInProgress: true } }, updatedAt: d.now } });
    d.effect({ type: "codex.windows_sandbox_setup", payload: {} });
  },

  "system.status"(d, cmd) {
    const c = (cmd.body.payload.codex ?? {}) as CodexStatusInput;
    const sys = d.system() ?? emptySystem(d);
    // 旧数据里没有 models。
    const prev = { ...sys.codex, models: sys.codex.models ?? [] };
    d.emit({ type: "system.updated", payload: { codex: { ...prev, ...pickCodex(c) }, updatedAt: d.now } });
    probeNotifications(d, prev, c);
  },

  "notification.read"(d, cmd) {
    const n = must(d, "notifications", cmd.body.payload.notificationId, "通知");
    if (n.status === "read") {
      d.put("notifications", n);
      return;
    }
    d.put("notifications", { ...n, status: "read", readAt: d.now });
  },
};

/** 没给的项用默认值；"只读 Agent 也跑"只在"交回汇报后跑"打开时有意义，关掉时一并关掉（6.4）。 */
function normalizeRunOn(r: Partial<CheckRunOn> | undefined): CheckRunOn {
  const v = { ...DEFAULT_CHECK_RUN_ON, ...r };
  return { afterReport: v.afterReport, readOnlyAgents: v.afterReport && v.readOnlyAgents, beforeMerge: v.beforeMerge };
}
