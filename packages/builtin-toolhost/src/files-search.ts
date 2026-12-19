// SPDX-License-Identifier: GPL-3.0-or-later
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { MAX_READ_BYTES, ToolError, integerArg, stringArg } from "./protocol.ts";
import { checkAbort, checkPath, decodeText, errorCode, readBounded, type FilePolicy } from "./files-policy.ts";
import { requestedPrivateWindowsPath } from "./private-windows-paths.ts";
import { walkFiles, type WalkEntry, type WalkOptions, type WalkState } from "./files-walk.ts";
import { SEARCH_WORKER_KIND, isSearchWorker, startSearchWorker, type SearchWorkerRequest } from "./files-search-worker.ts";

// In source runs this module is the worker entry; in packaged runs its URL is
// the single toolhost artifact, whose main entry also observes this marker.
if (isSearchWorker) startSearchWorker();

const IGNORE_FILE_BYTES = 64 * 1024;
const IGNORE_TOTAL_BYTES = 256 * 1024;
const MAX_GLOB_LENGTH = 256;
const MAX_GLOBS = 32;
export const SEARCH_FILTER_TIMEOUT_MS = 2000;

interface SearchFilter extends WalkOptions {
  close(): Promise<void>;
  matchesPattern(path: string): Promise<boolean>;
}

class SearchWorkerClient {
  readonly #worker: Worker;
  readonly #signal?: AbortSignal;
  #failure?: ToolError;
  #closed = false;
  #sequence = 0;
  #termination?: Promise<number>;
  #pending?: { id: number; resolve: (value: boolean) => void; reject: (error: ToolError) => void; timer: ReturnType<typeof setTimeout> };
  readonly #abort = (): void => this.#fail(new ToolError("cancelled", "工具调用已取消"));

