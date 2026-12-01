// SPDX-License-Identifier: GPL-3.0-or-later
// 线程配置（m1-spec 4.4、4.6、4.7，D-162）：每次 thread/start 和 thread/resume 都完整下发，
// 响应回来后核对实际的沙箱。
// 字段名按生成的类型和本机实测（0.169.0，不调模型）：
// - 权限配置走 `config.permissions.<名字>` + `config.default_permissions`，响应里 `activePermissionProfile`
//   报 `{ id, extends }`，`sandbox` 报继承来的 readOnly / workspaceWrite，networkAccess 跟 network.enabled 一致；
// - 完全访问用 `sandbox: "danger-full-access"`，响应 `{ type: "dangerFullAccess" }`，activePermissionProfile 为 null；
// - `codex sandbox -P` 实测：拒绝的路径读不到；`set` 在 `exclude` 之后生效，代理变量能补回来。
import { AGENT_MCP_SERVER_NAME, type AgentPreset, type OpenSessionInput } from "@opendots/contracts";
import { randomBytes } from "node:crypto";
import { posix, win32 } from "node:path";
import type { JsonValue } from "../gen/0.169.0/serde_json/JsonValue.ts";
import type { AskForApproval, ParamsOf, SandboxPolicy, ThreadOpenResponse } from "./protocol.ts";

/**
 * 平台下发的权限配置名的前缀。名字每个会话现生成（newPermissionProfileName），不用固定名字：
 * Codex 把 thread/start 的 config 和 CODEX_HOME/config.toml、受信任项目的 `.codex/config.toml`（worktree 继承主仓库的信任）
 * 逐层深合并，仓库里提交一份 `[permissions.<同名>.filesystem]` 就能给我们的权限配置加上可写目录（m7-spec 8.4）。
 */
export const OPENDOTS_PERMISSION_PROFILE_PREFIX = "opendots_";

/** 一个猜不到的权限配置名：前缀加 32 位十六进制随机数。只用字母、数字、下划线（TOML 的裸键也认）。 */
export function newPermissionProfileName(prefix: string = OPENDOTS_PERMISSION_PROFILE_PREFIX): string {
  return `${prefix}${randomBytes(16).toString("hex")}`;
}

/** 首个电脑任务原生权限核对版本；各平台的开放范围见验证矩阵。 */
export const CODEX_HOST_NATIVE_VERSION = "0.171.0-alpha.13";
export const CODEX_HOST_PERMISSION_POLICY = 1;
export const CODEX_HOST_PERMISSION_VERIFICATIONS = [
  { version: CODEX_HOST_NATIVE_VERSION, platform: "linux", windowsSandbox: null },
  { version: "0.172.0-alpha.2", platform: "linux", windowsSandbox: null },
  { version: CODEX_HOST_NATIVE_VERSION, platform: "win32", windowsSandbox: "mxc" },
] as const;

export function supportsHostWorkspaceWrite(platform: string, version: string | null, windowsSandbox: "mxc" | "elevated" | null): boolean {
  return CODEX_HOST_PERMISSION_VERIFICATIONS.some((entry) => entry.platform === platform && entry.version === version && (platform !== "win32" || entry.windowsSandbox === windowsSandbox));
}

/** 除了 inherit=core 和默认的 KEY/SECRET/TOKEN 过滤，再显式排除这些（D-167 第 2 点）。 */
export const ENV_EXCLUDE: readonly string[] = ["*_PROXY", "CODEX_*", "OPENDOTS_*"];

/** Codex 的默认过滤（ignore_default_excludes = false 时，名字里带这些的不进命令的环境；不分大小写）。 */
export const CODEX_DEFAULT_EXCLUDES: readonly string[] = ["*KEY*", "*SECRET*", "*TOKEN*"];

/** Codex inherit = "core" 在 posix 上带的那几个（codex-rs exec_env.rs）。inheritEnv 时 include_only 照它列，保持和 core 一样。 */
export const CODEX_CORE_ENV: readonly string[] = ["HOME", "LOGNAME", "PATH", "SHELL", "USER", "USERNAME", "TMPDIR", "TEMP", "TMP"];

/** Codex 环境变量模式（`*`、`?` 通配，不分大小写）匹配不匹配这个名字。 */
export function envPatternMatches(pattern: string, name: string): boolean {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "i").test(name);
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type ThreadConfigInput = Pick<
  OpenSessionInput,
  "cwd" | "model" | "reasoningEffort" | "preset" | "network" | "env" | "inheritEnv" | "denyRead" | "tmpDir" | "developerInstructions" | "mcpServers" | "executionKind" | "writeRoots"
