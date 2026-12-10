// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_READ_BYTES, MAX_WRITE_BYTES, ToolError, integerArg, stringArg, type FileToolName, type ToolHostConfig } from "./protocol.ts";
import { canonicalPath, checkAbort, checkPath, createPolicy, decodeText, errorCode, openTextCandidate, readBounded, type FilePolicy } from "./files-policy.ts";
import { walkFiles, type WalkEntry, type WalkState } from "./files-walk.ts";
import { grepFiles } from "./files-grep.ts";

export const READ_SCAN_BYTES = 8 * 1024 * 1024;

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

async function atomicWrite(input: string, content: string, policy: FilePolicy, signal?: AbortSignal, expected?: Awaited<ReturnType<typeof readBounded>>) {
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
    if (await checkPath(input, policy, true) !== path || await canonicalPath(parent) !== parent) throw new ToolError("path_changed", "写入前路径发生变化，请重试");
    if (expected) {
      const current = await stat(path);
      if (current.dev !== expected.info.dev || current.ino !== expected.info.ino || current.size !== expected.info.size || current.mtimeMs !== expected.info.mtimeMs) {
        throw new ToolError("path_changed", "编辑期间文件已变化，请重新读取");
      }
    }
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

/** 路径相对于 root；审批只由上层处理，工具参数中的 approved 没有效果。 */
export function createFileTools(config: ToolHostConfig) {
  return {
    async call(name: FileToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
      checkAbort(signal);
      const policy = await createPolicy(config);
      const input = stringArg(args, "path", name === "list" || name === "grep" ? "." : undefined);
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
        case "write": return atomicWrite(input, stringArg(args, "content"), policy, signal);
        case "edit": {
          await checkPath(input, policy, true);
          const oldText = stringArg(args, "oldText");
          const newText = stringArg(args, "newText");
          if (!oldText) throw new ToolError("invalid_params", "oldText 不能为空");
          const file = await readBounded(input, policy, MAX_WRITE_BYTES, signal);
          const text = decodeText(file.bytes);
          const index = text.indexOf(oldText);
          if (index < 0) throw new ToolError("edit_not_found", "旧文本没有命中");
          if (text.indexOf(oldText, index + 1) >= 0) throw new ToolError("edit_not_unique", "旧文本不唯一");
          return atomicWrite(input, text.slice(0, index) + newText + text.slice(index + oldText.length), policy, signal, file);
        }
        default: throw new ToolError("unknown_tool", "未知文件工具");
      }
    },
  };
}
