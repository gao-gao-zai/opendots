// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_READ_BYTES, MAX_WRITE_BYTES, ToolError, integerArg, stringArg, type FileToolName, type ToolHostConfig } from "./protocol.ts";
import { resolveConfigPath, checkAbort, checkPath, createPolicy, decodeText, errorCode, openTextCandidate, readBounded, type FilePolicy } from "./files-policy.ts";
import { walkFiles, type WalkEntry, type WalkState } from "./files-walk.ts";
import { grepFiles } from "./files-grep.ts";
import { findFiles } from "./files-search.ts";
import { applyTextEdits, makeTextDiff } from "./text-edit.ts";
import { preparePatch, type PatchFileResult } from "./files-patch.ts";

export const READ_SCAN_BYTES = 8 * 1024 * 1024;
type FileSnapshot = Pick<Awaited<ReturnType<typeof readBounded>>, "info">;

async function readPage(input: string, args: Record<string, unknown>, policy: FilePolicy, signal?: AbortSignal) {
  const startLine = integerArg(args, "startLine", 1, 1, 1_000_000);
  const maxLines = integerArg(args, "maxLines", 200, 1, 2000);
  const opened = await openTextCandidate(input, policy, signal);
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const output: Buffer[] = [];
    let offset = 0;
    let line = 1;
    let bytes = 0;
    let boundary = true;
    let done = false;
    while (!done && offset < READ_SCAN_BYTES) {
      checkAbort(signal);
      const { bytesRead } = await opened.file.read(buffer, 0, Math.min(buffer.length, READ_SCAN_BYTES - offset), offset);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      if (chunk.includes(0)) throw new ToolError("binary_file", "文件是二进制内容");
      let cursor = 0;
      while (cursor < chunk.length) {
        const newline = chunk.indexOf(10, cursor);
        const end = newline < 0 ? chunk.length : newline + 1;
        if (line >= startLine) {
          const take = Math.min(end - cursor, MAX_READ_BYTES - bytes);
          output.push(Buffer.from(chunk.subarray(cursor, cursor + take)));
          bytes += take;
          boundary = newline >= 0 && cursor + take === end;
          if (take < end - cursor || bytes === MAX_READ_BYTES || (boundary && line - startLine + 1 === maxLines)) {
            offset += cursor + take;
            if (boundary) line++;
            done = true;
            break;
          }
        }
        cursor = end;
        if (newline >= 0) line++;
      }
      if (!done) offset += bytesRead;
    }
    if (!done && offset === READ_SCAN_BYTES && offset < opened.info.size) throw new ToolError("limit_exceeded", "读取起始行超出文件扫描上限");
    const truncated = offset < opened.info.size;
    const collected = Buffer.concat(output);
    let text: string;
    if (truncated && !boundary) {
      // 字节上限可能切在 UTF-8 字符中间；流式解码不输出尾部不完整的字符。
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(collected, { stream: true }); }
      catch { throw new ToolError("binary_file", "文件不是有效的 UTF-8 文本"); }
    } else text = decodeText(collected);
    return { path: opened.path, text, startLine, nextLine: truncated && boundary ? line : null, truncated };
  } finally { await opened.file.close(); }
}

async function verifyExpected(path: string, expected: FileSnapshot | null) {
  if (expected === null) {
    try { await lstat(path); }
    catch (error) { if (errorCode(error) === "ENOENT") return; throw error; }
    throw new ToolError("path_changed", "写入前目标已出现，请重新读取");
  }
  const current = await lstat(path);
  if (!current.isFile() || current.nlink > 1 || current.dev !== expected.info.dev || current.ino !== expected.info.ino || current.size !== expected.info.size || current.mtimeMs !== expected.info.mtimeMs || current.ctimeMs !== expected.info.ctimeMs) {
    throw new ToolError("path_changed", "编辑期间文件已变化，请重新读取");
  }
}