  constructor(signal?: AbortSignal) {
    checkAbort(signal);
    this.#signal = signal;
    this.#worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: SEARCH_WORKER_KIND },
      // The Windows sandbox grants access to staged files, not their private
      // ancestors. Match the host's module resolution without inheriting
      // unrelated CLI flags (inspectors, preload hooks, test loaders).
      execArgv: process.execArgv.filter(arg => arg === "--preserve-symlinks-main" || arg === "--preserve-symlinks"),
      resourceLimits: { maxOldGenerationSizeMb: 32, stackSizeMb: 2 },
    });
    this.#worker.on("message", (message: { id?: unknown; result?: unknown; error?: unknown }) => {
      const pending = this.#pending;
      if (!pending || message?.id !== pending.id) return;
      clearTimeout(pending.timer);
      this.#pending = undefined;
      if (typeof message.error === "string") pending.reject(new ToolError("invalid_params", `搜索过滤失败：${message.error}`));
      else if (typeof message.result !== "boolean") {
        pending.reject(new ToolError("worker_failed", "搜索过滤器返回无效结果"));
        this.#fail(new ToolError("worker_failed", "搜索过滤器返回无效结果"));
      } else pending.resolve(message.result);
    });
    this.#worker.on("error", () => this.#fail(new ToolError("worker_failed", "搜索过滤进程异常退出")));
    this.#worker.on("exit", () => { if (!this.#closed) this.#fail(new ToolError("worker_failed", "搜索过滤进程已结束")); });
    signal?.addEventListener("abort", this.#abort, { once: true });
    if (signal?.aborted) this.#abort();
  }

  #fail(error: ToolError): void {
    if (this.#closed) return;
    this.#failure ??= error;
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending) { clearTimeout(pending.timer); pending.reject(this.#failure); }
    this.#termination ??= this.#worker.terminate();
  }

  async request(message: SearchWorkerRequest): Promise<boolean> {
    checkAbort(this.#signal);
    if (this.#failure) throw this.#failure;
    if (this.#closed) throw new ToolError("worker_failed", "搜索过滤器已关闭");
    if (this.#pending) throw new ToolError("busy", "前一项搜索过滤尚未结束");
    return new Promise<boolean>((resolveResult, rejectResult) => {
      const id = ++this.#sequence;
      const timer = setTimeout(() => this.#fail(new ToolError("timeout", "搜索过滤超时")), SEARCH_FILTER_TIMEOUT_MS);
      this.#pending = { id, resolve: resolveResult, reject: rejectResult, timer };
      try { this.#worker.postMessage({ ...message, id }); }
      catch { this.#fail(new ToolError("worker_failed", "搜索过滤请求发送失败")); }
    });
  }

  async close(): Promise<void> {
    if (this.#closed) { await this.#termination; return; }
    this.#closed = true;
    this.#signal?.removeEventListener("abort", this.#abort);
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending) { clearTimeout(pending.timer); pending.reject(new ToolError("cancelled", "搜索过滤器已关闭")); }
    this.#termination ??= this.#worker.terminate();
    await this.#termination;
  }
}

function within(base: string, path: string): boolean {
  const suffix = relative(base, path);
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

export function booleanSearchArg(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key] ?? fallback;
  if (typeof value !== "boolean") throw new ToolError("invalid_params", `${key} 必须是布尔值`);
  return value;
}

function glob(value: unknown): string {
  if (typeof value !== "string" || !value || value.includes("\0") || value.length > MAX_GLOB_LENGTH) {
    throw new ToolError("invalid_params", `glob 必须是 1～${MAX_GLOB_LENGTH} 字符的字符串`);
  }
  const pattern = value.replaceAll("\\", "/");
  // Only relative patterns are meaningful, and forbidding nested expansion
  // keeps model-supplied patterns cheap to match in the host process.
  if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern) || pattern.split("/").includes("..") || /[{}]|[!?+*@]\(/.test(pattern)) {
    throw new ToolError("invalid_params", "glob 只接受相对路径、*、**、? 和字符组，不接受花括号或扩展组");
  }
  return pattern.startsWith("./") ? pattern.slice(2) : pattern;
}

function globList(args: Record<string, unknown>, key: string): string[] {
  const values = args[key] ?? [];
  if (!Array.isArray(values) || values.length > MAX_GLOBS) throw new ToolError("invalid_params", `${key} 必须是最多 ${MAX_GLOBS} 项的 glob 数组`);
  return values.map(glob);
}

/** Search never follows an explicitly supplied symlink or junction either. */
export async function resolveSearchPath(input: string, policy: FilePolicy): Promise<string> {
  const requested = policy.config.privateWindowsPaths === true
    ? requestedPrivateWindowsPath(policy.config.root, input)
    : resolve(policy.config.root, input);
  const path = await checkPath(input, policy);
  const same = process.platform === "win32" ? requested.toLowerCase() === path.toLowerCase() : requested === path;
  if (!same || (await lstat(requested)).isSymbolicLink()) throw new ToolError("invalid_path", "搜索不能遍历符号链接或 junction");
  return path;
}

/**
 * Filters apply to paths relative to the requested directory. Includes only
 * filter files; excluded/hidden/ignored directories are pruned before descent.
 * Gitignore scopes are loaded only through the same bounded, policy-checked
 * file reader as ordinary reads. No Git process or network access is involved.
 */
export async function createSearchFilter(base: string, args: Record<string, unknown>, policy: FilePolicy, state: WalkState, signal?: AbortSignal, findPattern?: string): Promise<SearchFilter> {
  const hidden = booleanSearchArg(args, "hidden", false);
  const gitignore = booleanSearchArg(args, "gitignore", true);
  const include = globList(args, "include");
  const exclude = globList(args, "exclude");
  const worker = new SearchWorkerClient(signal);
  const loaded = new Set<string>();
  let ignoreBytes = 0;
  let ignoreFiles = 0;
  let ignoreRules = 0;
  const onDirectory = async (path: string): Promise<void> => {
    checkAbort(signal);
    if (!gitignore || loaded.has(path)) return;
    loaded.add(path);
    const ignorePath = join(path, ".gitignore");
    try {
      await resolveSearchPath(ignorePath, policy);
      if (++ignoreFiles > 256) throw new ToolError("limit_exceeded", ".gitignore 文件数量超过搜索上限");
      const file = await readBounded(ignorePath, policy, Math.min(IGNORE_FILE_BYTES, IGNORE_TOTAL_BYTES - ignoreBytes), signal);
      ignoreBytes += file.bytes.length;
      const rules = decodeText(file.bytes).split(/\r?\n/).filter(line => line && !line.startsWith("#"));
      ignoreRules += rules.length;
      if (rules.length > 1024 || ignoreRules > 4096 || rules.some(rule => rule.length > 512)) {
        throw new ToolError("limit_exceeded", ".gitignore 规则超过搜索上限（每条 512 字符、单文件 1024 条、总共 4096 条）");
      }
      if (rules.length) await worker.request({ method: "scope", path, rules });
    } catch (error) {
      if (["ENOENT", "EACCES", "ELOOP", "ENOTDIR"].includes(errorCode(error) ?? "")) return;
      if (error instanceof ToolError && ["permission_denied", "invalid_path"].includes(error.code)) return;
      if (error instanceof ToolError && error.code === "binary_file") { state.truncated = true; return; }
      throw error;
    }
  };
  // When starting below the configured project root, inherit that project's
  // ancestor ignore scopes, but never inspect ancestors outside the root.
  try {
    await worker.request({ method: "initialize", options: { base, hidden, gitignore, include, exclude, pattern: findPattern } });
    const root = await checkPath(policy.config.root, policy);
    if (gitignore && within(root, base)) {
      const ancestors: string[] = [];
      for (let path = base; path !== root; path = dirname(path)) ancestors.unshift(dirname(path));
      for (const path of ancestors) await onDirectory(path);
    }
    return {
      skipLinks: true,
      onDirectory,
      filter: (entry: WalkEntry) => worker.request({ method: "filter", entry }),
      matchesPattern: path => worker.request({ method: "pattern", path }),
      close: () => worker.close(),
    };
  } catch (error) {
    await worker.close();
    throw error;
  }
}

export async function findFiles(input: string, args: Record<string, unknown>, policy: FilePolicy, signal?: AbortSignal) {
  const pattern = glob(stringArg(args, "pattern", "**/*"));
  const depth = integerArg(args, "depth", 16, 1, 16);
  const limit = integerArg(args, "limit", 200, 1, 1000);
  checkAbort(signal);
  const path = await resolveSearchPath(input, policy);
  const info = await lstat(path);
  if (!info.isDirectory() && !info.isFile()) throw new ToolError("invalid_path", "搜索路径不是普通文件或目录");
  const base = info.isDirectory() ? path : dirname(path);
  const state: WalkState = { visited: 0, truncated: false };
  const options = await createSearchFilter(base, args, policy, state, signal, pattern);
  try {
    if (info.isFile()) await options.onDirectory?.(base);
    const entries = info.isDirectory() ? walkFiles(path, depth, policy, state, signal, options) : (async function* () { yield { path, type: "file" as const }; })();
    const files: string[] = [];
    let bytes = Buffer.byteLength(JSON.stringify({ path, files: [], truncated: false }));
    for await (const entry of entries) {
      checkAbort(signal);
      if (entry.type !== "file" || (info.isFile() && options.filter && !(await options.filter(entry)))) continue;
      if (!(await options.matchesPattern(entry.path))) continue;
      const size = Buffer.byteLength(JSON.stringify(entry.path)) + 1;
      if (files.length === limit || bytes + size > MAX_READ_BYTES) { state.truncated = true; break; }
      bytes += size;
      files.push(entry.path);
    }
    return { path, files, truncated: state.truncated };
  } finally { await options.close(); }
}
