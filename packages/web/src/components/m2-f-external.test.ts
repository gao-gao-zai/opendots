// SPDX-License-Identifier: GPL-3.0-or-later
// 块 F：外部内容按纯文本显示，链接只认 http/https（m2-spec 8.2"外部内容怎么显示"）。用服务端渲染看实际输出的 HTML。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ExternalLink, ExternalText } from "./External.tsx";

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

describe("ExternalLink", () => {
  it("http/https 做成新窗口打开的外链，不带来源页", () => {
    const out = html(createElement(ExternalLink, { url: "https://example.com/a?b=1&c=2" }, "例子"));
    expect(out).toBe('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">例子</a>');
  });

  it("javascript:、data: 这些只显示成文字，不出现 href", () => {
    for (const url of ["javascript:alert(document.cookie)", "data:text/html,<script>alert(1)</script>", "java\nscript:alert(1)", "//evil.example"]) {
      const out = html(createElement(ExternalLink, { url }));
      expect(out, url).not.toContain("<a");
      expect(out, url).not.toContain("href");
      expect(out, url).not.toContain("<script");
    }
  });
});

describe("ExternalText", () => {
  it("HTML 和 Markdown 原样当文字，不渲染", () => {
    const evil = '<img src=x onerror="alert(1)"> **粗体** [点我](javascript:alert(1))';
    const inline = html(createElement(ExternalText, { text: evil }));
    expect(inline).not.toContain("<img");
    expect(inline).toContain("&lt;img");
    expect(inline).not.toContain("<a");
    const block = html(createElement(ExternalText, { text: evil, block: true }));
    expect(block.startsWith('<pre class="ext-block">')).toBe(true);
    expect(block).not.toContain("<img");
    expect(html(createElement(ExternalText, { text: null }))).toBe("");
  });
});
