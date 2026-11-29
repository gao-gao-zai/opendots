// SPDX-License-Identifier: GPL-3.0-or-later
// 新工作区复制项目声明的、被 git 忽略的文件（m1-spec 6.1，D-139）。比如 `.env`：复制含密钥的文件等于把密钥交给 Agent。
// 文件操作走 git.host（m7-spec 3.3、6.1），路径用 host.pathApi。服务器上复制在服务器上做（6.2）：服务器的 Host 整个交给
// 助手的 `ws.copyIgnored`，助手那头复用这里，配服务器自己的本机 Host；本机经助手一个个复制是做不到的（host.fs.copy 在服务器的 Host 上抛错）。
import type { CopyIgnoredResult, Host } from "../host/api.ts";
import type { Git } from "../git/git.ts";
import { splitZ } from "../git/status.ts";
import { hasGlobChars, matchGlob, normalizeRel, staticPrefix } from "./glob.ts";

export type CopyResult = CopyIgnoredResult;

const MAX_WALK = 20_000;

function unsafeRel(rel: string, P: Host["pathApi"]): boolean {
  if (rel === "" || P.isAbsolute(rel) || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return true;
  const segs = rel.split("/");
  return segs.includes("..") || segs[0] === ".git";
}

/** 从 dir 往下找文件（不跟随符号链接，跳过 .git）。 */
async function walk(host: Host, root: string, relDir: string, out: string[]): Promise<void> {
  const abs = host.pathApi.join(root, relDir);
  const entries = await host.fs.list(abs).catch(() => []);
  for (const e of entries) {
    if (out.length >= MAX_WALK) return;
    if (e.name === ".git") continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.type === "dir") await walk(host, root, rel, out);
    else out.push(rel);
  }
}

async function inside(host: Host, root: string, p: string): Promise<boolean> {
  const [r, t] = await Promise.all([host.fs.realpath(root), host.fs.realpath(p).catch(() => null)]);
  return t !== null && (t === r || t.startsWith(r + host.pathApi.sep));
}

export async function copyIgnoredFiles(git: Git, projectRoot: string, worktreePath: string, patterns: readonly string[]): Promise<CopyResult> {
  const host = git.host;
  if (host.worktree !== null) {
    // 服务器上：整个在服务器上做（6.2）
    if (patterns.length === 0) return { copied: [], missing: [], skipped: [] };
    return host.worktree.copyIgnored({ binary: git.binary, projectRoot, worktreePath, patterns });
  }
  const P = host.pathApi;
  const exists = async (p: string) => (await host.fs.statBatch([p], { follow: true }))[0] !== null;
  const res: CopyResult = { copied: [], missing: [], skipped: [] };
  const candidates = new Set<string>();
  for (const raw of patterns) {
    const pat = normalizeRel(raw.trim());
    if (!hasGlobChars(pat)) {
      const rel = pat.replace(/\/+$/, "");
      if (unsafeRel(rel, P)) res.skipped.push(raw);
      else if (!(await exists(P.join(projectRoot, rel)))) res.missing.push(rel);
      else candidates.add(rel);
      continue;
    }
    const prefix = staticPrefix(pat);
    if (prefix && unsafeRel(prefix, P)) {
      res.skipped.push(raw);
      continue;
    }
    const found: string[] = [];
    await walk(host, projectRoot, prefix, found);
    const hits = found.filter((f) => matchGlob(pat, f));
    if (hits.length === 0) res.missing.push(raw);
    for (const h of hits) candidates.add(h);
  }
  if (candidates.size === 0) return res;

  // 在工作区里被跟踪的文件不覆盖（项目目录里的版本可能有没提交的改动）
  const wt = git.repo(worktreePath);
  const list = [...candidates].sort();
  const tracked = new Set(splitZ(await wt.out(["ls-files", "-z", "--", ...list.map((p) => `:(literal)${p}`)])));
  const stats = await host.fs.statBatch(list.map((rel) => P.join(projectRoot, rel)));
  for (const [i, rel] of list.entries()) {
    const src = P.join(projectRoot, rel);
    const st = stats[i] ?? null;
    const isTracked = st?.type === "dir" ? [...tracked].some((t) => t.startsWith(`${rel}/`)) : tracked.has(rel);
    if (!st || isTracked || !(await inside(host, projectRoot, src))) {
      res.skipped.push(rel);
      continue;
    }
    const dst = P.join(worktreePath, rel);
    await host.fs.mkdirp(P.dirname(dst));
    await host.fs.copy(src, dst);
    res.copied.push(rel);
  }
  return res;
}
