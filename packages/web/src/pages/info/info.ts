// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集页（m2-spec 4.1、8.2）的纯函数：发出去的内容按种类列出、用时、花费、来源编号的对应。
import type { InfoLogEntry, InfoPageSummary, InfoResult, InfoTask } from "@opendots/contracts";
import { INFO_TASK_DONE } from "../../lib/status.ts";

export type OutboundKind = "query" | "url" | "mcp" | "other";

export const OUTBOUND_LABEL: Record<OutboundKind, string> = {
  query: "搜索词",
  url: "网址",
  mcp: "MCP 参数",
  other: "其他",
};

/**
 * 抓取时连出去的一跳（server/src/info/web/fetch-tool.ts 记的 fetch_hop 条目，每一跳一条，含被拒绝的）。
 * 这些是运行器给的逐跳细节，不是另一次请求：折叠在对应的 fetch_url 下面显示，不单独计数。
 */
export interface FetchHop {
  seq: number;
  at: string;
  url: string;
  /** 连到的地址（走代理时是代理 CONNECT 的 IP:端口）；没连出去（检查不过、解析失败）为空串。 */
  address: string;
  /** direct 或 proxy。 */
  via: string | null;
  status: number | null;
  error: string | null;
  outbound: boolean;
}

export interface OutboundRow {
  seq: number;
  at: string;
  kind: OutboundKind;
  tool: string;
  /** 搜索词、网址，或者 MCP 工具参数的 JSON。都是脱敏后的。 */
  value: string;
  error: string | null;
  /** 网址这一行抓取时逐跳的记录（换地址重试、重定向到的网址），按先后。别的种类是空数组。 */
  hops: FetchHop[];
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
 * checkFetchUrl：去掉首尾空白、new URL 解析、去掉 #片段）。不是网址的去掉首尾空白后原样返回。
 */
function normUrl(s: string): string {
  const t = s.trim();
  try {
    const u = new URL(t);
    u.hash = "";
    return u.href;
  } catch {
    return t;
  }
}

/** 服务端跟随的重定向状态码（server/src/info/net/fetcher.ts 的 REDIRECT）。 */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function hopOf(e: InfoLogEntry): FetchHop {
  const p = obj(e.params);
  return {
    seq: e.seq,
    at: e.at,
    // 参数太长被运行器截断（{ truncated, json }）时拿不到网址：记成空串，照样归到一串里。
    url: typeof p.url === "string" ? p.url : "",
    address: typeof p.address === "string" ? p.address : "",
    via: typeof p.via === "string" ? p.via : null,
    status: typeof p.status === "number" ? p.status : null,
    error: e.error ?? (typeof p.error === "string" ? p.error : null),
    outbound: e.outbound,
  };
}

/** 一次抓取的一串跳转：第一跳的网址（规范化后）和之后的每一跳。claimed：已经归到某条 fetch_url 下面。 */
interface HopChain {
  key: string;
  hops: FetchHop[];
  claimed: boolean;
}

/**
 * 新的一跳接在哪串后面；返回 null 表示这是一次新的抓取的第一跳。服务端只在两种情况下接着连：上一跳连接失败
 * （地址非空、没有状态码），同一个网址换下一个地址重试；上一跳是重定向，连重定向到的网址（日志里没记 Location，只能按顺序接）。
 * fetch_url 并行执行时几串的跳转会交错，所以：先找能重试的（网址相同，不会认错）；再看后面还有没有等着认领这个网址、
 * 又还没有开头的 fetch_url（expectedNew），有的话当作新的一次；最后才接到在等重定向的那串（最近的）。
 */
function chainFor(chains: readonly HopChain[], hop: FetchHop, expectedNew: boolean): HopChain | null {
  const open = chains.filter((c) => !c.claimed);
  const u = normUrl(hop.url);
  const last = (c: HopChain) => c.hops[c.hops.length - 1]!;
  const retry = open.find((c) => {
    const l = last(c);
    return normUrl(l.url) === u && l.status === null && l.address !== "" && l.error !== null;
  });
  if (retry) return retry;
  if (expectedNew) return null;
  for (let i = open.length - 1; i >= 0; i--) {
    const l = last(open[i]!);
    if (l.status !== null && REDIRECT_STATUS.has(l.status)) return open[i]!;
  }
  return null;
}

/** JSON 前缀里开头的一个字符串字段（`"key":"..."`），取不到返回 null。 */
function leadingString(text: string, key: string): { value: string; rest: string } | null {
  const head = `"${key}":`;
  if (!text.startsWith(head)) return null;
  const m = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(head.length));
  if (!m) return null;
  try {
    const value: unknown = JSON.parse(m[0]);
    return typeof value === "string" ? { value, rest: text.slice(head.length + m[0].length) } : null;
  } catch {
    return null;
  }
}

