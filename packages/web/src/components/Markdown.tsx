// SPDX-License-Identifier: GPL-3.0-or-later
// 标准 Markdown 只转换成 React 元素；原始 HTML 始终显示为文字。
import { Fragment, createElement, useMemo, type ReactNode } from "react";
import { decodeHTMLStrict } from "entities/decode";
import { Marked, type MarkedToken, type Token } from "marked";
import { EXTERNAL_LINK_REL, safeHref } from "../lib/externalLink.ts";

const markdown = new Marked({ gfm: true, breaks: true });

export function Markdown({ text, renderText }: { text: string; renderText?: (text: string) => ReactNode }) {
  // Polling and composer updates can render unchanged history again. Keep only
  // this mounted message's tokens; never retain text in a cross-session cache.
  // renderText still runs with current references on every render.
  const tokens = useMemo(() => markdown.lexer(text), [text]);
  function link(href: string, children: ReactNode, title?: string | null) {
    const safe = safeHref(href);
    return safe ? <a href={safe} target="_blank" rel={EXTERNAL_LINK_REL} title={title ? decodeHTMLStrict(title) : undefined}>{children}</a> : children;
  }
  function render(tokens: readonly Token[], references = true): ReactNode {
    // This private Marked instance has no extensions, so only built-in tokens occur.
    return tokens.map((token, i) => <Fragment key={i}>{node(token as MarkedToken, references)}</Fragment>);
  }
  function node(token: MarkedToken, references: boolean): ReactNode {
    switch (token.type) {
      case "space": case "def": return null;
      case "heading": return createElement(`h${token.depth}`, null, render(token.tokens, references));
      case "paragraph": return <p>{render(token.tokens, references)}</p>;
      case "text": {
        if (token.tokens) return render(token.tokens, references);
        const value = decodeHTMLStrict(token.text);
        return references && renderText ? renderText(value) : value;
      }
      case "escape": return token.text;
      case "strong": return <strong>{render(token.tokens, references)}</strong>;
      case "em": return <em>{render(token.tokens, references)}</em>;
      case "del": return <del>{render(token.tokens, references)}</del>;
      case "codespan": return <code>{token.text}</code>;
      case "code": return <pre><code>{token.text}</code></pre>;
      case "br": return <br />;
      case "hr": return <hr />;
      case "blockquote": return <blockquote>{render(token.tokens, references)}</blockquote>;
      case "list": {
        const items = token.items.map((item, i) => <li key={i} className={item.task ? "cv-md-task" : undefined}>{render(item.tokens, references)}</li>);
        return token.ordered ? <ol start={token.start === 1 ? undefined : Number(token.start)}>{items}</ol> : <ul>{items}</ul>;
      }
      case "checkbox": return <input type="checkbox" checked={token.checked} disabled aria-label={token.checked ? "已完成" : "未完成"} />;
      case "list_item": return <li>{render(token.tokens, references)}</li>;
      case "link": return link(token.autolink ? token.href : decodeHTMLStrict(token.href), token.autolink ? token.text : render(token.tokens, false), token.title);
      // Display an image link without automatically fetching a model-supplied URL.
      case "image": return link(decodeHTMLStrict(token.href), <>图片：{render(token.tokens, false)}</>, token.title);
      case "html": return token.text;
      case "table": return (
        <div className="cv-md-table" tabIndex={0} role="region" aria-label="表格">
          <table>
            <thead><tr>{token.header.map((cell, i) => <th key={i} style={{ textAlign: cell.align ?? undefined }}>{render(cell.tokens, references)}</th>)}</tr></thead>
            <tbody>{token.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j} style={{ textAlign: cell.align ?? undefined }}>{render(cell.tokens, references)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    }
  }
  return <div className="cv-markdown">{render(tokens)}</div>;
}
