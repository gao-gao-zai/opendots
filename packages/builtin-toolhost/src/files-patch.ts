// SPDX-License-Identifier: GPL-3.0-or-later
import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { checkAbort, checkPath, decodeText, errorCode, readBounded, type FilePolicy } from "./files-policy.ts";
import { MAX_WRITE_BYTES, ToolError, stringArg } from "./protocol.ts";
import { makeTextDiff } from "./text-edit.ts";

const MAX_PATCH_FILES = 32;
const MAX_PATCH_TOTAL_BYTES = 4 * MAX_WRITE_BYTES;
interface PatchLine { kind: " " | "+" | "-"; text: string }
interface Hunk { lines: PatchLine[]; endOfFile: boolean }
export interface PatchOperation { kind: "add" | "update" | "delete"; path: string; moveTo?: string; content?: string; hunks?: Hunk[] }
export interface PatchFileResult { path: string; kind: "add" | "update" | "delete"; diff: string; diffTruncated: boolean; bytes: number }
export interface PreparedPatch {
  operations: Array<{ operation: PatchOperation; path: string; target: string; before: Awaited<ReturnType<typeof readBounded>> | null; content: string; result: PatchFileResult[] }>;
}

function patchPath(value: string): string {
  // Patch paths always name workspace-relative files, on every host OS.
  if (!value || value.includes("\0") || /[:\\]/.test(value) || isAbsolute(value) || value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new ToolError("invalid_params", "patch 路径必须是无跳转的工作区相对路径，使用 / 分隔");
  }
  return value;
}

export function parsePatch(patch: string): PatchOperation[] {
  if (Buffer.byteLength(patch) > MAX_WRITE_BYTES) throw new ToolError("limit_exceeded", "patch 不能超过 1 MiB");
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") throw new ToolError("invalid_params", "patch 必须以 *** Begin Patch 和 *** End Patch 包围");
  const operations: PatchOperation[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const header = lines[cursor++]!;
    const match = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(header);
    if (!match) throw new ToolError("invalid_params", "无效 patch 文件头");
    const kind = match[1]!.toLowerCase() as PatchOperation["kind"];
    const operation: PatchOperation = { kind, path: patchPath(match[2]!) };
    if (operations.length === MAX_PATCH_FILES) throw new ToolError("limit_exceeded", "patch 最多修改 32 个文件");
    if (kind === "add") {
      const content: string[] = [];
      while (cursor < lines.length && !lines[cursor]!.startsWith("*** ")) {
        const line = lines[cursor++]!;
        if (!line.startsWith("+")) throw new ToolError("invalid_params", "Add File 的每行必须以 + 开头");
        content.push(line.slice(1));
      }
      operation.content = content.length ? `${content.join("\n")}\n` : "";
    } else if (kind === "update") {
      if (lines[cursor]?.startsWith("*** Move to: ")) operation.moveTo = patchPath(lines[cursor++]!.slice(13));
      operation.hunks = [];
      while (cursor < lines.length && (lines[cursor] === "@@" || lines[cursor]!.startsWith("@@ "))) {
        cursor++;
        const hunk: Hunk = { lines: [], endOfFile: false };
        while (cursor < lines.length && !lines[cursor]!.startsWith("*** ") && !lines[cursor]!.startsWith("@@")) {
          const line = lines[cursor++]!;
          const prefix = line[0];
          if (prefix !== " " && prefix !== "+" && prefix !== "-") throw new ToolError("invalid_params", "patch 内容行必须以空格、+ 或 - 开头");
          hunk.lines.push({ kind: prefix, text: line.slice(1) });
        }
        if (!hunk.lines.some(line => line.kind !== " ")) throw new ToolError("invalid_params", "patch 区块必须含有修改");
        if (lines[cursor] === "*** End of File") { hunk.endOfFile = true; cursor++; }
        operation.hunks.push(hunk);
      }
      if (!operation.hunks.length && !operation.moveTo) throw new ToolError("invalid_params", "Update File 缺少修改区块");
    }
    operations.push(operation);
  }
  if (!operations.length) throw new ToolError("invalid_params", "patch 不能为空");
  return operations;
}

