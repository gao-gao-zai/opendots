// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_DOC_RULES } from "@opendots/contracts";
import { hasGlobChars, matchAny, matchGlob, staticPrefix } from "./glob.ts";

describe("matchGlob", () => {
  it("** 匹配零个或多个目录", () => {
    expect(matchGlob("src/auth/**", "src/auth/a.ts")).toBe(true);
    expect(matchGlob("src/auth/**", "src/auth/x/y/z.ts")).toBe(true);
    expect(matchGlob("src/auth/**", "src/authz/a.ts")).toBe(false);
    expect(matchGlob("src/**/test.ts", "src/test.ts")).toBe(true);
    expect(matchGlob("src/**/test.ts", "src/a/b/test.ts")).toBe(true);
    expect(matchGlob("**/*.md", "a/b/c.md")).toBe(true);
    expect(matchGlob("**/*.md", "c.md")).toBe(true);
  });

  it("* 和 ? 不跨目录", () => {
    expect(matchGlob("src/*.ts", "src/a.ts")).toBe(true);
    expect(matchGlob("src/*.ts", "src/x/a.ts")).toBe(false);
    expect(matchGlob("docs/a?.md", "docs/ab.md")).toBe(true);
    expect(matchGlob("docs/a?.md", "docs/a/.md")).toBe(false);
  });

  it("不含 / 的模式按文件名匹配任意目录，含 / 的从根目录算起", () => {
    expect(matchGlob("*.md", "docs/deep/x.md")).toBe(true);
    expect(matchGlob("README*", "pkg/README.zh.md")).toBe(true);
    expect(matchGlob("docs/auth.md", "docs/auth.md")).toBe(true);
    expect(matchGlob("docs/auth.md", "x/docs/auth.md")).toBe(false);
    expect(matchGlob("/docs/auth.md", "docs/auth.md")).toBe(true);
    expect(matchGlob("src/", "src/a/b.ts")).toBe(true);
  });

  it("转义和特殊字符", () => {
    expect(matchGlob("a\\*b", "a*b")).toBe(true);
    expect(matchGlob("a\\*b", "axb")).toBe(false);
    expect(matchGlob("file(1).txt", "file(1).txt")).toBe(true);
    expect(matchGlob("a+b.txt", "aab.txt")).toBe(false);
    expect(matchGlob("README.md", "readme.md")).toBe(false);
    expect(matchGlob("README.md", "readme.md", { nocase: true })).toBe(true);
    expect(matchGlob("", "x")).toBe(false);
  });

  it("默认文档规则", () => {
    const doc = (p: string) => matchAny(DEFAULT_DOC_RULES, p);
    expect(doc("docs/design/x.yaml")).toBe(true);
    expect(doc("README")).toBe(true);
    expect(doc("packages/a/AGENTS.md")).toBe(true);
    expect(doc("notes.txt")).toBe(true);
    expect(doc("src/index.ts")).toBe(false);
    expect(doc("openapi.yaml")).toBe(false);
    expect(matchAny([...DEFAULT_DOC_RULES, "openapi.yaml"], "openapi.yaml")).toBe(true);
  });

  it("staticPrefix / hasGlobChars", () => {
    expect(staticPrefix("config/local/*.env")).toBe("config/local");
    expect(staticPrefix("**/.env")).toBe("");
    expect(staticPrefix(".env.*")).toBe("");
    expect(hasGlobChars(".env")).toBe(false);
    expect(hasGlobChars(".env.*")).toBe(true);
  });
});
