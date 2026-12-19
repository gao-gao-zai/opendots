// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ToolError, type ToolHostConfig } from "./protocol.ts";
import { privateWindowsAbsolutePath, requestedPrivateWindowsPath, resolvePrivateWindowsPath } from "./private-windows-paths.ts";

export interface FilePolicy {
  config: ToolHostConfig;
  roots: string[];
  denyRead: string[];
  denyWrite: string[];
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ToolError("cancelled", "工具调用已取消");
}

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

function contains(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

/** 新文件沿最近存在的祖先解析；悬空链接不能被当成普通的新文件。 */
export async function canonicalPath(path: string): Promise<string> {
  let ancestor = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try { return resolve(await realpath(ancestor), ...suffix); }
    catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      try {
        if ((await lstat(ancestor)).isSymbolicLink()) throw new ToolError("invalid_path", "路径包含悬空符号链接");
      } catch (entryError) { if (errorCode(entryError) !== "ENOENT") throw entryError; }
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      suffix.unshift(relative(parent, ancestor));
      ancestor = parent;
    }
  }
}

/** Resolve only paths within the broker-bound Windows anchors. */
export async function resolveConfigPath(config: ToolHostConfig, input: string): Promise<string> {
  return config.privateWindowsPaths === true ? resolvePrivateWindowsPath(config, input) : canonicalPath(input);
}

export async function createPolicy(config: ToolHostConfig): Promise<FilePolicy> {
  if (config.privateWindowsPaths === true) {
    return {
      config,
      roots: await Promise.all([resolveConfigPath(config, config.root), resolveConfigPath(config, config.tmpDir)]),
      // These policy paths can be outside anchors. Refuse lexically; never try
      // to inspect broker control paths or their protected ancestors.
      denyRead: config.denyRead.map(privateWindowsAbsolutePath),
      denyWrite: config.denyWrite.map(privateWindowsAbsolutePath),
    };
  }
  const aliases = async (paths: string[]) => [...new Set((await Promise.all(paths.map(async (path) => [resolve(path), await canonicalPath(path)]))).flat())];
  return {
    config,
    roots: await Promise.all([canonicalPath(config.root), canonicalPath(config.tmpDir), ...(config.hostWorkRoot ? [canonicalPath(config.outputDir)] : [])]),
    denyRead: await aliases(config.denyRead),
    denyWrite: await aliases(config.denyWrite),
  };
}

export async function checkPath(input: string, policy: FilePolicy, writing = false): Promise<string> {
  const requested = policy.config.privateWindowsPaths === true ? requestedPrivateWindowsPath(policy.config.root, input) : resolve(policy.config.root, input);
  if (policy.config.privateWindowsPaths === true && policy.denyRead.some(deny => contains(deny, requested))) throw new ToolError("permission_denied", "此路径不允许读取");
  const path = await resolveConfigPath(policy.config, requested);
  const candidates = [requested, path];
  if (candidates.some((candidate) => policy.denyRead.some((deny) => contains(deny, candidate)))) {
    throw new ToolError("permission_denied", "此路径不允许读取");
  }
  if (writing) {
    if (policy.config.preset === "read_only") throw new ToolError("permission_denied", "只读档位不能写文件");
    if (candidates.some((candidate) => policy.denyWrite.some((deny) => contains(deny, candidate)))) {
      throw new ToolError("permission_denied", "此路径不允许写入");
    }
    if (policy.config.hostWorkRoot && contains(policy.config.hostWorkRoot, path) && !policy.roots.some((root) => contains(root, path))) {
      throw new ToolError("permission_denied", "此路径不属于本次电脑任务工作环境");
    }
    if (policy.config.preset !== "full_access" && !policy.roots.some((root) => contains(root, path))) {
      throw new ToolError("permission_denied", "写入路径不在工作区或私有临时目录内");
    }
  }
  return path;
}

export async function openTextCandidate(input: string, policy: FilePolicy, signal?: AbortSignal) {
  checkAbort(signal);
  const path = await checkPath(input, policy);
  // 非阻塞打开避免 FIFO 等特殊文件占住线程；打开后仍核对类型、路径和 inode。
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new ToolError("invalid_path", "路径不是普通文件");
    // realpath 无法识别硬链接别名；拒绝多链接文件，避免绕过凭据路径的拒绝读取清单。
    if (info.nlink > 1) throw new ToolError("permission_denied", "不能读取带有多个硬链接的文件");
    if (await checkPath(input, policy) !== path) throw new ToolError("path_changed", "读取前路径发生变化，请重试");
    const current = await stat(path);
    if (current.dev !== info.dev || current.ino !== info.ino) throw new ToolError("path_changed", "读取前文件发生变化，请重试");
    checkAbort(signal);
    return { path, file, info };
  } catch (error) { await file.close(); throw error; }
}

export function decodeText(bytes: Uint8Array, preserveBOM = false): string {
  if (bytes.includes(0)) throw new ToolError("binary_file", "文件是二进制内容");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBOM }).decode(bytes); }
  catch { throw new ToolError("binary_file", "文件不是有效的 UTF-8 文本"); }
}

export async function readBounded(input: string, policy: FilePolicy, maximum: number, signal?: AbortSignal) {
  const opened = await openTextCandidate(input, policy, signal);
  try {
    if (opened.info.size > maximum) throw new ToolError("limit_exceeded", "文件大小超过工具上限");
    const buffer = Buffer.alloc(opened.info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      checkAbort(signal);
      const { bytesRead } = await opened.file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== opened.info.size) throw new ToolError("path_changed", "读取期间文件大小发生变化，请重试");
    return { path: opened.path, bytes: buffer.subarray(0, length), info: opened.info };
  } finally { await opened.file.close(); }
}
