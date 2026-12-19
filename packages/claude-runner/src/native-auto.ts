// SPDX-License-Identifier: MIT
// 原生 auto 的前置硬限制。允许的调用仍交给 CLI/classifier；此处从不返回 allow 绕过它。
import fs from "node:fs";
import path from "node:path";
import { ALWAYS_DISALLOWED_TOOLS, reportToolName } from "./options.ts";
import { ASK_USER_QUESTION, DENY_READ_MESSAGE, resolveReal, type PermissionContext } from "./permissions.ts";
import type { SessionOpenParams } from "./protocol.ts";
import { LOCAL_SEARCH_TOOLS, localSearchToolName } from "./local-search-mcp.ts";
import { validateLocalSearch } from "./local-search.ts";

const READ_PATHS: Readonly<Record<string, string>> = { Read: "file_path", NotebookRead: "notebook_path", Glob: "path", Grep: "path", LS: "path" };
const WRITE_PATHS: Readonly<Record<string, string>> = { Write: "file_path", Edit: "file_path", NotebookEdit: "notebook_path" };
const SEARCH_TOOLS = new Set(["Glob", "Grep", "LS"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);

function inside(file: string, dir: string): boolean {
  const normalize = (p: string): string => process.platform === "win32" ? p.toLowerCase() : p;
  const relative = path.relative(normalize(dir), normalize(file));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function real(ctx: PermissionContext, p: string): string {
  return resolveReal(path.resolve(ctx.cwd, p), ctx.realpath);
}

type ResolvePath = (file: string) => string;

/** 复用本轮核对的路径，避免禁读和作用域检查重新跟随文件系统链接。 */
function readDenied(ctx: PermissionContext, file: string, resolve: ResolvePath): boolean {
  const resolved = resolve(file);
  const own = [ctx.tmpDir, ctx.stateDir].filter((directory): directory is string => !!directory).map(resolve);
  return inside(resolved, "/proc") || inside(path.resolve(file), "/proc")
    || ctx.denyRead.some((d) => d && [resolve(d), path.resolve(ctx.cwd, d)].some((forbidden) => inside(resolved, forbidden)
      && !own.some((directory) => inside(resolved, directory) && inside(directory, forbidden) && !inside(forbidden, directory))));
}

/** Windows UNC/扩展设备命名空间在 realpath 前挡住，避免路径核对本身触发 SMB。 */
function networkPath(file: string): boolean {
  const p = file.replaceAll("/", "\\");
  return p.startsWith("\\\\") || /^\\(?:\?\?\\|Device\\(?:Mup|LanmanRedirector|WebDavRedirector)\\)/i.test(p);
}

function parentTraversal(file: string): boolean {
  return file.replaceAll("\\", "/").split("/").includes("..");
}

/** 逐级 lstat，不能先访问含有尚未检查的父链接的完整路径。 */
export interface NativeAutoPathAccess {
  lstat(file: string): Pick<fs.Stats, "isSymbolicLink" | "isDirectory" | "isFile"> | undefined;
}

const LOCAL_PATH_ACCESS: NativeAutoPathAccess = { lstat: (file) => fs.lstatSync(file, { throwIfNoEntry: false }) };
const NETWORK_PATH_DENIAL = "当前智能体未获准联网，不能访问 UNC 或网络设备路径";
const OFFLINE_PATH_DENIAL = "无法安全确认本地路径，断网时平台拒绝执行";
const OFFLINE_LINK_DENIAL = "断网时无法安全跟随符号链接或 junction，平台拒绝执行";
const PARENT_PATH_DENIAL = "断网时不能核实含父目录跳转的原始路径，请使用不含 .. 的明确本地路径";

/**
 * 没有 OS 网络隔离时，断网文件工具保守拒绝全部 symlink/junction，包括本地目标。
 * 只对已逐级核对的现存祖先调用 realpath；新写入路径拼上尚不存在的后缀。
 * 不使用 resolveReal 的宽松失败回退，也不在后续权限核对中再次访问文件系统。
 */
function offlinePathResolver(ctx: PermissionContext, access: NativeAutoPathAccess): ResolvePath {
  const checked = new Map<string, string>();
  return (file) => {
    // POSIX 打开 link/../file 时可能先跟随 link，不能先词法消掉链接分量再检查。
    if (parentTraversal(file)) throw new Error(PARENT_PATH_DENIAL);
    const absolute = path.resolve(ctx.cwd, file);
    const cached = checked.get(absolute);
    if (cached !== undefined) return cached;
    if (networkPath(file) || networkPath(absolute)) throw new Error(NETWORK_PATH_DENIAL);
    const root = path.parse(absolute).root;
    const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
    let existing = root;
    let missingAt = parts.length;
    const check = (entry: ReturnType<NativeAutoPathAccess["lstat"]>, directory: boolean): void => {
      if (!entry) throw new Error(OFFLINE_PATH_DENIAL);
      if (entry.isSymbolicLink()) throw new Error(OFFLINE_LINK_DENIAL);
      if (directory ? !entry.isDirectory() : !entry.isDirectory() && !entry.isFile()) throw new Error(OFFLINE_PATH_DENIAL);
    };
    check(access.lstat(root), true);
    for (let i = 0; i < parts.length; i++) {
      const next = path.join(existing, parts[i]!);
      const entry = access.lstat(next);
      if (!entry) { missingAt = i; break; }
      check(entry, i < parts.length - 1);
      existing = next;
    }
    const resolved = (ctx.realpath ?? fs.realpathSync.native)(existing);
    if (networkPath(resolved)) throw new Error(NETWORK_PATH_DENIAL);
    if (!path.isAbsolute(resolved)) throw new Error(OFFLINE_PATH_DENIAL);
    const result = path.join(resolved, ...parts.slice(missingAt));
    if (networkPath(result)) throw new Error(NETWORK_PATH_DENIAL);
    checked.set(absolute, result);
    return result;
  };
}

/** null 只表示没有越过平台硬边界，仍需 CLI 的原生权限检查。未知工具一律拒绝。 */
export function nativeAutoDenial(p: SessionOpenParams, ctx: PermissionContext, tool: string, input: Record<string, unknown>, access: NativeAutoPathAccess = LOCAL_PATH_ACCESS): string | null {
  if ((ALWAYS_DISALLOWED_TOOLS as readonly string[]).includes(tool) || ["Task", "Agent", "Skill", "TaskStop", "SubagentHandback", "ReportFindings"].includes(tool)) {
    return `平台不允许原生自动审核执行 ${tool}，不能绕过当前智能体的权限和轮次边界`;
  }
  if (tool === ASK_USER_QUESTION || tool === "ToolSearch" || tool === "TodoWrite") return null;
  const search = LOCAL_SEARCH_TOOLS.find((name) => tool === localSearchToolName(name));
  if (search && p.nativeAutoReview && !p.network) {
    try {
      const { __opendots_search_permit: _permit, ...searchInput } = input;
      validateLocalSearch(search, searchInput, ctx);
      return null;
    } catch (e) { return e instanceof Error ? e.message : "无法核对本地搜索参数，拒绝执行"; }
  }
  if (p.mcpServers.some((s) => tool === reportToolName(s.name))) return null;
  const readKey = READ_PATHS[tool];
  const pathKey = readKey ?? WRITE_PATHS[tool];
  let resolve: ResolvePath = (file) => real(ctx, file);
  if (!p.network && pathKey) {
    const candidate = typeof input[pathKey] === "string" ? input[pathKey] as string : ctx.cwd;
    const files = [candidate, ctx.cwd, ctx.tmpDir, ctx.stateDir, ...ctx.denyRead].filter((file): file is string => !!file);
    if (files.some((file) => networkPath(file) || networkPath(path.resolve(ctx.cwd, file)))) return NETWORK_PATH_DENIAL;
    if (files.some(parentTraversal)) return PARENT_PATH_DENIAL;
    // 旧实现仍禁用；同名调用通过 SDK toolAliases 转给平台受控 MCP，不能回退。
    if (SEARCH_TOOLS.has(tool)) return "离线递归搜索必须使用平台 opendots_local_search 工具，不能直接执行原生递归搜索";
    resolve = offlinePathResolver(ctx, access);
    try {
      for (const file of files) resolve(file);
    } catch (e) {
      return e instanceof Error && [NETWORK_PATH_DENIAL, OFFLINE_PATH_DENIAL, OFFLINE_LINK_DENIAL, PARENT_PATH_DENIAL].includes(e.message) ? e.message : OFFLINE_PATH_DENIAL;
    }
  }
  if (readKey) {
    const raw = input[readKey];
    const file = typeof raw === "string" && raw.trim() ? raw : SEARCH_TOOLS.has(tool) && raw === undefined ? ctx.cwd : null;
    if (file === null) return `无法验证 ${tool} 的路径，平台拒绝执行`;
    if (readDenied(ctx, file, resolve)) return DENY_READ_MESSAGE;
    // 搜索目录会递归读取子树；拒绝其包含禁读目录的情况，不能只核对根目录。
    if (SEARCH_TOOLS.has(tool) && [...ctx.denyRead, "/proc"].some((d) => d && inside(resolve(d), resolve(file)))) {
      return "搜索范围包含拒绝读取目录，请把搜索路径缩小到获准目录";
    }
    return null;
  }
  const writeKey = WRITE_PATHS[tool];
  if (writeKey) {
    if (p.preset === "read_only") return "只读档位不能修改文件";
    const file = input[writeKey];
    if (typeof file !== "string" || !file.trim()) return `无法验证 ${tool} 的路径，平台拒绝执行`;
    if (readDenied(ctx, file, resolve)) return DENY_READ_MESSAGE;
    if (p.preset !== "full_access" && ![ctx.cwd, ctx.tmpDir].some((dir) => dir && inside(resolve(file), resolve(dir)))) {
      return "当前档位只允许修改工作目录或私有临时目录中的文件";
    }
    return null;
  }
  if (WEB_TOOLS.has(tool)) return !p.network ? "当前智能体未获准联网" : p.preset === "read_only" ? "只读档位不能执行联网工具" : null;
  if (SHELL_TOOLS.has(tool)) {
    // 这里没有已验证的 OS shell 沙箱，不能靠 classifier 实现路径或联网隔离。
    return p.preset === "full_access" && p.network ? null : "平台尚未验证命令沙箱，当前档位不能自动执行不透明命令；请使用获准的文件工具";
  }
  return `平台无法验证工具 ${tool} 的权限边界，拒绝自动执行`;
}
