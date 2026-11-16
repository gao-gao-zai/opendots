// SPDX-License-Identifier: GPL-3.0-or-later
// 网页转 Markdown（m2-spec 4.3 第 2 条、4.7 末尾）：linkedom（ISC）解析 HTML，@mozilla/readability（Apache-2.0）抽正文，
// turndown（MIT）转 Markdown。只在 worker 线程里调（worker.ts），同步、耗 CPU。
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

export interface HtmlConversion {
  title: string;
  markdown: string;
  /** 转换出来的 Markdown 超过 maxChars，只留了前面的部分。没截时没有这一项。 */
  truncated?: true;
}

/** 不要的元素：脚本、样式、嵌入的东西、表单。 */
const DROP = "script,style,noscript,template,iframe,frame,frameset,object,embed,applet,svg,canvas,form,button,input,select,textarea,link,meta";

function absolute(href: string, base: URL): string | null {
  try {
    const u = new URL(href, base);
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:" ? u.href : null;
  } catch {
    return null;
  }
}

function collapse(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function turndown(): TurndownService {
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", emDelimiter: "*" });
  // 图片只留说明文字：图片地址对模型没用，还会诱导它去抓。
  td.addRule("img", {
    filter: "img",
    replacement: (_content, node) => {
      const alt = String((node as unknown as { getAttribute(n: string): string | null }).getAttribute("alt") ?? "").trim();
      return alt ? `[图片：${alt.replace(/[[\]\n]/g, " ")}]` : "";
    },
  });
  td.remove(["script", "style", "noscript"] as never);
  return td;
}

/**
 * 把一段 HTML 抽正文、转成 Markdown。baseUrl 是最终网址，相对链接据此改成绝对网址。
 * Markdown 超过 maxChars 的截掉（嵌套很深的列表每层多缩进四格，转出来能比 HTML 大得多）：在 worker 里就截，
 * 不把几百 MB 的字符串传回主线程。
 */
export function htmlToMarkdown(input: string, baseUrl: string, maxChars = Number.POSITIVE_INFINITY): HtmlConversion {
  // 片段（没有 <html>）linkedom 会把第一个元素当根节点，先补上外壳。
  const html = /<html[\s>]/i.test(input) ? input : `<!doctype html><html><head></head><body>${input}</body></html>`;
  const { document } = parseHTML(html) as unknown as { document: any };
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    base = new URL("about:blank");
  }
  const baseTag = document.querySelector?.("base[href]");
  if (baseTag) {
    const b = absolute(String(baseTag.getAttribute("href")), base);
    if (b && !b.startsWith("mailto:")) base = new URL(b);
  }
  for (const el of document.querySelectorAll(DROP)) el.remove();
  for (const a of document.querySelectorAll("a[href]")) {
    const abs = absolute(String(a.getAttribute("href")), base);
    if (abs) a.setAttribute("href", abs);
    else a.removeAttribute("href");
  }
  const rawTitle = String(document.title ?? "").trim();
  let contentHtml: string | null = null;
  let title = rawTitle;
  try {
    const article = new Readability(document, { charThreshold: 200 }).parse();
    if (article?.content && (article.textContent ?? "").trim().length >= 200) {
      contentHtml = article.content;
      title = (article.title ?? "").trim() || rawTitle;
    }
  } catch {
    contentHtml = null;
  }
  if (contentHtml === null) {
    // 抽不出正文（很短的页面、列表页）：整个 body 转换。Readability 改过 document，重新解析一遍。
    const again = (parseHTML(html) as unknown as { document: any }).document;
    for (const el of again.querySelectorAll(DROP)) el.remove();
    for (const a of again.querySelectorAll("a[href]")) {
      const abs = absolute(String(a.getAttribute("href")), base);
      if (abs) a.setAttribute("href", abs);
      else a.removeAttribute("href");
    }
    contentHtml = String(again.body?.innerHTML ?? again.documentElement?.innerHTML ?? "");
  }
  const markdown = collapse(turndown().turndown(contentHtml));
  const cleanTitle = title.replace(/\s+/g, " ").slice(0, 500);
  if (markdown.length > maxChars) return { title: cleanTitle, markdown: markdown.slice(0, Math.max(0, maxChars)), truncated: true };
  return { title: cleanTitle, markdown };
}