async function inspectWriteFile(input: string, policy: FilePolicy, signal?: AbortSignal): Promise<{ snapshot: FileSnapshot | null; text: string | null }> {
  try {
    const opened = await openTextCandidate(input, policy, signal);
    try {
      const snapshot = { info: opened.info };
      // Overwriting a large or binary target is still allowed. Its old content
      // is never copied into a diff; identity checks still guard replacement.
      if (opened.info.size > MAX_WRITE_BYTES) return { snapshot, text: null };
      const buffer = Buffer.alloc(opened.info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        checkAbort(signal);
        const { bytesRead } = await opened.file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== opened.info.size) throw new ToolError("path_changed", "读取旧文件期间大小发生变化");
      try { return { snapshot, text: decodeText(buffer.subarray(0, length), true) }; }
      catch (error) { if (error instanceof ToolError && error.code === "binary_file") return { snapshot, text: null }; throw error; }
    } finally { await opened.file.close(); }
  } catch (error) { if (errorCode(error) === "ENOENT") return { snapshot: null, text: "" }; throw error; }
}

async function atomicWrite(input: string, content: string, policy: FilePolicy, signal?: AbortSignal, expected?: FileSnapshot | null) {
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_WRITE_BYTES) throw new ToolError("limit_exceeded", "写入内容不能超过 1 MiB");
  checkAbort(signal);
  const path = await checkPath(input, policy, true);
  const parent = dirname(path);
  // 仅创建文件，要求父目录已存在；不递归 mkdir，避免穿过后来出现的目录软链接。
  if (!(await stat(parent)).isDirectory()) throw new ToolError("invalid_path", "父目录不是目录");
  const temporary = join(parent, `.opendots-write-${randomUUID()}.tmp`);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    let mode = 0o600;
    try {
      const current = await lstat(path);
      if (!current.isFile()) throw new ToolError("invalid_path", "目标不是普通文件");
      mode = current.mode & 0o777;
    } catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
    await checkPath(temporary, policy, true);
    file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    await file.writeFile(content, { encoding: "utf8", signal });
    await file.chmod(mode);
    await file.sync();
    await file.close();
    file = undefined;
    checkAbort(signal);
    if (await checkPath(input, policy, true) !== path || await resolveConfigPath(policy.config, parent) !== parent) throw new ToolError("path_changed", "写入前路径发生变化，请重试");
    if (expected !== undefined) await verifyExpected(path, expected);
    await rename(temporary, path);
    return { path, bytes };
  } catch (error) {
    checkAbort(signal);
    throw error;
  } finally {
    await file?.close();
    await rm(temporary, { force: true });
  }
}

/** Only patch Add/Move creates parents; each new component goes through policy checks. */
async function ensureParents(path: string, policy: FilePolicy, signal?: AbortSignal): Promise<void> {
  const parent = dirname(path);
  const checked = await checkPath(parent, policy, true);
  try {
    if (!(await lstat(checked)).isDirectory()) throw new ToolError("invalid_path", "patch 父路径不是普通目录");
    return;
  } catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
  if (dirname(parent) === parent) throw new ToolError("invalid_path", "无法创建 patch 父目录");
  await ensureParents(parent, policy, signal);
  checkAbort(signal);
  if (await checkPath(parent, policy, true) !== checked) throw new ToolError("path_changed", "创建目录前路径发生变化");
  try { await mkdir(checked, { mode: 0o700 }); }
  catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  if (!(await lstat(checked)).isDirectory() || await checkPath(parent, policy, true) !== checked) throw new ToolError("path_changed", "patch 父目录发生变化");
}

