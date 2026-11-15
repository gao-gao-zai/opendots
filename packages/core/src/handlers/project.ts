// SPDX-License-Identifier: GPL-3.0-or-later
// 项目、检查命令、设置、密钥、系统状态（5.3）。
import { DEFAULT_CHECK_RUN_ON, DEFAULT_DOC_RULES, Settings, type CheckRunOn, type CommandConfig, type SystemStatus } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import type { HandlerMap } from "../decide.ts";
import { must, newRequest, reject } from "./helpers.ts";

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

function deepMerge(base: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> = { ...(base && typeof base === "object" && !Array.isArray(base) ? (base as Record<string, unknown>) : {}) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) out[k] = deepMerge(out[k], v);
  return out;
}

export function emptySystem(d: Draft): SystemStatus {
  return { codex: { version: null, loggedIn: null, windowsSandbox: null, message: null }, updatedAt: d.now };
}

export const projectHandlers: H = {
  "project.create"(d, cmd) {
    const p = cmd.body.payload;
    if (d.find("projects", { rootPath: p.rootPath }).length > 0) reject("conflict", `目录 ${p.rootPath} 已经登记过`);
    const id = d.newId("project");
    d.put("projects", {
      id,
      name: p.name,
      rootPath: p.rootPath,
      defaultBranch: p.defaultBranch,
      description: p.description,
      docRules: p.docRules ?? DEFAULT_DOC_RULES,
      copyIgnoredFiles: p.copyIgnoredFiles,
      isGitRepo: p.isGitRepo,
      createdAt: d.now,
      updatedAt: d.now,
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
    });
    d.result = { projectId: id, workspaceId: wsId };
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
    if (!parsed.success) reject("bad_request", "设置不合法", parsed.error.issues);
    d.emit({ type: "settings.updated", payload: parsed.data });
    d.result = parsed.data;
  },

  "secret.put"(d, cmd) {
    const p = cmd.body.payload;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(p.name)) reject("bad_request", "密钥名只能用字母、数字、_ . -");
    d.emit({ type: "secret.updated", payload: { name: p.name, deleted: false, ciphertext: p.ciphertext, nonce: p.nonce } });
    d.result = { name: p.name };
  },

  "secret.delete"(d, cmd) {
    const name = cmd.body.payload.name;
    if (!d.secretNames().includes(name)) reject("not_found", `密钥 ${name} 不存在`);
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
    const c = cmd.body.payload.codex as Partial<SystemStatus["codex"]> | null;
    const sys = d.system() ?? emptySystem(d);
    d.emit({ type: "system.updated", payload: { codex: { ...sys.codex, ...(c ?? {}) }, updatedAt: d.now } });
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
