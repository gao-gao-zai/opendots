// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录搬家后改写读模型里的绝对路径（m5-spec 13.4）：纯函数。内存读模型（memory.ts）、决策函数（handlers/data-dir.ts）和
// SQLite 的投影（server/src/store/path-rewrite.ts）用同一份，重放和重建的结果一样。
// 要改的字段是 contracts 的 ABS_PATH_REWRITE（值等于 from、或以 from 加路径分隔符开头的才换）。
import { ABS_PATH_REWRITE, type Settings } from "@opendots/contracts";
import type { Collection, Entities } from "./state.ts";

/** contracts 里的实体名 → 读模型集合。Settings 单独处理。 */
const ENTITY_COLLECTION: Readonly<Record<string, Collection>> = {
  Workspace: "workspaces",
  Agent: "agents",
  Item: "items",
  AgentTurn: "agentTurns",
  CheckRun: "checkRuns",
  Merge: "merges",
  InfoTask: "infoTasks",
  AgentRuntime: "agentRuntimes",
};

interface Seg {
  key: string;
  each: "array" | "record" | null;
}

function parseField(spec: string): { entity: string; segs: Seg[] } {
  const [entity, ...rest] = spec.split(".");
  const segs = rest.map((raw): Seg => {
    if (raw.endsWith("[]")) return { key: raw.slice(0, -2), each: "array" };
    if (raw.endsWith("{}")) return { key: raw.slice(0, -2), each: "record" };
    return { key: raw, each: null };
  });
  return { entity: entity!, segs };
}

const FIELDS = ABS_PATH_REWRITE.map(parseField);

/** 要改写路径的集合（不含设置）。 */
export const PATH_REWRITE_COLLECTIONS: readonly Collection[] = [...new Set(FIELDS.filter((f) => f.entity !== "Settings").map((f) => ENTITY_COLLECTION[f.entity]!))];

for (const f of FIELDS) {
  if (f.entity !== "Settings" && !ENTITY_COLLECTION[f.entity]) throw new Error(`ABS_PATH_REWRITE 里的 ${f.entity} 没有对应的读模型集合（core/src/handlers/data-dir.ts）`);
}

