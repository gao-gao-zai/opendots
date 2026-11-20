// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 Codex 大脑验收（real-m5-codex-dot.ts）的守护：CODEX_HOME 的 config.toml 前后的哈希和新增的行（只有路径和信任级别，
// 文件里没有密钥）、sessions 下新建的文件（只记路径）、跑完后在报告和日志里找像 JWT 的串。auth.json 只看在不在（stat），不读。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { JWT_RE } from "./codex-dot-wire.ts";

export interface ConfigSnapshot {
  file: string;
  exists: boolean;
  sha256: string | null;
  lines: string[];
}

/** 读 config.toml（不改）：哈希和每一行（比较用，报告里只放新增、删掉的行）。 */
export function snapshotConfig(codexHome: string): ConfigSnapshot {
  const file = join(codexHome, "config.toml");
  if (!existsSync(file)) return { file, exists: false, sha256: null, lines: [] };
  const raw = readFileSync(file);
  return { file, exists: true, sha256: createHash("sha256").update(raw).digest("hex"), lines: raw.toString("utf8").split("\n") };
}

/** 前后两次的差别：新增的行、删掉的行（按多重集合比，顺序不管）。 */
export function configDiff(before: ConfigSnapshot, after: ConfigSnapshot): { changed: boolean; added: string[]; removed: string[] } {
  const count = (ls: string[]) => {
    const m = new Map<string, number>();
    for (const l of ls) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const a = count(before.lines);
  const b = count(after.lines);
  const added: string[] = [];
  const removed: string[] = [];
  for (const [l, n] of b) for (let i = 0; i < n - (a.get(l) ?? 0); i++) added.push(l);
  for (const [l, n] of a) for (let i = 0; i < n - (b.get(l) ?? 0); i++) removed.push(l);
  return { changed: before.sha256 !== after.sha256 || before.exists !== after.exists, added, removed };
}

/** <CODEX_HOME>/sessions 下的文件（相对路径），只看名字不读内容。 */
export function listSessionFiles(codexHome: string): string[] {
  const dir = join(codexHome, "sessions");
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 6) return;
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f, depth + 1);
      else if (e.isFile()) out.push(relative(codexHome, f));
    }
  };
  if (existsSync(dir)) walk(dir, 0);
  return out.sort();
}

/** auth.json 在不在（只 stat，不读）。 */
export function authFilePresent(codexHome: string): boolean {
  try {
    return statSync(join(codexHome, "auth.json")).isFile();
  } catch {
    return false;
  }
}

/** 在这些文件和目录里找像 JWT 的串：返回命中的文件（相对 root）和次数，不返回串本身。大于 64 MB 的文件跳过。 */
export function scanForJwt(paths: readonly string[], root: string, o: { exclude?: readonly string[] } = {}): { hits: { file: string; count: number }[]; scanned: number; skipped: string[] } {
  const hits: { file: string; count: number }[] = [];
  const skipped: string[] = [];
  let scanned = 0;
  const exclude = new Set(o.exclude ?? []);
  const visit = (p: string, depth: number) => {
    if (exclude.has(p) || depth > 12) return;
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = readdirSync(p);
      } catch {
        skipped.push(relative(root, p));
        return;
      }
      for (const n of names) visit(join(p, n), depth + 1);
      return;
    }
    if (!st.isFile()) return;
    if (st.size > 64 * 1024 * 1024) {
      skipped.push(relative(root, p));
      return;
    }
    scanned++;
    try {
      const text = readFileSync(p).toString("latin1");
      const n = (text.match(JWT_RE) ?? []).length;
      if (n > 0) hits.push({ file: relative(root, p) || p, count: n });
    } catch {
      skipped.push(relative(root, p));
    }
  };
  for (const p of paths) visit(p, 0);
  return { hits, scanned, skipped };
}
