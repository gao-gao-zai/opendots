// SPDX-License-Identifier: GPL-3.0-or-later
// Pattern compilation and matching must stay off the tool-host event loop:
// even short gitignore rules and globs can cause exponential regex backtracking.
import { isAbsolute, posix, relative, sep } from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import ignoreModule, { type Ignore, type Options } from "ignore";
import type { WalkEntry } from "./files-walk.ts";

export const SEARCH_WORKER_KIND = "opendots-search";
export const isSearchWorker = !isMainThread && workerData?.kind === SEARCH_WORKER_KIND;

// ignore 5 exposes its factory via module.exports and .default. NodeNext
// resolves its declaration as a module namespace, unlike Node's CJS loader.
const ignore: (options?: Options) => Ignore =
  typeof ignoreModule === "function" ? ignoreModule : ignoreModule.default;

interface SearchOptions {
  base: string;
  hidden: boolean;
  gitignore: boolean;
  include: string[];
  exclude: string[];
  pattern?: string;
}

export type SearchWorkerRequest =
  | { method: "initialize"; options: SearchOptions }
  | { method: "scope"; path: string; rules: string[] }
  | { method: "filter"; entry: WalkEntry }
  | { method: "pattern"; path: string };

function within(base: string, path: string): boolean {
  const suffix = relative(base, path);
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

function matches(path: string, pattern: string): boolean {
  // Prefix segments so that hidden handling belongs to the explicit filter,
  // rather than Node's implicit suppression of dot-prefixed path segments.
  const parts = path.replace(/\/$/, "").split("/");
  const patterns = pattern.replace(/\/$/, "").split("/");
  if (patterns.length === 1) return posix.matchesGlob(`x${parts.at(-1) ?? ""}`, `x${patterns[0] ?? ""}`);
  const memo = new Map<string, boolean>();
  const visit = (part: number, token: number): boolean => {
    const key = `${part}:${token}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (token === patterns.length) result = part === parts.length;
    else if (patterns[token] === "**") result = visit(part, token + 1) || (part < parts.length && visit(part + 1, token));
    else result = part < parts.length && posix.matchesGlob(`x${parts[part] ?? ""}`, `x${patterns[token] ?? ""}`) && visit(part + 1, token + 1);
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
}

let started = false;
export function startSearchWorker(): void {
  if (!isSearchWorker || !parentPort || started) return;
  started = true;
  let options: SearchOptions | undefined;
  const scopes = new Map<string, Ignore>();
  parentPort.on("message", (request: SearchWorkerRequest & { id: number }) => {
    try {
      let result = true;
      if (request.method === "initialize") options = request.options;
      else if (!options) throw new Error("搜索过滤器尚未初始化");
      else if (request.method === "scope") {
        const matcher = ignore({ ignorecase: process.platform === "win32" });
        matcher.add(request.rules);
        scopes.set(request.path, matcher);
      } else if (request.method === "pattern") {
        result = options.pattern === undefined || matches(relative(options.base, request.path).split(sep).join("/"), options.pattern);
      } else if (request.method === "filter") {
        const { entry } = request;
        const rel = relative(options.base, entry.path).split(sep).join("/");
        const directory = entry.type === "directory";
        result = entry.type !== "symlink" && entry.type !== "other";
        if (result && !options.hidden && rel.split("/").some(part => part.startsWith("."))) result = false;
        if (result && options.exclude.some(pattern => matches(rel, pattern) || (directory && matches(`${rel}/`, pattern)))) result = false;
        if (result && options.gitignore) {
          let ignored = false;
          for (const [scope, matcher] of scopes) {
            if (!within(scope, entry.path)) continue;
            const local = relative(scope, entry.path).split(sep).join("/");
            if (!local) continue;
            const parent = posix.dirname(local);
            if (parent !== "." && matcher.ignores(`${parent}/`)) { ignored = true; break; }
            const decision = matcher.test(directory ? `${local}/` : local);
            if (decision.ignored) ignored = true;
            else if (decision.unignored) ignored = false;
          }
          result = !ignored;
        }
        if (result && !directory && options.include.length) result = options.include.some(pattern => matches(rel, pattern));
      }
      parentPort!.postMessage({ id: request.id, result });
    } catch (error) {
      parentPort!.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) });
    }
  });
}
