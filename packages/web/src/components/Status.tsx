// SPDX-License-Identifier: GPL-3.0-or-later
// 状态点、属性标签、计数、头像（base.css 的 .st、.badge、.tag、.count、.av）。
// 状态只有一种写法：8px 圆点 + 13px 次要色文字，不铺底色、不加粗。页面里的状态一律用 StatusDot。
import type { ReactNode } from "react";
import { statusDotKind } from "../lib/status.ts";
import type { DotKind } from "../lib/status.ts";

export type { DotKind };

/**
 * 状态：圆点 + 文字。给 status（实体的状态值，按 lib/status.ts 的 statusDotKind 选颜色）或者直接给 kind。
 * 没有 label 时只画圆点，这时一定要给 title（读屏念它）。
 */
export function StatusDot({
  status,
  kind,
  label,
  title,
  className,
}: {
  status?: string;
  kind?: DotKind;
  label?: ReactNode;
  title?: string;
  className?: string;
}) {
  const k = kind ?? (status ? statusDotKind(status) : "idle");
  if (label === undefined || label === null || label === "") {
    return <i className={`st st-${k}${className ? ` ${className}` : ""}`} role="img" aria-label={title} title={title} />;
  }
  return (
    <span className={`badge${className ? ` ${className}` : ""}`} title={title}>
      <i className={`st st-${k}`} aria-hidden="true" />
      {label}
    </span>
  );
}

/** 属性标签：只有描边一种。tone 只给要留意的（完全访问、旧会话）。 */
export function Tag({ children, tone, title }: { children: ReactNode; tone?: "danger" | "warn"; title?: string }) {
  return (
    <span className={`tag${tone ? ` ${tone}` : ""}`} title={title}>
      {children}
    </span>
  );
}

/** 计数（未读数、待处理数）：主色底白字；quiet 是不急的（灰底）。n 为 0 时不画。 */
export function Count({ n, quiet, title }: { n: number; quiet?: boolean; title?: string }) {
  if (!n) return null;
  return (
    <span className={`count${quiet ? " is-quiet" : ""}`} title={title} aria-label={title}>
      {n > 99 ? "99+" : n}
    </span>
  );
}

/** 名字的第一个字（汉字、字母都按一个字算，字母转大写）。 */
export function initialOf(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : "?";
}

/**
 * 头像：24px 圆，同一个底色，写名字的第一个字。给了 kind（或 status）就在右下角画状态点
 * （侧栏里的 Dot 给 kind，按它名下的事算，见 DotState.tsx）。
 * empty：还没建的（虚线空心）。
 */
export function Avatar({ name, status, kind, empty, title }: { name: string; status?: string; kind?: DotKind; empty?: boolean; title?: string }) {
  const k = kind ?? (status ? statusDotKind(status) : null);
  return (
    <span className={`av${empty ? " av-empty" : ""}`} title={title} aria-hidden={title ? undefined : true}>
      {initialOf(name)}
      {k && <i className={`st st-${k}`} />}
    </span>
  );
}
