// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_DOC_RULES } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitAll, initRepo, makeTestEnv, rawGit, write } from "../git/test-helpers.ts";
import type { TestEnv } from "../git/test-helpers.ts";
import { splitMarkdown, splitParagraphs } from "./docs.ts";
import { docDiff, workspaceRead } from "./read.ts";
import type { ReadResult, WorkspaceReadParams } from "./read.ts";

let env: TestEnv;
let ws: string;
beforeEach(() => {
  env = makeTestEnv();
  ws = initRepo(env, "ws", {
    "README.md": "# 项目\n\n简介\n\n## 安装\n\npnpm i\n\n### Linux\n\napt\n\n## 用法\n\n```sh\n# 这不是标题\n```\n\n# 附录\n\nx\n",
    "docs/guide.txt": "第一段第一行\n第一段第二行\n\n第二段\n\n\n第三段\n",
    "src/a.ts": "export const secret = 1;\n",
    "src/deep/b.ts": "b\n",
    ".gitignore": "dist/\n",
  });
  write(ws, "dist/out.js", "ignored\n");
  write(ws, "new.md", "untracked doc\n");
});
afterEach(() => env.cleanup());

const read = (params: WorkspaceReadParams, limits = {}) => workspaceRead({ git: env.git, workspacePath: ws, docRules: DEFAULT_DOC_RULES, params, limits });
const text = (r: ReadResult) => {
  if (r.kind !== "ok") throw new Error(`${r.code}: ${r.message}`);
  return r.text;
};

describe("文档切分", () => {
  it("Markdown 按 # 标题编号，跳过代码块里的 #", () => {
    const md = "前言\n# A\n## A1\n### A1a\n## A2\n# B\n```\n# no\n```\n### B-deep\n";
    const s = splitMarkdown(md).map((x) => `${x.number}:${x.title}`);
    expect(s).toEqual(["0:（开头）", "1:A", "1.1:A1", "1.1.1:A1a", "1.2:A2", "2:B", "2.1:B-deep"]);
    const a = splitMarkdown(md).find((x) => x.number === "1");
    expect(md.slice(a?.start, a?.end)).toBe("# A\n## A1\n### A1a\n## A2\n");
  });

  it("跳级的标题编号不撞车", () => {
    expect(splitMarkdown("# A\n### deep\n## B\n").map((x) => x.number)).toEqual(["1", "1.1", "1.2"]);
  });

  it("纯文本按空行分段", () => {
    const s = splitParagraphs("a\nb\n\nc\n\n\n\nd");
    expect(s.map((x) => `${x.number}:${x.title}`)).toEqual(["1:a", "2:c", "3:d"]);
  });
});

