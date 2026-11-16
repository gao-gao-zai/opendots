// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取的三个工具（m2-spec 4.3 第 3 条）：list_dir、read_file、grep。只读，没有副作用。
// 每个工具入口先计一次工具调用（4.6）；交给模型的文字先过 ctx.redact（已知密钥值）再过内容扫描，字数计入 maxCharsRead。
// 到了上限返回"已到上限"的文字，不抛错（provider.ts 的约定）。路径被拒时抛错（模型看到的是错误结果），并记进任务日志。
import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { InfoToolContext } from "../provider.ts";
import { kindOf, PathDenied, type LocalGuard } from "./fsguard.ts";
import { compileGlob, type GlobMatcher } from "./glob.ts";
import { pathApi } from "./paths.ts";
import { DEFAULT_READ_LIMITS, isBinary, readFilePage, type ReadLimits } from "./read.ts";
import { RegexRunner, regexSyntaxProblem } from "./regex.ts";
import { cleanText, privateKeyLines } from "./scan.ts";

export interface LocalLimits extends ReadLimits {
  listMaxEntries: number;
  listMaxDepth: number;
  listDefaultDepth: number;
  /** grep、list_dir 一次最多看多少项（文件和目录都算）。 */
  scanMaxEntries: number;
  /** grep 一次最多读多少字节。 */
  scanMaxBytes: number;
  grepMaxFileBytes: number;
  grepMaxResults: number;
  grepDefaultResults: number;
  /** grep 每条结果最多多少字。 */
  grepLineChars: number;
  /** 正则在每个文件上的时限（毫秒）。 */
  regexTimeoutMs: number;
}

export const DEFAULT_LOCAL_LIMITS: LocalLimits = {
  ...DEFAULT_READ_LIMITS,
  listMaxEntries: 2000,
  listMaxDepth: 4,
  listDefaultDepth: 2,
  scanMaxEntries: 20_000,
  scanMaxBytes: 200 * 1024 * 1024,
  grepMaxFileBytes: 2 * 1024 * 1024,
  grepMaxResults: 200,
  grepDefaultResults: 100,
  grepLineChars: 300,
  regexTimeoutMs: 2000,
};

export const LIMIT_TEXT = "已到上限，请立即用 submit_result 交回已有的结论。";

export interface LocalToolsContext {
  guard: LocalGuard;
  ctx: InfoToolContext;
  limits: LocalLimits;
  /** 正在用的正则 worker（close 时结束）。 */
  runners: Set<RegexRunner>;
}

type Details = Record<string, unknown>;

function result(text: string, details: Details): AgentToolResult<Details> {
  return { content: [{ type: "text", text }], details };
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : dflt;
  return Math.min(max, Math.max(min, n));
}

