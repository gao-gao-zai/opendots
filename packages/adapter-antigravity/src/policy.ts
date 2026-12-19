// SPDX-License-Identifier: GPL-3.0-or-later
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { AgentPreset } from "@opendots/contracts";
import type { ToolState } from "@opendots/adapter-acp";
import { parseAntigravityMcpName } from "./translate.ts";

export interface PermissionOptionInput {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface PermissionPolicyContext {
  preset: AgentPreset;
  network: boolean;
  cwd: string;
  writeRoots: string[];
  denyRead: string[];
  sandboxActive: boolean;
  reportServerName: string | null;
  configuredServers: string[];
  executionKind?: "workspace" | "host";
}

export type PolicyDecision =
  | { action: "allow"; optionId: string; reason: string }
  | { action: "deny"; optionId: string; reason: string }
  | {
      action: "prompt";
      reason: string;
      grantsNetwork: boolean;
      options: { id: string; label: string; kind: string | null }[];
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Resolve symlinks along existing ancestors so non-existent write targets cannot bypass prefix checks. */
export function resolveCanonicalPath(rawPath: string, cwd: string): string {
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
  const missing: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathSync(cur);
      return missing.length ? resolve(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      const base = cur.slice(parent.length).replace(/^[/\\]+/, "");
      if (base) missing.push(base);
      cur = parent;
    }
  }
}

function normForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

export function isInsideDir(targetCanon: string, dirCanon: string): boolean {
  const rel = relative(normForCompare(dirCanon), normForCompare(targetCanon));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isDotGitPath(p: string): boolean {
  const parts = p.split(/[/\\]+/).filter(Boolean);
  return parts.some((seg) => seg.toLowerCase() === ".git");
}

function collectCandidatePaths(t: ToolState): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim() !== "") out.add(v.trim());
  };
  for (const loc of t.locations ?? []) {
    if (isRecord(loc)) add(loc.path);
  }
  for (const c of t.content ?? []) {
    if (isRecord(c)) add(c.path);
  }
  if (isRecord(t.rawInput)) {
    for (const k of [
      "path",
      "file_path",
      "filePath",
      "TargetFile",
      "AbsolutePath",
      "DirectoryPath",
      "SearchPath",
      "SearchDirectory",
      "file",
      "target",
      "destination",
      "cwd",
    ]) {
      add(t.rawInput[k]);
    }
  }
  return [...out];
}

export function pickAllowOnceOption(options: readonly PermissionOptionInput[]): string | null {
  return (
    options.find((o) => o.kind === "allow_once")?.optionId ??
    options.find((o) => o.kind === "allow_always")?.optionId ??
    options.find((o) => /^(allow|accept|proceed|approve)/i.test(o.optionId))?.optionId ??
    null
  );
}

export function pickRejectOnceOption(options: readonly PermissionOptionInput[]): string | null {
  return (
    options.find((o) => o.kind === "reject_once")?.optionId ??
    options.find((o) => o.kind === "reject_always")?.optionId ??
    options.find((o) => /^(reject|deny|decline|cancel)/i.test(o.optionId))?.optionId ??
    options[options.length - 1]?.optionId ??
    null
  );
}

/** Expose only single-use decisions to the user so session-wide allow/deny persistence never slips through. */
export function filterSingleUseOptions(
  options: readonly PermissionOptionInput[],
): { id: string; label: string; kind: string | null }[] {
  const mapped = options.map((o) => ({
    id: String(o.optionId),
    label: typeof o.name === "string" && o.name !== "" ? o.name : String(o.optionId),
    kind: typeof o.kind === "string" ? o.kind : null,
  }));
  const onceOnly = mapped.filter((o) => o.kind !== "allow_always" && o.kind !== "reject_always");
  return onceOnly.length > 0 ? onceOnly : mapped;
}

const READ_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "find_by_name",
  "grep_search",
  "ripgrep",
]);

const WRITE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "delete_file",
]);

const WEB_TOOLS = new Set(["search_web", "web_search", "read_url_content", "fetch"]);
const COMMAND_TOOLS = new Set(["run_command", "send_command_input", "command_status", "read_terminal"]);

/**
 * Deterministic permission policy for Antigravity under `toolPermission: "strict"`.
 * Never blindly trusts Antigravity's built-in mode toggles for workspace/credential isolation.
 */
