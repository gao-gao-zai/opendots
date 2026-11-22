// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown.tsx";
import { Prose } from "../pages/dots/Thread.tsx";
import { indexWorkOrders } from "../pages/dots/drawer/workOrderIndex.ts";
import { workOrder } from "../test/m2-f-fixtures.ts";

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

describe("Markdown 正文", () => {
  it("空行分隔的列表项仍属于同一个列表，保留段落", () => {
    expect(html("- 第一项\n\n- 第二项")).toBe('<div class="cv-markdown"><ul><li><p>第一项</p></li><li><p>第二项</p></li></ul></div>');
  });
  it("按缩进保留混合嵌套列表和续行，不压平成同级项目", () => {
    expect(html("1. 第一项\n   - 子项\n     1. 孙项\n   - 第二子项\n2. 下一项")).toContain("<ol><li>第一项<ul><li>子项<ol><li>孙项</li></ol></li><li>第二子项</li></ul></li><li>下一项</li></ol>");
    expect(html("- 第一行\n  继续说明\n\n  新段落\n- 下一项")).toContain("<li><p>第一行<br/>继续说明</p><p>新段落</p></li>");
  });
  it("保留编号起点、加号列表和 Windows 换行，不把小数当编号", () => {
    expect(html("3. 三\n4. 四")).toContain('<ol start="3"><li>三</li><li>四</li></ol>');
    expect(html("+ 甲\r\n+ 乙")).toContain("<ul><li>甲</li><li>乙</li></ul>");
    expect(html("1.5 GB 可用")).toContain("<p>1.5 GB 可用</p>");
  });
  it("列表中可以有完整代码块，不把代码里的列表标记当成正文", () => {
    const out = html("- 示例\n\n  ```text\n  - 原样保留\n  1. 也不是列表\n  ```\n- 下一项");
    expect(out).toContain("<pre><code>- 原样保留\n1. 也不是列表</code></pre>");
    expect(out.match(/<li>/g)).toHaveLength(2);
  });
  it("标题、嵌套强调、引用、分隔线和任务列表", () => {
    const out = html("## 标题\n\n**粗体中有 *斜体***\n\n> 引用\n> - 项目\n\n---\n\n- [x] 已做\n- [ ] 待做");
    expect(out).toContain("<h2>标题</h2>");
    expect(out).toContain("<strong>粗体中有 <em>斜体</em></strong>");
    expect(out).toContain("<blockquote><p>引用</p><ul><li>项目</li></ul></blockquote>");
    expect(out).toContain("<hr/>");
    expect(out.match(/type="checkbox"/g)).toHaveLength(2);
    expect(out.match(/disabled=""/g)).toHaveLength(2);
    expect(out.match(/checked=""/g)).toHaveLength(1);
  });
  it("表格支持对齐、单元格强调和转义的竖线", () => {
    const out = html("| 名称 | 大小 |\n| :--- | ---: |\n| **数据** | 1\\|2 |");
    expect(out).toContain('role="region" aria-label="表格"');
    expect(out).toContain('<th style="text-align:right">大小</th>');
    expect(out).toContain("<strong>数据</strong>");
    expect(out).toContain('style="text-align:right">1|2</td>');
  });
  it("只解码正文实体，代码与转义符号不二次解释", () => {
    expect(html("&amp; &#x4e2d; &copy; `&amp;` \\*原样\\*")).toContain("&amp; 中 © <code>&amp;amp;</code> *原样*");
  });
  it("原始 HTML 是文字，危险链接和图片都不能执行或自动加载", () => {
    for (const text of ['<img src=x onerror="alert(1)">', '<script>alert(1)</script>', '[点击](javascript:alert(1))', '[点击](&#x6a;avascript:alert(1))', '[点击](data:text/html,test)']) {
      const out = html(text);
      expect(out).not.toMatch(/<(?:script|img)\b/);
      expect(out).not.toMatch(/href="(?:javascript|data):/);
    }
    expect(html('![截图](https://example.com/image.png)')).not.toContain("<img");
    expect(html('[文档](https://example.com?a=1&amp;b=2)')).toContain('href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"');
  });
  it("流式输出中的未闭合代码块和列表可逐字渲染，最终得到完整结构", () => {
    const text = "## 答复\n\n- **项目**\n  - 子项\n\n```js\nconst value = '<img>';\n```";
    for (let i = 0; i <= text.length; i++) expect(() => html(text.slice(0, i))).not.toThrow();
    expect(html(text)).toContain("<ul><li><strong>项目</strong><ul><li>子项</li></ul></li></ul>");
  });
  it("正文保留任务单链接，代码和外链标签不嵌套平台链接", () => {
    const id = "wo_00000000-0000-0000-0000-000000000001";
    const idx = indexWorkOrders([workOrder({ id, title: "测试任务" })]);
    const out = renderToStaticMarkup(createElement(Prose, { text: `- **「测试任务」**\n- \`${id}\`\n- [「测试任务」](https://example.com)`, idx }));
    expect(out).toContain('class="link cv-ref"');
    expect(out).toContain("#1 测试任务");
    expect(out).toContain(`<code>${id}</code>`);
    expect(out.match(/<a /g)).toHaveLength(2);
  });
});
