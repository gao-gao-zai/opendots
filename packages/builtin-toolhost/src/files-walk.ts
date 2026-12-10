// SPDX-License-Identifier: GPL-3.0-or-later
import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { ToolError } from "./protocol.ts";
import { checkAbort, checkPath, errorCode, type FilePolicy } from "./files-policy.ts";

export interface WalkState { visited: number; truncated: boolean }
export interface WalkEntry { path: string; type: "file" | "directory" | "symlink" | "other" }
export const MAX_WALK_ENTRIES = 10_000;

export async function* walkFiles(input: string, depth: number, policy: FilePolicy, state: WalkState, signal?: AbortSignal): AsyncGenerator<WalkEntry> {
  const base = await checkPath(input, policy);
  const directory = await opendir(base);
  // 异步迭代器在正常结束和调用者提前退出时都会关闭目录句柄。
  for await (const entry of directory) {
    checkAbort(signal);
    if (++state.visited > MAX_WALK_ENTRIES) { state.truncated = true; return; }
    const path = join(base, entry.name);
    try { await checkPath(path, policy); }
    catch (error) {
      if (error instanceof ToolError && ["permission_denied", "invalid_path"].includes(error.code)) continue;
      if (["ENOENT", "EACCES", "ELOOP"].includes(errorCode(error) ?? "")) continue;
      throw error;
    }
    const type = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other";
    yield { path, type };
    // 永不递归符号链接目录，既避免循环，也避免无意扩大搜索范围。
    if (type === "directory" && depth > 1) {
      try { yield* walkFiles(path, depth - 1, policy, state, signal); }
      catch (error) {
        if (!["ENOENT", "EACCES"].includes(errorCode(error) ?? "") && !(error instanceof ToolError && error.code === "permission_denied")) throw error;
      }
    }
    if (state.truncated) return;
  }
}
