// SPDX-License-Identifier: GPL-3.0-or-later
// 新工作区复制项目声明的、被 git 忽略的文件（m1-spec 6.1，D-139）。比如 `.env`：复制含密钥的文件等于把密钥交给 Agent。
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { Git } from "../git/git.ts";
import { splitZ } from "../git/status.ts";
import { hasGlobChars, matchGlob, normalizeRel, staticPrefix } from "./glob.ts";

export interface CopyResult {
  /** 复制过去的（相对路径）。 */
  copied: string[];
  /** 声明了但项目里没有的。 */
  missing: string[];
  /** 没复制的：路径不安全、跳出项目目录、或者在工作区里是被跟踪的文件。 */
  skipped: string[];
}

const MAX_WALK = 20_000;

function unsafeRel(rel: string): boolean {
  if (rel === "" || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return true;
  const segs = rel.split("/");
  return segs.includes("..") || segs[0] === ".git";
}

/** 从 dir 往下找文件（不跟随符号链接，跳过 .git）。 */
async function walk(root: string, relDir: string, out: string[]): Promise<void> {
  const abs = path.join(root, relDir);
  const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (out.length >= MAX_WALK) return;
    if (e.name === ".git") continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(root, rel, out);
    else out.push(rel);
  }
}

async function inside(root: string, p: string): Promise<boolean> {
  const [r, t] = await Promise.all([realpath(root), realpath(p).catch(() => null)]);
  return t !== null && (t === r || t.startsWith(r + path.sep));
}

export async function copyIgnoredFiles(git: Git, projectRoot: string, worktreePath: string, patterns: readonly string[]): Promise<CopyResult> {
  const res: CopyResult = { copied: [], missing: [], skipped: [] };
  const candidates = new Set<string>();
  for (const raw of patterns) {
    const pat = normalizeRel(raw.trim());
    if (!hasGlobChars(pat)) {
      const rel = pat.replace(/\/+$/, "");
      if (unsafeRel(rel)) res.skipped.push(raw);
      else if (!existsSync(path.join(projectRoot, rel))) res.missing.push(rel);
      else candidates.add(rel);
      continue;
    }
    const prefix = staticPrefix(pat);
    if (prefix && unsafeRel(prefix)) {
      res.skipped.push(raw);
      continue;
    }
    const found: string[] = [];
    await walk(projectRoot, prefix, found);
    const hits = found.filter((f) => matchGlob(pat, f));
    if (hits.length === 0) res.missing.push(raw);
    for (const h of hits) candidates.add(h);
  }
  if (candidates.size === 0) return res;

  // 在工作区里被跟踪的文件不覆盖（项目目录里的版本可能有没提交的改动）
  const wt = git.repo(worktreePath);
  const list = [...candidates].sort();
  const tracked = new Set(splitZ(await wt.out(["ls-files", "-z", "--", ...list.map((p) => `:(literal)${p}`)])));
  for (const rel of list) {
    const src = path.join(projectRoot, rel);
    const st = await lstat(src).catch(() => null);
    const isTracked = st?.isDirectory() ? [...tracked].some((t) => t.startsWith(`${rel}/`)) : tracked.has(rel);
    if (!st || isTracked || !(await inside(projectRoot, src))) {
      res.skipped.push(rel);
      continue;
    }
    const dst = path.join(worktreePath, rel);
    await mkdir(path.dirname(dst), { recursive: true });
    await cp(src, dst, { recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true });
    res.copied.push(rel);
  }
  return res;
}