/**
 * mcp_call 条目发给了哪个服务的哪个工具。参数太长时运行器把整条 detail 写成 { truncated, json: 前 4000 字 }
 * （runner.ts 的 logParams），server、tool 就只在 json 的开头（detail 的键顺序是 server、tool、arguments）。
 */
function mcpCallTarget(p: Record<string, unknown>): { server: unknown; tool: unknown } {
  if (p.truncated !== true || typeof p.json !== "string") return { server: p.server, tool: p.tool };
  const s = p.json.startsWith("{") ? leadingString(p.json.slice(1), "server") : null;
  const t = s && s.rest.startsWith(",") ? leadingString(s.rest.slice(1), "tool") : null;
  return { server: s?.value, tool: t?.value };
}

/** mcp_call 条目（server/src/info/mcp/index.ts 在真的发出去之前记一条）对应的工具名：照服务端 toolNameFor 的拼法。 */
function mcpToolMatches(toolName: string, server: unknown, tool: unknown): boolean {
  if (typeof server !== "string" || typeof tool !== "string") return false;
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const name = `mcp__${clean(server)}__${clean(tool)}`;
  if (toolName === name) return true;
  // 太长或重名时服务端截到 55 字再加 _<8 位哈希>。
  return toolName.startsWith(name.slice(0, 55)) && /_[0-9a-f]{8}$/.test(toolName);
}

/**
 * "发出去的内容"一栏：一次工具调用一行，只数工具级的条目（runner.ts 的 logTool 在工具结束后记，
 * outbound 表示真的执行了、没被拒绝）。web_search 取 query，fetch_url 取 url，mcp__<服务>__<工具> 取整个参数；
 * 参数结构对不上时按 JSON 原样列出（"其他"）。
 *
 * 运行器另外替工具写的细节条目（ctx.log）不另算一次请求：
 * - fetch_hop：抓取时的每一跳。按顺序接成一串（chainFor），归到第一跳网址相同的那条 fetch_url 下面（hops）。
 * - mcp_call：MCP 工具真的发出参数前记的一条，和随后的 mcp__ 工具级条目是同一次调用，由它认领（名字或参数对得上）。
 * 找不到工具级条目的外发细节（比如任务中途被停、进程退出，工具级的那条没来得及记）照样单独列出，宁可多列也不藏。
 * 其他细节条目没有 outbound，本来就不列；认不出的外发条目按"其他"列出。
 */