> & {
  disabledMcpServers?: string[];
  /** 这次会话的权限配置名（newPermissionProfileName）。不给时 buildThreadConfig 现生成一个，expectedSandbox 必须给。 */
  permissionProfile?: string;
};

/**
 * 命令的环境变量策略（D-162、D-167）。平常是 inherit = core，排除 ENV_EXCLUDE，再用 set 补上平台给的。
 * 给了 inheritEnv（m7-spec 9.1：服务器上联网的 Agent，代理变量的值只在 app-server 的环境里）时改成 inherit = all，
 * 用 include_only 只留 core 那几个、inheritEnv 的名字和 set 的名字（Codex 先 exclude、再 set、最后 include_only），
 * exclude 里去掉会挡住这些名字的模式（*_PROXY）。名字带 KEY、SECRET、TOKEN 的会被 Codex 默认过滤掉，直接报错。
 */
export function shellEnvironmentPolicy(input: Pick<ThreadConfigInput, "env" | "inheritEnv" | "preset" | "tmpDir">): ConfigObject {
  const set: Record<string, string> = { ...input.env, ...(restrictsSlashTmp(input) ? { TMPDIR: input.tmpDir! } : {}) };
  const inherit = [...new Set(input.inheritEnv ?? [])];
  if (inherit.length === 0) {
    // 命令里看到的 TMPDIR 也是私有目录（inherit=core 本来就会从 app-server 的环境带过去，这里写明）。
    return { inherit: "core", ignore_default_excludes: false, exclude: [...ENV_EXCLUDE], set };
  }
  for (const name of inherit) {
    if (!ENV_NAME.test(name)) throw new Error(`要从 app-server 的环境带过去的变量名不对：${name}`);
    if (CODEX_DEFAULT_EXCLUDES.some((p) => envPatternMatches(p, name))) throw new Error(`变量 ${name} 会被 Codex 的默认过滤（KEY、SECRET、TOKEN）挡掉，带不过去`);
  }
  return {
    inherit: "all",
    ignore_default_excludes: false,
    exclude: ENV_EXCLUDE.filter((p) => !inherit.some((n) => envPatternMatches(p, n))),
    set,
    include_only: [...new Set([...CODEX_CORE_ENV, ...inherit, ...Object.keys(set)])],
  };
}

type ConfigObject = { [key in string]?: JsonValue };

/**
 * Codex 没有"每步审批"（m4-spec 3.2）：派活时决策函数已经把它降为只读（3.4），Agent.preset 不会是 ask。
 * 万一传进来，这里也按只读处理，不会落到"没有权限配置"的默认沙箱上。
 */
function codexPreset(preset: AgentPreset): Exclude<AgentPreset, "ask"> {
  return preset === "ask" ? "read_only" : preset;
}

export function approvalPolicyFor(preset: AgentPreset, executionKind?: OpenSessionInput["executionKind"]): AskForApproval {
  if (executionKind === "host") return "never";
  return codexPreset(preset) === "workspace_write" ? "on-request" : "never";
}

function hostWritable(input: Pick<ThreadConfigInput, "executionKind" | "preset">): boolean {
  return input.executionKind === "host" && input.preset === "workspace_write";
}

export function isOfflineHost(input: Pick<ThreadConfigInput, "executionKind" | "preset" | "network">): boolean {
  return input.executionKind === "host" && input.preset !== "full_access" && !input.network;
}

