// SPDX-License-Identifier: GPL-3.0-or-later
// 文档规则的 glob 匹配不回溯（dot/glob.ts）：和原来的正则逐条等价，病态规则配长路径也很快。
import { describe, expect, test } from "vitest";
import { GlobMatcher, isDocPath } from "./glob.ts";

/** 原来的实现（回溯的正则），只在测试里拿来对照。 */
function oldGlobToRegExp(glob: string): RegExp {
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

/** 固定种子的伪随机数（mulberry32），每次跑结果一样。 */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)]!;
}

describe("GlobMatcher", () => {
  test("常见规则", () => {
    const m = (g: string, p: string) => new GlobMatcher(g).test(p);
    expect(m("*.md", "README.md")).toBe(true);
    expect(m("*.md", "a/README.md")).toBe(false);
    expect(m("docs/**", "docs/a/b.ts")).toBe(true);
    expect(m("docs/**", "docs/")).toBe(true);
    expect(m("src/**/*.md", "src/a.md")).toBe(true);
    expect(m("src/**/*.md", "src/a/b/c.md")).toBe(true);
    expect(m("src/**/*.md", "src/a/b/c.ts")).toBe(false);
    expect(m("a?c", "abc")).toBe(true);
    expect(m("a?c", "a/c")).toBe(false);
    // 方括号、花括号按字面。
    expect(m("[ab].md", "[ab].md")).toBe(true);
    expect(m("[ab].md", "a.md")).toBe(false);
    expect(m("{a,b}.md", "{a,b}.md")).toBe(true);
    expect(m("", "")).toBe(true);
    expect(m("", "a")).toBe(false);
  });

  test("和原来的正则逐条等价（随机规则 × 随机路径，含换行、U+2028 和多字节字符）", () => {
    const r = rng(20261116);
    const globParts = ["a", "b", "/", "*", "**", "**/", "?", ".", "[", "]", "{", "}", "+", "(", "$", "\\", "\n", " ", "文"];
    const pathParts = ["a", "b", "/", ".", "[", "{", "\n", "\r", " ", "文", "😀", "ab", "a/b/"];
    let checked = 0;
    for (let i = 0; i < 4000; i++) {
      const glob = Array.from({ length: 1 + Math.floor(r() * 7) }, () => pick(r, globParts)).join("");
      const re = oldGlobToRegExp(glob);
      const m = new GlobMatcher(glob);
      for (let j = 0; j < 12; j++) {
        const path = Array.from({ length: Math.floor(r() * 9) }, () => pick(r, pathParts)).join("");
        expect(m.test(path), `glob=${JSON.stringify(glob)} path=${JSON.stringify(path)}`).toBe(re.test(path));
        checked++;
      }
      // 也拿规则本身拼出来的路径试（命中的情况多一些）。
      const literal = glob.replaceAll("*", "a").replaceAll("?", "b");
      expect(m.test(literal), `glob=${JSON.stringify(glob)} path=${JSON.stringify(literal)}`).toBe(re.test(literal));
    }
    expect(checked).toBe(48_000);
  });

  test("病态规则配很长的路径也不卡（回溯的正则在这里要跑到天荒地老）", () => {
    const glob = "*a*a*a*a*a*a*a*a*a*a*a*a*b";
    const path = "a".repeat(20_000);
    const t0 = performance.now();
    expect(new GlobMatcher(glob).test(path)).toBe(false);
    expect(isDocPath([glob, "**/**/**/**/**/**/**/**/x"], `${"a/".repeat(5_000)}y`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(new GlobMatcher(glob).test(`${path}b`)).toBe(true);
  });
});
