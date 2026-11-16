// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 验收（m2-spec 第 10 节第 3 步）的统计：从平台的读模型里算每个 Dot 每次模型请求的用量和缓存命中、
// 带状态更新的批次、模型巡检那一轮的花费、信息搜集的用量和外发，以及检查文件里有没有密钥原文。
// 都是纯函数（读文件的除外），干跑的单元测试直接测它们。
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Delivery, Dot, DotMessage, DotSession, InfoLogEntry, InfoTask } from "@opendots/contracts";

// ---------------- Dot 的模型请求 ----------------

/** 一次模型请求（Dot 会话里的一条 assistant 消息）。 */
export interface DotRequestUsage {
  dotId: string;
  dotName: string;
  role: string;
  sessionId: string;
  /** 这条 assistant 消息在会话里的序号。 */
  ordinal: number;
  /** 会话里的第几次请求（从 0 数）。 */
  requestIndex: number;
  /** 会话的第一次请求：前缀里只有系统提示词和工具，缓存只能是冷的。 */
  firstOfSession: boolean;
  /** 属于会话里的第几批（从 0 数）；第一批之前就有的请求为 -1。 */
  batchIndex: number;
  /** 这一批里的第几次请求（从 0 数）：0 是读这一批时发的那次，之后是工具循环。 */
  requestInBatch: number;
  /** 这一批里各项的 kind（user_message、work_order_result、status_update、patrol……）。 */
  batchKinds: string[];
  /** 这一批末尾带了状态更新（status_update 或完整状态板 status_board）。 */
  statusUpdate: boolean;
  /** 这一批里有模型巡检的摘要（kind=patrol）。 */
  patrol: boolean;
  /** 没命中缓存的输入 token（pi-ai 的 usage.input，不含 cacheRead、cacheWrite）。 */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number;
  /** cacheRead / (input + cacheRead + cacheWrite)；输入为 0 时为 null。 */
  hitRate: number | null;
  stopReason: string | null;
  at: string;
}

export interface UsageAgg {
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number;
  /** 合计的命中率：Σ cacheRead / Σ (input + cacheRead + cacheWrite)。 */
  hitRate: number | null;
}

const BATCH_RE = /<<od:[A-Za-z0-9]+:batch /;
const ITEM_RE = /<<od:[A-Za-z0-9]+:item source=([a-z_]+) kind=([a-z_]+)/g;

/** 消息的文字（pi 的消息：content 是字符串或者内容块数组）。 */
export function messageText(m: unknown): string {
  const c = (m as { content?: unknown } | null | undefined)?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: { type?: string; text?: unknown }) => (b && typeof b.text === "string" ? b.text : "")).join("");
  return "";
}

/** 一批消息里各项的 kind（按出现的先后，去重）。 */
export function batchKinds(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(ITEM_RE)) if (!out.includes(m[2]!)) out.push(m[2]!);
  return out;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function hitRate(input: number, cacheRead: number, cacheWrite: number): number | null {
  const all = input + cacheRead + cacheWrite;
  return all > 0 ? cacheRead / all : null;
}

/**
 * 把每个 Dot 会话里的消息按批分开，取出每次模型请求的用量。
 * 一批从平台拼的那条消息开始（带 `<<od:…:batch` 的 user 或 system 消息），之后的 assistant 消息都算这一批的请求。
 */
