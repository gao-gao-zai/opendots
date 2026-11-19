// SPDX-License-Identifier: GPL-3.0-or-later
// 小控件：开关、分段选择（主题三选一这类）、筛选标签、搜索框（base.css 的 .switch、.seg、.tabs、.search）。
import type { KeyboardEvent, ReactNode } from "react";
import { READ_ONLY_TITLE, useReadOnly } from "../lib/readOnly.ts";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";

/** 开关：role=switch。label 是读屏念的名字（旁边已经有可见文字时也要给）。 */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }) {
  // 只读模式下开关置灰（改设置）
  const ro = useReadOnly();
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled || ro}
      title={ro ? READ_ONLY_TITLE : undefined}
      onClick={() => onChange(!checked)}
    />
  );
}

/** 左右键在一组按钮里移动并选中（单选组的键盘用法）。 */
function arrowSelect<T>(e: KeyboardEvent<HTMLElement>, values: readonly T[], current: T, onChange: (v: T) => void) {
  const i = values.indexOf(current);
  let next: number | null = null;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % values.length;
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + values.length) % values.length;
  if (next === null) return;
  e.preventDefault();
  const v = values[next];
  if (v === undefined) return;
  onChange(v);
  e.currentTarget.querySelector<HTMLButtonElement>(`button[data-value="${CSS.escape(String(v))}"]`)?.focus();
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: IconName;
  disabled?: boolean;
}

/** 分段选择（单选，role=radiogroup）：设置里的主题三选一、发送方式。 */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: readonly SegmentedOption<T>[];
  label: string;
}) {
  const values = options.filter((o) => !o.disabled).map((o) => o.value);
  return (
    <div className="seg" role="radiogroup" aria-label={label} onKeyDown={(e) => arrowSelect(e, values, value, onChange)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          data-value={o.value}
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
        >
          {o.icon && <Icon name={o.icon} size="sm" />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface FilterTab<T extends string> {
  value: T;
  label: ReactNode;
  /** 标签上的数量（12px 弱化色）。 */
  count?: number | null;
}

/** 筛选标签（全部 / 进行中 / 等你 / 已完成）：选中的灰底粗体。 */
export function FilterTabs<T extends string>({
  value,
  onChange,
  tabs,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  tabs: readonly FilterTab<T>[];
  label: string;
}) {
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={(e) => arrowSelect(e, tabs.map((x) => x.value), value, onChange)}>
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          data-value={tab.value}
          className={`tab${tab.value === value ? " is-active" : ""}`}
          aria-selected={tab.value === value}
          tabIndex={tab.value === value ? 0 : -1}
          onClick={() => onChange(tab.value)}
        >
          {tab.label}
          {tab.count !== undefined && tab.count !== null && <span className="n">{tab.count.toLocaleString("zh-CN")}</span>}
        </button>
      ))}
    </div>
  );
}

/** 搜索框：放大镜 + 输入框，宽 220px。 */
export function SearchBox({
  value,
  onChange,
  placeholder,
  label,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  /** 读屏念的名字，默认用 placeholder。 */
  label?: string;
  className?: string;
}) {
  return (
    <label className={`search${className ? ` ${className}` : ""}`}>
      <Icon name="search" size="sm" />
      <input type="search" value={value} placeholder={placeholder} aria-label={label ?? placeholder} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
