// SPDX-License-Identifier: GPL-3.0-or-later
// 外部内容的显示（m2-spec 8.2）：一律按纯文本显示，Markdown 里的 HTML 不渲染；链接只认 http、https。
// 全部用 React 的文字节点输出，不用 dangerouslySetInnerHTML。
import type { ReactNode } from "react";
import { EXTERNAL_LINK_REL, safeHref } from "../lib/externalLink.ts";

/** 一个外部地址：http/https 的做成外链，其他的显示成普通文字。 */
export function ExternalLink({ url, children }: { url: string; children?: ReactNode }) {
  const href = safeHref(url);
  const text = children ?? url;
  if (!href) {
    return (
      <span className="ext-text" title="不是 http/https 地址，不做成链接">
        {text}
      </span>
    );
  }
  return (
    <a href={href} target="_blank" rel={EXTERNAL_LINK_REL}>
      {text}
    </a>
  );
}

/** 一段外部文字（网页正文、搜索摘要、MCP 工具说明）：原样按纯文本显示。 */
export function ExternalText({ text, block }: { text: string | null | undefined; block?: boolean }) {
  if (!text) return null;
  if (block) return <pre className="ext-block">{text}</pre>;
  return <span className="msg-text">{text}</span>;
}
