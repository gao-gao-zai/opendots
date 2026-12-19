// SPDX-License-Identifier: GPL-3.0-or-later
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { ToolError } from "./protocol.ts";
import { checkAbort, checkPath, errorCode, type FilePolicy } from "./files-policy.ts";

export interface WalkState { visited: number; truncated: boolean }
export interface WalkEntry { path: string; type: "file" | "directory" | "symlink" | "other" }
export interface WalkOptions {
  /** Search-only filters are checked before yielding or descending. */
  filter?: (entry: WalkEntry) => boolean | Promise<boolean>;
  onDirectory?: (path: string) => Promise<void>;
  skipLinks?: boolean;
}
export const MAX_WALK_ENTRIES = 10_000;

export async function* walkFiles(input: string, depth: number, policy: FilePolicy, state: WalkState, signal?: AbortSignal, options: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const base = await checkPath(input, policy);
  if (options.skipLinks) {
    const same = process.platform === "win32" ? base.toLowerCase() === input.toLowerCase() : base === input;
    if (!same || (await lstat(input)).isSymbolicLink()) throw new ToolError("invalid_path", "搜索不能遍历符号链接或 junction");
  }
  await options.onDirectory?.(base);
  const directory = await opendir(base);
  // 异步迭代器在正常结束和调用者提前退出时都会关闭目录句柄。
  for await (const entry of directory) {
    checkAbort(signal);
    if (++state.visited > MAX_WALK_ENTRIES) { state.truncated = true; return; }
    const path = join(base, entry.name);
    if (options.skipLinks && entry.isSymbolicLink()) continue;
    try {
      const checked = await checkPath(path, policy);
      if (options.skipLinks) {
        const same = process.platform === "win32" ? checked.toLowerCase() === path.toLowerCase() : checked === path;
        if (!same || (await lstat(path)).isSymbolicLink()) continue;
      }
    }
    catch (error) {
      if (error instanceof ToolError && ["permission_denied", "invalid_path"].includes(error.code)) continue;
      if (["ENOENT", "EACCES", "ELOOP"].includes(errorCode(error) ?? "")) continue;
      throw error;
    }
    const type = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other";
    if (options.filter && !(await options.filter({ path, type }))) continue;
    yield { path, type };
    // 永不递归符号链接目录，既避免循环，也避免无意扩大搜索范围。
    if (type === "directory" && depth > 1) {
      try { yield* walkFiles(path, depth - 1, policy, state, signal, options); }
      catch (error) {
        if (!["ENOENT", "EACCES", "ELOOP", "ENOTDIR"].includes(errorCode(error) ?? "") && !(error instanceof ToolError && ["permission_denied", "invalid_path"].includes(error.code))) throw error;
      }
    }
    if (state.truncated) return;
  }
}
