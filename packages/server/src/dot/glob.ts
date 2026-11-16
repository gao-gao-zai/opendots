// SPDX-License-Identifier: GPL-3.0-or-later
// "什么算文档"（design.md 6.5、D-99、D-107）的 glob 匹配，以及命令输出里"读的是不是源码"的粗略判断（D-147）。
// 规则写法：不含 / 的按文件名匹配（任意层级）；含 / 的从项目根目录开始匹配。`*` 不跨目录，`**` 跨目录。
//
// 匹配不用正则：规则是用户写的，路径是 Agent 的命令里来的，`*a*a*a*a*b` 这样的规则配上一条很长的路径，
// 回溯的正则会卡住整个进程。这里把 glob 编译成记号表，按状态集合逐个字符推进（不回溯），
// 时间是 路径长度 × 记号数。语义和原来的正则逐条相同：
//   `*`   → [^/]*      `?` → [^/]      `**/` → (?:.*/)?      其余的 `**` → .*
//   别的字符（含 `[`、`{`）都按字面匹配；整条锚定首尾；`.` 不匹配换行（\n、\r、U+2028、U+2029）。
// 都按 UTF-16 码元比较，和不带 u 标志的正则一样。

type Tok =
  /** 字面的一个码元。 */
  | { k: "lit"; c: number }
  /** `?`：一个不是 / 的码元。 */
  | { k: "any" }
  /** `*`：零个或多个不是 / 的码元。 */
  | { k: "star" }
  /** 不跟 / 的 `**`：零个或多个不是换行的码元。 */
  | { k: "globstar" }
  /** `**\/`：空，或者若干个不是换行的码元再加一个 /。 */
  | { k: "globstarSlash" };

const SLASH = 0x2f;

function isLineTerminator(c: number): boolean {
  return c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029;
}

function parseGlob(glob: string): Tok[] {
  const toks: Tok[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charCodeAt(i);
    if (c === 0x2a /* * */) {
      if (glob.charCodeAt(i + 1) === 0x2a) {
        i++;
        if (glob.charCodeAt(i + 1) === SLASH) {
          i++;
          toks.push({ k: "globstarSlash" });
        } else toks.push({ k: "globstar" });
      } else toks.push({ k: "star" });
    } else if (c === 0x3f /* ? */) toks.push({ k: "any" });
    else toks.push({ k: "lit", c });
  }
  return toks;
}

/**
 * 编译好的一条 glob。状态 0..n 表示"在第 i 个记号之前"（n 是接受状态）；
 * 状态 n+1+i 表示"在第 i 个记号（`**\/`）的 .*\/ 里面，还没遇到收尾的 /"。
 */
export class GlobMatcher {
  readonly #toks: readonly Tok[];
  readonly #n: number;

  constructor(glob: string) {
    this.#toks = parseGlob(glob);
    this.#n = this.#toks.length;
  }

  /** 把状态 st 和从它不吃字符就能到的状态都加进集合。 */
  #add(set: Uint8Array, start: number): void {
    const n = this.#n;
    const stack = [start];
    while (stack.length > 0) {
      const st = stack.pop()!;
      if (set[st]) continue;
      set[st] = 1;
      if (st >= n) continue; // 接受状态、"在 .*/ 里面"的状态都要吃字符才能走
      const t = this.#toks[st]!;
      if (t.k === "star" || t.k === "globstar") stack.push(st + 1);
      else if (t.k === "globstarSlash") stack.push(st + 1, n + 1 + st);
    }
  }

  /** 整条路径是不是匹配（锚定首尾）。 */
  test(s: string): boolean {
    const n = this.#n;
    const size = 2 * n + 1;
    let cur = new Uint8Array(size);
    let next = new Uint8Array(size);
    this.#add(cur, 0);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      next.fill(0);
      let any = false;
      for (let st = 0; st < size; st++) {
        if (!cur[st] || st === n) continue;
        if (st > n) {
          // 在 **/ 的 .*/ 里面：. 吃掉不是换行的码元（/ 也算），遇到 / 也可以收尾、走到下一个记号。
          if (!isLineTerminator(c)) this.#add(next, st);
          if (c === SLASH) this.#add(next, st - n);
          continue;
        }
        const t = this.#toks[st]!;
        switch (t.k) {
          case "lit":
            if (c === t.c) this.#add(next, st + 1);
            break;
          case "any":
            if (c !== SLASH) this.#add(next, st + 1);
            break;
          case "star":
            if (c !== SLASH) this.#add(next, st);
            break;
          case "globstar":
            if (!isLineTerminator(c)) this.#add(next, st);
            break;
          case "globstarSlash":
            // 自己不吃字符：空的那一支已经在闭包里走到 st+1，另一支是"在里面"的状态。
            break;
        }
      }
      for (let st = 0; st < size && !any; st++) if (next[st]) any = true;
      if (!any) return false;
      [cur, next] = [next, cur];
    }
    return cur[n] === 1;
  }
}

