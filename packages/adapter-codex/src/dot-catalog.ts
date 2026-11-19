// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 线程的模型目录（m5-spec 3.3，0 核对 V1、V1C）：用 `codex debug models --bundled` 的输出（离线能跑，不调模型）生成，
// 每个模型去掉 tool_mode、multi_agent_version、apply_patch_tool_type、web_search_tool_type，experimental_supported_tools 清空，
// shell_type 设 "disabled"，supports_search_tool 设 false。存成 <数据目录>/dots/codex-catalog/<Codex 版本>.json
// （文件 0600、目录 0700），版本变了换一个文件重新生成。跑 codex 的部分由调用方注入（服务端经进程管理器起，测试换成假的）。
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 从每个模型条目里去掉的键。 */
export const DOT_CATALOG_DROPPED_KEYS: readonly string[] = ["tool_mode", "multi_agent_version", "apply_patch_tool_type", "web_search_tool_type"];

export interface ModelCatalog {
  models: Record<string, unknown>[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 把内置目录改成 Dot 用的目录。不是 `{ models: [...] }` 的抛错。 */
export function dotModelCatalog(bundled: unknown): ModelCatalog {
  if (!isRecord(bundled) || !Array.isArray(bundled.models)) throw new Error("codex debug models 的输出里没有 models 数组");
  return {
    models: bundled.models.filter(isRecord).map((m) => {
      const o: Record<string, unknown> = { ...m, shell_type: "disabled", experimental_supported_tools: [], supports_search_tool: false };
      for (const k of DOT_CATALOG_DROPPED_KEYS) delete o[k];
      return o;
    }),
  };
}

/** 解析 `codex debug models --bundled` 的标准输出：先整段当 JSON，不行再取第一个 "{" 到最后一个 "}"。 */
export function parseBundledModels(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    const a = stdout.indexOf("{");
    const b = stdout.lastIndexOf("}");
    if (a < 0 || b <= a) throw new Error("codex debug models 的输出不是 JSON");
    return JSON.parse(stdout.slice(a, b + 1)) as unknown;
  }
}

export function dotCatalogDir(dataDir: string): string {
  return join(dataDir, "dots", "codex-catalog");
}

/** 版本号只留字母、数字、点、横线、下划线，别的换成下划线（版本是探测出来的字符串）。 */
export function dotCatalogPath(dataDir: string, version: string): string {
  const safe = version.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return join(dotCatalogDir(dataDir), `${safe}.json`);
}

export interface DotCatalogsOptions {
  dataDir: string;
  /** 跑 `codex debug models --bundled`，返回标准输出。 */
  bundledModels: (version: string) => Promise<string>;
}

export interface DotCatalogs {
  /** 这个版本的目录文件路径：没有或坏了就生成。同一版本同时只生成一次。 */
  path(version: string): Promise<string>;
}

async function readableCatalog(path: string): Promise<boolean> {
  try {
    const v = JSON.parse(await readFile(path, "utf8")) as unknown;
    return isRecord(v) && Array.isArray(v.models) && v.models.length > 0;
  } catch {
    return false;
  }
}

/** 生成一次（不缓存）：写临时文件再改名，权限 0600，目录 0700。 */
export async function writeDotCatalog(dataDir: string, version: string, stdout: string): Promise<string> {
  const catalog = dotModelCatalog(parseBundledModels(stdout));
  if (catalog.models.length === 0) throw new Error("codex debug models 的输出里一个模型也没有");
  const dir = dotCatalogDir(dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const path = dotCatalogPath(dataDir, version);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(catalog), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  return path;
}

export function createDotCatalogs(opts: DotCatalogsOptions): DotCatalogs {
  const inflight = new Map<string, Promise<string>>();
  const ensure = async (version: string): Promise<string> => {
    const path = dotCatalogPath(opts.dataDir, version);
    if (await readableCatalog(path)) {
      await chmod(path, 0o600).catch(() => {});
      return path;
    }
    return writeDotCatalog(opts.dataDir, version, await opts.bundledModels(version));
  };
  return {
    path(version: string): Promise<string> {
      const hit = inflight.get(version);
      if (hit) return hit;
      const p = ensure(version).finally(() => inflight.delete(version));
      inflight.set(version, p);
      return p;
    },
  };
}
