// SPDX-License-Identifier: GPL-3.0-or-later
// 线程配置（m1-spec 4.4、4.6、4.7，D-162）：每次 thread/start 和 thread/resume 都完整下发，
// 响应回来后核对实际的沙箱。
// 字段名按生成的类型和本机实测（0.169.0，不调模型）：
// - 权限配置走 `config.permissions.<名字>` + `config.default_permissions`，响应里 `activePermissionProfile`
//   报 `{ id, extends }`，`sandbox` 报继承来的 readOnly / workspaceWrite，networkAccess 跟 network.enabled 一致；
// - 完全访问用 `sandbox: "danger-full-access"`，响应 `{ type: "dangerFullAccess" }`，activePermissionProfile 为 null；
// - `codex sandbox -P` 实测：拒绝的路径读不到；`set` 在 `exclude` 之后生效，代理变量能补回来。
import type { AgentPreset, OpenSessionInput } from "@opendots/contracts";
import type { JsonValue } from "../gen/0.169.0/serde_json/JsonValue.ts";
import type { AskForApproval, ParamsOf, SandboxPolicy, ThreadOpenResponse } from "./protocol.ts";

/** 平台下发的权限配置名。 */
export const OPENDOTS_PERMISSION_PROFILE = "opendots";

/** 除了 inherit=core 和默认的 KEY/SECRET/TOKEN 过滤，再显式排除这些（D-167 第 2 点）。 */
export const ENV_EXCLUDE: readonly string[] = ["*_PROXY", "CODEX_*", "OPENDOTS_*"];

export type ThreadConfigInput = Pick<
  OpenSessionInput,
  "cwd" | "model" | "reasoningEffort" | "preset" | "network" | "env" | "denyRead" | "tmpDir" | "developerInstructions" | "mcpServers"
>;

type ConfigObject = { [key in string]?: JsonValue };

/**
 * Codex 没有"每步审批"（m4-spec 3.2）：派活时决策函数已经把它降为只读（3.4），Agent.preset 不会是 ask。
 * 万一传进来，这里也按只读处理，不会落到"没有权限配置"的默认沙箱上。
 */
function codexPreset(preset: AgentPreset): Exclude<AgentPreset, "ask"> {
  return preset === "ask" ? "read_only" : preset;
}

export function approvalPolicyFor(preset: AgentPreset): AskForApproval {
  return codexPreset(preset) === "workspace_write" ? "on-request" : "never";
}

/** 权限配置继承的内置配置；完全访问不能用权限配置（只能用 sandbox 参数）。 */
export function profileBaseFor(preset: AgentPreset): ":read-only" | ":workspace" | null {
  const p = codexPreset(preset);
  if (p === "read_only") return ":read-only";
  if (p === "workspace_write") return ":workspace";
  return null;
}

/**
 * 工作区可写、并且给了私有临时目录时，权限配置把 /tmp 改为只读（D-170）。`:workspace` 默认能写整个 /tmp；
 * 私有目录作为 app-server 的 TMPDIR，由 `:tmpdir` 保持可写。0.169.0 实测：thread/start 的响应报
 * `workspaceWrite`、`excludeSlashTmp: true`，没有退成 readOnly；工作区和 TMPDIR 本身在 /tmp 下也照常可写。
 */
export function restrictsSlashTmp(input: Pick<ThreadConfigInput, "preset" | "tmpDir">): boolean {
  return input.preset === "workspace_write" && !!input.tmpDir;
}

/** `config` 字段：环境变量策略、MCP 注入、权限配置、思考强度。 */
export function buildThreadConfig(input: ThreadConfigInput): ConfigObject {
  const config: ConfigObject = {};
  if (input.reasoningEffort) config.model_reasoning_effort = input.reasoningEffort;
  config.shell_environment_policy = {
    inherit: "core",
    ignore_default_excludes: false,
    exclude: [...ENV_EXCLUDE],
    // 命令里看到的 TMPDIR 也是私有目录（inherit=core 本来就会从 app-server 的环境带过去，这里写明）。
    set: { ...input.env, ...(restrictsSlashTmp(input) ? { TMPDIR: input.tmpDir! } : {}) },
  };
  const mcp: ConfigObject = {};
  for (const s of input.mcpServers) {
    mcp[s.name] = {
      url: s.url,
      http_headers: { Authorization: `Bearer ${s.bearerToken}` },
      default_tools_approval_mode: "approve",
    };
  }
  config.mcp_servers = mcp;
  const base = profileBaseFor(input.preset);
  if (base) {
    const filesystem: ConfigObject = {};
    for (const p of input.denyRead) filesystem[p] = "deny";
    if (restrictsSlashTmp(input)) filesystem[":slash_tmp"] = "read";
    config.permissions = {
      [OPENDOTS_PERMISSION_PROFILE]: { extends: base, filesystem, network: { enabled: input.network } },
    };
    config.default_permissions = OPENDOTS_PERMISSION_PROFILE;
  }
  return config;
}

type CommonThreadParams = Omit<ParamsOf<"thread/start">, "ephemeral" | "sessionStartSource" | "threadSource" | "serviceName">;

