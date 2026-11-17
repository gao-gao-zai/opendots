// SPDX-License-Identifier: GPL-3.0-or-later
// 图标：照设计样稿手写的线性 SVG，20×20 网格，线宽固定 1.5px（.i 在 base.css 里）。没有图标字体，不发网络请求。
// hierarchy（层级图）是样稿里没有、照同样画法补的。
import type { ReactNode } from "react";

const PATHS = {
  plus: <path d="M10 4.5v11M4.5 10h11" />,
  panelLeft: (
    <>
      <rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2.5" />
      <path d="M7.75 3.75v12.5" />
    </>
  ),
  panelRight: (
    <>
      <rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2.5" />
      <path d="M12.25 3.75v12.5" />
    </>
  ),
  clipboard: (
    <>
      <path d="M7 4.25H5.75a1.5 1.5 0 0 0-1.5 1.5v10a1.5 1.5 0 0 0 1.5 1.5h8.5a1.5 1.5 0 0 0 1.5-1.5v-10a1.5 1.5 0 0 0-1.5-1.5H13" />
      <rect x="7" y="2.75" width="6" height="3" rx="1" />
      <path d="M7.5 11.25l1.75 1.75 3.25-3.5" />
    </>
  ),
  bot: (
    <>
      <rect x="4" y="6.75" width="12" height="9.25" rx="2.5" />
      <path d="M10 6.75V4.75" />
      <circle cx="10" cy="3.75" r="1" />
      <path d="M8 10.75v1.25M12 10.75v1.25M2.25 10.5v2M17.75 10.5v2" />
    </>
  ),
  inbox: (
    <>
      <path d="M3.25 11.25 5 5.4a1.5 1.5 0 0 1 1.44-1.15h7.12A1.5 1.5 0 0 1 15 5.4l1.75 5.85" />
      <path d="M3.25 11.25v3.5a1.5 1.5 0 0 0 1.5 1.5h10.5a1.5 1.5 0 0 0 1.5-1.5v-3.5H13l-1 2H8l-1-2z" />
    </>
  ),
  search: (
    <>
      <circle cx="9" cy="9" r="5.25" />
      <path d="M13 13l3.75 3.75" />
    </>
  ),
  book: (
    <>
      <rect x="4.25" y="2.75" width="11.5" height="14.5" rx="2" />
      <path d="M7.75 2.75v14.5M10.5 6.75h2.5M10.5 9.75h2.5" />
    </>
  ),
  sliders: (
    <>
      <path d="M3.5 6.5h8M15.5 6.5h1M3.5 13.5h1M8.5 13.5h8" />
      <circle cx="13.5" cy="6.5" r="2" />
      <circle cx="6.5" cy="13.5" r="2" />
    </>
  ),
  sun: (
    <>
      <circle cx="10" cy="10" r="3.25" />
      <path d="M10 2.75v1.5M10 15.75v1.5M2.75 10h1.5M15.75 10h1.5M4.87 4.87l1.06 1.06M14.07 14.07l1.06 1.06M4.87 15.13l1.06-1.06M14.07 5.93l1.06-1.06" />
    </>
  ),
  moon: <path d="M16 12.4A6.5 6.5 0 0 1 7.6 4a6.5 6.5 0 1 0 8.4 8.4z" />,
  monitor: (
    <>
      <rect x="2.75" y="3.75" width="14.5" height="10" rx="1.75" />
      <path d="M7 16.75h6M10 13.75v3" />
    </>
  ),
  chevDown: <path d="M6 8l4 4 4-4" />,
  chevRight: <path d="M8 6l4 4-4 4" />,
  chevLeft: <path d="M12 6l-4 4 4 4" />,
  x: <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />,
  check: <path d="M5 10.5l3.25 3.25L15 7" />,
  arrowUp: <path d="M10 15.5v-11M5.5 9 10 4.5 14.5 9" />,
  arrowRight: <path d="M4 10h12M11.5 5.5 16 10l-4.5 4.5" />,
  more: (
    <>
      <circle className="fill" cx="5" cy="10" r="1.25" />
      <circle className="fill" cx="10" cy="10" r="1.25" />
      <circle className="fill" cx="15" cy="10" r="1.25" />
    </>
  ),
  terminal: (
    <>
      <rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2" />
      <path d="M6.25 8l2.5 2-2.5 2M10.75 12.25h3" />
    </>
  ),
  file: (
    <>
      <path d="M11.25 2.75H6a1.5 1.5 0 0 0-1.5 1.5v11.5a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5V7z" />
      <path d="M11.25 2.75V7h4.25" />
    </>
  ),
  activity: <path d="M2.75 10h3l2-5 4 10 2-5h3.5" />,
  message: (
    <path d="M4.25 4.25h11.5a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H9.5l-3.75 3v-3h-1.5a1.5 1.5 0 0 1-1.5-1.5v-7a1.5 1.5 0 0 1 1.5-1.5z" />
  ),
  bulb: (
    <>
      <path d="M7.75 14.25h4.5M8.5 17h3" />
      <path d="M10 2.75a5 5 0 0 0-3 9c.6.45.9 1.1.9 1.8v.7h4.2v-.7c0-.7.3-1.35.9-1.8a5 5 0 0 0-3-9z" />
    </>
  ),
  info: (
    <>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M10 9v4.5" />
      <circle className="fill" cx="10" cy="6.5" r=".9" />
    </>
  ),
  alert: (
    <>
      <path d="M8.7 3.75a1.5 1.5 0 0 1 2.6 0l6 10.5a1.5 1.5 0 0 1-1.3 2.25H4a1.5 1.5 0 0 1-1.3-2.25z" />
      <path d="M10 8v3.25" />
      <circle className="fill" cx="10" cy="13.75" r=".9" />
    </>
  ),
  clock: (
    <>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M10 6v4l2.5 1.5" />
    </>
  ),
  globe: (
    <>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M2.75 10h14.5M10 2.75c2 2 3 4.4 3 7.25s-1 5.25-3 7.25c-2-2-3-4.4-3-7.25s1-5.25 3-7.25z" />
    </>
  ),
  folder: (
    <path d="M2.75 6.25a1.5 1.5 0 0 1 1.5-1.5h3.3l1.7 2h6.5a1.5 1.5 0 0 1 1.5 1.5v6.5a1.5 1.5 0 0 1-1.5 1.5H4.25a1.5 1.5 0 0 1-1.5-1.5z" />
  ),
  shield: <path d="M10 2.75l6 2.25v4.5c0 3.6-2.5 6.3-6 7.75-3.5-1.45-6-4.15-6-7.75V5z" />,
  pause: <path d="M7.5 5v10M12.5 5v10" />,
  stop: <rect x="5" y="5" width="10" height="10" rx="1.5" />,
  edit: <path d="M12.25 4.25l3.5 3.5L7.5 16H4v-3.5z" />,
  trash: (
    <path d="M3.75 5.75h12.5M8 5.75v-1.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M5.25 5.75l.7 9.6a1.5 1.5 0 0 0 1.5 1.4h5.1a1.5 1.5 0 0 0 1.5-1.4l.7-9.6M8.5 9v4.5M11.5 9v4.5" />
  ),
  external: (
    <path d="M8.5 4.5H5.75a1.5 1.5 0 0 0-1.5 1.5v8.25a1.5 1.5 0 0 0 1.5 1.5H14a1.5 1.5 0 0 0 1.5-1.5V11.5M11.5 4h4.5v4.5M16 4l-6.25 6.25" />
  ),
  hierarchy: (
    <>
      <rect x="7.25" y="2.75" width="5.5" height="4" rx="1" />
      <rect x="2.75" y="13.25" width="5.5" height="4" rx="1" />
      <rect x="11.75" y="13.25" width="5.5" height="4" rx="1" />
      <path d="M10 6.75v3.25M5.5 13.25V11.5a1.5 1.5 0 0 1 1.5-1.5h6a1.5 1.5 0 0 1 1.5 1.5v1.75" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

/** 所有图标的名字（给样例页、测试用）。 */
export const ICON_NAMES = Object.keys(PATHS) as IconName[];

/**
 * 一个线性图标。size：md 18px（默认，侧栏、图标按钮）、sm 16px（按钮里、菜单里）、xs 14px（折叠箭头）。
 * 默认 aria-hidden；要让读屏念出来就给 label。
 */
export function Icon({ name, size = "md", className, label }: { name: IconName; size?: "md" | "sm" | "xs"; className?: string; label?: string }) {
  const cls = ["i", size === "sm" ? "i-sm" : size === "xs" ? "i-xs" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <svg className={cls} viewBox="0 0 20 20" aria-hidden={label ? undefined : true} role={label ? "img" : undefined} aria-label={label}>
      {PATHS[name]}
    </svg>
  );
}

/** OpenDots 的标志：三个点，第一个是强调色。 */
export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 22 22" aria-hidden="true">
      <circle cx="4.5" cy="11" r="3" fill="var(--accent)" />
      <circle cx="11" cy="11" r="3" fill="currentColor" opacity=".6" />
      <circle cx="17.5" cy="11" r="3" fill="currentColor" opacity=".28" />
    </svg>
  );
}
