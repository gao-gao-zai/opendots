// SPDX-License-Identifier: GPL-3.0-or-later
// 外部内容里的链接（m2-spec 8.2"外部内容怎么显示"）：信息搜集的来源、搜索结果、抓到的网页都来自外部网页和模型。
// 只认 http、https；其他的（javascript:、data:、相对地址等）一律当普通文字，不做成 <a href>。
// 理由：javascript: 链接会在 OpenDots 的网页里执行，它发的同源请求能通过 Origin 检查，等于能替你批准完全访问的 Agent。

/** 能做成外链的地址：规范化后的 http/https 网址；不能的返回 null。 */
export function safeHref(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  let u: URL;
  try {
    // 不给 base：相对地址、//host 这类协议相对地址都解析失败，当普通文字。
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  return u.href;
}

/** 外链的固定属性：新窗口打开，不带来源页，新页面拿不到 window.opener。 */
export const EXTERNAL_LINK_REL = "noopener noreferrer";