function commonParams(input: ThreadConfigInput): CommonThreadParams {
  const params: CommonThreadParams = {
    cwd: input.cwd,
    approvalPolicy: approvalPolicyFor(input.preset),
    approvalsReviewer: "user",
    developerInstructions: input.developerInstructions === "" ? null : input.developerInstructions,
    config: buildThreadConfig(input),
  };
  if (input.model) params.model = input.model;
  // 权限配置不能和 sandbox 参数同时用；完全访问只能用 sandbox 参数（4.6）。
  if (input.preset === "full_access") params.sandbox = "danger-full-access";
  return params;
}

export function buildThreadStartParams(input: ThreadConfigInput): ParamsOf<"thread/start"> {
  return commonParams(input);
}

/** 恢复时配置照样全部重发（D-162）；`excludeTurns` 省掉整段历史（0.169.0 对完整历史会发弃用提示）。 */
export function buildThreadResumeParams(input: ThreadConfigInput, nativeThreadId: string): ParamsOf<"thread/resume"> {
  return { threadId: nativeThreadId, ...commonParams(input), excludeTurns: true };
}

export interface SandboxExpectation {
  policyType: SandboxPolicy["type"];
  /** null 表示不核对（完全访问本来就能联网）。 */
  networkAccess: boolean | null;
  permissionProfile: string | null;
  approvalPolicy: AskForApproval;
  /** true：/tmp 必须不可写（D-170）；null 表示不核对。 */
  excludeSlashTmp: boolean | null;
}

export function expectedSandbox(input: Pick<ThreadConfigInput, "preset" | "network" | "tmpDir">): SandboxExpectation {
  const approvalPolicy = approvalPolicyFor(input.preset);
  switch (codexPreset(input.preset)) {
    case "read_only":
      return { policyType: "readOnly", networkAccess: input.network, permissionProfile: OPENDOTS_PERMISSION_PROFILE, approvalPolicy, excludeSlashTmp: null };
    case "workspace_write":
      return {
        policyType: "workspaceWrite",
        networkAccess: input.network,
        permissionProfile: OPENDOTS_PERMISSION_PROFILE,
        approvalPolicy,
        excludeSlashTmp: restrictsSlashTmp(input) ? true : null,
      };
    case "full_access":
      return { policyType: "dangerFullAccess", networkAccess: null, permissionProfile: null, approvalPolicy, excludeSlashTmp: null };
  }
}

/** session.updated 里的 sandbox 字段：Codex 回报的实际情况。 */
export interface ReportedSandbox {
  policy: SandboxPolicy;
  permissionProfile: string | null;
  approvalPolicy: AskForApproval;
  approvalsReviewer: string;
}

export interface SandboxCheck {
  matches: boolean;
  reported: ReportedSandbox;
  message: string;
}

function networkOf(policy: SandboxPolicy): boolean | null {
  if (policy.type === "readOnly" || policy.type === "workspaceWrite") return policy.networkAccess;
  if (policy.type === "dangerFullAccess") return true;
  return null;
}

export function checkSandbox(resp: ThreadOpenResponse, expect: SandboxExpectation): SandboxCheck {
  const profile = resp.activePermissionProfile ?? null;
  const reported: ReportedSandbox = {
    policy: resp.sandbox,
    permissionProfile: profile ? profile.id : null,
    approvalPolicy: resp.approvalPolicy,
    approvalsReviewer: resp.approvalsReviewer,
  };
  const problems: string[] = [];
  if (resp.sandbox.type !== expect.policyType) problems.push(`沙箱是 ${resp.sandbox.type}，预期 ${expect.policyType}`);
  if (expect.networkAccess !== null) {
    const net = networkOf(resp.sandbox);
    if (net !== expect.networkAccess) problems.push(`联网是 ${String(net)}，预期 ${String(expect.networkAccess)}`);
  }
  // 旧版本的响应可能没有 activePermissionProfile 字段，没有就不核对。
  if (resp.activePermissionProfile !== undefined && reported.permissionProfile !== expect.permissionProfile) {
    problems.push(`权限配置是 ${String(reported.permissionProfile)}，预期 ${String(expect.permissionProfile)}`);
  }
  if (JSON.stringify(resp.approvalPolicy) !== JSON.stringify(expect.approvalPolicy)) {
    problems.push(`审批策略是 ${JSON.stringify(resp.approvalPolicy)}，预期 ${JSON.stringify(expect.approvalPolicy)}`);
  }
  if (resp.approvalsReviewer !== "user") problems.push(`审批人是 ${resp.approvalsReviewer}，预期 user`);
  if (expect.excludeSlashTmp === true && resp.sandbox.type === "workspaceWrite" && resp.sandbox.excludeSlashTmp !== true) {
    problems.push(`/tmp 仍然可写（excludeSlashTmp 是 ${String(resp.sandbox.excludeSlashTmp)}，预期 true）`);
  }
  return {
    matches: problems.length === 0,
    reported,
    message: problems.length === 0 ? "沙箱和预期一致" : `沙箱核对不一致：${problems.join("；")}`,
  };
}

/** app-server 的命令行参数；Windows 上显式指定沙箱实现（D-164）。 */
export function appServerArgs(platform: string, windowsSandbox: "mxc" | "elevated" | null): string[] {
  const args = ["app-server"];
  if (platform === "win32" && windowsSandbox) args.push("-c", `windows.sandbox="${windowsSandbox}"`);
  return args;
}
