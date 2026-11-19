// SPDX-License-Identifier: GPL-3.0-or-later
// 按钮（base.css 的 .btn、.icon-btn）。
// variant：outline 描边（默认，中性）、primary 主按钮（一处只放一个）、ghost 无边框、danger 红色（只用在确认框里）。
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from "react";
import { READ_ONLY_TITLE, useReadOnly } from "../lib/readOnly.ts";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";

export type ButtonVariant = "outline" | "primary" | "ghost" | "danger";
export type ButtonSize = "md" | "sm";

export function buttonClass(variant: ButtonVariant = "outline", size: ButtonSize = "md", extra?: string): string {
  return ["btn", variant === "outline" ? "" : `btn-${variant}`, size === "sm" ? "btn-sm" : "", extra ?? ""].filter(Boolean).join(" ");
}

type Common = { variant?: ButtonVariant; size?: ButtonSize; icon?: IconName; children?: ReactNode };

/**
 * 只读模式（lib/readOnly.ts）下按钮默认置灰：大多数按钮会提交命令。只是看的（开抽屉、复制、加载更多、取消）写 viewOnly。
 */
type ViewOnly = { viewOnly?: boolean };

function useLock(viewOnly: boolean | undefined, disabled: boolean | undefined, title: string | undefined): { disabled?: boolean; title?: string } {
  const locked = useReadOnly() && !viewOnly;
  return locked ? { disabled: true, title: title ? `${title}（${READ_ONLY_TITLE}）` : READ_ONLY_TITLE } : { disabled, title };
}

/** 按钮。type 默认 "button"（不提交表单）；表单的提交按钮写 type="submit"。 */
export function Button({
  variant,
  size,
  icon,
  children,
  className,
  type = "button",
  viewOnly,
  disabled,
  title,
  ...rest
}: Common & ViewOnly & ButtonHTMLAttributes<HTMLButtonElement>) {
  const lock = useLock(viewOnly, disabled, title);
  return (
    <button type={type} className={buttonClass(variant, size, className)} {...rest} {...lock}>
      {icon && <Icon name={icon} size="sm" />}
      {children}
    </button>
  );
}

/** 长得像按钮的链接（“按建议创建”“在任务单页打开”这类跳转）。 */
export function ButtonLink({ variant, size, icon, children, className, ...rest }: Common & AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a className={buttonClass(variant, size, className)} {...rest}>
      {icon && <Icon name={icon} size="sm" />}
      {children}
    </a>
  );
}

/** 只有图标的按钮：label 同时是 title 和 aria-label。size sm 是 28px。 */
export function IconButton({
  icon,
  label,
  size = "md",
  className,
  type = "button",
  viewOnly,
  disabled,
  title,
  ...rest
}: { icon: IconName; label: string; size?: ButtonSize } & ViewOnly & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">) {
  const lock = useLock(viewOnly, disabled, title ?? label);
  return (
    <button
      type={type}
      className={["icon-btn", size === "sm" ? "icon-btn-sm" : "", className ?? ""].filter(Boolean).join(" ")}
      aria-label={label}
      {...rest}
      {...lock}
    >
      <Icon name={icon} size={size === "sm" ? "sm" : "md"} />
    </button>
  );
}
