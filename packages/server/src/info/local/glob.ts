// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取用的 glob 匹配（grep 的 glob 参数、scope.paths 的 glob 写法）。
// 不用 node:path 的 matchesGlob（内置的 minimatch）：它在主线程上把 glob 编译成回溯正则，花括号还会指数展开。
// glob 来自信息搜集模型（可能被读到的内容注入）或 Dot，`*a*a*a*a*a*a*a*a*b` 对着 40 个字符的文件名就要几秒，
// `{a,b}` 连写 16 次就把整个平台卡住几分钟（HTTP、DotRuntime、执行器、看门狗共用一个事件循环）。
// 这里自己实现：每段用双指针做通配匹配（最坏 O(模式长度 × 名字长度)，不回溯爆炸），`**` 按段做动态规划；
// 花括号展开有个数上限，模式有长度上限，超了报"glob 太复杂"。
// 支持：`*`（不跨 /）、`?`、`[abc]`、`[a-z]`、`[!x]`/`[^x]`、整段的 `**`（零层或多层目录）、`{a,b}`（可以嵌套）。
// `.` 开头的名字和别的名字一样匹配（不照 minimatch 的 dot 规则；按名字拒绝读取另有一层）。

/** 模式最长多少个字符。 */
export const GLOB_MAX_LENGTH = 256;
/** 花括号最多展开成几个模式。 */
export const GLOB_MAX_ALTERNATIVES = 32;

export class GlobTooComplex extends Error {
  override readonly name = "GlobTooComplex";
}

type Tok = { k: "lit"; c: string } | { k: "any" } | { k: "star" } | { k: "class"; neg: boolean; ranges: [string, string][] };
type Seg = Tok[] | "globstar";

/** 花括号展开：找第一个顶层、带逗号的 {…}，逐个替换后递归；结果超过上限就报错（不会先算完指数个再数）。 */
function expandBraces(p: string, out: string[]): void {
  let depth = 0;
  let start = -1;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (c === "}" && depth > 0) {
      depth--;
      if (depth !== 0) continue;
      const inner = p.slice(start + 1, i);
      const parts: string[] = [];
      let d = 0;
      let from = 0;
      for (let j = 0; j < inner.length; j++) {
        if (inner[j] === "{") d++;
        else if (inner[j] === "}" && d > 0) d--;
        else if (inner[j] === "," && d === 0) {
          parts.push(inner.slice(from, j));
          from = j + 1;
        }
      }
      parts.push(inner.slice(from));
      if (parts.length < 2) continue; // {a} 没有逗号：当普通字符
      const head = p.slice(0, start);
      const tail = p.slice(i + 1);
      for (const part of parts) expandBraces(head + part + tail, out);
      return;
    }
  }
  out.push(p);
  if (out.length > GLOB_MAX_ALTERNATIVES) throw new GlobTooComplex(`花括号展开后超过 ${GLOB_MAX_ALTERNATIVES} 个模式`);
}

function parseSegment(seg: string): Tok[] {
  const chars = Array.from(seg);
  const toks: Tok[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === "*") {
      if (toks.at(-1)?.k !== "star") toks.push({ k: "star" }); // 连着的 * 合成一个
    } else if (c === "?") toks.push({ k: "any" });
    else if (c === "[") {
      let j = i + 1;
      let neg = false;
      if (chars[j] === "!" || chars[j] === "^") {
        neg = true;
        j++;
      }
      const ranges: [string, string][] = [];
      let first = true;
      let closed = false;
      for (; j < chars.length; j++) {
        const x = chars[j]!;
        if (x === "]" && !first) {
          closed = true;
          break;
        }
        first = false;
        if (chars[j + 1] === "-" && chars[j + 2] !== undefined && chars[j + 2] !== "]") {
          ranges.push([x, chars[j + 2]!]);
          j += 2;
        } else ranges.push([x, x]);
      }
      if (!closed) toks.push({ k: "lit", c }); // 没有配对的 ]：当普通字符
      else {
        toks.push({ k: "class", neg, ranges });
        i = j;
      }
    } else toks.push({ k: "lit", c });
  }
  return toks;
}

function tokMatches(t: Tok, ch: string): boolean {
  if (t.k === "lit") return t.c === ch;
  if (t.k === "any") return true;
  if (t.k === "class") {
    const hit = t.ranges.some(([a, b]) => ch >= a && ch <= b);
    return t.neg ? !hit : hit;
  }
  return false;
}

/** 一段的通配匹配：经典的双指针，回到上一个 * 只回一层，最坏 O(n·m)。 */
function matchSegment(toks: Tok[], name: string): boolean {
  const s = Array.from(name);
  let ti = 0;
  let si = 0;
  let star = -1;
  let mark = 0;
  while (si < s.length) {
    const t = toks[ti];
    if (t && t.k === "star") {
      star = ti++;
      mark = si;
    } else if (t && tokMatches(t, s[si]!)) {
      ti++;
      si++;
    } else if (star >= 0) {
      ti = star + 1;
      si = ++mark;
    } else return false;
  }
  while (toks[ti]?.k === "star") ti++;
  return ti === toks.length;
}

/** 按段匹配：`**` 是零层或多层，动态规划，O(模式段数 × 路径段数) 次段匹配。 */
function matchSegments(pat: Seg[], path: string[]): boolean {
  const P = pat.length;
  const S = path.length;
  // next[j]：pat[i+1..] 能不能匹配 path[j..]
  let next: boolean[] = Array.from({ length: S + 1 }, (_, j) => j === S);
  for (let i = P - 1; i >= 0; i--) {
    const cur: boolean[] = Array.from({ length: S + 1 }, () => false);
    const seg = pat[i]!;
    for (let j = S; j >= 0; j--) {
      if (seg === "globstar") cur[j] = next[j]! || (j < S && cur[j + 1]!);
      else cur[j] = j < S && next[j + 1]! && matchSegment(seg, path[j]!);
    }
    next = cur;
  }
  return next[0]!;
}

function splitPath(p: string): string[] {
  return p.split("/").filter((s) => s !== "" && s !== ".");
}

export type GlobMatcher = (relPath: string) => boolean;

/**
 * 编译一个 glob，返回匹配函数（参数是用 / 分隔的相对路径）。nocase 时模式和路径都先转成小写（Windows）。
 * 写法太复杂（太长、花括号展开太多）时抛 GlobTooComplex。
 */
export function compileGlob(pattern: string, opts: { nocase?: boolean } = {}): GlobMatcher {
  if (pattern.length > GLOB_MAX_LENGTH) throw new GlobTooComplex(`glob 太长（最多 ${GLOB_MAX_LENGTH} 个字符）`);
  const norm = (s: string) => (opts.nocase ? s.toLowerCase() : s);
  const alts: string[] = [];
  expandBraces(norm(pattern).replaceAll("\\", "/"), alts);
  const compiled: Seg[][] = alts.map((a) =>
    splitPath(a.replace(/^(?:\.\/)+/, "")).map((seg): Seg => (seg === "**" ? "globstar" : parseSegment(seg))),
  );
  return (relPath) => {
    const segs = splitPath(norm(relPath).replaceAll("\\", "/"));
    return compiled.some((pat) => matchSegments(pat, segs));
  };
}

/** 写法有没有问题（给模型看的说明），没有返回 null。 */
export function globProblem(pattern: string): string | null {
  try {
    compileGlob(pattern);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}
