// SPDX-License-Identifier: GPL-3.0-or-later
// "什么算文档"（design.md 6.5、D-99、D-107）的 glob 匹配，以及命令输出里"读的是不是源码"的粗略判断（D-147）。
// 规则写法：不含 / 的按文件名匹配（任意层级）；含 / 的从项目根目录开始匹配。`*` 不跨目录，`**` 跨目录。

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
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
    return r.includes("/") ? globToRegExp(r).test(p) : globToRegExp(r).test(base);
  });
}

const READERS = new Set(["cat", "head", "tail", "sed", "nl", "less", "more", "bat", "batcat", "awk", "type", "get-content", "gc", "grep", "rg", "view"]);

function unwrapShell(command: string): string {
  // Codex 的命令常见写法：/bin/bash -lc 'sed -n 1,80p src/a.ts'
  const m = /(?:^|\s)-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command);
  return m ? m[2]! : command;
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