/** 像 Windows 路径（盘符或 UNC）：比较不分大小写，两种分隔符都认。 */
function windowsLike(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function trimSep(p: string): string {
  let out = p;
  while (out.length > 1 && (out.endsWith("/") || out.endsWith("\\")) && !/^[A-Za-z]:[\\/]$/.test(out)) out = out.slice(0, -1);
  return out;
}

/**
 * 一个路径搬家后在哪（m5-spec 13.4）：等于 from、或以 from 加路径分隔符开头的换成 to 下面对应的位置，别的返回 null。
 * 前缀按整段比：`/a/b` 不匹配 `/a/bc`。Windows 的路径不分大小写，`\` 和 `/` 都认。
 */
export function relocatePath(value: string, from: string, to: string): string | null {
  const f = trimSep(from);
  const t = trimSep(to);
  if (f === "" || f === "/") return null;
  const win = windowsLike(f);
  // Windows：统一成小写、反斜杠再比；换出来的路径用反斜杠
  const norm = (s: string) => (win ? s.replace(/\//g, "\\").toLowerCase() : s);
  const sep = win ? "\\" : "/";
  const v = norm(value);
  const nf = norm(f);
  if (v === nf) return t;
  if (!v.startsWith(nf + sep)) return null;
  const rest = value.slice(nf.length + 1);
  return t + sep + (win ? rest.replace(/\//g, "\\") : rest);
}

/**
 * 粗筛（审查 E2-PR-1）：一段 JSON 文本（JSON.stringify 写的实体、设置）里可能有 relocatePath 认得的路径时返回 true。
 * 是 relocatePath 的超集：判断规则和它一样，只是在 JSON 转义后的文本上比。
 * - POSIX：区分大小写，只认 `/`：JSON 转义是逐个字符的，值以 from 开头，转义后的文本里就有转义后的 from。
 * - Windows：不分大小写（JS 的 toLowerCase，和 relocatePath 一样，不只是 ASCII），`\`（转义后是 `\\`）和 `/` 都认。
 *   SQLite 的 lower() 只转 ASCII，所以 Windows 的路径不能在 SQL 里粗筛。
 */
export function mayContainRelocatable(jsonText: string, from: string): boolean {
  const f = trimSep(from);
  if (f === "" || f === "/") return false;
  const escaped = JSON.stringify(f).slice(1, -1);
  if (!windowsLike(f)) return jsonText.includes(escaped);
  // 从左往右按转义序列切：`\\` 是一个反斜杠，`\"` 这类别的转义原样留着
  const norm = (s: string) => s.replace(/\\\\|\//g, "/").toLowerCase();
  return norm(jsonText).includes(norm(escaped));
}

/** Windows 写法的旧目录（盘符或 UNC）：SQL 里不能粗筛（见 mayContainRelocatable）。 */
export function isWindowsLikePath(p: string): boolean {
  return windowsLike(trimSep(p));
}

function rewriteAt(value: unknown, segs: readonly Seg[], fix: (s: string) => string | null): unknown {
  if (segs.length === 0) {
    if (typeof value !== "string") return value;
    return fix(value) ?? value;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const [seg, ...rest] = segs as [Seg, ...Seg[]];
  const obj = value as Record<string, unknown>;
  if (!(seg.key in obj)) return value;
  const cur = obj[seg.key];
  let next: unknown;
  if (seg.each === "array") {
    if (!Array.isArray(cur)) return value;
    let changed = false;
    const arr = cur.map((x) => {
      const y = rewriteAt(x, rest, fix);
      if (y !== x) changed = true;
      return y;
    });
    next = changed ? arr : cur;
  } else if (seg.each === "record") {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return value;
    let changed = false;
    const rec: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(cur as Record<string, unknown>)) {
      const y = rewriteAt(x, rest, fix);
      if (y !== x) changed = true;
      rec[k] = y;
    }
    next = changed ? rec : cur;
  } else {
    next = rewriteAt(cur, rest, fix);
  }
  return next === cur ? value : { ...obj, [seg.key]: next };
}

function rewriteBy(entityName: string, value: unknown, from: string, to: string): unknown {
  const fix = (s: string) => relocatePath(s, from, to);
  let out = value;
  for (const f of FIELDS) if (f.entity === entityName) out = rewriteAt(out, f.segs, fix);
  return out;
}

/**
 * 在服务器上的实体（m7-spec 12.5）：带 machineId（不为 null）的工作区、Agent、条目等，路径都是服务器上的，不在本机的数据目录里，
 * 搬数据目录时一律不改写，哪怕碰巧和本机的旧目录同名。
 */
export function isRemoteEntity(entity: unknown): boolean {
  const m = (entity as { machineId?: unknown } | null)?.machineId;
  return typeof m === "string" && m !== "";
}

/** 搬数据目录时的上下文：在服务器上的项目（Project.machineId 不为 null）的编号。 */
export interface PathRewriteContext {
  remoteProjectIds?: ReadonlySet<string>;
}

/**
 * 一个实体里要改写的路径换成新目录下的（m5-spec 13.4）。没有要改的返回 null（调用方不用写回）。服务器上的实体不改（isRemoteEntity）。
 * 合并（Merge）自己没有 machineId：项目在服务器上的，checkedOutAt 是服务器上的路径（m7-spec 6.5），也不改（12.5），
 * 所以调用方要给 ctx.remoteProjectIds（用 remoteProjectIdsOf 算）。
 */
export function rewriteEntityPaths<C extends Collection>(c: C, entity: Entities[C], from: string, to: string, ctx: PathRewriteContext = {}): Entities[C] | null {
  if (isRemoteEntity(entity)) return null;
  if (c === "merges" && ctx.remoteProjectIds?.has((entity as Entities["merges"]).projectId)) return null;
  const name = Object.keys(ENTITY_COLLECTION).find((k) => ENTITY_COLLECTION[k] === c);
  if (!name) return null;
  const out = rewriteBy(name, entity, from, to);
  return out === entity ? null : (out as Entities[C]);
}

/** 在服务器上的项目的编号（给 rewriteEntityPaths 的 ctx.remoteProjectIds）。 */
export function remoteProjectIdsOf(projects: Iterable<{ id: string; machineId?: string | null }>): Set<string> {
  const out = new Set<string>();
  for (const p of projects) if (isRemoteEntity(p)) out.add(p.id);
  return out;
}

/** 设置里的 codex.codexHome、codex.binary（m5-spec 13.4）。没有要改的返回 null。 */
export function rewriteSettingsPaths(settings: Settings, from: string, to: string): Settings | null {
  const out = rewriteBy("Settings", settings, from, to);
  return out === settings ? null : (out as Settings);
}

/** 设置里某一项（settings 表一行一个顶层键，比如 codex）要改写的话返回新值。 */
export function rewriteSettingsEntry(key: string, value: unknown, from: string, to: string): unknown {
  return (rewriteSettingsPaths({ [key]: value } as unknown as Settings, from, to) as unknown as Record<string, unknown> | null)?.[key] ?? value;
}

// ---------- 拼路径（不用 node:path：core 不依赖 Node） ----------

function sepOf(p: string): string {
  return windowsLike(p) && !p.includes("/") ? "\\" : "/";
}

/** 一个路径在 base 下的相对部分（按整段比）；不在下面返回 null，就是 base 返回空串。 */
export function relativeUnder(p: string, base: string): string | null {
  const r = relocatePath(p, base, "\u0000");
  if (r === null) return null;
  return r === "\u0000" ? "" : r.slice(2);
}

export function joinUnder(base: string, rel: string): string {
  if (rel === "") return trimSep(base);
  return `${trimSep(base)}${sepOf(base)}${rel}`;
}