export function extractDotRequests(dots: readonly Pick<Dot, "id" | "name" | "role">[], sessions: readonly DotSession[], messages: readonly DotMessage[]): DotRequestUsage[] {
  const out: DotRequestUsage[] = [];
  const dotById = new Map(dots.map((d) => [d.id, d]));
  for (const s of [...sessions].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0))) {
    const dot = dotById.get(s.dotId);
    const list = messages.filter((m) => m.sessionId === s.id).sort((a, b) => a.ordinal - b.ordinal);
    let batchIndex = -1;
    let kinds: string[] = [];
    let inBatch = 0;
    let requestIndex = 0;
    for (const row of list) {
      const m = row.message as { role?: unknown; usage?: Record<string, unknown>; stopReason?: unknown; timestamp?: unknown } | null;
      const role = typeof m?.role === "string" ? m.role : "";
      if (role === "user" || role === "system") {
        const text = messageText(m);
        if (BATCH_RE.test(text)) {
          batchIndex += 1;
          kinds = batchKinds(text);
          inBatch = 0;
        }
        continue;
      }
      if (role !== "assistant") continue;
      const u = m?.usage ?? {};
      const input = num(u.input);
      const cacheRead = num(u.cacheRead);
      const cacheWrite = num(u.cacheWrite);
      const cost = num((u.cost as Record<string, unknown> | undefined)?.total);
      out.push({
        dotId: s.dotId,
        dotName: dot?.name ?? "",
        role: dot?.role ?? "",
        sessionId: s.id,
        ordinal: row.ordinal,
        requestIndex,
        firstOfSession: requestIndex === 0,
        batchIndex,
        requestInBatch: inBatch,
        batchKinds: kinds,
        statusUpdate: kinds.includes("status_update") || kinds.includes("status_board"),
        patrol: kinds.includes("patrol"),
        input,
        cacheRead,
        cacheWrite,
        output: num(u.output),
        costUsd: cost,
        hitRate: hitRate(input, cacheRead, cacheWrite),
        stopReason: typeof m?.stopReason === "string" ? m.stopReason : null,
        at: row.createdAt,
      });
      requestIndex += 1;
      inBatch += 1;
    }
  }
  return out;
}

export function aggregate(list: readonly Pick<DotRequestUsage, "input" | "cacheRead" | "cacheWrite" | "output" | "costUsd">[]): UsageAgg {
  const a = { requests: list.length, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 };
  for (const r of list) {
    a.input += r.input;
    a.cacheRead += r.cacheRead;
    a.cacheWrite += r.cacheWrite;
    a.output += r.output;
    a.costUsd += r.costUsd;
  }
  return { ...a, costUsd: round6(a.costUsd), hitRate: hitRate(a.input, a.cacheRead, a.cacheWrite) };
}

export function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** 一个带状态更新的批次：读这一批时发的那次请求（前缀缓存看它）和整批的合计。 */
export interface StatusUpdateBatch {
  dotId: string;
  dotName: string;
  sessionId: string;
  batchIndex: number;
  kinds: string[];
  /** 读这一批时发的那次请求（requestInBatch=0）。 */
  first: DotRequestUsage;
  all: UsageAgg;
}

export interface DotUsageSummary {
  dotId: string;
  dotName: string;
  role: string;
  all: UsageAgg;
  /** 每个会话的第一次请求。 */
  firstOfSession: UsageAgg;
  /** 之后的请求。 */
  later: UsageAgg;
  /** 之后的请求里，读一批时发的那几次（不含工具循环）。 */
  laterBatchFirst: UsageAgg;
  statusUpdateBatches: StatusUpdateBatch[];
}

/** 按 Dot 汇总：会话第一次请求和之后的分开算，带状态更新的批次单列。 */
export function summarizeDots(list: readonly DotRequestUsage[]): DotUsageSummary[] {
  const ids = [...new Set(list.map((r) => r.dotId))];
  return ids.map((id) => {
    const mine = list.filter((r) => r.dotId === id);
    return {
      dotId: id,
      dotName: mine[0]!.dotName,
      role: mine[0]!.role,
      all: aggregate(mine),
      firstOfSession: aggregate(mine.filter((r) => r.firstOfSession)),
      later: aggregate(mine.filter((r) => !r.firstOfSession)),
      laterBatchFirst: aggregate(mine.filter((r) => !r.firstOfSession && r.requestInBatch === 0)),
      statusUpdateBatches: batchesWhere(mine, (r) => r.statusUpdate),
    };
  });
}