function applyHunks(original: string, hunks: Hunk[]): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = bom ? original.slice(1) : original;
  const raw = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const source = raw.map(line => ({ text: line.replace(/\r?\n$/, ""), eol: line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "" }));
  const fallback = source.find(line => line.eol)?.eol || "\n";
  const changes: Array<{ start: number; count: number; replacement: typeof source }> = [];
  let comparisons = 0;
  for (const hunk of hunks) {
    const old = hunk.lines.filter(line => line.kind !== "+").map(line => line.text);
    const hits: number[] = [];
    if (!old.length) {
      if (source.length) throw new ToolError("edit_not_unique", "无上下文的插入仅适用于空文件");
      hits.push(0);
    } else {
      for (let index = 0; index <= source.length - old.length; index++) {
        if (hunk.endOfFile && index + old.length !== source.length) continue;
        if (old.every((line, offset) => {
          if (++comparisons > 8_000_000) throw new ToolError("limit_exceeded", "patch 区块匹配超过计算上限，请缩小修改范围");
          return source[index + offset]!.text === line;
        })) hits.push(index);
        if (hits.length > 1) break;
      }
    }
    if (hits.length !== 1) throw new ToolError(hits.length ? "edit_not_unique" : "edit_not_found", hits.length ? "patch 区块匹配不唯一，请补充上下文" : "patch 区块没有命中原文件");
    const start = hits[0]!;
    const end = start + old.length;
    if (changes.some(change => start < change.start + change.count && end > change.start || start === change.start)) throw new ToolError("edit_overlap", "patch 区块互相重叠");
    const eol = source.slice(start, end).find(line => line.eol)?.eol || source[start - 1]?.eol || fallback;
    const replacement: typeof source = [];
    let originalLine = start;
    for (const line of hunk.lines) {
      if (line.kind === " ") replacement.push({ ...source[originalLine++]! });
      else if (line.kind === "-") originalLine++;
      else replacement.push({ text: line.text, eol });
    }
    if (end === source.length && replacement.length && source.length) replacement[replacement.length - 1]!.eol = source.at(-1)!.eol;
    changes.push({ start, count: old.length, replacement });
  }
  const output = [...source];
  for (const change of changes.sort((a, b) => b.start - a.start)) output.splice(change.start, change.count, ...change.replacement);
  return bom + output.map((line, index) => line.text + (index < output.length - 1 ? line.eol || fallback : line.eol)).join("");
}

async function requireAbsent(path: string): Promise<void> {
  try { await lstat(path); }
  catch (error) { if (errorCode(error) === "ENOENT") return; throw error; }
  throw new ToolError("path_exists", "patch 新增或移动的目标已存在");
}

/** Read-only preflight. Execution must repeat all policy and identity checks. */
export async function preparePatch(args: Record<string, unknown>, policy: FilePolicy, signal?: AbortSignal): Promise<PreparedPatch> {
  const parsed = parsePatch(stringArg(args, "patch"));
  if (policy.config.privateWindowsPaths && parsed.some(operation => operation.kind === "delete" || operation.moveTo)) {
    throw new ToolError("permission_denied", "Windows 私有工作副本暂不支持删除或移动回写；patch 未执行任何写入");
  }
  const operations: PreparedPatch["operations"] = [];
  const seen: string[] = [];
  let total = 0;
  for (const operation of parsed) {
    checkAbort(signal);
    const path = await checkPath(operation.path, policy, true);
    const target = operation.moveTo ? await checkPath(operation.moveTo, policy, true) : path;
    if ((operation.kind === "delete" || operation.moveTo) && (await lstat(resolve(policy.config.root, operation.path))).isSymbolicLink()) {
      throw new ToolError("invalid_path", "patch 不删除或移动符号链接，请使用普通文件路径");
    }
    for (const candidate of operation.moveTo ? [path, target] : [path]) {
      for (const previous of seen) {
        const delta = relative(previous, candidate);
        const reverse = relative(candidate, previous);
        const nested = (value: string) => value !== "" && !isAbsolute(value) && value !== ".." && !value.startsWith(`..${sep}`);
        if (!delta || nested(delta) || nested(reverse)) throw new ToolError("invalid_params", "patch 的目标重复、互为别名或存在父子冲突");
      }
      seen.push(candidate);
    }
    let before: Awaited<ReturnType<typeof readBounded>> | null = null;
    if (operation.kind === "add") await requireAbsent(path);
    else before = await readBounded(path, policy, MAX_WRITE_BYTES, signal);
    if (operation.moveTo) await requireAbsent(target);
    const previous = before ? decodeText(before.bytes, true) : "";
    const content = operation.kind === "add" ? operation.content! : operation.kind === "delete" ? "" : applyHunks(previous, operation.hunks!);
    const bytes = Buffer.byteLength(content);
    total += bytes + (before?.bytes.length ?? 0);
    if (bytes > MAX_WRITE_BYTES || total > MAX_PATCH_TOTAL_BYTES) throw new ToolError("limit_exceeded", "patch 单文件上限 1 MiB，总处理量上限 4 MiB");
    const diff = makeTextDiff(previous, content);
    const result: PatchFileResult[] = operation.moveTo
      ? [{ path, kind: "delete", bytes: 0, ...makeTextDiff(previous, "") }, { path: target, kind: "add", bytes, ...makeTextDiff("", content) }]
      : [{ path, kind: operation.kind, bytes, diff: diff.diff, diffTruncated: diff.diffTruncated }];
    operations.push({ operation, path, target, before, content, result });
  }
  return { operations };
}
