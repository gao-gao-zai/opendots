// SPDX-License-Identifier: GPL-3.0-or-later
// Pure text transformations: filesystem policy and atomic replacement stay in files.ts.
import { MAX_WRITE_BYTES, ToolError, isRecord, stringArg } from "./protocol.ts";

export const MAX_DIFF_BYTES = 32 * 1024;
const MAX_EDITS = 100;
const DIFF_TRUNCATED = "\n…（diff 已截断）\n";

export interface TextDiff {
  diff: string;
  diffTruncated: boolean;
  firstChangedLine: number | null;
}

interface Edit { oldText: string; newText: string }
interface LocatedEdit extends Edit { start: number; end: number }

function parseEdits(args: Record<string, unknown>): Edit[] {
  let edits: unknown[];
  if (Object.hasOwn(args, "edits")) {
    if (Object.hasOwn(args, "oldText") || Object.hasOwn(args, "newText")) {
      throw new ToolError("invalid_params", "edits 不能与 oldText/newText 混用");
    }
    if (!Array.isArray(args.edits) || args.edits.length < 1 || args.edits.length > MAX_EDITS) {
      throw new ToolError("invalid_params", "edits 必须包含 1～100 项编辑");
    }
    edits = args.edits;
  } else edits = [args];
  return edits.map((value) => {
    if (!isRecord(value)) throw new ToolError("invalid_params", "每项编辑必须是 oldText/newText 对象");
    const oldText = stringArg(value, "oldText");
    const newText = stringArg(value, "newText");
    if (!oldText) throw new ToolError("invalid_params", "oldText 不能为空");
    if (Buffer.byteLength(oldText) > MAX_WRITE_BYTES || Buffer.byteLength(newText) > MAX_WRITE_BYTES) {
      throw new ToolError("limit_exceeded", "单项编辑文本不能超过 1 MiB");
    }
    return { oldText, newText };
  });
}

/** A normalized boundary maps before its CRLF, and after both original bytes. */
function normalizedView(text: string): { text: string; originalOffset: (index: number) => number } {
  const crlf: number[] = [];
  let removed = 0;
  const normalized = text.replace(/\r\n/g, (_match, offset: number) => {
    crlf.push(offset - removed++);
    return "\n";
  });
  return {
    text: normalized,
    originalOffset(index) {
      let low = 0;
      let high = crlf.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (crlf[middle]! < index) low = middle + 1;
        else high = middle;
      }
      return index + low;
    },
  };
}

function replacementText(source: string, edit: LocatedEdit): string {
  const original = source.slice(edit.start, edit.end);
  const endings = original.match(/\r\n|\n/g) ?? [];
  // Prefer this range, then the nearest following line, then the preceding line.
  const following = source.indexOf("\n", edit.start);
  const preceding = source.lastIndexOf("\n", edit.start - 1);
  const nearby = following >= 0 ? following : preceding;
  const fallback = endings[0] ?? (nearby >= 0 && source[nearby - 1] === "\r" ? "\r\n" : "\n");
  let newline = 0;
  return edit.newText.replace(/\r\n|\n/g, () => endings[newline++] ?? fallback);
}

/**
 * Match every edit against the original content, never an earlier edit's output.
 * CRLF is equivalent to LF for matching only; untouched bytes and the BOM survive.
 */
export function applyTextEdits(text: string, args: Record<string, unknown>): TextDiff & { content: string } {
  if (Buffer.byteLength(text) > MAX_WRITE_BYTES) throw new ToolError("limit_exceeded", "编辑文件不能超过 1 MiB");
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = text.slice(bom.length);
  const view = normalizedView(source);
  const edits: LocatedEdit[] = parseEdits(args).map((edit) => {
    const oldText = edit.oldText.replace(/\r\n/g, "\n");
    const start = view.text.indexOf(oldText);
    if (start < 0) throw new ToolError("edit_not_found", "旧文本没有命中");
    if (view.text.indexOf(oldText, start + 1) >= 0) throw new ToolError("edit_not_unique", "旧文本不唯一");
    return { ...edit, start: view.originalOffset(start), end: view.originalOffset(start + oldText.length) };
  }).sort((a, b) => a.start - b.start);
  for (let index = 1; index < edits.length; index++) {
    if (edits[index]!.start < edits[index - 1]!.end) throw new ToolError("edit_overlap", "批量编辑的原始范围重叠");
  }
  const chunks = [bom];
  let cursor = 0;
  let bytes = Buffer.byteLength(bom);
  for (const edit of edits) {
    const unchanged = source.slice(cursor, edit.start);
    const replacement = replacementText(source, edit);
    bytes += Buffer.byteLength(unchanged) + Buffer.byteLength(replacement);
    if (bytes > MAX_WRITE_BYTES) throw new ToolError("limit_exceeded", "编辑结果不能超过 1 MiB");
    chunks.push(unchanged, replacement);
    cursor = edit.end;
  }
  const tail = source.slice(cursor);
  if (bytes + Buffer.byteLength(tail) > MAX_WRITE_BYTES) throw new ToolError("limit_exceeded", "编辑结果不能超过 1 MiB");
  chunks.push(tail);
  const content = chunks.join("");
  return { content, ...makeTextDiff(text, content) };
}

/** A linear-time single unified hunk; its middle is deliberately not an LCS. */
export function makeTextDiff(before: string, after: string): TextDiff {
  if (before === after) return { diff: "", diffTruncated: false, firstChangedLine: null };
  if (Buffer.byteLength(before) > MAX_WRITE_BYTES || Buffer.byteLength(after) > MAX_WRITE_BYTES) {
    return { diff: "…（文件超过 1 MiB，diff 已省略）\n", diffTruncated: true, firstChangedLine: null };
  }
  const oldLines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const newLines = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  const start = Math.max(0, prefix - 3);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + 3);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + 3);
  const oldCount = oldEnd - start;
  const newCount = newEnd - start;
  const budget = MAX_DIFF_BYTES - Buffer.byteLength(DIFF_TRUNCATED);
  const chunks: string[] = [];
  let bytes = 0;
  let truncated = false;
  const append = (value: string): boolean => {
    const buffer = Buffer.from(value);
    if (bytes + buffer.length <= budget) { chunks.push(value); bytes += buffer.length; return true; }
    const remaining = budget - bytes;
    if (remaining > 0) chunks.push(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, remaining), { stream: true }));
    truncated = true;
    return false;
  };
  const appendLine = (prefix: string, line: string): boolean => {
    const hasNewline = line.endsWith("\n");
    const display = hasNewline ? line.replace(/\r?\n$/, "") : line;
    return append(`${prefix}${display}\n`) && (hasNewline || append("\\ No newline at end of file\n"));
  };
  append(`--- before\n+++ after\n@@ -${oldCount ? start + 1 : start},${oldCount} +${newCount ? start + 1 : start},${newCount} @@\n`);
  for (let index = start; index < prefix && !truncated; index++) appendLine(" ", oldLines[index]!);
  for (let index = prefix; index < oldLines.length - suffix && !truncated; index++) appendLine("-", oldLines[index]!);
  for (let index = prefix; index < newLines.length - suffix && !truncated; index++) appendLine("+", newLines[index]!);
  for (let index = oldLines.length - suffix; index < oldEnd && !truncated; index++) appendLine(" ", oldLines[index]!);
  if (truncated) chunks.push(DIFF_TRUNCATED);
  return { diff: chunks.join(""), diffTruncated: truncated, firstChangedLine: prefix + 1 };
}
