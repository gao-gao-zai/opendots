// SPDX-License-Identifier: GPL-3.0-or-later
import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { MAX_READ_BYTES, ToolError, integerArg, stringArg } from "./protocol.ts";
import { checkAbort, checkPath, decodeText, errorCode, readBounded, type FilePolicy } from "./files-policy.ts";
import { walkFiles, type WalkState } from "./files-walk.ts";

export const GREP_FILE_BYTES = 1024 * 1024;
export const GREP_TOTAL_BYTES = 8 * 1024 * 1024;
export const GREP_LINE_BYTES = 8192;
export const GREP_TIMEOUT_MS = 2000;

// 仅正则匹配在 worker 中执行。指数回溯不能阻塞宿主处理取消，截止时直接结束该 worker。
const SOURCE = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', ({ text, pattern, flags, limit, lineBytes, outputBytes }) => {
  try {
    const expression = new RegExp(pattern, flags);
    const matches = [];
    let cursor = 0, number = 1, used = 0, truncated = false;
    while (cursor < text.length) {
      const newline = text.indexOf('\\n', cursor);
      const end = newline < 0 ? text.length : newline;
      const raw = Buffer.from(text.slice(cursor, end));
      const lineTruncated = raw.length > lineBytes;
      const line = new TextDecoder('utf-8', { fatal: true }).decode(raw.subarray(0, lineBytes), { stream: true });
      truncated = truncated || lineTruncated;
      if (expression.test(line)) {
        const bytes = Buffer.byteLength(line) + 64;
        if (used + bytes > outputBytes) { truncated = true; break; }
        used += bytes;
        matches.push({ line: number, text: line, lineTruncated });
        if (matches.length >= limit) { truncated = end < text.length || truncated; break; }
      }
      cursor = end + 1;
      number++;
    }
    parentPort.postMessage({ matches, truncated });
  } catch (error) { parentPort.postMessage({ error: String(error.message) }); }
});
`;

interface Match { path: string; line: number; text: string; lineTruncated: boolean }
interface ScanResult { matches: Omit<Match, "path">[]; truncated: boolean; error?: string }

export async function grepFiles(input: string, args: Record<string, unknown>, policy: FilePolicy, signal?: AbortSignal) {
  const pattern = stringArg(args, "pattern");
  const flags = stringArg(args, "flags", "");
  if (pattern.length > 512 || !/^[imu]*$/.test(flags) || new Set(flags).size !== flags.length) {
    throw new ToolError("invalid_params", "正则最长 512 字符，flags 只接受不重复的 i、m、u");
  }
  try { new RegExp(pattern, flags); }
  catch { throw new ToolError("invalid_params", "正则表达式无效"); }
  const depth = integerArg(args, "depth", 8, 1, 16);
  const maxFiles = integerArg(args, "maxFiles", 200, 1, 1000);
  const maxMatches = integerArg(args, "maxMatches", 100, 1, 1000);
  checkAbort(signal);
  const path = await checkPath(input, policy);
  const worker = new Worker(SOURCE, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 32, stackSizeMb: 2 } });
  let failure: ToolError | undefined;
  let rejectPending: ((error: Error) => void) | undefined;
  let finished = false;
  const fail = (error: ToolError) => {
    if (finished) return;
    failure ??= error;
    rejectPending?.(failure);
    void worker.terminate();
  };
  worker.on("error", () => fail(new ToolError("worker_failed", "正则执行进程异常退出")));
  worker.on("exit", () => fail(new ToolError("worker_failed", "正则执行进程已结束")));
  const timer = setTimeout(() => fail(new ToolError("timeout", "正则搜索超时")), GREP_TIMEOUT_MS);
  const onAbort = () => fail(new ToolError("cancelled", "工具调用已取消"));
  signal?.addEventListener("abort", onAbort, { once: true });
  const state: WalkState = { visited: 0, truncated: false };
  const matches: Match[] = [];
  let filesScanned = 0;
  let bytesScanned = 0;
  let outputBytes = 0;
  let skippedFiles = 0;
  let truncated = false;
  try {
    const info = await stat(path);
    if (!info.isDirectory() && !info.isFile()) throw new ToolError("invalid_path", "搜索路径不是普通文件或目录");
    const entries = info.isDirectory() ? walkFiles(path, depth, policy, state, signal) : (async function* () { yield { path, type: "file" as const }; })();
    for await (const entry of entries) {
      checkAbort(signal);
      if (failure) throw failure;
      if (entry.type !== "file") continue;
      if (filesScanned === maxFiles || bytesScanned >= GREP_TOTAL_BYTES) { truncated = true; break; }
      filesScanned++;
      let text: string;
      try {
        const file = await readBounded(entry.path, policy, Math.min(GREP_FILE_BYTES, GREP_TOTAL_BYTES - bytesScanned), signal);
        bytesScanned += file.bytes.length;
        text = decodeText(file.bytes);
      } catch (error) {
        if ((error instanceof ToolError && ["binary_file", "limit_exceeded", "permission_denied", "invalid_path", "path_changed"].includes(error.code)) || ["EACCES", "ENOENT", "ELOOP"].includes(errorCode(error) ?? "")) {
          skippedFiles++;
          truncated = true;
          continue;
        }
        throw error;
      }
      const result = await new Promise<ScanResult>((resolveResult, rejectResult) => {
        if (failure) { rejectResult(failure); return; }
        rejectPending = rejectResult;
        worker.once("message", (result: ScanResult) => { rejectPending = undefined; resolveResult(result); });
        worker.postMessage({ text, pattern, flags, limit: maxMatches - matches.length, lineBytes: GREP_LINE_BYTES, outputBytes: MAX_READ_BYTES - outputBytes });
      });
      if (result.error) throw new ToolError("invalid_params", `无效正则：${result.error}`);
      truncated ||= result.truncated;
      let outputLimited = false;
      for (const match of result.matches) {
        const size = Buffer.byteLength(entry.path) + Buffer.byteLength(match.text) + 64;
        if (outputBytes + size > MAX_READ_BYTES) { truncated = outputLimited = true; break; }
        outputBytes += size;
        matches.push({ path: entry.path, ...match });
      }
      if (matches.length === maxMatches || outputLimited) { truncated = true; break; }
    }
    if (failure) throw failure;
    checkAbort(signal);
    return { path, matches, filesScanned, skippedFiles, truncated: truncated || state.truncated };
  } finally {
    finished = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    rejectPending = undefined;
    await worker.terminate();
  }
}