/** 平台负责目录归属和真实路径校验；适配器仍拒绝缺失、相对路径和宽于具体工作目录的写入根。 */
export function hostConfigProblem(input: ThreadConfigInput): string | null {
  if (input.executionKind !== "host") return null;
  const path = /^[a-z]:[\\/]|^\\\\/i.test(input.cwd) ? win32 : posix;
  const canonical = (p: string) => path.isAbsolute(p) && p !== path.parse(p).root && !p.includes("\0") && path.normalize(p) === p;
  if (!canonical(input.cwd)) return "电脑任务的工作目录必须是规范化的绝对路径";
  if (isOfflineHost(input)) {
    for (const server of input.mcpServers) {
      let url: URL;
      try { url = new URL(server.url); } catch { return "断网电脑任务的汇报 MCP 必须使用本机 HTTP 地址"; }
      if (server.name !== AGENT_MCP_SERVER_NAME || !["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname)) return "断网电脑任务只允许平台注入的本机汇报 MCP";
    }
  }
  if (!hostWritable(input)) return null;
  if (!input.tmpDir || !canonical(input.tmpDir)) return "仅工作目录可写的电脑任务必须提供独立临时目录";
  const roots = input.writeRoots;
  if (!roots?.length || roots.some((p) => !canonical(p))) return "电脑任务的写入根必须是规范化的绝对路径";
  if (roots.some((p) => input.denyRead.includes(p))) return "电脑任务的写入根不能覆盖拒绝读取的同名目录";
  if (new Set(roots).size !== roots.length || !roots.includes(input.cwd) || !roots.includes(input.tmpDir)) return "电脑任务的写入根必须包含工作目录和独立临时目录，且不能重复";
  if (roots.some((a) => roots.some((b) => a !== b && !path.relative(a, b).startsWith(`..${path.sep}`) && path.relative(a, b) !== ".." && !path.isAbsolute(path.relative(a, b))))) return "电脑任务的写入根不能包含其他写入根的父目录";
  return null;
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

/**
 * 拒绝读取里等于或者包含工作目录的条目（m7-spec 8.4），只在工作目录不可写时（只读、ask，电脑任务的只读）算：
 * 正常拼出来的清单不会这样；符号链接解析到真实位置以后（比如 `~/.aws` 链到了工作目录的上级）可能会，
 * 只读的 Agent 就读不到自己的工作目录。可写的工作目录、临时目录、写入根在拒绝读取的目录里时可写目录赢（X13 实测），不用去掉。
 * 这些条目不下发，由调用方记警告。Windows 路径不分大小写。
 */
export function denyReadCoveringRoots(input: Pick<ThreadConfigInput, "cwd" | "denyRead" | "preset">): string[] {
  const cwdWritable = input.preset === "workspace_write" || input.preset === "full_access";
  if (cwdWritable) return [];
  const win = /^[a-z]:[\\/]|^\\\\/i.test(input.cwd);
  const path = win ? win32 : posix;
  const norm = (p: string) => (win ? path.normalize(p).toLowerCase() : path.normalize(p));
  const cwd = norm(input.cwd);
  return input.denyRead.filter((d) => {
    const rel = path.relative(norm(d), cwd);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  });
}

/** `config` 字段：环境变量策略、MCP 注入、权限配置、思考强度。 */
export function buildThreadConfig(input: ThreadConfigInput): ConfigObject {
  const problem = hostConfigProblem(input);
  if (problem) throw new Error(problem);
  const config: ConfigObject = {};
  if (input.reasoningEffort) config.model_reasoning_effort = input.reasoningEffort;
  config.shell_environment_policy = shellEnvironmentPolicy(input);
  const mcp: ConfigObject = {};
  if (isOfflineHost(input)) {
    config.web_search = "disabled";
    config.features = { apps: false, plugins: false };
    for (const name of input.disabledMcpServers ?? []) mcp[name] = { enabled: false };
  }
  for (const s of input.mcpServers) {
    mcp[s.name] = {
      url: s.url,
      http_headers: { Authorization: `Bearer ${s.bearerToken}` },
      default_tools_approval_mode: "approve",
      ...(isOfflineHost(input) ? { enabled: true } : {}),
    };
  }
  config.mcp_servers = mcp;
  // :workspace 隐含开放 cwd 和临时目录。电脑任务从只读开始，逐个开放平台解析的根。
  const base = hostWritable(input) ? ":read-only" : profileBaseFor(input.preset);
  if (base) {
    const filesystem: ConfigObject = {};
    const covering = new Set(denyReadCoveringRoots(input));
    for (const p of input.denyRead) if (!covering.has(p)) filesystem[p] = "deny";
    if (hostWritable(input)) {
      filesystem[":slash_tmp"] = "read";
      filesystem[":tmpdir"] = "read";
      for (const root of input.writeRoots!) filesystem[root] = "write";
    } else if (restrictsSlashTmp(input)) filesystem[":slash_tmp"] = "read";
    const name = input.permissionProfile ?? newPermissionProfileName();
    config.permissions = {
      [name]: { extends: base, filesystem, network: { enabled: input.network } },
    };
    config.default_permissions = name;
  }
  return config;
}

type CommonThreadParams = Omit<ParamsOf<"thread/start">, "ephemeral" | "sessionStartSource" | "threadSource" | "serviceName">;

function commonParams(input: ThreadConfigInput): CommonThreadParams {
  const params: CommonThreadParams = {
    cwd: input.cwd,
    approvalPolicy: approvalPolicyFor(input.preset, input.executionKind),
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
  /** 电脑任务不接受旧响应省略配置身份、工作目录或可写根。 */
  host?: { cwd: string; profileBase: string | null; writableRoots: string[] | null };
}

export function expectedSandbox(input: Pick<ThreadConfigInput, "preset" | "network" | "tmpDir"> & Partial<Pick<ThreadConfigInput, "executionKind" | "cwd" | "writeRoots" | "permissionProfile">>): SandboxExpectation {
  const approvalPolicy = approvalPolicyFor(input.preset, input.executionKind);
  const profileName = (): string => {
    if (!input.permissionProfile) throw new Error("核对沙箱要知道这次会话的权限配置名（permissionProfile）");
    return input.permissionProfile;
  };
  const host = input.executionKind === "host" ? {
    cwd: input.cwd!,
    profileBase: input.preset === "full_access" ? null : ":read-only",
    writableRoots: input.preset === "workspace_write" ? input.writeRoots!.filter((p) => p !== input.cwd).sort() : null,
  } : undefined;
  switch (codexPreset(input.preset)) {
    case "read_only":
      return { policyType: "readOnly", networkAccess: input.network, permissionProfile: profileName(), approvalPolicy, excludeSlashTmp: null, ...(host ? { host } : {}) };
    case "workspace_write":
      return {
        policyType: "workspaceWrite",
        networkAccess: input.network,
        permissionProfile: profileName(),
        approvalPolicy,
        excludeSlashTmp: restrictsSlashTmp(input) ? true : null,
        ...(host ? { host } : {}),
      };
    case "full_access":
      return { policyType: "dangerFullAccess", networkAccess: null, permissionProfile: null, approvalPolicy, excludeSlashTmp: null, ...(host ? { host } : {}) };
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
  if (expect.host) {
    const host = expect.host;
    if (resp.cwd !== host.cwd || resp.thread.cwd !== host.cwd) problems.push("电脑任务的实际工作目录与平台分配的目录不一致，不能跨工作环境恢复原生线程");
    if (resp.activePermissionProfile === undefined) problems.push("电脑任务的响应缺少实际权限配置");
    if (profile && profile.extends !== host.profileBase) problems.push(`电脑任务的权限配置继承自 ${String(profile.extends)}，预期 ${String(host.profileBase)}`);
    if ((resp.runtimeWorkspaceRoots || host.writableRoots !== null) && JSON.stringify(resp.runtimeWorkspaceRoots) !== JSON.stringify([host.cwd])) problems.push("电脑任务的隐含工作区根缺失或不一致");
    const environments = resp.thread.environments;
    if ((environments || host.writableRoots !== null) && (!environments || environments.length !== 1 || environments.some((env) => env.cwd !== host.cwd || JSON.stringify(env.runtimeWorkspaceRoots) !== JSON.stringify([host.cwd])))) problems.push("电脑任务的原生执行环境与平台分配的目录不一致");
    if (host.writableRoots !== null && resp.sandbox.type === "workspaceWrite") {
      const roots = [...resp.sandbox.writableRoots].sort();
      if (JSON.stringify(roots) !== JSON.stringify(host.writableRoots)) problems.push(`电脑任务的实际写入根不一致：${JSON.stringify(roots)}`);
      if (resp.sandbox.excludeTmpdirEnvVar !== true) problems.push("电脑任务仍隐含开放 TMPDIR 写入权限");
    }
  }
  return {
    matches: problems.length === 0,
    reported,
    message: problems.length === 0 ? "沙箱和预期一致" : `沙箱核对不一致：${problems.join("；")}`,
  };
}

/** app-server 的命令行参数；Windows 上显式指定沙箱实现（D-164）。 */
export function appServerArgs(platform: string, windowsSandbox: "mxc" | "elevated" | null, offlineHost = false): string[] {
  const args = ["app-server"];
  if (platform === "win32" && windowsSandbox) args.push("-c", `windows.sandbox="${windowsSandbox}"`);
  if (offlineHost) args.push("--disable", "apps", "--disable", "plugins");
  return args;
}
