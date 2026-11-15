// SPDX-License-Identifier: GPL-3.0-or-later
// 小型 glob 匹配（改动范围 6.3、文档规则 6.5、要复制的被忽略文件 6.1）。不引新依赖。
// 规则和 .gitignore 接近：
// - 不含 `/` 的模式（如 `*.md`、`README*`）匹配任意目录下的文件名；
// - 含 `/` 的模式从工作区根目录算起（开头的 `/` 可写可不写）；
// - 以 `/` 结尾的模式表示目录，匹配它下面的所有文件（`src/` 等于 `src/**`）；
// - `**` 匹配零个或多个目录，`*` 匹配除 `/` 以外的任意字符，`?` 匹配一个非 `/` 字符，`\` 转义下一个字符；
// - 路径分隔符一律写 `/`（git 输出的路径也是 `/`）。

export interface GlobOptions {
  nocase?: boolean;
}

const cache = new Map<string, RegExp>();

function escapeRe(c: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c;
}

/** 把一个（已规范化的、从根目录算起的）模式转成正则。 */
function compile(pattern: string, nocase: boolean): RegExp {
  const key = `${nocase ? "i" : "c"}:${pattern}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "\\" && i + 1 < pattern.length) {
      re += escapeRe(pattern[++i] as string);
    } else if (c === "*") {
      if (pattern[i + 1] === "*") {
        const atStart = i === 0 || pattern[i - 1] === "/";
        const next = pattern[i + 2];
        if (atStart && next === "/") {
          // `**/`：零个或多个目录
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += escapeRe(c);
    }
  }
  const out = new RegExp(`^${re}$`, nocase ? "i" : "");
  cache.set(key, out);
  return out;
}

export function hasGlobChars(pattern: string): boolean {
  return /[*?\\]/.test(pattern);
}

/** 规范化路径：去掉开头的 `./` 和 `/`。 */
export function normalizeRel(p: string): string {
  let s = p;
  while (s.startsWith("./")) s = s.slice(2);
  return s.replace(/^\/+/, "");
}

/** 一个相对路径是否匹配模式。 */
export function matchGlob(pattern: string, filePath: string, opts: GlobOptions = {}): boolean {
  const nocase = opts.nocase ?? false;
  const p = normalizeRel(filePath);
  let pat = pattern.trim();
  if (pat === "") return false;
  if (pat.endsWith("/")) pat += "**";
  const anchored = pat.includes("/");
  pat = normalizeRel(pat);
  if (anchored) return compile(pat, nocase).test(p);
  const base = p.slice(p.lastIndexOf("/") + 1);
  return compile(pat, nocase).test(base);
}

export function matchAny(patterns: readonly string[], filePath: string, opts: GlobOptions = {}): boolean {
  return patterns.some((g) => matchGlob(g, filePath, opts));
}

/** 模式里第一个带通配符的段之前的目录（复制被忽略的文件时从这里开始找）。 */
export function staticPrefix(pattern: string): string {
  const segs = normalizeRel(pattern).split("/");
  const out: string[] = [];
  for (const s of segs.slice(0, -1)) {
    if (hasGlobChars(s)) break;
    out.push(s);
  }
  return out.join("/");
}
