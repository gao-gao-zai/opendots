// SPDX-License-Identifier: GPL-3.0-or-later
// The broker binds these private roots before starting the Windows sandbox.
// File tools inspect only these anchors and their descendants, without querying
// protected ancestors. OS containment remains the final boundary for races.
import { lstat } from "node:fs/promises";
import path from "node:path";
import { ToolError, type ToolHostConfig } from "./protocol.ts";

const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(?:\.|$)/i;

function checkedComponents(value: string, dots: boolean): void {
  for (const part of value.split("\\")) {
    if (dots && (part === "." || part === "..")) continue;
    // Tilde names are refused because querying NTFS 8.3 aliases would require
    // canonicalization outside the broker-bound anchor.
    // eslint-disable-next-line no-control-regex -- Reject Windows aliases, ADS and devices.
    if (!part || /[~:<>"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || reserved.test(part)) {
      throw new ToolError("invalid_path", "私有 Windows 路径含短名、设备或歧义组件");
    }
  }
}

export function privateWindowsAbsolutePath(value: string): string {
  if (typeof value !== "string" || value.length > 4096 || !/^[a-z]:[\\/]/i.test(value)) throw new ToolError("invalid_path", "私有 Windows 路径必须是本地盘符绝对路径");
  const normalized = value.replaceAll("/", "\\");
  const rest = normalized.slice(3).replace(/\\$/, "");
  if (rest) checkedComponents(rest, false);
  return normalized.slice(0, 3) + rest;
}

export function privateWindowsContains(root: string, target: string): boolean {
  const suffix = path.win32.relative(root.toLowerCase(), target.toLowerCase());
  return suffix === "" || (!path.win32.isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith("..\\"));
}

export function assertPrivateWindowsMode(config: Pick<ToolHostConfig, "sandboxed" | "network" | "preset">): void {
  if (process.platform !== "win32" || !config.sandboxed || config.network || config.preset === "full_access") {
    throw new ToolError("invalid_params", "私有 Windows 路径仅适用于离线系统沙箱");
  }
}

/** Validate input before normalization can hide device/ADS/short-name spellings. */
export function requestedPrivateWindowsPath(root: string, input: string): string {
  if (typeof input !== "string" || !input || input.length > 4096) throw new ToolError("invalid_path", "私有 Windows 路径无效");
  const normalized = input.replaceAll("/", "\\");
  if (normalized.startsWith("\\") || /^[a-z]:/i.test(normalized) && !/^[a-z]:\\/i.test(normalized)) throw new ToolError("invalid_path", "不能使用网络、设备或盘符相对路径");
  if (/^[a-z]:\\/i.test(normalized)) return privateWindowsAbsolutePath(normalized);
  checkedComponents(normalized.replace(/\\$/, ""), true);
  return privateWindowsAbsolutePath(path.win32.resolve(root, normalized));
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Nearest-existing-parent resolution, never inspecting drive/anchor ancestors. */
export async function resolvePrivateWindowsPath(config: Pick<ToolHostConfig, "root" | "tmpDir" | "sandboxed" | "network" | "preset">, input: string): Promise<string> {
  assertPrivateWindowsMode(config);
  const roots = [privateWindowsAbsolutePath(config.root), privateWindowsAbsolutePath(config.tmpDir)];
  if (roots.some(root => root.length <= 3)) throw new ToolError("invalid_params", "私有 Windows 目录锚点不能是盘符根目录");
  if (privateWindowsContains(roots[0]!, roots[1]!) || privateWindowsContains(roots[1]!, roots[0]!)) throw new ToolError("invalid_params", "私有 Windows 工作区与临时目录不能重叠");
  const requested = requestedPrivateWindowsPath(roots[0]!, input);
  const anchor = roots.find(root => privateWindowsContains(root, requested));
  if (!anchor) throw new ToolError("permission_denied", "路径不在 broker 绑定的私有工作区或临时目录内");
  const anchorInfo = await lstat(anchor);
  if (!anchorInfo.isDirectory() || anchorInfo.isSymbolicLink()) throw new ToolError("path_changed", "私有目录锚点不是原有真实目录");
  const suffix = path.win32.relative(anchor, requested);
  if (!suffix) return anchor;
  const anchored = path.win32.join(anchor, suffix);
  let current = anchor;
  const parts = suffix.split("\\");
  for (let i = 0; i < parts.length; i++) {
    current = path.win32.join(current, parts[i]!);
    let info;
    try { info = await lstat(current); }
    catch (error) { if (missing(error)) return anchored; throw error; }
    if (info.isSymbolicLink()) throw new ToolError("permission_denied", "私有 Windows 路径不能穿过符号链接或 junction");
    if (info.isFile() && info.nlink !== 1) throw new ToolError("permission_denied", "私有 Windows 路径不能使用硬链接文件");
    if (!info.isDirectory() && (!info.isFile() || i < parts.length - 1)) throw new ToolError("invalid_path", "私有 Windows 路径包含特殊文件或非目录父级");
  }
  return anchored;
}