describe("workspaceRead（6.5）", () => {
  it("tree 遵守 .gitignore，包括未跟踪的文件", async () => {
    const t = text(await read({ op: "tree" }));
    expect(t).toContain("new.md");
    expect(t).toContain("src/");
    expect(t).toContain("  deep/");
    expect(t).not.toContain("dist");
  });

  it("tree 超出上限时折叠深层目录", async () => {
    for (let i = 0; i < 30; i++) write(ws, `big/sub${i}/f.ts`, "x");
    const r = await read({ op: "tree" }, { entries: 10 });
    expect(r).toMatchObject({ kind: "ok", truncated: true });
    expect(text(r)).toContain("big/（30 个文件）");
    expect(text(r).split("\n").length).toBeLessThanOrEqual(10);
  });

  it("files 列出大小，可以限定子目录", async () => {
    const t = text(await read({ op: "files", path: "src" }));
    expect(t).toContain("共 2 个文件");
    expect(t).toContain("25\tsrc/a.ts");
    const many = await read({ op: "files", limit: 2 });
    expect(many).toMatchObject({ kind: "ok", truncated: true });
  });

  it("branches 和 log", async () => {
    rawGit(env, ws, ["branch", "feature"]);
    write(ws, "c.txt", "c");
    commitAll(env, ws, "second commit");
    expect(text(await read({ op: "branches" }))).toMatch(/^\* main\t[0-9a-f]+\t\d{4}-\d\d-\d\d\tsecond commit$/m);
    expect(text(await read({ op: "branches" }))).toContain("  feature\t");
    const log = text(await read({ op: "log" }));
    expect(log.split("\n")).toHaveLength(2);
    expect(log.split("\n")[0]).toMatch(/ Tester: second commit$/);
    expect(await read({ op: "log", limit: 1 })).toMatchObject({ truncated: true });
    expect(text(await read({ op: "log", path: "c.txt" })).split("\n")).toHaveLength(1);
  });

  it("diffstat 用 a...b", async () => {
    rawGit(env, ws, ["checkout", "-q", "-b", "feat"]);
    write(ws, "src/a.ts", "changed\nmore\n");
    commitAll(env, ws, "feat");
    const t = text(await read({ op: "diffstat", from: "main", to: "feat" }));
    expect(t).toContain("src/a.ts");
    expect(t).toMatch(/\d+ files? changed/);
    expect(await read({ op: "diffstat" })).toMatchObject({ kind: "error", code: "bad_request" });
    expect(await read({ op: "diffstat", from: "--output=/tmp/x" })).toMatchObject({ kind: "error", code: "bad_request" });
  });

  it("doc_toc 和 doc_section", async () => {
    const toc = text(await read({ op: "doc_toc", path: "README.md" }));
    expect(toc.split("\n").map((l) => l.replace(/（\d+ 字）$/, ""))).toEqual(["1 项目", "  1.1 安装", "    1.1.1 Linux", "  1.2 用法", "2 附录"]);
    expect(text(await read({ op: "doc_section", path: "README.md", section: "1.1" }))).toBe("## 安装\n\npnpm i\n\n### Linux\n\napt\n\n");
    expect(await read({ op: "doc_section", path: "README.md", section: "9" })).toMatchObject({ kind: "error", code: "not_found" });
    const txt = text(await read({ op: "doc_toc", path: "docs/guide.txt" }));
    expect(txt.split("\n")).toHaveLength(3);
    expect(text(await read({ op: "doc_section", path: "docs/guide.txt", section: "2" }))).toBe("第二段");
  });

  it("doc_section 超过上限时截断并提示子章节", async () => {
    write(ws, "long.md", `# T\n${"字".repeat(100)}\n## a\nx\n## b\ny\n`);
    const r = await read({ op: "doc_section", path: "long.md", section: "1" }, { sectionChars: 50 });
    expect(r).toMatchObject({ kind: "ok", truncated: true });
    expect(text(r)).toContain("可以分别读子章节 1.1、1.2");
  });

  it("不是文档的文件拒绝，提示派 Agent", async () => {
    const r = await read({ op: "doc_toc", path: "src/a.ts" });
    expect(r).toMatchObject({ kind: "error", code: "not_doc" });
    expect(r.kind === "error" && r.message).toContain("Agent");
    const custom = await workspaceRead({ git: env.git, workspacePath: ws, docRules: ["src/**"], params: { op: "doc_toc", path: "src/a.ts" } });
    expect(custom.kind).toBe("ok");
  });

  it("拒绝 ..、绝对路径、.git 和符号链接跳出", async () => {
    const outside = path.join(env.dir, "outside.md");
    writeFileSync(outside, "# secret\n");
    symlinkSync(outside, path.join(ws, "link.md"));
    symlinkSync(path.join(ws, "src/a.ts"), path.join(ws, "alias.md"));
    mkdirSync(path.join(env.dir, "outdir"));
    symlinkSync(path.join(env.dir, "outdir"), path.join(ws, "outlink"));
    for (const p of ["../outside.md", "docs/../../outside.md", outside, ".git/config", "link.md"]) {
      expect(await read({ op: "doc_toc", path: p })).toMatchObject({ kind: "error", code: "invalid_path" });
    }
    expect(await read({ op: "tree", path: "outlink" })).toMatchObject({ kind: "error", code: "invalid_path" });
    // 指向源码的文档名符号链接：按解析后的路径判断，照样拒绝
    expect(await read({ op: "doc_toc", path: "alias.md" })).toMatchObject({ kind: "error", code: "not_doc" });
    expect(await read({ op: "doc_toc", path: "nope.md" })).toMatchObject({ kind: "error", code: "not_found" });
  });
});

describe("docDiff（D-107）", () => {
  it("只给文档类文件的 diff，含未提交和未跟踪的", async () => {
    const start = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    write(ws, "README.md", "# 新标题\n");
    write(ws, "src/a.ts", "export const secret = 2;\n");
    const d = text(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "README.md", docRules: DEFAULT_DOC_RULES }));
    expect(d).toContain("+# 新标题");
    expect(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "src/a.ts", docRules: DEFAULT_DOC_RULES })).toMatchObject({
      kind: "error",
      code: "not_doc",
    });
    expect(text(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "new.md", docRules: DEFAULT_DOC_RULES }))).toContain("+untracked doc");
    rawGit(env, ws, ["rm", "-q", "docs/guide.txt"]);
    expect(text(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "docs/guide.txt", docRules: DEFAULT_DOC_RULES }))).toContain("-第二段");
  });

  it("分页", async () => {
    const start = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    write(ws, "README.md", `${"x\n".repeat(200)}`);
    const first = await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "README.md", docRules: DEFAULT_DOC_RULES, limits: { diffChars: 100 } });
    expect(first).toMatchObject({ kind: "ok", truncated: true, nextOffset: 100 });
    const second = await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "README.md", docRules: DEFAULT_DOC_RULES, limits: { diffChars: 100 }, offset: 100 });
    expect(second).toMatchObject({ kind: "ok", nextOffset: 200 });
  });
});

