// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { compareVersions } from "@opendots/adapter-acp";

export const ANTIGRAVITY_TESTED_VERSION = "1.5.25";
export const ANTIGRAVITY_BINARY_NAME = "agy";

export class AntigravityBinaryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AntigravityBinaryNotFoundError";
  }
}

export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
}

/** Resolve the `agy` CLI executable path across Windows and POSIX standard locations. */
export function resolveAgyBinary(explicit?: string | null, opts: ResolveBinaryOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const { delimiter, isAbsolute, join } = platform === "win32" ? win32 : posix;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;

  const trimmed = explicit?.trim() ?? "";
  if (trimmed !== "") {
    if (!exists(trimmed) && (isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\"))) {
      throw new AntigravityBinaryNotFoundError(`找不到指定的 Antigravity CLI：${trimmed}`);
    }
    return trimmed;
  }

  const candidates: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? (env.USERPROFILE ? join(env.USERPROFILE, "AppData", "Local") : "");
    if (localAppData) candidates.push(join(localAppData, "agy", "bin", "agy.exe"));
    if (env.ProgramFiles) candidates.push(join(env.ProgramFiles, "agy", "bin", "agy.exe"));
    const pathEntries = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(join(dir, "agy.exe"), join(dir, "agy.cmd"), join(dir, "agy"));
    }
  } else {
    const pathEntries = (env.PATH ?? "").split(delimiter).filter(Boolean);
    for (const dir of pathEntries) candidates.push(join(dir, "agy"));
    if (env.HOME) candidates.push(join(env.HOME, ".local", "bin", "agy"));
    candidates.push("/usr/local/bin/agy", "/opt/homebrew/bin/agy");
  }

  for (const c of candidates) {
    if (exists(c)) return c;
  }
  throw new AntigravityBinaryNotFoundError("未安装或找不到 `agy` 可执行文件；请在设置中填写路径或先安装 Google Antigravity CLI");
}

/** Return an advisory notice when detected CLI version differs from the tested baseline. */
export function antigravityVersionMessage(version: string | null): string | null {
  if (!version) return null;
  const cmp = compareVersions(version, ANTIGRAVITY_TESTED_VERSION);
  if (cmp === 0) return null;
  if (cmp < 0) return `Antigravity CLI ${version} 低于测试过的 ${ANTIGRAVITY_TESTED_VERSION}，部分功能可能行为不同`;
  return `Antigravity CLI ${version} 高于测试过的 ${ANTIGRAVITY_TESTED_VERSION}，行为未经完整回归验证`;
}
