// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 读接口里要算的部分（m3-spec 9.1）：记忆列表（搜索、筛选、排序、使用次数）、写入历史的分页、
// Dot 列表上的压缩触发点。reads.ts 注册路由时调用；除了查模型窗口都是纯函数，单测直接测。
import type { Memory, MemoryListItem, MemoryStatus, MemoryType, MemoryUsage, MemoryWrite, ModelRef, Settings } from "@opendots/contracts";
import type { Where } from "@opendots/core";
import type { ReadStore } from "../types.ts";
import { badRequest } from "./errors.ts";
import type { MemorySort } from "./read-filters.ts";

/** 搜索一次最多取多少条（m3-spec 4.2；每个 Dot 默认最多 500 条记忆）。 */
export const MEMORY_SEARCH_LIMIT = 500;
/** 写入历史一页的默认条数和上限。 */
export const MEMORY_WRITES_DEFAULT_LIMIT = 50;
export const MEMORY_WRITES_MAX_LIMIT = 500;

export interface MemoryListQuery {
  dotId: string;
  /** 搜索词（已经去掉首尾空白、核对过长度）；没有时不搜索。 */
  q: string | null;
  types: MemoryType[];
  statuses: MemoryStatus[];
  /** 不给时：有搜索词按相关程度（搜索给的顺序），没有按更新时间。 */
  sort: MemorySort | null;
}

/** 查询词按空白切开，最多 8 个、每个最多 64 字（和 m3-spec 4.2 第 1 步一样）。 */
export function searchTerms(q: string): string[] {
  return q
    .split(/\s+/)
    .filter((t) => t !== "")
    .slice(0, 8)
    .map((t) => [...t].slice(0, 64).join(""));
}

/** 逐条扫描：标题、描述、正文都算，所有词都要包含（不分大小写）。删掉的记忆不在全文索引里，网页连删掉的一起搜时用它。 */
export function memoryMatches(m: Pick<Memory, "title" | "description" | "body">, terms: readonly string[]): boolean {
  const hay = `${m.title}\n${m.description}\n${m.body}`.toLowerCase();
  return terms.every((t) => hay.includes(t.toLowerCase()));
}

export function toMemoryListItem(m: Memory, usage: MemoryUsage | null): MemoryListItem {
  const { body: _body, ...rest } = m;
  return { ...rest, useCount: usage?.useCount ?? 0, lastUsedAt: usage?.lastUsedAt ?? null };
}

/** 新的在前；null 排最后。 */
const newerFirst = (a: string | null, b: string | null): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? 1 : -1);
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function sortMemoryItems(items: MemoryListItem[], sort: MemorySort): MemoryListItem[] {
  const byUpdated = (a: MemoryListItem, b: MemoryListItem) => newerFirst(a.updatedAt, b.updatedAt) || byId(a, b);
  switch (sort) {
    case "updated":
      return items.sort(byUpdated);
    case "used":
      // 用得多的在前；一样多时最近用过的在前，再按更新时间
      return items.sort((a, b) => b.useCount - a.useCount || newerFirst(a.lastUsedAt, b.lastUsedAt) || byUpdated(a, b));
    case "title":
      return items.sort((a, b) => a.title.localeCompare(b.title, "zh-CN") || byUpdated(a, b));
  }
}

/**
 * GET /dots/:id/memories（m3-spec 9.1）：有搜索词时 live 的走 ReadStore.searchMemories（4.2），
 * 要连删掉的一起列时，删掉的在这里逐条扫描（它们不在全文索引里）。
 */
export function listMemories(store: ReadStore, query: MemoryListQuery): MemoryListItem[] {
  const { dotId, q, types, statuses } = query;
  let rows: Memory[];
  if (q !== null) {
    rows = [];
    if (statuses.includes("live")) {
      const opts = types.length === 1 ? { type: types[0]!, limit: MEMORY_SEARCH_LIMIT } : { limit: MEMORY_SEARCH_LIMIT };
      rows.push(...store.searchMemories(dotId, q, opts).hits.map((h) => h.memory));
    }
    if (statuses.includes("deleted")) {
      const terms = searchTerms(q);
      const deleted = store.find("memories", { dotId, status: "deleted" }, { orderBy: "updatedAt", desc: true });
      rows.push(...deleted.filter((m) => memoryMatches(m, terms)).slice(0, MEMORY_SEARCH_LIMIT));
    }
    if (types.length > 0) rows = rows.filter((m) => types.includes(m.type));
  } else {
    const where: Where<Memory> = { dotId, status: statuses.length === 1 ? statuses[0]! : statuses };
    if (types.length > 0) where.type = types.length === 1 ? types[0]! : types;
    rows = store.find("memories", where);
  }
  const usage = new Map(store.find("memoryUsage", { dotId }).map((u) => [u.id, u] as const));
  const items = rows.map((m) => toMemoryListItem(m, usage.get(m.id) ?? null));
  // 搜索的结果按相关程度排，只在明确要求时重排
  const sort = query.sort ?? (q !== null ? null : "updated");
  return sort ? sortMemoryItems(items, sort) : items;
}