export function outboundRows(entries: readonly InfoLogEntry[]): OutboundRow[] {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  const fetchKey = (e: InfoLogEntry): string => {
    const u = obj(e.params).url;
    return typeof u === "string" ? normUrl(u) : "";
  };
  // 每个网址后面还有几条 fetch_url 等着认领（工具级的那条总在它的跳转之后记）。没外发的 fetch_url（被拒绝、读缓存）
  // 不会有外发的跳转，外发的跳转只算外发的那几条。
  const later = { all: new Map<string, number>(), out: new Map<string, number>() };
  const bump = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
  for (const e of sorted) {
    if (e.tool !== "fetch_url") continue;
    bump(later.all, fetchKey(e), 1);
    if (e.outbound) bump(later.out, fetchKey(e), 1);
  }
  const chains: HopChain[] = [];
  const pendingMcp: { e: InfoLogEntry; args: string; target: { server: unknown; tool: unknown }; claimed: boolean }[] = [];
  const out: OutboundRow[] = [];
  for (const e of sorted) {
    const p = obj(e.params);
    if (e.tool === "fetch_hop") {
      const hop = hopOf(e);
      const key = normUrl(hop.url);
      const started = chains.filter((x) => !x.claimed && x.key === key).length;
      const waiting = (hop.outbound ? later.out : later.all).get(key) ?? 0;
      const c = chainFor(chains, hop, waiting > started);
      if (c) c.hops.push(hop);
      else chains.push({ key, hops: [hop], claimed: false });
      continue;
    }
    if (e.tool === "mcp_call") {
      if (e.outbound) pendingMcp.push({ e, args: json(p.arguments), target: mcpCallTarget(p), claimed: false });
      continue;
    }
    let hops: FetchHop[] = [];
    if (e.tool === "fetch_url") {
      // 被拒绝的 fetch_url 也认领它的那一跳（不外发，不列出来），免得被当成没有着落的跳转；它只认领没有外发跳转的那串。
      const key = fetchKey(e);
      bump(later.all, key, -1);
      if (e.outbound) bump(later.out, key, -1);
      const c = chains.find((x) => !x.claimed && x.key === key && (e.outbound || !x.hops.some((h) => h.outbound)));
      if (c) {
        c.claimed = true;
        hops = c.hops;
      }
    } else if (e.tool.startsWith("mcp__") && e.outbound) {
      // 只有发出去了的工具级条目才认领：没发出去的（参数含密钥、到了上限、被挡下）没有外发的 mcp_call，
      // 让它认领会把并行的另一次调用的 mcp_call 藏掉（那次的工具级条目没来得及记时就看不到了）。
      // 工具名对得上的才认领，参数也一样的优先；工具名取不到（截断的 json 解析不出来）的排在最后。
      const args = json(e.params);
      let best: (typeof pendingMcp)[number] | null = null;
      let bestScore = 0;
      for (const m of pendingMcp) {
        if (m.claimed) continue;
        const known = typeof m.target.server === "string" && typeof m.target.tool === "string";
        if (known && !mcpToolMatches(e.tool, m.target.server, m.target.tool)) continue;
        const score = known ? 2 + (m.args === args ? 1 : 0) : 1;
        if (score > bestScore) {
          best = m;
          bestScore = score;
        }
      }
      if (best) best.claimed = true;
    }
    if (!e.outbound) continue;
    let kind: OutboundKind = "other";
    let value = json(e.params);
    if (e.tool === "web_search" && typeof p.query === "string") {
      kind = "query";
      value = p.query;
    } else if (e.tool === "fetch_url" && typeof p.url === "string") {
      kind = "url";
      value = p.url;
    } else if (e.tool.startsWith("mcp__")) {
      kind = "mcp";
    }
    out.push({ seq: e.seq, at: e.at, kind, tool: e.tool, value, error: e.error, hops });
  }
  // 没有着落的外发细节：单独列出。
  for (const c of chains) {
    if (c.claimed || !c.hops.some((h) => h.outbound)) continue;
    const first = c.hops[0]!;
    const last = c.hops[c.hops.length - 1]!;
    out.push({ seq: first.seq, at: first.at, kind: "url", tool: "fetch_hop", value: first.url, error: last.error, hops: c.hops });
  }
  for (const m of pendingMcp) {
    if (m.claimed) continue;
    out.push({ seq: m.e.seq, at: m.e.at, kind: "mcp", tool: "mcp_call", value: json(obj(m.e.params).arguments ?? m.e.params), error: m.e.error, hops: [] });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** 一行网址抓取时重定向到的网址（规范化后去重，不含这一行自己的网址）。 */
export function redirectTargets(row: Pick<OutboundRow, "value" | "hops">): string[] {
  const self = normUrl(row.value);
  const seen = new Set<string>([self]);
  const out: string[] = [];
  for (const h of row.hops) {
    const u = normUrl(h.url);
    if (!h.url || seen.has(u)) continue;
    seen.add(u);
    out.push(h.url);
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

/**
 * 工具调用记录可不可信：不可信时返回该怎么说，可信时返回 null。
 * 服务端找不到记录文件时现在回空列表（server/src/http/reads.ts，不再 404）；以前回 404，网页标成 missing，两种都认。
 * 用量里记着调过工具、记录却一条都没有：这时不能说成"没有发出去的内容"（m2-spec 8.2）。任务结束了还是这样，就是记录找不到了；
 * 还没结束时多半是调用还没结束：工具级的那条在调用结束后才记，用量却在放行时就加了，模型自带的搜索在调用中途就会提交用量。
 */
export function logGapText(t: Pick<InfoTask, "status" | "startedAt" | "usage">, entryCount: number, missing: boolean): string | null {
  if (missing) return missingLogText(t);
  if (entryCount === 0 && t.usage.toolCalls > 0) {
    if (!INFO_TASK_DONE.includes(t.status)) return `正在调用工具，调用结束后才记进来（用量里记着调过 ${t.usage.toolCalls} 次工具）：发出去的内容稍后才能核对`;
    return missingLogText(t);
  }
  return null;
}

/**
 * 结果记了截断（InfoResult.truncated）时怎么说。网页显示的是存下的结果（读模型里的 InfoTask.result），不是投给 Dot 的那份：
 * 投递时按 resultMaxChars 截短的，core 在存的结果上记 truncated，存的仍是运行器交回的全文；运行器只在结果超过存储上限
 * （server/src/info/result.ts 的 infoResultStoreMax，默认 20 万字）时才截短再交回，也记 truncated（m2-impl-notes D 块）。
 * 和 info_read 读不到结果文件时的说明（server/src/dot/read-tools.ts 的 storedResultNote）同一个意思。
 * 因为任务单结束而停下的不投递（m2-spec 2.4），那时的 truncated 只能是存的时候截的。
 */
export function truncatedResultText(t: Pick<InfoTask, "limits" | "stopRequestedBy">): string {
  if (t.stopRequestedBy === "work_order") return "结果超过了存储上限，存的时候截掉了超出的部分（任务单结束时停下的，没有投给 Dot）。";
  return `投给 Dot 时超过 ${t.limits.resultMaxChars} 字上限的部分截掉了（Dot 可以用 info_read 看存下的结果）。这里显示的是存下的结果，没有按这个上限截；只有超过存储上限的特别大的结果，存的时候才截掉超出的部分。`;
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

/**
 * 抓到的网页：按服务端列出的实际存下的网页（GET /info-tasks/:id/pages），按编号从小到大、同一编号只列一次。
 * 不按 1..pagesFetched 推算：抓取失败（HTTP 错误、连不上、内容类型不支持、转换失败）也计入 pagesFetched、
 * 占掉一个编号，但没有存网页，按编号去读是 404。
 */
export function fetchedPages(list: readonly InfoPageSummary[] | undefined): InfoPageSummary[] {
  const byN = new Map<number, InfoPageSummary>();
  for (const p of list ?? []) if (Number.isSafeInteger(p.n) && p.n >= 1 && !byN.has(p.n)) byN.set(p.n, p);
  return [...byN.values()].sort((a, b) => a.n - b.n);
}

/**
 * 计入抓取页数（pagesFetched，含抓取失败的）比存下的网页多时，说一句差在哪里；没差别时为 null。
 * 还没结束的任务不说：页数在发请求之前就计上了，这一页可能还在抓、还没存。
 */
export function unsavedFetchText(t: Pick<InfoTask, "status" | "usage">, saved: number): string | null {
  if (!INFO_TASK_DONE.includes(t.status)) return null;
  const k = (t.usage?.pagesFetched ?? 0) - saved;
  return k > 0 ? `另有 ${k} 次抓取没有存下网页（抓取失败也计入抓取的网页数）` : null;
}