/** 满足条件的批次（按会话、批次分组）。 */
export function batchesWhere(list: readonly DotRequestUsage[], pick: (r: DotRequestUsage) => boolean): StatusUpdateBatch[] {
  const groups = new Map<string, DotRequestUsage[]>();
  for (const r of list) {
    if (!pick(r)) continue;
    const k = `${r.sessionId}:${r.batchIndex}`;
    const g = groups.get(k) ?? [];
    g.push(r);
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => {
    const first = g.find((r) => r.requestInBatch === 0) ?? g[0]!;
    return { dotId: first.dotId, dotName: first.dotName, sessionId: first.sessionId, batchIndex: first.batchIndex, kinds: first.batchKinds, first, all: aggregate(g) };
  });
}

/** 带状态更新、又不是会话第一次请求的那几次"读一批"的请求：看前缀缓存有没有命中。 */
export function statusUpdateCacheProbes(list: readonly DotRequestUsage[]): DotRequestUsage[] {
  return list.filter((r) => r.statusUpdate && r.requestInBatch === 0 && !r.firstOfSession);
}

/** 每个 Dot 的花费：它自己的模型请求加上它发起的信息搜集（平台的日花费上限就是这么算的，m2-spec 3.7）。 */
export interface DotCost {
  dotId: string;
  dotName: string;
  dotCostUsd: number;
  infoCostUsd: number;
  totalUsd: number;
}

export function costByDot(
  dots: readonly Pick<Dot, "id" | "name">[],
  requests: readonly Pick<DotRequestUsage, "dotId" | "costUsd">[],
  infoTasks: readonly { dotId: string; usage: { costUsd: number } }[],
): DotCost[] {
  return dots.map((d) => {
    const dotCostUsd = round6(requests.filter((r) => r.dotId === d.id).reduce((s, r) => s + r.costUsd, 0));
    const infoCostUsd = round6(infoTasks.filter((t) => t.dotId === d.id).reduce((s, t) => s + num(t.usage.costUsd), 0));
    return { dotId: d.id, dotName: d.name, dotCostUsd, infoCostUsd, totalUsd: round6(dotCostUsd + infoCostUsd) };
  });
}

// ---------------- 模型巡检 ----------------

export interface PatrolRound {
  dotId: string;
  dotName: string;
  /** 这一批送进去的巡检序号（attrs patrol）。 */
  seqs: string[];
  sessionId: string;
  batchIndex: number;
  kinds: string[];
  usage: UsageAgg;
  requests: Pick<DotRequestUsage, "ordinal" | "input" | "cacheRead" | "cacheWrite" | "output" | "costUsd" | "hitRate">[];
}

/** 每次模型巡检那一轮（带 kind=patrol 的批次）的 token 和花费。 */
export function patrolRounds(list: readonly DotRequestUsage[], deliveries: readonly Pick<Delivery, "kind" | "dotId" | "sessionId" | "attrs" | "status">[]): PatrolRound[] {
  return batchesWhere(list, (r) => r.patrol).map((b) => {
    const seqs = deliveries
      .filter((d) => d.kind === "patrol" && d.dotId === b.dotId && d.sessionId === b.sessionId && d.status === "delivered")
      .map((d) => d.attrs.patrol ?? "")
      .filter(Boolean);
    const reqs = list.filter((r) => r.sessionId === b.sessionId && r.batchIndex === b.batchIndex);
    return {
      dotId: b.dotId,
      dotName: b.dotName,
      seqs,
      sessionId: b.sessionId,
      batchIndex: b.batchIndex,
      kinds: b.kinds,
      usage: aggregate(reqs),
      requests: reqs.map((r) => ({ ordinal: r.ordinal, input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, output: r.output, costUsd: r.costUsd, hitRate: r.hitRate })),
    };
  });
}

// ---------------- 信息搜集 ----------------

/** 外发的工具（m2-impl-notes"日志的 outbound 分层"第 2 条）。 */
const OUTBOUND_TOOL = (tool: string): boolean => tool === "web_search" || tool === "fetch_url" || tool.startsWith("mcp__");