export function evaluateAntigravityPermission(
  ctx: PermissionPolicyContext,
  tool: ToolState,
  options: readonly PermissionOptionInput[],
): PolicyDecision {
  const allowOpt = pickAllowOnceOption(options);
  const denyOpt = pickRejectOnceOption(options) ?? "reject_once";
  const singleUse = filterSingleUseOptions(options);

  if (ctx.preset === "full_access" && allowOpt) {
    return { action: "allow", optionId: allowOpt, reason: "full_access 档位自动放行" };
  }

  const rawName = (tool.name ?? tool.title ?? "").trim();
  const candidates = [tool.name, tool.title].filter((x): x is string => typeof x === "string" && x !== "");
  for (const cand of candidates) {
    const mcp = parseAntigravityMcpName(cand, ctx.configuredServers);
    if (mcp) {
      if (mcp.name === "submit_report" && (!ctx.reportServerName || mcp.server === ctx.reportServerName)) {
        if (allowOpt) return { action: "allow", optionId: allowOpt, reason: "OpenDots submit_report 自动放行" };
      }
      return {
        action: "prompt",
        reason: `调用 MCP 工具 ${mcp.server ?? "unknown"}/${mcp.name}`,
        grantsNetwork: false,
        options: singleUse,
      };
    }
  }
  if (rawName === "submit_report" && ctx.reportServerName && allowOpt) {
    return { action: "allow", optionId: allowOpt, reason: "OpenDots submit_report 自动放行" };
  }

  const cwdCanon = resolveCanonicalPath(ctx.cwd, ctx.cwd);
  const rawWriteRoots = ctx.writeRoots.length > 0 ? ctx.writeRoots : ctx.executionKind === "host" ? [] : [ctx.cwd];
  const writeRootsCanon = rawWriteRoots.map((r) => resolveCanonicalPath(r, ctx.cwd));
  const readRootsCanon = [cwdCanon, ...writeRootsCanon];
  const denyReadCanon = ctx.denyRead.map((d) => resolveCanonicalPath(d, ctx.cwd));

  const targetPaths = collectCandidatePaths(tool).map((p) => ({
    raw: p,
    canon: resolveCanonicalPath(p, ctx.cwd),
  }));

  if (targetPaths.some((p) => denyReadCanon.some((d) => isInsideDir(p.canon, d)))) {
    return { action: "deny", optionId: denyOpt, reason: "拒绝访问受保护凭据或系统目录" };
  }

  const lowerName = rawName.toLowerCase();
  const kind = tool.kind?.toLowerCase() ?? null;

  if (WRITE_TOOLS.has(lowerName) || kind === "edit" || kind === "delete" || kind === "move") {
    if (ctx.preset === "read_only") {
      return { action: "deny", optionId: denyOpt, reason: "只读档位禁止修改文件" };
    }
    if (targetPaths.length === 0) {
      return { action: "deny", optionId: denyOpt, reason: "缺少写入目标路径，按默认拒绝处理" };
    }
    if (targetPaths.some((p) => isDotGitPath(p.canon) || p.canon.endsWith(`${sep}.git`))) {
      return { action: "deny", optionId: denyOpt, reason: "禁止写入或修改 .git 目录" };
    }
    const allInWriteRoots = targetPaths.every((p) => writeRootsCanon.some((r) => isInsideDir(p.canon, r)));
    if (!allInWriteRoots) {
      return { action: "deny", optionId: denyOpt, reason: "写入目标超出允许的工作区可写目录" };
    }
    if (ctx.preset === "workspace_write" && allowOpt) {
      return { action: "allow", optionId: allowOpt, reason: "工作区可写范围内修改自动放行" };
    }
    return {
      action: "prompt",
      reason: "请求修改工作区文件",
      grantsNetwork: false,
      options: singleUse,
    };
  }

  if (READ_TOOLS.has(lowerName) || kind === "read" || kind === "search") {
    const insideWorkspace =
      targetPaths.length === 0 || targetPaths.every((p) => readRootsCanon.some((r) => isInsideDir(p.canon, r)));
    if (insideWorkspace && allowOpt) {
      return { action: "allow", optionId: allowOpt, reason: "工作区内只读访问自动放行" };
    }
    return {
      action: "prompt",
      reason: "读取工作区外文件",
      grantsNetwork: false,
      options: singleUse,
    };
  }

  if (WEB_TOOLS.has(lowerName) || kind === "fetch") {
    if (!ctx.network) {
      return { action: "deny", optionId: denyOpt, reason: "当前 Agent 未开启联网，拒绝网页/网络工具" };
    }
    if (ctx.preset === "ask" || !allowOpt) {
      return {
        action: "prompt",
        reason: "请求访问联网工具",
        grantsNetwork: true,
        options: singleUse,
      };
    }
    return { action: "allow", optionId: allowOpt, reason: "已开启联网，允许网页检索工具" };
  }

  if (COMMAND_TOOLS.has(lowerName) || kind === "execute") {
    if (ctx.preset === "read_only") {
      return { action: "deny", optionId: denyOpt, reason: "只读档位禁止执行终端命令" };
    }
    if (ctx.preset === "workspace_write" && ctx.sandboxActive && ctx.network && allowOpt) {
      return { action: "allow", optionId: allowOpt, reason: "已开启系统沙箱与联网，允许沙箱内命令" };
    }
    return {
      action: "prompt",
      reason: ctx.sandboxActive ? "请求执行命令" : "未检测到可用系统沙箱，执行命令需人工审批",
      grantsNetwork: !ctx.network,
      options: singleUse,
    };
  }

  if (kind === "think" && allowOpt) {
    return { action: "allow", optionId: allowOpt, reason: "内部思考步骤自动放行" };
  }

  if (ctx.preset === "read_only") {
    return { action: "deny", optionId: denyOpt, reason: `只读档位拒绝未分类工具：${rawName || "unknown"}` };
  }

  return {
    action: "prompt",
    reason: `请求运行工具 ${rawName || "unknown"}`,
    grantsNetwork: !ctx.network,
    options: singleUse,
  };
}
