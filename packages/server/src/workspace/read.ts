// SPDX-License-Identifier: GPL-3.0-or-later
// workspace_read（m1-spec 6.5，D-99）和 agent_read 的 doc_diff（D-107）。只给结构信息和文档，不读源码。
// 路径一律在工作区内解析，拒绝 `..` 和符号链接跳出。返回的文字由调用方用 source=external 的信封包起来（3.3）。
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { Git, GitRepo } from "../git/git.ts";
import { DIFF_SAFE, GitError } from "../git/git.ts";
import { splitZ } from "../git/status.ts";
import { childSections, isDocPath, renderToc, splitDoc } from "./docs.ts";
import { normalizeRel } from "./glob.ts";

export type WorkspaceReadOp = "tree" | "files" | "branches" | "log" | "diffstat" | "doc_toc" | "doc_section";

export interface WorkspaceReadParams {
  op: WorkspaceReadOp;
  path?: string;
  section?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export type ReadErrorCode = "bad_request" | "invalid_path" | "not_found" | "not_doc" | "too_large" | "git";

export type ReadResult =
  | {
      kind: "ok";
      text: string;
      truncated: boolean;
      /** 还有后续内容时，下一次的起点（doc_diff 分页用）。 */
      nextOffset: number | null;
    }
  | { kind: "error"; code: ReadErrorCode; message: string };

export interface ReadLimits {
  /** tree、files 的条目数（约 500，超出折叠）。 */
  entries: number;
  /** doc_section 每次返回的字数（约 2 万）。 */
  sectionChars: number;
  /** branches、log 的默认条数。 */
  logEntries: number;
  /** doc_diff 每次返回的字数（agent_read 约 3 万）。 */
  diffChars: number;
  /** diffstat 的字数上限。 */
  diffstatChars: number;
  /** 文档文件的大小上限。 */
  maxDocBytes: number;
}

export const DEFAULT_READ_LIMITS: ReadLimits = {
  entries: 500,
  sectionChars: 20_000,
  logEntries: 50,
  diffChars: 30_000,
  diffstatChars: 20_000,
  maxDocBytes: 4 * 1024 * 1024,
};

const ok = (text: string, truncated = false, nextOffset: number | null = null): ReadResult => ({ kind: "ok", text, truncated, nextOffset });
const fail = (code: ReadErrorCode, message: string): ReadResult => ({ kind: "error", code, message });

class ReadError extends Error {
  readonly code: ReadErrorCode;
  constructor(code: ReadErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** 按字符（码点）截断。 */
function cut(text: string, max: number, offset = 0): { text: string; truncated: boolean; next: number | null } {
  const chars = [...text];
  const slice = chars.slice(offset, offset + max).join("");
  const end = offset + max;
  return { text: slice, truncated: end < chars.length || offset > 0, next: end < chars.length ? end : null };
}

/**
 * 把调用方给的相对路径解析到工作区里。拒绝绝对路径、`..`、`.git`；按 realpath 核对没有经符号链接跳出。
 * 返回解析后（跟随符号链接之后）的相对路径。allowMissing 时文件可以不存在（比如已删除的文档），只核对父目录。
 */
export async function resolveInside(root: string, rel: string, opts: { allowMissing?: boolean } = {}): Promise<{ abs: string; rel: string; exists: boolean }> {
  const r = normalizeRel(rel.replace(/\\/g, "/")).replace(/\/+$/, "");
  if (r === "" || r === ".") {
    const realRoot = await realpath(root);
    return { abs: realRoot, rel: "", exists: true };
  }
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw new ReadError("invalid_path", "路径必须是工作区内的相对路径");
  const segs = r.split("/");
  if (segs.includes("..")) throw new ReadError("invalid_path", "路径里不能有 ..");
  if (segs[0] === ".git") throw new ReadError("invalid_path", "不能读 .git");
  const realRoot = await realpath(root);
  const abs = path.join(realRoot, ...segs);
  const within = (p: string) => p === realRoot || p.startsWith(realRoot + path.sep);
  const real = await realpath(abs).catch(() => null);
  if (real === null) {
    if (!opts.allowMissing) throw new ReadError("not_found", `找不到 ${r}`);
    // 找最近的存在的上级目录，核对它没有跳出工作区
    let dir = path.dirname(abs);
    let parent: string | null = null;
    while (parent === null && within(dir)) {
      parent = await realpath(dir).catch(() => null);
      if (parent === null) dir = path.dirname(dir);
    }
    if (parent === null || !within(parent)) throw new ReadError("invalid_path", `路径跳出了工作区：${r}`);
    return { abs, rel: r, exists: false };
  }
  if (!within(real)) throw new ReadError("invalid_path", `路径经符号链接跳出了工作区：${r}`);
  return { abs: real, rel: path.relative(realRoot, real).split(path.sep).join("/"), exists: true };
}

/** git 跟踪的文件加上未跟踪、没被忽略的文件（遵守 .gitignore）。 */
async function listFiles(repo: GitRepo, dir: string): Promise<string[]> {
  const spec = dir ? ["--", `:(literal)${dir}`] : [];
  const out = await repo.out(["ls-files", "-z", "--cached", "--others", "--exclude-standard", ...spec]);
  return [...new Set(splitZ(out))].sort();
}

interface TreeNode {
  dirs: Map<string, TreeNode>;
  files: string[];
  count: number;
}

function buildTree(files: readonly string[], prefix: string): TreeNode {
  const root: TreeNode = { dirs: new Map(), files: [], count: 0 };
  for (const f of files) {
    const rel = prefix ? f.slice(prefix.length + 1) : f;
    const segs = rel.split("/");
    let node = root;
    node.count++;
    for (const s of segs.slice(0, -1)) {
      let next = node.dirs.get(s);
      if (!next) {
        next = { dirs: new Map(), files: [], count: 0 };
        node.dirs.set(s, next);
      }
      next.count++;
      node = next;
    }
    node.files.push(segs[segs.length - 1] as string);
  }
  return root;
}

/** 展开到 depth 层，更深的目录折叠成"（N 个文件）"。 */
function renderTree(node: TreeNode, depth: number, indent = 0, out: string[] = []): string[] {
  const pad = "  ".repeat(indent);
  for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
    if (depth <= 1) out.push(`${pad}${name}/（${child.count} 个文件）`);
    else {
      out.push(`${pad}${name}/`);
      renderTree(child, depth - 1, indent + 1, out);
    }
  }
  for (const f of [...node.files].sort()) out.push(`${pad}${f}`);
  return out;
}

function treeDepth(node: TreeNode): number {
  let d = 0;
  for (const c of node.dirs.values()) d = Math.max(d, treeDepth(c));
  return d + 1;
}

function opTree(files: readonly string[], prefix: string, limit: number): ReadResult {
  if (files.length === 0) return ok("（空）");
  const tree = buildTree(files, prefix);
  const maxDepth = treeDepth(tree);
  let best: string[] | null = null;
  let bestDepth = 0;
  for (let d = 1; d <= maxDepth; d++) {
    const lines = renderTree(tree, d);
    if (lines.length > limit) break;
    best = lines;
    bestDepth = d;
  }
  if (!best) {
    const lines = renderTree(tree, 1);
    const shown = lines.slice(0, limit);
    shown.push(`…还有 ${lines.length - limit} 项没有列出`);
    return ok(shown.join("\n"), true);
  }
  return ok(best.join("\n"), bestDepth < maxDepth);
}

async function opFiles(root: string, files: readonly string[], limit: number): Promise<ReadResult> {
  const lines: string[] = [];
  for (const f of files.slice(0, limit)) {
    const st = await lstat(path.join(root, f)).catch(() => null);
    lines.push(`${st ? st.size : "-"}\t${f}`);
  }
  const truncated = files.length > limit;
  if (truncated) lines.push(`…还有 ${files.length - limit} 个文件没有列出`);
  return ok(`共 ${files.length} 个文件（字节数\t路径）\n${lines.join("\n")}`, truncated);
}

async function rev(repo: GitRepo, r: string): Promise<string> {
  const c = await repo.resolveCommit(r);
  if (!c) throw new ReadError("bad_request", `找不到提交或分支：${r}`);
  return c;
}

/** 文档才能按章节读（D-99）：请求的路径和解析后的路径都要符合文档规则。 */
async function readDoc(root: string, rel: string | undefined, docRules: readonly string[], limits: ReadLimits): Promise<{ rel: string; text: string }> {
  if (!rel) throw new ReadError("bad_request", "需要 path");
  const requested = normalizeRel(rel.replace(/\\/g, "/"));
  const r = await resolveInside(root, rel);
  if (!isDocPath(requested, docRules) || !isDocPath(r.rel, docRules)) {
    throw new ReadError("not_doc", `${requested} 不是文档，Dot 不读源码。要了解它，请派一个只读的 Agent 去读并交回摘要`);
  }
  const st = await lstat(r.abs);
  if (!st.isFile()) throw new ReadError("bad_request", `${requested} 不是文件`);
  if (st.size > limits.maxDocBytes) throw new ReadError("too_large", `${requested} 太大（${st.size} 字节）`);
  return { rel: r.rel, text: (await readFile(r.abs, "utf8")).replace(/^\uFEFF/, "") };
}

export interface WorkspaceReadInput {
  git: Git;
  workspacePath: string;
  docRules: readonly string[];
  params: WorkspaceReadParams;
  limits?: Partial<ReadLimits>;
}

export async function workspaceRead(input: WorkspaceReadInput): Promise<ReadResult> {
  const limits = { ...DEFAULT_READ_LIMITS, ...input.limits };
  const p = input.params;
  const repo = input.git.repo(input.workspacePath);
  try {
    switch (p.op) {
      case "tree":
      case "files": {
        const dir = p.path ? (await resolveInside(input.workspacePath, p.path)).rel : "";
        const files = await listFiles(repo, dir);
        const limit = Math.min(p.limit ?? limits.entries, limits.entries);
        return p.op === "tree" ? opTree(files, dir, limit) : opFiles(await realpath(input.workspacePath), files, limit);
      }
      case "branches": {
        const limit = p.limit ?? limits.logEntries;
        const fmt = "%(HEAD) %(refname:short)%09%(objectname:short)%09%(committerdate:short)%09%(subject)";
        const out = await repo.out(["for-each-ref", `--format=${fmt}`, "--sort=-committerdate", `--count=${limit + 1}`, "refs/heads"]);
        const lines = out.split("\n").filter(Boolean);
        return ok(lines.slice(0, limit).join("\n") || "（没有分支）", lines.length > limit);
      }
      case "log": {
        const limit = p.limit ?? limits.logEntries;
        const start = p.from ? await rev(repo, p.from) : "HEAD";
        const spec = p.path ? ["--", `:(literal)${(await resolveInside(input.workspacePath, p.path, { allowMissing: true })).rel}`] : ["--"];
        const out = await repo.out(["log", "--no-show-signature", "--format=%h %as %an: %s", `-n${limit + 1}`, start, ...spec]);
        const lines = out.split("\n").filter(Boolean);
        return ok(lines.slice(0, limit).join("\n") || "（没有提交）", lines.length > limit);
      }
      case "diffstat": {
        if (!p.from) return fail("bad_request", "diffstat 需要 from（起点），to 默认为 HEAD");
        const a = await rev(repo, p.from);
        const b = await rev(repo, p.to ?? "HEAD");
        const out = await repo.out(["diff", ...DIFF_SAFE, "--stat=200,160", `${a}...${b}`, "--"]);
        const c = cut(out || "（没有改动）", limits.diffstatChars);
        return ok(c.text, c.truncated);
      }
      case "doc_toc": {
        const doc = await readDoc(input.workspacePath, p.path, input.docRules, limits);
        const sections = splitDoc(doc.rel, doc.text);
        if (sections.length === 0) return ok("（空文档）");
        return ok(renderToc(sections, doc.text));
      }
      case "doc_section": {
        if (!p.section) return fail("bad_request", "需要 section（章节编号，来自 doc_toc）");
        const doc = await readDoc(input.workspacePath, p.path, input.docRules, limits);
        const sections = splitDoc(doc.rel, doc.text);
        const s = sections.find((x) => x.number === p.section);
        if (!s) return fail("not_found", `没有第 ${p.section} 节，先用 doc_toc 看目录`);
        const body = doc.text.slice(s.start, s.end);
        const c = cut(body, limits.sectionChars);
        if (!c.truncated) return ok(body);
        const kids = childSections(sections, s.number).map((k) => k.number);
        const hint = kids.length > 0 ? `，可以分别读子章节 ${kids.join("、")}` : "";
        return ok(`${c.text}\n…（本节共 ${[...body].length} 字，只返回了前 ${limits.sectionChars} 字${hint}）`, true);
      }
      default:
        return fail("bad_request", `不支持的操作：${String((p as { op: unknown }).op)}`);
    }
  } catch (e) {
    return toError(e);
  }
}

function toError(e: unknown): ReadResult {
  if (e instanceof ReadError) return fail(e.code, e.message);
  if (e instanceof GitError) return fail("git", e.message);
  if ((e as NodeJS.ErrnoException).code === "ENOENT") return fail("not_found", (e as Error).message);
  throw e;
}

export interface DocDiffInput {
  git: Git;
  workspacePath: string;
  /** 这个 Agent 的起点提交。 */
  startCommit: string;
  path: string;
  docRules: readonly string[];
  /** 分页：从第几个字开始。 */
  offset?: number;
  limits?: Partial<ReadLimits>;
}

/** agent_read 的 doc_diff（D-107）：文档类文件从 Agent 起点到当前工作目录（含未提交的）的 diff。源码一律拒绝。 */
export async function docDiff(input: DocDiffInput): Promise<ReadResult> {
  const limits = { ...DEFAULT_READ_LIMITS, ...input.limits };
  const repo = input.git.repo(input.workspacePath);
  try {
    const requested = normalizeRel(input.path.replace(/\\/g, "/"));
    const r = await resolveInside(input.workspacePath, input.path, { allowMissing: true });
    if (!isDocPath(requested, input.docRules) || !isDocPath(r.rel, input.docRules)) {
      return fail("not_doc", `${requested} 不是文档，不返回源码的 diff；审代码请派审查 Agent`);
    }
    const start = await rev(repo, input.startCommit);
    let out = await repo.out(["diff", ...DIFF_SAFE, start, "--", `:(literal)${r.rel}`]);
    if (out === "" && r.exists) {
      const untracked = splitZ(await repo.out(["ls-files", "-z", "--others", "--exclude-standard", "--", `:(literal)${r.rel}`]));
      if (untracked.length > 0) {
        const text = await readFile(r.abs, "utf8");
        const lines = text.replace(/\n$/, "").split("\n");
        out = `--- /dev/null\n+++ b/${r.rel}\n@@ -0,0 +1,${lines.length} @@（新文件，未跟踪）\n${lines.map((l) => `+${l}`).join("\n")}\n`;
      }
    }
    if (out === "") return ok("（没有改动）");
    const c = cut(out, limits.diffChars, input.offset ?? 0);
    return ok(c.text, c.truncated, c.next);
  } catch (e) {
    return toError(e);
  }
}
