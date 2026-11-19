// SPDX-License-Identifier: GPL-3.0-or-later
// 标题计数和角标（m5-spec 8.4）：document.title 前加"(N) "，N = 待处理请求数 + 需要注意的未读通知数；
// favicon 加红点（data: 图，CSP 已允许 data: 的图标）；有 navigator.setAppBadge 时顺带设上，尽力而为。
// 计数和图标的拼法是纯函数（测试直接调）；useTitleBadge 在 App 里挂一次。
import { useEffect } from "react";
import type { Notification, Request } from "@opendots/contracts";
import { useNotifications, useRequests } from "../api/queries.ts";
import { INFORMATIONAL_KINDS } from "./notifier.ts";

export const BASE_TITLE = "OpenDots";

/** index.html 里的图标（三个点）。 */
export const BASE_ICON_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><circle cx='6' cy='16' r='4.5' fill='#2F5FD0'/><circle cx='16' cy='16' r='4.5' fill='#737373' opacity='.75'/><circle cx='26' cy='16' r='4.5' fill='#737373' opacity='.4'/></svg>";

/** 需要注意的未读通知：去掉只是告诉你一声的（INFORMATIONAL_KINDS）。 */
export function needsAttention(n: Pick<Notification, "status" | "kind">): boolean {
  return n.status === "unread" && !INFORMATIONAL_KINDS.has(n.kind);
}

export function attentionCount(requests: readonly Pick<Request, "status">[], notifications: readonly Pick<Notification, "status" | "kind">[]): number {
  return requests.filter((r) => r.status === "pending").length + notifications.filter(needsAttention).length;
}

/** "(N) 原标题"；N 为 0 时原样。原标题已经带了计数的先去掉。 */
export function titleWith(title: string, n: number): string {
  const bare = title.replace(/^\(\d+\+?\) /, "");
  if (n <= 0) return bare;
  return `(${n > 99 ? "99+" : n}) ${bare}`;
}

/** 图标的 data: 地址：有要注意的就在右上角加一个红点。 */
export function iconHref(withDot: boolean): string {
  const svg = withDot ? BASE_ICON_SVG.replace("</svg>", "<circle cx='26' cy='7' r='6' fill='#E5484D' stroke='#fff' stroke-width='1.5'/></svg>") : BASE_ICON_SVG;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

interface BadgeNavigator {
  setAppBadge?: (n?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
}

/** 标题、图标、应用角标一起设（浏览器里才有 document）。 */
export function applyBadge(n: number, doc: Document = document, nav: BadgeNavigator = navigator as BadgeNavigator): void {
  doc.title = titleWith(doc.title || BASE_TITLE, n);
  let link = doc.querySelector<HTMLLinkElement>("link[rel='icon']");
  if (!link) {
    link = doc.createElement("link");
    link.rel = "icon";
    doc.head.appendChild(link);
  }
  const href = iconHref(n > 0);
  if (link.getAttribute("href") !== href) link.setAttribute("href", href);
  // 尽力而为：没有、或者不让设（不是装成应用的页面）都不管
  try {
    if (n > 0) void nav.setAppBadge?.(n)?.catch(() => undefined);
    else void nav.clearAppBadge?.()?.catch(() => undefined);
  } catch {
    // 忽略
  }
}

/** 跟着待处理请求和未读通知（和侧栏同一份缓存）更新标题、图标、角标。 */
export function useTitleBadge(): void {
  const requests = useRequests("pending");
  const notifications = useNotifications("unread");
  const n = attentionCount(requests.data?.items ?? [], notifications.data?.items ?? []);
  useEffect(() => {
    if (typeof document === "undefined") return;
    applyBadge(n);
  }, [n]);
}