/** 编译过的规则：同一条规则只编译一次。规则是用户设置里的，数量很少；超过上限就整个清空重来。 */
const compiled = new Map<string, GlobMatcher>();
const COMPILED_MAX = 512;

function matcherOf(rule: string): GlobMatcher {
  let m = compiled.get(rule);
  if (!m) {
    if (compiled.size >= COMPILED_MAX) compiled.clear();
    m = new GlobMatcher(rule);
    compiled.set(rule, m);
  }
  return m;
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/** 一个相对路径是不是文档。 */
export function isDocPath(rules: readonly string[], path: string): boolean {
  const p = normalize(path);
  const base = p.slice(p.lastIndexOf("/") + 1);
  return rules.some((rule) => {
    const r = normalize(rule);
    return matcherOf(r).test(r.includes("/") ? p : base);
  });
}

const READERS = new Set(["cat", "head", "tail", "sed", "nl", "less", "more", "bat", "batcat", "awk", "type", "get-content", "gc", "grep", "rg", "view"]);

const WS = /\s/;

/**
 * 去掉外面那层 shell：Codex 的命令常见写法是 /bin/bash -lc 'sed -n 1,80p src/a.ts'。
 * 和原来的正则 /(?:^|\s)-l?c\s+(['"])([\s\S]*)\1\s*$/ 结果相同，但只扫一遍：
 * 那个正则在命令里有很多个“ -c '”、结尾又不是引号时要回溯成平方级（15 万字的命令要跑十几秒，卡住整个服务）。
 * 命令是 Agent 写的，长度不受控制。
 */
export function unwrapShell(command: string): string {
  // 结尾（去掉空白后）必须是引号，前面配对的那个引号就是同一种。
  let end = command.length - 1;
  while (end >= 0 && WS.test(command[end]!)) end--;
  const q = command[end];
  if (q !== "'" && q !== '"') return command;
  // 从左往右找第一个“行首或空白之后的 -c / -lc，再跟一段空白和同一种引号”。
  // 每个候选后面那段空白互不重叠，总共只扫一遍。
  for (let k = command.indexOf("-"); k !== -1 && k < end; k = command.indexOf("-", k + 1)) {
    if (k > 0 && !WS.test(command[k - 1]!)) continue;
    let i = k + 1;
    if (command[i] === "l" && command[i + 1] === "c") i += 2;
    else if (command[i] === "c") i += 1;
    else continue;
    const spaceFrom = i;
    while (i < end && WS.test(command[i]!)) i++;
    if (i === spaceFrom || i >= end) continue;
    if (command[i] === q) return command.slice(i + 1, end);
  }
  return command;
}

function looksLikePath(arg: string): boolean {
  if (arg.startsWith("-") || arg === "") return false;
  if (/^\d+(,\d+)?p?$/.test(arg)) return false; // sed 的行范围
  return arg.includes("/") || /\.[A-Za-z0-9]+$/.test(arg);
}

/**
 * 命令是不是在读源码文件：返回读到的源码路径（空数组表示不是）。
 * 只认常见的读文件命令和 git diff / git show；尽力而为（D-147），过滤做不到完美。
 */
export function sourceFilesRead(command: string, docRules: readonly string[]): string[] {
  const inner = unwrapShell(command.trim());
  const out: string[] = [];
  for (const seg of inner.split(/&&|\|\||;|\|/)) {
    const words = seg
      .trim()
      .split(/\s+/)
      .map((w) => w.replace(/^['"]|['"]$/g, ""))
      .filter((w) => w !== "");
    const prog = (words[0] ?? "").split("/").pop()!.toLowerCase();
    let args: string[];
    if (READERS.has(prog)) args = words.slice(1);
    else if (prog === "git" && (words[1] === "diff" || words[1] === "show")) {
      if (words.some((w) => /^--(stat|numstat|shortstat|name-only|name-status)\b/.test(w))) continue;
      const paths = words.slice(2).filter((w) => looksLikePath(w) && !w.includes(".."));
      // 不带路径的 git diff/show 当作在读源码改动。
      if (paths.length === 0) {
        out.push("(git " + words[1] + ")");
        continue;
      }
      args = paths;
    } else continue;
    for (const a of args) if (looksLikePath(a) && !isDocPath(docRules, a)) out.push(a);
  }
  return out;
}