/** ?before=&limit=：before 是上一页最后一条的 rev（新的在前，取比它小的）。 */
export function memoryWritesPage(raw: { before?: string | undefined; limit?: string | undefined }): { before: number | null; limit: number } {
  let before: number | null = null;
  if (raw.before !== undefined && raw.before !== "") {
    if (!/^[1-9][0-9]{0,14}$/.test(raw.before)) throw badRequest("before 必须是正整数（上一页最后一条的 rev）");
    before = Number(raw.before);
  }
  let limit = MEMORY_WRITES_DEFAULT_LIMIT;
  if (raw.limit !== undefined && raw.limit !== "") {
    if (!/^[1-9][0-9]{0,8}$/.test(raw.limit)) throw badRequest("limit 必须是正整数");
    limit = Math.min(Number(raw.limit), MEMORY_WRITES_MAX_LIMIT);
  }
  return { before, limit };
}

/**
 * GET /memory-writes（m3-spec 9.1）：按仓库或者按一条记忆列写入，新的在前（rev 从大到小）。
 * 一个仓库的 rev 从 1 起连续，一条记忆的写入都在它那个 Dot 的仓库里，所以按 rev 分页两种都对。
 */
export function listMemoryWrites(
  store: ReadStore,
  filter: { scope?: string | undefined; memoryId?: string | undefined },
  page: { before: number | null; limit: number },
): { items: MemoryWrite[]; nextCursor: string | null } {
  const where: Where<MemoryWrite> = {};
  if (filter.scope !== undefined) where.scope = filter.scope;
  if (filter.memoryId !== undefined) where.memoryId = filter.memoryId;
  if (page.before !== null) where.rev = { lt: page.before };
  const rows = store.find("memoryWrites", where, { orderBy: "rev", desc: true, limit: page.limit + 1 });
  const items = rows.slice(0, page.limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > page.limit && last ? String(last.rev) : null };
}

/**
 * 压缩触发点（m3-spec 7.1、9.1）：min(usage.warnAbsoluteTokens, 窗口 × usage.warnFraction)；
 * 窗口为 0（不知道窗口）时就是 warnAbsoluteTokens。
 */
export function compactionTriggerOf(usage: Settings["usage"], contextWindow: number): number {
  if (contextWindow <= 0) return usage.warnAbsoluteTokens;
  return Math.floor(Math.min(usage.warnAbsoluteTokens, contextWindow * usage.warnFraction));
}

type BuiltinLookup = (provider: string, id: string) => { contextWindow?: number } | undefined;
let builtin: Promise<BuiltinLookup | null> | null = null;

/**
 * 模型的上下文窗口，和 DotRuntime 的算法一样（runtime/models.ts 的 resolveDotModel）：模型配置里写了的优先；
 * 内置目录里有的用目录的；自定义的 OpenAI 兼容接口（有 baseUrl）按 128k；都没有是 0。不取密钥、不联网。
 */
export async function builtinContextWindow(ref: ModelRef, settings: Settings): Promise<number> {
  if (ref.contextWindow) return ref.contextWindow;
  builtin ??= import("@earendil-works/pi-ai/providers/all")
    .then((all) => all.getBuiltinModel as unknown as BuiltinLookup)
    .catch(() => null);
  const get = await builtin;
  try {
    const w = get?.(ref.provider, ref.modelId)?.contextWindow;
    if (typeof w === "number" && w > 0) return w;
  } catch {
    // 认不出的供应商：按下面的自定义接口处理
  }
  const provider = settings.providers.find((p) => p.provider === ref.provider) ?? null;
  return (ref.baseUrl ?? provider?.baseUrl ?? null) ? 128_000 : 0;
}
