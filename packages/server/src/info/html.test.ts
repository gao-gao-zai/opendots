// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "./html.ts";
import { runWorkerJob } from "./worker-run.ts";
import { decodeBody } from "./web/fetch-tool.ts";

const WORKER = new URL("./worker.ts", import.meta.url);

describe("htmlToMarkdown", () => {
  it("抽正文、丢掉脚本和样式、相对链接改成绝对网址、图片只留说明", () => {
    const html = `<!doctype html><html><head><title>标题 T</title><style>body{}</style><script>alert("x")</script></head>
      <body><nav><a href="/home">首页</a></nav><article><h1>正文标题</h1><p>${"这是正文。".repeat(60)}</p>
      <p>看 <a href="../docs/a.html?x=1">文档</a> 和 <a href="javascript:alert(1)">坏链接</a>。<img src="cat.png" alt="一只猫"></p>
      <pre><code>const x = 1;</code></pre><ul><li>一</li><li>二</li></ul></article></body></html>`;
    const r = htmlToMarkdown(html, "https://example.com/blog/post/");
    expect(r.title).toBe("标题 T");
    expect(r.markdown).toContain("这是正文。");
    expect(r.markdown).toContain("[文档](https://example.com/blog/docs/a.html?x=1)");
    expect(r.markdown).toContain("[图片：一只猫]");
    expect(r.markdown).toContain("```\nconst x = 1;\n```");
    expect(r.markdown).toMatch(/^-\s+一$/m);
    expect(r.markdown).not.toContain("alert");
    expect(r.markdown).not.toContain("javascript:");
    expect(r.markdown).not.toContain("body{}");
  });

  it("很短的页面、片段：整个 body 转换；<base> 改变相对链接的基准", () => {
    expect(htmlToMarkdown("<p>short <a href='q'>q</a></p>", "https://e.com/a/b").markdown).toBe("short [q](https://e.com/a/q)");
    const r = htmlToMarkdown("<html><head><base href='https://other.org/dir/'><title>x</title></head><body><p>hi <a href='z'>z</a></p></body></html>", "https://e.com/");
    expect(r.markdown).toBe("hi [z](https://other.org/dir/z)");
  });

  it("maxChars：转出来的 Markdown 超过的截掉，标 truncated；没超过的没有这一项", () => {
    const html = `<p>${"字".repeat(500)}</p>`;
    const r = htmlToMarkdown(html, "https://e.com/", 100);
    expect(r.markdown).toBe("字".repeat(100));
    expect(r.truncated).toBe(true);
    expect(htmlToMarkdown(html, "https://e.com/", 1000)).toEqual({ title: "", markdown: "字".repeat(500) });
  });
});

describe("decodeBody：字符集", () => {
  it("响应头的 charset、HTML 的 <meta>、BOM，默认 UTF-8", () => {
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // "你好" 的 GBK
    expect(decodeBody(gbk, "text/plain; charset=gbk", false)).toBe("你好");
    const html = Buffer.concat([Buffer.from('<html><head><meta charset="gbk"></head><body>'), gbk, Buffer.from("</body></html>")]);
    expect(decodeBody(html, "text/html", true)).toContain("你好");
    expect(decodeBody(Buffer.from("﻿abc", "utf8"), undefined, false)).toBe("abc");
    expect(decodeBody(Buffer.from("中文", "utf8"), "text/plain; charset=bogus-charset", false)).toBe("中文");
  });
});

describe("worker 线程", () => {
  it("在 worker 里转换 HTML", async () => {
    const r = await runWorkerJob<{ title: string; markdown: string }>(WORKER, { kind: "html", html: "<p>hello <b>world</b></p>", baseUrl: "https://e.com/" }, { timeoutMs: 10_000 });
    expect(r).toEqual({ ok: true, value: { title: "", markdown: "hello **world**" } });
  });

  it("job 里的 maxChars 在 worker 里就截（几百 MB 的结果不传回主线程）", async () => {
    const r = await runWorkerJob<{ title: string; markdown: string }>(WORKER, { kind: "html", html: "<p>hello <b>world</b></p>", baseUrl: "https://e.com/", maxChars: 5 }, { timeoutMs: 10_000 });
    expect(r).toEqual({ ok: true, value: { title: "", markdown: "hello", truncated: true } });
  });

  it("超时就 terminate，返回 timeout", async () => {
    const t0 = Date.now();
    const r = await runWorkerJob(new URL("./testing/spin-worker.ts", import.meta.url), null, { timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, kind: "timeout" });
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("内存超出 resourceLimits：返回 memory", async () => {
    const r = await runWorkerJob(new URL("./testing/oom-worker.ts", import.meta.url), null, {
      timeoutMs: 20_000,
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
    });
    expect(r).toMatchObject({ ok: false, kind: "memory" });
  });

  it("中止信号：立刻返回 aborted", async () => {
    const ac = new AbortController();
    const p = runWorkerJob(new URL("./testing/spin-worker.ts", import.meta.url), null, { timeoutMs: 10_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    expect(await p).toMatchObject({ ok: false, kind: "aborted" });
  });

  it("worker 里抛错：返回 error", async () => {
    const r = await runWorkerJob(WORKER, { kind: "nope" }, { timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: false, kind: "error" });
  });
});