async function executePatch(args: Record<string, unknown>, policy: FilePolicy, signal?: AbortSignal) {
  const plan = await preparePatch(args, policy, signal);
  const files: PatchFileResult[] = [];
  try {
    for (const entry of plan.operations) {
      checkAbort(signal);
      if (await checkPath(entry.path, policy, true) !== entry.path || await checkPath(entry.target, policy, true) !== entry.target) throw new ToolError("path_changed", "patch 目标路径发生变化");
      await verifyExpected(entry.path, entry.before);
      if (entry.operation.kind !== "delete") {
        if (entry.operation.kind === "add" || entry.operation.moveTo) await ensureParents(entry.target, policy, signal);
        await atomicWrite(entry.target, entry.content, policy, signal, entry.operation.moveTo ? null : entry.before);
        // Record committed target before a move's source deletion can fail.
        if (entry.operation.moveTo) files.push(entry.result[1]!);
      }
      if (entry.operation.kind === "delete" || entry.operation.moveTo) {
        checkAbort(signal);
        if (await checkPath(entry.path, policy, true) !== entry.path) throw new ToolError("path_changed", "删除前 patch 路径发生变化");
        await verifyExpected(entry.path, entry.before);
        await unlink(entry.path);
      }
      files.push(...(entry.operation.moveTo ? [entry.result[0]!] : entry.result));
    }
    return { files, atomic: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Per-file atomic writes are not a cross-file transaction. Never conceal progress.
    throw new ToolError(files.length ? "patch_partial" : error instanceof ToolError ? error.code : "patch_failed", `${message}；已完成文件：${JSON.stringify(files.map(file => ({ path: file.path, kind: file.kind })))}。多文件 patch 不保证整体原子性。`);
  }
}

/** 路径相对于 root；审批只由上层处理，工具参数中的 approved 没有效果。 */
export function createFileTools(config: ToolHostConfig) {
  return {
    async check(name: FileToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
      checkAbort(signal);
      const policy = await createPolicy(config);
      if (name === "patch") { await preparePatch(args, policy, signal); return; }
      const input = stringArg(args, "path", ["list", "grep", "find"].includes(name) ? "." : undefined);
      await checkPath(input, policy, name === "write" || name === "edit");
      if (name === "edit") {
        const file = await readBounded(input, policy, MAX_WRITE_BYTES, signal);
        applyTextEdits(decodeText(file.bytes, true), args);
      } else if (name === "write") {
        if (Buffer.byteLength(stringArg(args, "content")) > MAX_WRITE_BYTES) throw new ToolError("limit_exceeded", "写入内容不能超过 1 MiB");
        await inspectWriteFile(input, policy, signal);
      }
    },
    async call(name: FileToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
      checkAbort(signal);
      const policy = await createPolicy(config);
      if (name === "patch") return executePatch(args, policy, signal);
      const input = stringArg(args, "path", name === "list" || name === "grep" || name === "find" ? "." : undefined);
      switch (name) {
        case "read": return readPage(input, args, policy, signal);
        case "list": {
          const depth = integerArg(args, "depth", 1, 1, 16);
          const limit = integerArg(args, "limit", 200, 1, 1000);
          const state: WalkState = { visited: 0, truncated: false };
          const entries: WalkEntry[] = [];
          let bytes = 0;
          for await (const entry of walkFiles(input, depth, policy, state, signal)) {
            bytes += Buffer.byteLength(entry.path) + 48;
            if (entries.length === limit || bytes > MAX_READ_BYTES) { state.truncated = true; break; }
            entries.push(entry);
          }
          return { path: await checkPath(input, policy), entries, truncated: state.truncated };
        }
        case "grep": return grepFiles(input, args, policy, signal);
        case "find": return findFiles(input, args, policy, signal);
        case "write": {
          await checkPath(input, policy, true);
          const before = await inspectWriteFile(input, policy, signal);
          const content = stringArg(args, "content");
          const diff = before.text === null ? { diff: "…（旧文件超过 1 MiB 或不是 UTF-8 文本，diff 已省略）\n", diffTruncated: true, firstChangedLine: null } : makeTextDiff(before.text, content);
          return { ...await atomicWrite(input, content, policy, signal, before.snapshot), ...diff, kind: before.snapshot ? "update" : "add" };
        }
        case "edit": {
          await checkPath(input, policy, true);
          const file = await readBounded(input, policy, MAX_WRITE_BYTES, signal);
          const edit = applyTextEdits(decodeText(file.bytes, true), args);
          const { content, ...diff } = edit;
          return { ...await atomicWrite(input, content, policy, signal, file), ...diff, kind: "update" };
        }
        default: throw new ToolError("unknown_tool", "未知文件工具");
      }
    },
  };
}
