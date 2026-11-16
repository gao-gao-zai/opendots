// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集页（m2-spec 4.1、8.2）的纯函数：发出去的内容按种类列出、用时、花费、来源编号的对应。
import type { InfoLogEntry, InfoResult, InfoTask } from "@opendots/contracts";

export type OutboundKind = "query" | "url" | "mcp" | "other";

export const OUTBOUND_LABEL: Record<OutboundKind, string> = {
  query: "搜索词",
  url: "网址",
  mcp: "MCP 参数",
  other: "其他",
};

export interface OutboundRow {
  seq: number;
  at: string;
  kind: OutboundKind;
  tool: string;
  /** 搜索词、网址，或者 MCP 工具参数的 JSON。都是脱敏后的。 */
  value: string;
  error: string | null;
}

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function json(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/**
 * 网址规范化后比较：fetch_url 的参数是原样写的，每一跳记的是服务端规范化后的（server/src/info/ssrf.ts 的
 * checkFetchUrl：new URL 解析、去掉 #片段）。不是网址的原样返回。
 */
function normUrl(s: string): string {
  try {
    const u = new URL(s);
    u.hash = "";
    return u.href;
  } catch {
    return s;
  }
}

/**
 * "发出去的内容"一栏：日志里 outbound 的条目。web_search 取 query，fetch_url 取 url，
 * mcp__<服务>__<工具> 取整个参数。参数结构对不上时按 JSON 原样列出。
 * fetch_hop 是抓取时实际连出去的每一跳（server/src/info/web/fetch-tool.ts）：和某次 fetch_url 的网址相同的、
 * 同一个网址换地址重试的不再重复列，剩下的是重定向到的网址，按网址列出。
 */
export function outboundRows(entries: readonly InfoLogEntry[]): OutboundRow[] {
  const fetched = new Set<string>();
  for (const e of entries) {
    const u = e.tool === "fetch_url" ? obj(e.params).url : undefined;
    if (typeof u === "string") fetched.add(normUrl(u));
  }
  const hops = new Set<string>();
  const out: OutboundRow[] = [];
  for (const e of entries) {
    if (!e.outbound) continue;
    const p = obj(e.params);
    let kind: OutboundKind = "other";
    let value = json(e.params);
    if (e.tool === "web_search" && typeof p.query === "string") {
      kind = "query";
      value = p.query;
    } else if (e.tool === "fetch_url" && typeof p.url === "string") {
      kind = "url";
      value = p.url;
    } else if (e.tool === "fetch_hop" && typeof p.url === "string") {
      const u = normUrl(p.url);
      if (fetched.has(u) || hops.has(u)) continue;
      hops.add(u);
      kind = "url";
      value = p.url;
    } else if (e.tool.startsWith("mcp__")) {
      kind = "mcp";
    }
    out.push({ seq: e.seq, at: e.at, kind, tool: e.tool, value, error: e.error });
  }
  return out;
}

/**
 * 服务端没有这个任务的工具调用记录文件时（/info-tasks/:id/log 回 404）怎么说。没开始跑、还没调过工具的就是还没有；
 * 用量里记着调过工具却没有记录文件，是记录找不到了（比如服务端没接上信息搜集的数据目录），
 * 这时不能说成"没有发出去的内容"。
 */
export function missingLogText(t: Pick<InfoTask, "startedAt" | "usage">): string {
  if (t.startedAt === null) return "还没开始跑，没有工具调用记录";
  if (t.usage.toolCalls > 0) return `服务端找不到这次的工具调用记录（用量里记着调过 ${t.usage.toolCalls} 次工具）：发出去的内容无从核对`;
  return "还没有工具调用记录（还没调过工具）";
}

/** 按种类计数（标题旁边的小结）。 */
export function outboundCounts(rows: readonly OutboundRow[]): Record<OutboundKind, number> {
  const c: Record<OutboundKind, number> = { query: 0, url: 0, mcp: 0, other: 0 };
  for (const r of rows) c[r.kind]++;
  return c;
}

/** 用时（毫秒）：开始到结束；还在跑的到现在；没开始的返回 null。 */
export function infoDurationMs(t: Pick<InfoTask, "startedAt" | "completedAt">, now: Date): number | null {
  if (!t.startedAt) return null;
  const end = t.completedAt ? new Date(t.completedAt).getTime() : now.getTime();
  const ms = end - new Date(t.startedAt).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

export function formatCost(usd: number | null | undefined): string {
  if (usd === null || usd === undefined) return "—";
  if (usd === 0) return "$0";
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** 一条结论依据的来源：按编号找到来源，找不到的保留编号。 */
export function findingSources(result: InfoResult, refs: readonly number[]): { n: number; source: InfoResult["sources"][number] | null }[] {
  return refs.map((n) => ({ n, source: result.sources.find((s) => s.n === n) ?? null }));
}

/** 抓到的网页的编号：1..pagesFetched（pages/<n>.md）。 */
export function fetchedPageNumbers(t: Pick<InfoTask, "usage">): number[] {
  const n = t.usage?.pagesFetched ?? 0;
  return Array.from({ length: Math.max(0, n) }, (_, i) => i + 1);
}