function cutLine(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 工具的公共外壳：计调用次数、合并中止信号、清洗文字、计字数、被拒时记日志。 */
async function runTool(
  tc: LocalToolsContext,
  tool: string,
  requested: string | undefined,
  signal: AbortSignal | undefined,
  body: (signal: AbortSignal) => Promise<{ text: string; details: Details }>,
): Promise<AgentToolResult<Details>> {
  const { ctx } = tc;
  if (!ctx.budget.take("tool_call")) return result(LIMIT_TEXT, { limited: "tool_call" });
  const sig = signal ? AbortSignal.any([ctx.signal, signal]) : ctx.signal;
  let out: { text: string; details: Details };
  try {
    out = await body(sig);
  } catch (e) {
    if (e instanceof PathDenied) {
      ctx.log({ kind: "local_denied", detail: { parent: tool, tool, path: ctx.redact(requested ?? "."), reason: ctx.redact(e.message) } });
      throw new Error(e.message);
    }
    throw e;
  }
  const text = cleanText(ctx.redact, out.text);
  if (!ctx.budget.take("chars", text.length)) return result(LIMIT_TEXT, { limited: "chars" });
  return result(text, { ...out.details, chars: text.length });
}

class ScanBudget {
  entries = 0;
  bytes = 0;
  hit: "entries" | "bytes" | null = null;
  private readonly limits: LocalLimits;
  constructor(limits: LocalLimits) {
    this.limits = limits;
  }
  takeEntry(): boolean {
    if (this.entries >= this.limits.scanMaxEntries) {
      this.hit = "entries";
      return false;
    }
    this.entries++;
    return true;
  }
  takeBytes(n: number): boolean {
    if (this.bytes + n > this.limits.scanMaxBytes) {
      this.hit = "bytes";
      return false;
    }
    this.bytes += n;
    return true;
  }
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("任务已停止");
}

/** 符号链接：单独解析、单独检查，只描述，不展开（4.3 第 3 条第 5 步）。范围以外的目标不写出路径。 */
async function describeLink(guard: LocalGuard, linkAbs: string): Promise<string> {
  try {
    const placed = guard.place(await guard.linkTarget(linkAbs));
    if (!placed) return "（符号链接，指向可读范围以外，不可读）";
    const where = guard.displayPath(placed.root, placed.rel);
    if (guard.denyReason(placed.root, placed.abs)) return `（符号链接，指向 ${where}，不可读）`;
    return `-> ${where}（符号链接，不展开）`;
  } catch {
    return "（符号链接，不可读）";
  }
}

// ---------- list_dir ----------

async function listDir(tc: LocalToolsContext, p: { path?: string; depth?: number }, signal: AbortSignal): Promise<{ text: string; details: Details }> {
  const { guard, limits } = tc;
  const depth = clampInt(p.depth, 1, limits.listMaxDepth, limits.listDefaultDepth);
  const budget = new ScanBudget(limits);
  const lines: string[] = [];
  let truncated = false;
  const api = pathApi(guard.platform);

  const visit = async (root: number, absDir: string, dirSt: Stats, rel: string, level: number): Promise<void> => {
    checkAbort(signal);
    let names: string[];
    try {
      names = await guard.readDir(absDir, dirSt, Math.max(1, limits.scanMaxEntries - budget.entries + 1));
    } catch (e) {
      const why = e instanceof PathDenied ? e.message : ((e as NodeJS.ErrnoException).code ?? "错误");
      lines.push(`${guard.displayPath(root, rel)}/  （读不了：${why}）`);
      return;
    }
    for (const name of names) {
      if (lines.length >= limits.listMaxEntries) {
        truncated = true;
        return;
      }
      if (!budget.takeEntry()) return;
      const childAbs = api.join(absDir, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const st = await lstat(childAbs).catch(() => null);
      if (!st) continue;
      const disp = guard.displayPath(root, childRel);
      if (st.isSymbolicLink()) {
        if (guard.outOfScope(root, childAbs, false) && guard.outOfScope(root, childAbs, true)) continue;
        lines.push(`${disp} ${await describeLink(guard, childAbs)}`);
        continue;
      }
      const isDir = st.isDirectory();
      if (guard.outOfScope(root, childAbs, isDir)) continue;
      const why = guard.denyReason(root, childAbs);
      if (isDir) {
        if (why) {
          lines.push(`${disp}/  （不可读）`);
          continue;
        }
        if (name === "node_modules") {
          lines.push(`${disp}/  （不展开，要看请单独列这个目录）`);
          continue;
        }
        lines.push(`${disp}/`);
        if (level + 1 < depth) await visit(root, childAbs, st, childRel, level + 1);
        if (truncated || budget.hit) return;
        continue;
      }
      if (why) lines.push(`${disp}  （不可读）`);
      else if (!st.isFile()) lines.push(`${disp}  （${kindOf(st)}，不可读）`);
      else if (st.nlink > 1) lines.push(`${disp}  ${st.size} 字节（硬链接，不可读）`);
      else lines.push(`${disp}  ${st.size} 字节`);
    }
  };

  const multiRootTop = (p.path ?? "").trim() === "" || (p.path ?? "").trim() === ".";
  const starts =
    multiRootTop && guard.roots.length > 1
      ? guard.roots.map((r, i) => ({ root: i, abs: r.real, rel: "" }))
      : [await guard.resolve(p.path, { isDir: true })];
  for (const s of starts) {
    const st = await lstat(s.abs);
    if (!st.isDirectory()) {
      const head = `${guard.displayPath(s.root, s.rel)}  ${st.isFile() ? `${st.size} 字节` : kindOf(st)}（不是目录；读内容请用 read_file）`;
      lines.push(head);
      continue;
    }
    if (starts.length > 1) lines.push(`${guard.displayPath(s.root, s.rel)}/`);
    await visit(s.root, s.abs, st, s.rel, 0);
    if (truncated || budget.hit) break;
  }
  const header = `${starts.length === 1 ? guard.displayPath(starts[0]!.root, starts[0]!.rel) : "可读的根目录"}（深度 ${depth}，${lines.length} 项）：`;
  const notes: string[] = [];
  if (truncated) notes.push(`（已列满 ${limits.listMaxEntries} 项，后面的没列；请指定更深的 path 再看）`);
  if (budget.hit) notes.push(`（这次已经看了 ${budget.entries} 项，到了扫描上限，后面的没列）`);
  return { text: [header, ...(lines.length > 0 ? lines : ["（空目录）"]), ...notes].join("\n"), details: { entries: lines.length, truncated } };
}

// ---------- read_file ----------

async function readFile(tc: LocalToolsContext, p: { path: string; offset?: number; limit?: number }, signal: AbortSignal): Promise<{ text: string; details: Details }> {
  const { guard, limits } = tc;
  if (typeof p.path !== "string" || p.path.trim() === "") throw new PathDenied("要给出文件路径");
  const loc = await guard.resolve(p.path);
  const disp = guard.displayPath(loc.root, loc.rel);
  const offset = clampInt(p.offset, 1, Number.MAX_SAFE_INTEGER, 1);
  const limit = clampInt(p.limit, 1, limits.maxLines, limits.maxLines);
  const { fh, size } = await guard.openFile(loc.abs);
  try {
    const page = await readFilePage(fh, size, offset, limit, limits, signal);
    if (page.kind === "binary") return { text: `${disp} 是二进制文件（${size} 字节），不返回内容。`, details: { path: disp, bytes: size, binary: true } };
    if (page.kind === "too_large")
      return {
        text: `${disp} 太大（${size} 字节）：为了跳到第 ${offset} 行扫过了 ${Math.round(page.scannedBytes / 1048576)} MB 还没到，已停下。请用 grep 找到要看的位置，或者读前面的部分。`,
        details: { path: disp, bytes: size, tooLarge: true },
      };
    if (size === 0) return { text: `${disp}（空文件）`, details: { path: disp, bytes: 0 } };
    if (page.pastEnd) return { text: `${disp} 只有 ${page.totalLines ?? 0} 行，第 ${offset} 行之后没有内容。`, details: { path: disp, bytes: size } };
    const head = `${disp}（${size} 字节，第 ${page.from}–${page.to} 行）：`;
    const foot =
      page.nextOffset !== null
        ? `（${page.lineCut ? "最后一行太长，已截断；" : ""}还有后续内容：用 offset=${page.nextOffset} 接着读）`
        : `（文件结束，共 ${page.totalLines ?? page.to} 行）`;
    return { text: `${head}\n${page.text}\n${foot}`, details: { path: disp, bytes: size, from: page.from, to: page.to } };
  } finally {
    await fh.close().catch(() => {});
  }
}

// ---------- grep ----------

interface GrepStats {
  files: number;
  large: number;
  binary: number;
  denied: number;
  links: number;
  special: number;
  unreadable: number;
}

interface FileEntry {
  root: number;
  abs: string;
  rel: string;
  size: number;
}

/** 递归列出要搜的文件：不跟符号链接、跳过 node_modules 和 .git、被拒的和 scope.paths 之外的不进。 */
async function* walkFiles(
  tc: LocalToolsContext,
  root: number,
  absDir: string,
  dirSt: Stats,
  rel: string,
  budget: ScanBudget,
  stats: GrepStats,
  signal: AbortSignal,
): AsyncGenerator<FileEntry> {
  const { guard, limits } = tc;
  const api = pathApi(guard.platform);
  let names: string[];
  try {
    names = await guard.readDir(absDir, dirSt, Math.max(1, limits.scanMaxEntries - budget.entries + 1));
  } catch {
    stats.unreadable++;
    return;
  }
  for (const name of names) {
    checkAbort(signal);
    if (!budget.takeEntry()) return;
    const childAbs = api.join(absDir, name);
    const childRel = rel === "" ? name : `${rel}/${name}`;
    const st = await lstat(childAbs).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      stats.links++;
      continue;
    }
    if (st.isDirectory()) {
      if (name === "node_modules" || name.toLowerCase() === ".git") continue;
      if (guard.denyReason(root, childAbs)) {
        stats.denied++;
        continue;
      }
      if (guard.outOfScope(root, childAbs, true)) continue;
      yield* walkFiles(tc, root, childAbs, st, childRel, budget, stats, signal);
      if (budget.hit) return;
      continue;
    }
    if (guard.outOfScope(root, childAbs, false)) continue;
    if (guard.denyReason(root, childAbs)) {
      stats.denied++;
      continue;
    }
    if (!st.isFile()) {
      stats.special++;
      continue;
    }
    yield { root, abs: childAbs, rel: childRel, size: st.size };
  }
}

/** grep 的 glob 参数：不带 / 的按文件名，带 / 的按相对路径。用 glob.ts（不会回溯爆炸），写法太复杂时报错给模型。 */
function grepGlob(glob: string, platform: NodeJS.Platform): (rel: string) => boolean {
  const g = glob.replaceAll("\\", "/");
  let m: GlobMatcher;
  try {
    m = compileGlob(g, { nocase: platform === "win32" });
  } catch (e) {
    throw new Error(`glob 写法不能用：${(e as Error).message}`);
  }
  if (!g.includes("/")) return (rel) => m(rel.slice(rel.lastIndexOf("/") + 1));
  return m;
}

/** 只读一个已经解析好的文件的前 max+1 字节（文件在扫描之后变大了也不多读）。 */
async function readSmall(tc: LocalToolsContext, abs: string, max: number): Promise<Buffer | null> {
  let opened;
  try {
    opened = await tc.guard.openFile(abs);
  } catch (e) {
    if (e instanceof PathDenied) return null;
    throw e;
  }
  const { fh, size } = opened;
  try {
    const want = Math.min(size, max) + 1;
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return buf.subarray(0, got);
  } finally {
    await fh.close().catch(() => {});
  }
}

async function grep(
  tc: LocalToolsContext,
  p: { pattern: string; regex?: boolean; path?: string; glob?: string; maxResults?: number },
  signal: AbortSignal,
): Promise<{ text: string; details: Details }> {
  const { guard, limits } = tc;
  if (typeof p.pattern !== "string" || p.pattern === "") throw new Error("pattern 不能为空");
  const useRegex = p.regex === true;
  if (useRegex) {
    const bad = regexSyntaxProblem(p.pattern);
    if (bad) throw new Error(`正则写法有误：${bad}`);
  }
  const max = clampInt(p.maxResults, 1, limits.grepMaxResults, limits.grepDefaultResults);
  const glob = typeof p.glob === "string" && p.glob.trim() !== "" ? p.glob.trim() : null;
  const globOk = glob ? grepGlob(glob, guard.platform) : null;
  const budget = new ScanBudget(limits);
  const stats: GrepStats = { files: 0, large: 0, binary: 0, denied: 0, links: 0, special: 0, unreadable: 0 };
  const hits: string[] = [];
  let slow: string | null = null;

  const all = (p.path ?? "").trim() === "" || (p.path ?? "").trim() === ".";
  const starts = all ? guard.roots.map((r, i) => ({ root: i, abs: r.real, rel: "" })) : [await guard.resolve(p.path, { isDir: true })];

  async function* targets(): AsyncGenerator<FileEntry> {
    for (const s of starts) {
      const st = await lstat(s.abs);
      if (st.isDirectory()) yield* walkFiles(tc, s.root, s.abs, st, s.rel, budget, stats, signal);
      else {
        // 直接指定的文件：resolve 只核对了"通往范围"，这里再按文件核对一遍
        if (guard.outOfScope(s.root, s.abs, false)) throw new PathDenied(`${p.path}：不在这次任务限定的路径里`);
        if (!st.isFile()) throw new PathDenied(`${p.path}：不是普通文件（${kindOf(st)}）`);
        yield { root: s.root, abs: s.abs, rel: s.rel, size: st.size };
      }
      if (budget.hit) return;
    }
  }

  const runner = useRegex ? new RegexRunner({ timeoutMs: limits.regexTimeoutMs }) : null;
  if (runner) tc.runners.add(runner);
  try {
    for await (const f of targets()) {
      if (hits.length >= max) break;
      checkAbort(signal);
      if (globOk && !globOk(f.rel)) continue;
      if (f.size > limits.grepMaxFileBytes) {
        stats.large++;
        continue;
      }
      if (!budget.takeBytes(f.size)) break;
      const buf = await readSmall(tc, f.abs, limits.grepMaxFileBytes);
      if (buf === null) {
        stats.unreadable++;
        continue;
      }
      if (buf.length > limits.grepMaxFileBytes) {
        stats.large++;
        continue;
      }
      if (isBinary(buf, buf.length, limits.sniffBytes)) {
        stats.binary++;
        continue;
      }
      stats.files++;
      const content = buf.toString("utf8");
      const lines = content.split("\n");
      let idx: number[];
      if (runner) {
        const o = await runner.run(p.pattern, content, max - hits.length, signal);
        checkAbort(signal);
        if (o.kind === "timeout") {
          slow = guard.displayPath(f.root, f.rel);
          break;
        }
        if (o.kind === "error") throw new Error(o.message);
        idx = o.lines;
      } else {
        idx = [];
        for (let i = 0; i < lines.length && idx.length < max - hits.length; i++) if (lines[i]!.includes(p.pattern)) idx.push(i);
      }
      if (idx.length === 0) continue;
      const hidden = content.includes("PRIVATE KEY") ? privateKeyLines(lines) : null;
      const disp = guard.displayPath(f.root, f.rel);
      for (const i of idx) {
        if (hidden?.has(i)) continue;
        // 先清洗再截断：截在令牌或已知密钥值中间时，前半截就认不出了
        const line = cleanText(tc.ctx.redact, lines[i]!.replace(/\r$/, "").trim());
        hits.push(`${disp}:${i + 1}: ${cutLine(line, limits.grepLineChars)}`);
        if (hits.length >= max) break;
      }
    }
  } finally {
    if (runner) {
      tc.runners.delete(runner);
      await runner.close();
    }
  }

  const where = all ? (guard.roots.length > 1 ? "所有根目录" : ".") : guard.displayPath(starts[0]!.root, starts[0]!.rel);
  const lines: string[] = [];
  if (slow) lines.push(`正则太慢，已中止，请改用字面量（在 ${slow} 上超过 ${limits.regexTimeoutMs / 1000} 秒）。`);
  lines.push(`在 ${where} 里按${useRegex ? "正则" : "字面量"}查找 ${JSON.stringify(p.pattern)}${glob ? `（文件 ${glob}）` : ""}：${hits.length} 条${hits.length >= max ? "（到了条数上限，可能还有）" : ""}`);
  lines.push(...hits);
  const skipped: string[] = [];
  if (stats.large > 0) skipped.push(`${stats.large} 个超过 ${Math.round(limits.grepMaxFileBytes / 1048576)} MB`);
  if (stats.binary > 0) skipped.push(`${stats.binary} 个二进制文件`);
  if (stats.denied > 0) skipped.push(`${stats.denied} 个拒绝读取的`);
  if (stats.links > 0) skipped.push(`${stats.links} 个符号链接（要看请用 read_file）`);
  if (stats.special + stats.unreadable > 0) skipped.push(`${stats.special + stats.unreadable} 个读不了的`);
  lines.push(`（搜了 ${stats.files} 个文件${skipped.length > 0 ? `；跳过 ${skipped.join("、")}` : ""}）`);
  if (budget.hit) lines.push(`（到了这次的扫描上限：${budget.hit === "entries" ? `${limits.scanMaxEntries} 项` : `${Math.round(limits.scanMaxBytes / 1048576)} MB`}，后面的没搜；请用 path 缩小范围）`);
  return { text: lines.join("\n"), details: { hits: hits.length, files: stats.files, regexTimeout: slow !== null } };
}

// ---------- 工具定义 ----------

export function localTools(tc: LocalToolsContext): AgentTool<any>[] {
  const { guard, limits } = tc;
  const rootsText = guard.roots.map((r) => r.real).join("、");
  const pathHint =
    guard.roots.length > 1
      ? `可读的根目录：${rootsText}。有几个根目录，请写绝对路径（相对路径按第一个根目录算）。`
      : `可读的根目录：${rootsText}。写相对根目录的路径，或者根目录下的绝对路径。`;
  return [
    {
      name: "list_dir",
      label: "列目录",
      description: [
        "列出目录里的文件和子目录（只读）。",
        pathHint,
        `depth 是往下列几层（默认 ${limits.listDefaultDepth}，最多 ${limits.listMaxDepth}），一次最多列 ${limits.listMaxEntries} 项。`,
        ".env、私钥、.git 这类按名字拒绝读取的照样列出，标\"不可读\"；符号链接只写指向哪里，不展开。",
      ].join(""),
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "要列的目录；. 表示根目录" },
          depth: { type: "integer", minimum: 1, maximum: limits.listMaxDepth, description: "往下列几层" },
        },
        required: ["path"],
      },
      execute: (_id: string, params: { path: string; depth?: number }, signal?: AbortSignal) =>
        runTool(tc, "list_dir", params.path, signal, (s) => listDir(tc, params, s)),
    },
    {
      name: "read_file",
      label: "读文件",
      description: [
        "读一个文本文件（只读），每行前面带行号。",
        pathHint,
        `offset 是从第几行开始（从 1 开始，默认 1），limit 是最多读几行（默认、最多 ${limits.maxLines} 行；每次最多约 ${limits.maxChars} 字）。`,
        "二进制文件只返回大小。疑似密钥的内容会被换成占位符。",
      ].join(""),
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          offset: { type: "integer", minimum: 1, description: "从第几行开始，从 1 开始" },
          limit: { type: "integer", minimum: 1, maximum: limits.maxLines, description: "最多读几行" },
        },
        required: ["path"],
      },
      execute: (_id: string, params: { path: string; offset?: number; limit?: number }, signal?: AbortSignal) =>
        runTool(tc, "read_file", params.path, signal, (s) => readFile(tc, params, s)),
    },
    {
      name: "grep",
      label: "查找内容",
      description: [
        "在文件内容里逐行查找（只读）。默认按字面量匹配（区分大小写）；regex 为 true 时按 JavaScript 正则匹配，太慢会被中止。",
        pathHint,
        "path 限定在哪个目录或文件里找（默认整个根目录）；glob 筛选文件：不带 / 的按文件名（如 *.ts），带 / 的按相对路径（如 src/**/*.ts）。",
        `maxResults 默认 ${limits.grepDefaultResults}、最多 ${limits.grepMaxResults}。跳过 ${Math.round(limits.grepMaxFileBytes / 1048576)} MB 以上的文件、二进制文件、符号链接、node_modules 和 .git。`,
      ].join(""),
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "要找的文字（regex 为 true 时是正则）" },
          regex: { type: "boolean", description: "按正则匹配，默认 false" },
          path: { type: "string", description: "在哪个目录或文件里找" },
          glob: { type: "string", description: "只找这些文件" },
          maxResults: { type: "integer", minimum: 1, maximum: limits.grepMaxResults, description: "最多返回几条" },
        },
        required: ["pattern"],
      },
      execute: (_id: string, params: { pattern: string; regex?: boolean; path?: string; glob?: string; maxResults?: number }, signal?: AbortSignal) =>
        runTool(tc, "grep", params.path, signal, (s) => grep(tc, params, s)),
    },
  ];
}