describe("读文档加固（m7-spec 7.6）", () => {
  it("文档名本身是符号链接（哪怕指向工作区里的文档）也不跟随", async () => {
    symlinkSync(path.join(ws, "README.md"), path.join(ws, "same.md"));
    symlinkSync("README.md", path.join(ws, "rel.md"));
    for (const p of ["same.md", "rel.md"]) {
      const r = await read({ op: "doc_toc", path: p });
      expect(r).toMatchObject({ kind: "error", code: "invalid_path" });
      expect(r.kind === "error" && r.message).toContain("符号链接");
    }
    expect(text(await read({ op: "doc_toc", path: "README.md" }))).toContain("1 项目");
  });

  it("硬链接的文档不读", async () => {
    const outside = path.join(env.dir, "outside-hard.md");
    writeFileSync(outside, "# 外面的秘密\n");
    linkSync(outside, path.join(ws, "hard.md"));
    const r = await read({ op: "doc_toc", path: "hard.md" });
    expect(r).toMatchObject({ kind: "error", code: "invalid_path" });
    expect(r.kind === "error" && r.message).toContain("硬链接");
  });

  it("经目录符号链接落进 .git 的拒绝，路径中间有 .git 也拒绝", async () => {
    write(ws, ".git/notes.md", "# 不该读\n");
    symlinkSync(path.join(ws, ".git"), path.join(ws, "gitlink"));
    write(ws, "sub/.git/x.md", "# 子模块的\n");
    for (const p of ["gitlink/notes.md", "sub/.git/x.md", ".GIT/notes.md"]) {
      expect(await read({ op: "doc_toc", path: p })).toMatchObject({ kind: "error", code: "invalid_path" });
    }
    const start = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    expect(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "gitlink/notes.md", docRules: DEFAULT_DOC_RULES })).toMatchObject({
      kind: "error",
      code: "invalid_path",
    });
  });

  it("目录经符号链接、仍在工作区里：照旧能读（按 realpath 核对）", async () => {
    write(ws, "real-docs/a.md", "# A\n");
    symlinkSync(path.join(ws, "real-docs"), path.join(ws, "docs-link"));
    expect(text(await read({ op: "doc_toc", path: "docs-link/a.md" }))).toContain("1 A");
  });

  it.runIf(process.platform !== "win32")("命名管道不去打开", async () => {
    execFileSync("mkfifo", [path.join(ws, "pipe.md")]);
    expect(await read({ op: "doc_toc", path: "pipe.md" })).toMatchObject({ kind: "error", code: "bad_request" });
  });

  it("文档超过大小上限：读文档和未跟踪文件的 doc_diff 都拒绝", async () => {
    const start = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    write(ws, "big.md", "x".repeat(2000));
    expect(await read({ op: "doc_toc", path: "big.md" }, { maxDocBytes: 1000 })).toMatchObject({ kind: "error", code: "too_large" });
    const d = await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "big.md", docRules: DEFAULT_DOC_RULES, limits: { maxDocBytes: 1000 } });
    expect(d).toMatchObject({ kind: "error", code: "too_large" });
    expect(text(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "big.md", docRules: DEFAULT_DOC_RULES }))).toContain("+xxx");
  });

  it("doc_diff：文档名是符号链接的拒绝，未跟踪的硬链接也拒绝", async () => {
    const start = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    symlinkSync(path.join(ws, "README.md"), path.join(ws, "alias2.md"));
    expect(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "alias2.md", docRules: DEFAULT_DOC_RULES })).toMatchObject({
      kind: "error",
      code: "invalid_path",
    });
    const outside = path.join(env.dir, "outside-untracked.md");
    writeFileSync(outside, "外面的\n");
    linkSync(outside, path.join(ws, "hard-new.md"));
    expect(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "hard-new.md", docRules: DEFAULT_DOC_RULES })).toMatchObject({
      kind: "error",
      code: "invalid_path",
    });
  });

  it("doc_diff 分页按码点数，页拼起来就是全文，最后一页 nextOffset 为 null", async () => {
    const start = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    write(ws, "README.md", `${"😀中\n".repeat(80)}`);
    const whole = text(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "README.md", docRules: DEFAULT_DOC_RULES }));
    const pages: string[] = [];
    let offset = 0;
    for (let i = 0; i < 100; i++) {
      const r = await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "README.md", docRules: DEFAULT_DOC_RULES, limits: { diffChars: 37 }, offset });
      if (r.kind !== "ok") throw new Error(r.message);
      expect([...r.text].length).toBeLessThanOrEqual(37);
      pages.push(r.text);
      if (r.nextOffset === null) break;
      expect(r.nextOffset).toBe(offset + 37);
      offset = r.nextOffset;
    }
    expect(pages.join("")).toBe(whole);
    expect(pages.length).toBe(Math.ceil([...whole].length / 37));
  });

  it("doc_diff 的 offset 必须是不小于 0 的整数", async () => {
    const start = rawGit(env, ws, ["rev-parse", "HEAD"]).trim();
    for (const offset of [-1, 1.5, Number.NaN]) {
      expect(await docDiff({ git: env.git, workspacePath: ws, startCommit: start, path: "README.md", docRules: DEFAULT_DOC_RULES, offset })).toMatchObject({
        kind: "error",
        code: "bad_request",
      });
    }
  });
});
