// SPDX-License-Identifier: GPL-3.0-or-later
import { lstat, realpath, stat, mkdir } from "node:fs/promises";
import * as path from "node:path";
import { isRecord, integerArg, stringArg, ToolError, TOOLHOST_PROTOCOL_VERSION, type Preset, type ToolHostConfig } from "./protocol.ts";
import { assertPrivateWindowsMode, privateWindowsAbsolutePath, resolvePrivateWindowsPath } from "./private-windows-paths.ts";
import { managedHostLayout } from "./host-layout.ts";

const ENV_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "TEMP", "TMP", "TMPDIR",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "PSMODULEPATH", "GIT_EXEC_PATH", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_TERMINAL_PROMPT",
  "LOCALAPPDATA", "APPDATA",
]);

function absolutePath(value: unknown, name: string): string {
  if (typeof value !== "string" || value.includes("\0") || !path.isAbsolute(value)) throw new ToolError("invalid_params", `${name} 必须是绝对路径`);
  return path.resolve(value);
}
function paths(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > 4096) throw new ToolError("invalid_params", `${name} 必须是最多 4096 项的路径数组`);
  return [...new Set(value.map((v) => absolutePath(v, name)))];
}
function within(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 仅接受平台生成的配置，不读取平台环境或默认凭据。所有静态校验先于创建输出目录。 */
export async function parseToolHostConfig(params: unknown): Promise<ToolHostConfig> {
  if (!isRecord(params) || params.protocolVersion !== TOOLHOST_PROTOCOL_VERSION || !isRecord(params.config)) throw new ToolError("invalid_params", "initialize 需要 protocolVersion:1 和 config");
  const input = params.config;
  const preset = stringArg(input, "preset");
  if (!["read_only", "ask", "workspace_write", "full_access"].includes(preset)) throw new ToolError("invalid_params", "未知权限档位");
  if (typeof input.sandboxed !== "boolean" || typeof input.network !== "boolean") throw new ToolError("invalid_params", "sandboxed、network 必须是布尔值");
  if (input.privateWindowsPaths !== undefined && typeof input.privateWindowsPaths !== "boolean") throw new ToolError("invalid_params", "privateWindowsPaths 必须是布尔值");
  const privateMode = input.privateWindowsPaths === true;
  const checkedPath = (value: unknown, name: string) => privateMode ? privateWindowsAbsolutePath(stringArg({ [name]: value }, name)) : absolutePath(value, name);
  const rootPath = checkedPath(input.root, "root");
  const tmpPath = checkedPath(input.tmpDir, "tmpDir");
  const requestedOutput = checkedPath(input.outputDir, "outputDir");
  const anchors = { root: rootPath, tmpDir: tmpPath, preset: preset as Preset, sandboxed: input.sandboxed, network: input.network };
  if (privateMode) assertPrivateWindowsMode(anchors);
  const resolvePath = privateMode ? (value: string) => resolvePrivateWindowsPath(anchors, value) : realpath;
  const denyRead = paths(input.denyRead, "denyRead");
  const denyWrite = paths(input.denyWrite, "denyWrite");
  const commandTimeoutMs = integerArg(input, "commandTimeoutMs", 600_000, 1, 600_000);
  const maxOutputBytes = integerArg(input, "maxOutputBytes", 8 * 1024 * 1024, 1024, 64 * 1024 * 1024);
  const odjobPath = input.odjobPath === undefined ? undefined : absolutePath(input.odjobPath, "odjobPath");
  if (!isRecord(input.env) || Object.keys(input.env).length > 64) throw new ToolError("invalid_params", "env 必须是环境变量白名单对象");
  const env: Record<string, string> = {};
  const seenNames = new Set<string>();
  for (const [name, value] of Object.entries(input.env)) {
    const upper = name.toUpperCase();
    if (!ENV_NAMES.has(upper) || seenNames.has(upper) || typeof value !== "string" || value.includes("\0") || value.length > 64 * 1024) throw new ToolError("invalid_params", `env 中的 ${name} 不在白名单或格式不对`);
    seenNames.add(upper);
    env[name] = value;
  }
  const root = await resolvePath(rootPath);
  const tmpDir = await resolvePath(tmpPath);
  if (!(await stat(root)).isDirectory() || !(await stat(tmpDir)).isDirectory()) throw new ToolError("invalid_params", "root、tmpDir 必须是已存在的目录");
  if (input.hostWorkRoot !== undefined) {
    if (privateMode || process.platform !== "linux" || input.sandboxed !== true) throw new ToolError("invalid_params", "电脑任务目录需要已验证的 Linux bwrap 沙箱");
    const hostWorkRoot = await realpath(absolutePath(input.hostWorkRoot, "hostWorkRoot"));
    const outputDir = await realpath(requestedOutput);
    if (outputDir !== requestedOutput || !(await lstat(outputDir)).isDirectory() || !managedHostLayout({ root, tmpDir, outputDir, hostWorkRoot })) {
      throw new ToolError("invalid_params", "结果目录不属于当前受管电脑任务工作环境");
    }
    return { root, tmpDir, outputDir, hostWorkRoot, preset: preset as Preset, sandboxed: true, network: input.network, denyRead, denyWrite, env, commandTimeoutMs, maxOutputBytes };
  }
  const outputParent = await resolvePath(path.dirname(requestedOutput));
  if (!within(tmpDir, requestedOutput) || !within(tmpDir, outputParent)) throw new ToolError("invalid_params", "outputDir 必须位于私有 tmpDir 内");
  await mkdir(requestedOutput, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  const outputDir = await resolvePath(requestedOutput);
  if (!within(tmpDir, outputDir) || !(await stat(outputDir)).isDirectory()) throw new ToolError("invalid_params", "outputDir 不能指向私有 tmpDir 外面");
  return { root, tmpDir, outputDir, preset: preset as Preset, sandboxed: input.sandboxed, network: input.network, denyRead, denyWrite, env, commandTimeoutMs, maxOutputBytes, ...(odjobPath ? { odjobPath } : {}), ...(privateMode ? { privateWindowsPaths: true } : {}) };
}