export interface InfoTaskReport {
  id: string;
  dotId: string;
  mode: string;
  question: string;
  status: string;
  result: { summary: string; findings: { claim: string; sourceRefs: number[] }[]; sources: { n: number; kind: string; ref: string; title: string }[]; gaps: string[]; submitted: boolean } | null;
  /** 结果里的来源网址。 */
  sourceUrls: string[];
  failure: InfoTask["failure"];
  usage: InfoTask["usage"];
  /** 工具层的 web_search 调用次数和其中外发了的次数、发出去的搜索词。 */
  searches: number;
  searchesSent: number;
  queries: string[];
  /** 抓取页数（用量里的 pagesFetched）。 */
  pages: number;
  /** 日志里外发的条数（只数工具层，照网页的口径）。 */
  outbound: number;
  logFile: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/** 读 `<数据目录>/info/<编号>/log.jsonl`；没有时为空。 */
export function readInfoLog(dataDir: string, infoTaskId: string): InfoLogEntry[] {
  if (!/^[A-Za-z0-9_-]+$/.test(infoTaskId)) return [];
  const file = join(dataDir, "info", infoTaskId, "log.jsonl");
  if (!existsSync(file)) return [];
  const out: InfoLogEntry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as InfoLogEntry);
    } catch {
      // 半行（任务还在写）：跳过
    }
  }
  return out;
}

export function infoTaskReport(task: InfoTask, log: readonly InfoLogEntry[]): InfoTaskReport {
  // 工具层按工具名认（明细的 tool 是 fetch_hop、mcp_call 这些，不会叫 web_search）
  const searches = log.filter((e) => e.tool === "web_search");
  const queries = searches.map((e) => (e.params as { query?: unknown } | null)?.query).filter((q): q is string => typeof q === "string");
  const sourceUrls = (task.result?.sources ?? []).filter((s) => s.kind === "url" && /^https?:\/\//i.test(s.ref)).map((s) => s.ref);
  return {
    id: task.id,
    dotId: task.dotId,
    mode: task.mode,
    question: task.question,
    status: task.status,
    result: task.result
      ? { summary: task.result.summary, findings: task.result.findings, sources: task.result.sources, gaps: task.result.gaps, submitted: task.result.submitted }
      : null,
    sourceUrls,
    failure: task.failure,
    usage: task.usage,
    searches: searches.length,
    searchesSent: searches.filter((e) => e.outbound).length,
    queries,
    pages: task.usage.pagesFetched,
    outbound: log.filter((e) => OUTBOUND_TOOL(e.tool) && e.outbound).length,
    logFile: task.logFile,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
  };
}

// ---------------- 密钥原文 ----------------

/** 字符串里出现了几次 needle（needle 为空返回 0）。 */
export function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) n += 1;
  return n;
}

/**
 * 在这些文件和目录（递归）里找密钥原文，返回含有它的文件。按字节找，不打印内容；
 * 读不了的、太大的（> maxBytes）文件记进 skipped。符号链接不跟（链接本身不读）。exclude 里的路径（比如密钥文件本身）跳过。
 */
export function filesContainingSecret(
  paths: readonly string[],
  secret: string,
  opts: { exclude?: readonly string[]; maxBytes?: number } = {},
): { hits: string[]; skipped: string[]; scanned: number } {
  const hits: string[] = [];
  const skipped: string[] = [];
  let scanned = 0;
  if (!secret) return { hits, skipped, scanned };
  const maxBytes = opts.maxBytes ?? 64 * 1024 * 1024;
  const exclude = new Set((opts.exclude ?? []).map((p) => resolve(p)));
  const needle = Buffer.from(secret, "utf8");
  const visit = (p: string, depth: number): void => {
    if (exclude.has(resolve(p))) return;
    let st;
    try {
      st = lstatSync(p, { throwIfNoEntry: false });
    } catch {
      skipped.push(p);
      return;
    }
    if (!st || st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      if (depth > 32) return;
      let names: string[];
      try {
        names = readdirSync(p);
      } catch {
        skipped.push(p);
        return;
      }
      for (const n of names) visit(join(p, n), depth + 1);
      return;
    }
    if (!st.isFile()) return;
    if (st.size > maxBytes) {
      skipped.push(p);
      return;
    }
    try {
      scanned += 1;
      if (readFileSync(p).includes(needle)) hits.push(p);
    } catch {
      skipped.push(p);
    }
  };
  for (const p of paths) visit(p, 0);
  return { hits, skipped, scanned };
}
