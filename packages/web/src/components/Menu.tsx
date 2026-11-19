// SPDX-License-Identifier: GPL-3.0-or-later
// “…”菜单（base.css 的 .menu-wrap、.menu、.menu-item）：不常用的、危险的操作收在这里。
// 点开后焦点到第一项；上下键、Home、End 移动；Esc 关上并把焦点还给按钮；点外面、Tab 走开也关上。
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { READ_ONLY_TITLE, useReadOnly } from "../lib/readOnly.ts";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";

export interface MenuItem {
  label: ReactNode;
  icon?: IconName;
  /** 点了做什么（菜单先关上再调用）。和 href 二选一。 */
  onSelect?: () => void;
  /** 跳转到别处（hash 链接）。 */
  href?: string;
  /** 红字（取消任务单、删除），class 是 .is-danger：不叫 .danger，免得被旧写法的 button.danger（描边按钮）套上。 */
  danger?: boolean;
  disabled?: boolean;
  /** 悬停提示，禁用时写原因。 */
  title?: string;
  /** 只是看的（开抽屉这类）：只读模式下也能点。别的带 onSelect 的项只读时置灰（lib/readOnly.ts）。 */
  viewOnly?: boolean;
}

/** items 里的 "separator" 画一条分隔线；null、false 跳过（方便按条件放）。 */
export type MenuEntry = MenuItem | "separator" | null | false | undefined;

export function Menu({
  items,
  label = "更多",
  icon = "more",
  align = "right",
  className,
  size = "md",
}: {
  items: readonly MenuEntry[];
  /** 按钮的 title 和 aria-label。 */
  label?: string;
  icon?: IconName;
  /** 菜单和按钮的哪边对齐。 */
  align?: "right" | "left";
  /** 加在 .menu-wrap 上（比如列表行里只在悬停时显示）。 */
  className?: string;
  size?: "md" | "sm";
}) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const ro = useReadOnly();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const shown = items.filter((x): x is MenuItem | "separator" => !!x);

  const enabledItems = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>(".menu-item:not(:disabled):not([aria-disabled='true'])") ?? []);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  // 打开时：放不下就往上翻，焦点到第一项
  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const t = triggerRef.current?.getBoundingClientRect();
    if (menu && t) {
      const h = menu.getBoundingClientRect().height;
      setUp(t.bottom + 4 + h > window.innerHeight - 8 && t.top - 4 - h > 8);
    }
    enabledItems()[0]?.focus();
  }, [open]);

  // 点外面关上
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (e.key === "Escape") {
      // 先关菜单，不让外面的抽屉跟着关
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === "Tab") {
      setOpen(false);
      return;
    }
    const list = enabledItems();
    if (!list.length) return;
    const i = list.indexOf(document.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    if (e.key === "ArrowDown") next = list[(i + 1) % list.length];
    else if (e.key === "ArrowUp") next = list[(i - 1 + list.length) % list.length];
    else if (e.key === "Home") next = list[0];
    else if (e.key === "End") next = list[list.length - 1];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };

  const select = (item: MenuItem) => {
    close(!item.href);
    item.onSelect?.();
  };

  return (
    <div ref={wrapRef} className={`menu-wrap${open ? " is-open" : ""}${className ? ` ${className}` : ""}`} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={`icon-btn${size === "sm" ? " icon-btn-sm" : ""}`}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Icon name={icon} size={size === "sm" ? "sm" : "md"} />
      </button>
      {open && (
        <div ref={menuRef} id={menuId} className={`menu${align === "left" ? " align-left" : ""}${up ? " up" : ""}`} role="menu" aria-label={label}>
          {shown.map((item, i) =>
            item === "separator" ? (
              <div key={`sep-${i}`} className="menu-sep" role="separator" />
            ) : item.href && !item.disabled ? (
              <a
                key={i}
                className={`menu-item${item.danger ? " is-danger" : ""}`}
                role="menuitem"
                tabIndex={-1}
                href={item.href}
                title={item.title}
                onClick={() => select(item)}
              >
                {item.icon && <Icon name={item.icon} size="sm" />}
                {item.label}
              </a>
            ) : (
              <button
                key={i}
                type="button"
                className={`menu-item${item.danger ? " is-danger" : ""}`}
                role="menuitem"
                tabIndex={-1}
                disabled={item.disabled || (ro && !item.viewOnly)}
                title={ro && !item.viewOnly ? READ_ONLY_TITLE : item.title}
                onClick={() => select(item)}
              >
                {item.icon && <Icon name={item.icon} size="sm" />}
                {item.label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}
